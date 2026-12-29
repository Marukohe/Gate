import { once } from 'node:events';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../db.js';
import { teamRoutes } from '../routes/teams.js';
import { TeamEngine } from '../teams/engine.js';
import { ProposalJobs } from '../teams/proposal-jobs.js';
import { createTeamTransport, type TeamTransport } from '../teams/transport.js';
import type { AgentService } from '../agents/service.js';
import { Gateways } from '../gateways.js';
import { registerSessionRoutes } from '../routes/sessions.js';
import type { RouteContext } from '../routes/helpers.js';
import type { MonitorServer, TeamProposal } from '../types.js';

function server(tool: string, host = 'host'): MonitorServer {
  return { id: tool, tool, name: host, host, username: 'me', state: 'connected', hasMore: false,
    supportsSuggestions: tool !== 'pi', sessions: [{
      id: 'secret', name: 'private', preview: 'hidden transcript', cwd: '/' + host, state: 'idle', updatedAt: 1, canInput: true,
    }] };
}
const servers = async () => [server('pi', 'other'), server('codex'), server('claude')];
const member = (preset: string) => ({ preset, handle: preset, duty: '实现界面', reason: '负责界面设计', project: 'repo_1', tool: 'claude' });
const valid = {
  name: '移动界面改进', projects: [{ id: 'repo_1', reason: '服务端代码' }],
  members: [member('lead'), member('ux-designer'), member('reviewer')],
};
const goal = '改进 host 的移动界面';
const threeRepos = async () => [server('claude', 'alpha'), server('codex', 'beta'), server('pi', 'gamma')];
async function proposal(reply: unknown, inventory = servers, request = goal) {
  const jobs = new ProposalJobs({ servers: inventory, suggest: async () => JSON.stringify(reply) });
  const job = jobs.start(request);
  await vi.waitFor(() => expect(job.status).toBe('done'), { interval: 1 });
  return job.proposal!;
}
afterEach(() => { vi.useRealTimers(); });

describe('team suggestions', () => {
  it('sends only the goal, role catalog and repository metadata to one preferred available tool', async () => {
    const suggest = vi.fn(async (id: string, _prompt: string) => id === 'claude' ? undefined : JSON.stringify(valid));
    const jobs = new ProposalJobs({ servers, suggest });
    const job = jobs.start(goal);
    await vi.waitFor(() => expect(job.status).toBe('done'));
    expect(suggest.mock.calls.map(([id]) => id)).toEqual(['claude', 'codex']);
    expect(job.tool?.serverId).toBe('codex');
    const prompt = suggest.mock.calls[1][1];
    for (const term of [goal, '/host', 'machine', 'codex', 'ios-developer', 'android-developer', 'macos-developer', 'windows-developer', 'ux-designer', 'marketing', 'language of the goal']) expect(prompt).toContain(term);
    expect(prompt).toContain('refer to repositories by name');
    expect(prompt).toContain('"project":"repo_1"');
    expect(prompt).toContain('do not suggest android-developer for an iOS-only project');
    expect(prompt).toContain('only suggest windows-developer when the goal or a selected project explicitly targets Windows');
    expect(prompt).toContain('default to macos-developer and state macOS in the duty');
    const payload = JSON.parse(prompt.split('\n').at(-1)!);
    expect(payload.presets.map((p: { id: string }) => p.id)).not.toContain('mobile-developer');
    expect(payload.presets.map((p: { id: string }) => p.id)).not.toContain('desktop-developer');
    expect(payload.presets.slice(2, 8).map((p: { id: string }) => p.id)).toEqual([
      'frontend-developer', 'backend-developer', 'ios-developer', 'android-developer', 'macos-developer', 'windows-developer',
    ]);
    expect(payload.repositories).toMatchObject([
      { id: 'repo_1', name: 'host' }, { id: 'repo_2', name: 'other' },
    ]);
    expect(prompt).not.toMatch(/private|secret|hidden transcript/);
    expect(job.proposal).toMatchObject({ source: 'ai', name: valid.name, members: [
      { role: 'lead' }, { role: 'developer', title: 'UX designer', duty: '实现界面', reason: '负责界面设计' },
      { role: 'reviewer', serverId: 'codex' },
    ] });
    expect(job.proposal!.projects[0]).toMatchObject({ suggested: true, reason: '服务端代码' });
    expect(new ProposalJobs({ servers, suggest }).get(job.id)).toBeUndefined();
    expect(suggest).toHaveBeenCalledTimes(2);
  });

  it('maps candidate codes case-insensitively and drops redundant annotations after matching names', async () => {
    const p = await proposal({ ...valid, projects: [{ id: 'REPO_1', reason: 'Alpha (repo_1) contains V8 (12.2).' }],
      members: [
        { ...member('lead'), project: 'Repo_1', reason: '协调 alpha（REPO_1） 和 beta（repo_2）。' },
        { ...member('developer'), reason: 'Works on alpha and beta (repo_1, REPO_2).' },
        { ...member('reviewer'), reason: '检查 alpha、beta（repo_1、Repo_2） 和 gamma [repo_3]。' },
      ] }, threeRepos);
    expect(p.source).toBe('ai');
    expect(p.projects[0]).toMatchObject({ name: 'alpha', suggested: true, reason: 'Alpha contains V8 (12.2).' });
    expect(p.members[0].cwd).toBe('/alpha');
    expect(p.members.map(m => m.reason)).toEqual([
      '协调 alpha 和 beta。', 'Works on alpha and beta.', '检查 alpha、beta 和 gamma。',
    ]);
  });

  it('expands codes elsewhere, including separate parentheses and multiple codes inside one pair', async () => {
    const p = await proposal({ ...valid, projects: [], reason: 'None of (repo_1, REPO_2, repo_3) fits.',
      members: [
        { ...member('lead'), project: null, reason: '仓库（repo_1）和（REPO_2）都不合适。' },
        { ...member('developer'), project: null, reason: '比较repo_1与REPO_2（版本 2）和 alpha (repo_3)。' },
      ] }, threeRepos);
    expect(p).toMatchObject({ source: 'ai', reason: 'None of (alpha, beta, gamma) fits.' });
    expect(p.members.map(m => m.reason)).toEqual(['仓库（alpha）和（beta）都不合适。', '比较alpha与beta（版本 2）和 alpha (gamma)。']);
  });

  it('leaves numeric IDs, versions, ordinary parentheses and longer identifiers untouched', async () => {
    const reason = 'alpha (ID 1), 工单 (ID 2), 项目编号：2，用户 (ID 2)，OAuth client ID 1，V8 (12.2)。';
    const reasons = ['Fix ticket (id 3)', '仓库（id 1）和（id 2），支持 iOS 17（含 iPad）。', 'my_repo_1 and repo_2beta (2 rounds).'];
    const p = await proposal({ ...valid, projects: [{ id: 'repo_1', reason }],
      members: valid.members.map((m, i) => ({ ...m, reason: reasons[i] })) }, threeRepos);
    expect(p.source).toBe('ai');
    expect(p.projects[0].reason).toBe(reason);
    expect(p.members.map(m => m.reason)).toEqual(reasons);
  });

  it('resolves candidate paths and tools locally, repairs handles, and ignores injected fields', async () => {
    const p = await proposal({ ...valid, name: 'host', members: [member('lead'),
      { ...member('developer'), title: '产品设计', tool: 'pi', handle: 'Lead', serverId: 'pi', cwd: '/secret', model: 'other', id: 'internal' },
      { ...member('reviewer'), handle: 'gate', title: 'invalid\nrole' },
      { ...member('tester'), project: 'repo_2' }, member('unknown'), null] });
    expect(p.name).toBe(goal);
    expect(p.members).toHaveLength(3);
    expect(p.members[1]).toMatchObject({ role: 'developer', title: '产品设计', handle: 'Lead-2', serverId: 'claude', cwd: '/host' });
    expect(p.members[2]).toMatchObject({ handle: 'gate-2', title: 'Reviewer', serverId: 'codex' });
    expect(JSON.stringify(p.members)).not.toMatch(/internal|secret|"model"/);
  });

  it('enforces platform constraints on AI proposals and converts retired mobile-developer to valid roles', async () => {
    const notesRepo = async () => {
      const host = server('claude', 'demo');
      host.sessions = [{ ...host.sessions[0], cwd: '/demo/notes' }];
      return [host];
    };
    const notesWinRepo = async () => {
      const host = server('claude', 'demo');
      host.sessions = [{ ...host.sessions[0], cwd: '/demo/notes-windows' }];
      return [host];
    };

    // Explicit multi-platform goal allows all four platform presets.
    const platformReply = await proposal({
      name: '跨端客户端开发',
      projects: [{ id: 'repo_1', reason: '客户端代码' }],
      members: [
        member('lead'),
        { ...member('ios-developer'), handle: 'ios', duty: '开发 iOS 客户端' },
        { ...member('android-developer'), handle: 'android', duty: '开发 Android 客户端' },
        { ...member('macos-developer'), handle: 'macos', duty: '开发 macOS 桌面端' },
        { ...member('windows-developer'), handle: 'windows', duty: '开发 Windows 桌面端' },
      ],
    }, servers, '开发 iOS、Android、macOS 和 Windows 跨端客户端');
    expect(platformReply.source).toBe('ai');
    expect(platformReply.members).toMatchObject([
      { role: 'lead', title: 'Lead' },
      { handle: 'ios', role: 'developer', title: 'iOS developer', duty: '开发 iOS 客户端' },
      { handle: 'android', role: 'developer', title: 'Android developer', duty: '开发 Android 客户端' },
      { handle: 'macos', role: 'developer', title: 'macOS developer', duty: '开发 macOS 桌面端' },
      { handle: 'windows', role: 'developer', title: 'Windows developer', duty: '开发 Windows 桌面端' },
    ]);

    // Desktop goal without Windows converts windows-developer to macOS developer and synchronizes both duty and reason.
    const desktopFromWin = await proposal({
      name: 'Notes 桌面端',
      projects: [{ id: 'repo_1', reason: 'notes 桌面端代码' }],
      members: [
        member('lead'),
        { ...member('windows-developer'), handle: 'windows', duty: '开发 Windows 界面', reason: '负责 Windows 客户端' },
      ],
    }, notesRepo, '开发 notes 桌面端');
    expect(desktopFromWin.source).toBe('ai');
    expect(desktopFromWin.members).toMatchObject([
      { role: 'lead', title: 'Lead' },
      { handle: 'macos', role: 'developer', title: 'macOS developer', duty: '开发 macOS 界面', reason: '负责 macOS 客户端' },
    ]);

    // Windows-specific tech in converted duty/reason is replaced cleanly without leaving WinUI/WPF contradictions.
    const desktopFromWinUi = await proposal({
      name: 'Notes Desktop',
      projects: [{ id: 'repo_1', reason: 'notes code' }],
      members: [
        member('lead'),
        { ...member('windows-developer'), handle: 'windows', duty: 'Build WinUI desktop client', reason: 'Owns WPF desktop client' },
      ],
    }, notesRepo, 'Build a notes desktop app');
    expect(desktopFromWinUi.source).toBe('ai');
    expect(desktopFromWinUi.members[1]).toMatchObject({
      handle: 'macos', role: 'developer', title: 'macOS developer',
    });
    expect(desktopFromWinUi.members[1].duty).toMatch(/macOS/i);
    expect(desktopFromWinUi.members[1].duty).not.toMatch(/Windows|WinUI|WPF/i);
    expect(desktopFromWinUi.members[1].reason).toMatch(/macOS/i);
    expect(desktopFromWinUi.members[1].reason).not.toMatch(/Windows|WinUI|WPF/i);

    // Explicit negation ("不做 Windows" / "without Windows") blocks windows-developer even when Windows is mentioned.
    const negatedWinKeepMac = await proposal({
      name: 'Notes macOS 桌面端',
      projects: [{ id: 'repo_1', reason: 'notes 代码' }],
      members: [
        member('lead'),
        { ...member('macos-developer'), handle: 'macos', duty: '开发 macOS 界面' },
        { ...member('windows-developer'), handle: 'windows', duty: '开发 Windows 界面', reason: '负责 Windows 客户端' },
      ],
    }, notesRepo, '开发笔记桌面端，只做 macOS，不做 Windows');
    expect(negatedWinKeepMac.source).toBe('ai');
    expect(negatedWinKeepMac.members.map((m) => m.title)).toEqual(['Lead', 'macOS developer']);

    const negatedWinOnly = await proposal({
      name: 'Notes 桌面端',
      projects: [{ id: 'repo_1', reason: 'notes 代码' }],
      members: [
        member('lead'),
        { ...member('windows-developer'), handle: 'windows', duty: '开发 Windows 界面', reason: '负责 Windows 客户端' },
      ],
    }, notesRepo, '开发笔记桌面端，只做 macOS，不做 Windows');
    expect(negatedWinOnly).toMatchObject({ source: 'rules', fallback: 'invalid' });
    expect(negatedWinOnly.members.some((m) => m.title === 'Windows developer')).toBe(false);

    const negatedWinEnglish = await proposal({
      name: 'Notes Desktop',
      projects: [{ id: 'repo_1', reason: 'notes code' }],
      members: [
        member('lead'),
        { ...member('macos-developer'), handle: 'macos', duty: 'Build macOS desktop UI' },
        { ...member('windows-developer'), handle: 'windows', duty: 'Build Windows UI' },
      ],
    }, notesRepo, 'Build a notes desktop app without Windows support');
    expect(negatedWinEnglish.source).toBe('ai');
    expect(negatedWinEnglish.members.map((m) => m.title)).toEqual(['Lead', 'macOS developer']);

    // Custom titles on generic developer preset cannot bypass platform constraints or reintroduce Mobile developer.
    const customWinOnDesktop = await proposal({
      name: 'Notes 桌面端',
      projects: [{ id: 'repo_1', reason: 'notes 代码' }],
      members: [
        member('lead'),
        { ...member('developer'), handle: 'windows', title: 'Windows developer', duty: '开发 Windows 界面', reason: '负责 Windows 客户端' },
      ],
    }, notesRepo, '开发笔记桌面端');
    expect(customWinOnDesktop.source).toBe('ai');
    expect(customWinOnDesktop.members[1]).toMatchObject({
      handle: 'macos', role: 'developer', title: 'macOS developer', duty: '开发 macOS 界面', reason: '负责 macOS 客户端',
    });

    const customWinExcluded = await proposal({
      name: 'Notes 桌面端',
      projects: [{ id: 'repo_1', reason: 'notes 代码' }],
      members: [
        member('lead'),
        { ...member('developer'), handle: 'dev', title: 'Windows developer', duty: '开发 Windows 界面' },
      ],
    }, notesRepo, '开发笔记桌面端，只做 macOS，不做 Windows');
    expect(customWinExcluded).toMatchObject({ source: 'rules', fallback: 'invalid' });

    const customMobileTitle = await proposal({
      name: 'Notes 桌面端',
      projects: [{ id: 'repo_1', reason: 'notes 代码' }],
      members: [
        member('lead'),
        { ...member('developer'), handle: 'mobile', title: 'Mobile developer', duty: '维护跨端代码' },
      ],
    }, notesRepo, '开发笔记桌面端');
    expect(customMobileTitle.source).toBe('ai');
    expect(customMobileTitle.members[1]).toMatchObject({
      handle: 'developer', role: 'developer', title: 'Developer',
    });
    expect(customMobileTitle.members.some((m) => m.title === 'Mobile developer')).toBe(false);

    // Desktop goal without platform appends macOS to generic macos-developer duty and drops redundant windows-developer.
    const desktopDefaultMac = await proposal({
      name: 'Notes 桌面端',
      projects: [{ id: 'repo_1', reason: 'notes 桌面端代码' }],
      members: [
        member('lead'),
        { ...member('macos-developer'), handle: 'macos', duty: '开发桌面端界面' },
        { ...member('windows-developer'), handle: 'windows', duty: '开发 Windows 桌面端' },
      ],
    }, notesRepo, '开发 notes 桌面端');
    expect(desktopDefaultMac.source).toBe('ai');
    expect(desktopDefaultMac.members).toHaveLength(2);
    expect(desktopDefaultMac.members[1]).toMatchObject({
      handle: 'macos', role: 'developer', title: 'macOS developer', duty: '开发桌面端界面（macOS）',
    });

    // Explicit Windows goal or Windows repository preserves Windows developer.
    const winByGoal = await proposal({
      name: 'Notes Windows 版',
      projects: [{ id: 'repo_1', reason: 'notes 代码' }],
      members: [
        member('lead'),
        { ...member('windows-developer'), handle: 'windows', duty: '开发 Windows 桌面端' },
      ],
    }, notesRepo, '开发 notes Windows 版');
    expect(winByGoal.source).toBe('ai');
    expect(winByGoal.members[1]).toMatchObject({
      handle: 'windows', role: 'developer', title: 'Windows developer', duty: '开发 Windows 桌面端',
    });

    const winByRepo = await proposal({
      name: 'Notes 桌面端',
      projects: [{ id: 'repo_1', reason: 'notes-windows 代码' }],
      members: [
        member('lead'),
        { ...member('windows-developer'), handle: 'windows', duty: '开发 Windows 桌面端' },
      ],
    }, notesWinRepo, '开发 notes 桌面端');
    expect(winByRepo.source).toBe('ai');
    expect(winByRepo.members[1]).toMatchObject({
      handle: 'windows', role: 'developer', title: 'Windows developer',
    });

    // iOS-only goal drops android-developer and windows-developer; Android-only goal drops ios-developer.
    const iosOnly = await proposal({
      name: 'Notes iOS 版',
      projects: [{ id: 'repo_1', reason: 'notes iOS 代码' }],
      members: [
        member('lead'),
        { ...member('ios-developer'), handle: 'ios', duty: '开发 iOS 界面' },
        { ...member('android-developer'), handle: 'android', duty: '开发 Android 界面' },
        { ...member('windows-developer'), handle: 'windows', duty: '开发 Windows 界面' },
      ],
    }, notesRepo, '开发 notes iOS 版');
    expect(iosOnly.source).toBe('ai');
    expect(iosOnly.members.map((m) => m.title)).toEqual(['Lead', 'iOS developer']);

    const iosOnlyWithWrongPlatform = await proposal({
      name: 'Notes iOS 版',
      projects: [{ id: 'repo_1', reason: 'notes iOS 代码' }],
      members: [
        member('lead'),
        { ...member('android-developer'), handle: 'android', duty: '开发 Android 界面' },
      ],
    }, notesRepo, '开发 notes iOS 版');
    expect(iosOnlyWithWrongPlatform).toMatchObject({ source: 'rules', fallback: 'invalid' });
    expect(iosOnlyWithWrongPlatform.members.some((m) => m.title === 'Android developer')).toBe(false);

    const androidOnly = await proposal({
      name: 'Notes Android 版',
      projects: [{ id: 'repo_1', reason: 'notes Android 代码' }],
      members: [
        member('lead'),
        { ...member('android-developer'), handle: 'android', duty: '开发 Android 界面' },
        { ...member('ios-developer'), handle: 'ios', duty: '开发 iOS 界面' },
      ],
    }, notesRepo, '开发 notes Android 版');
    expect(androidOnly.source).toBe('ai');
    expect(androidOnly.members.map((m) => m.title)).toEqual(['Lead', 'Android developer']);

    // Retired mobile-developer never appears in new AI suggestions: convert to iOS/Android/Developer.
    const legacyIos = await proposal({
      name: 'Notes iOS 版',
      projects: [{ id: 'repo_1', reason: 'notes 代码' }],
      members: [
        member('lead'),
        { ...member('mobile-developer'), handle: 'mobile', duty: '开发移动端界面' },
      ],
    }, notesRepo, '开发 notes iOS 版');
    expect(legacyIos.source).toBe('ai');
    expect(legacyIos.members).toMatchObject([
      { role: 'lead', title: 'Lead' },
      { handle: 'ios', role: 'developer', title: 'iOS developer', duty: '开发移动端界面' },
    ]);

    const legacyAndroid = await proposal({
      name: 'Notes Android 版',
      projects: [{ id: 'repo_1', reason: 'notes 代码' }],
      members: [
        member('lead'),
        { ...member('mobile-developer'), handle: 'mobile', duty: '开发移动端界面' },
      ],
    }, notesRepo, '开发 notes Android 版');
    expect(legacyAndroid.source).toBe('ai');
    expect(legacyAndroid.members).toMatchObject([
      { role: 'lead', title: 'Lead' },
      { handle: 'android', role: 'developer', title: 'Android developer', duty: '开发移动端界面' },
    ]);

    const legacyCross = await proposal({
      name: '跨平台移动优化',
      projects: [{ id: 'repo_1', reason: '移动仓库' }],
      members: [
        member('lead'),
        { ...member('mobile-developer'), handle: 'mobile', duty: '负责 iOS 与 Android 两端实现' },
        { ...member('mobile-developer'), handle: 'app', title: 'Flutter 开发', duty: '维护跨端组件' },
      ],
    }, servers, '开发跨平台移动应用（iOS 和 Android）');
    expect(legacyCross.source).toBe('ai');
    expect(legacyCross.members).toMatchObject([
      { role: 'lead', title: 'Lead' },
      { handle: 'developer', role: 'developer', title: 'Developer', duty: '负责 iOS 与 Android 两端实现' },
      { handle: 'app', role: 'developer', title: 'Flutter 开发', duty: '维护跨端组件' },
    ]);
    expect(legacyCross.members.some((m) => m.title === 'Mobile developer')).toBe(false);
  });

  it('restores repository coverage after keeping a lead with an edited directory', async () => {
    const host = server('codex');
    host.sessions = ['/w/gate', '/w/gate-mobile'].map((cwd, i) => ({ ...host.sessions[0], cwd, updatedAt: 2 - i }));
    const suggest = async () => JSON.stringify({ ...valid, projects: [...valid.projects, { id: 'repo_2', reason: 'iOS' }],
      members: [member('lead'), { ...member('ios-developer'), project: 'repo_2' }] });
    const jobs = new ProposalJobs({ servers: async () => [host], suggest });
    const request = 'Gate 服务端加 iOS';
    const original = jobs.start(request);
    await vi.waitFor(() => expect(original.status).toBe('done'), { interval: 1 });
    const lead = { ...original.proposal!.members[0], keep: true, cwd: '/w/gate-mobile' };
    expect(lead.projectKey).toBe(original.proposal!.projects[0].key); // stale after editing cwd
    const job = jobs.start(request, undefined, [lead]);
    await vi.waitFor(() => expect(job.status).toBe('done'), { interval: 1 });
    const result = job.proposal!;
    expect(result.source).toBe('ai');
    expect(result.members).toContainEqual(lead);
    expect(result.projects.filter(p => p.suggested)).toHaveLength(2);
    expect(result.members).toContainEqual(expect.objectContaining({
      role: 'developer', serverId: 'codex', cwd: '/w/gate', projectKey: lead.projectKey,
    }));
  });

  it('explains unassigned repositories when all six members are kept on another machine', async () => {
    const keep = Array.from({ length: 6 }, (_, i) => ({
      handle: 'kept' + i, role: i ? 'developer' as const : 'lead' as const, duty: '测试', keep: true,
      serverId: 'pi', cwd: '/host',
    }));
    for (const reply of [valid, null]) {
      const jobs = new ProposalJobs({ servers, suggest: async () => JSON.stringify(reply) });
      const job = jobs.start(goal, undefined, keep);
      await vi.waitFor(() => expect(job.status).toBe('done'), { interval: 1 });
      expect(job.proposal!.members).toEqual(keep);
      expect(job.proposal!.projects.every(p => !p.suggested)).toBe(true);
      expect(job.proposal!.reason).toContain('host');
    }
  });

  it('allows a reasoned no-match decision even when the simple rule matched', async () => {
    const p = await proposal({ ...valid, reason: '请填写目标仓库', projects: [], members: valid.members.map(m => ({ ...m, project: null })) });
    expect(p).toMatchObject({ source: 'ai', reason: '请填写目标仓库' });
    expect(p.projects.every(p => !p.suggested)).toBe(true);
    expect(p.members.every(m => m.cwd === '')).toBe(true);
  });

  it('falls back on malformed, unbounded or inconsistent responses', async () => {
    for (const reply of [null, 'x'.repeat(32_001), { ...valid, projects: [{ id: 'repo_99', reason: 'bad' }] },
      { ...valid, projects: [{ id: 1, reason: 'numeric' }] },
      { ...valid, projects: [{ id: 'repo_1', reason: 'Uses repo_99' }] },
      { ...valid, members: [member('lead'), { ...member('tester'), project: 'repo_99' }] },
      { ...valid, members: [member('lead')] }, { ...valid, members: [member('lead'), member('lead')] },
      { ...valid, members: [member('developer'), member('tester')] },
      { ...valid, members: [member('lead'), { ...member('developer'), duty: '\0bad' }] },
      { ...valid, members: [member('lead'), ...Array(6).fill(member('tester'))] }]) {
      expect(await proposal(reply)).toMatchObject({ source: 'rules', fallback: 'invalid' });
    }
  });

  it('skips unavailable tools, respects explicit choice, and does not replay failures', async () => {
    const suggest = vi.fn(async (_id: string) => { throw new Error('private failure'); });
    const jobs = new ProposalJobs({ servers, suggest });
    const unavailable = jobs.start(goal, 'pi');
    const failed = jobs.start(goal, 'codex');
    await vi.waitFor(() => expect(failed.status).toBe('done'));
    expect(unavailable.proposal?.fallback).toBe('unavailable');
    expect(failed.proposal?.fallback).toBe('error');
    expect(JSON.stringify(failed)).not.toContain('private');
    expect(suggest.mock.calls.map(([id]) => id)).toEqual(['codex']);
  });

  it('bounds discovery and inference at 60s and ignores late answers after cancellation or timeout', async () => {
    vi.useFakeTimers();
    for (const cancel of [true, false]) {
      let resolve!: (value: string) => void;
      const suggest = vi.fn((_id: string, _prompt: string, _signal: AbortSignal) => new Promise<string>(r => { resolve = r; }));
      const jobs = new ProposalJobs({ servers, suggest });
      const job = jobs.start(goal);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(jobs.get(job.id)?.status).toBe('running');
      if (cancel) jobs.get(job.id, true);
      await vi.advanceTimersByTimeAsync(1);
      expect(suggest.mock.calls[0][2].aborted).toBe(true);
      resolve(JSON.stringify(valid));
      await vi.advanceTimersByTimeAsync(1);
      expect(job.status).toBe(cancel ? 'cancelled' : 'done');
      if (cancel) expect(job.proposal).toBeUndefined();
      else expect(job.proposal).toMatchObject({ source: 'rules', fallback: 'timeout' });
      await vi.advanceTimersByTimeAsync(300_000);
      expect(jobs.get(job.id)).toBeUndefined();
    }
    const job = new ProposalJobs({ servers: () => new Promise(() => {}) }).start(goal);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(job.proposal?.fallback).toBe('timeout');
  });

  it('forwards cancellation through the account Gate without resubmitting locally', async () => {
    const db = createDb(':memory:');
    const gateways = new Gateways(db, () => {});
    const local = vi.fn();
    const isolatedSuggestion = vi.fn((_id: string, _prompt: string, signal: AbortSignal) =>
      new Promise<void>(resolve => signal.addEventListener('abort', () => resolve())));
    const parent = { monitor: () => ({ servers: [] }), isolatedSuggestion: local } as unknown as AgentService;
    const transport = createTeamTransport(parent, gateways);
    const app = express().use(express.json());
    const api = express.Router();
    api.get('/monitor', (_req, res) => res.json({ servers: [server('claude')] }));
    registerSessionRoutes(api, { db, agents: { isolatedSuggestion } } as unknown as RouteContext);
    app.use('/api', api);
    const http = app.listen(0, '127.0.0.1');
    await once(http, 'listening');
    const address = http.address();
    const url = 'http://127.0.0.1:' + (typeof address === 'object' && address?.port);
    try {
      gateways.attachAccount({ id: 'account', name: 'test', url, token: 'test', instanceId: 'test' }, () => undefined);
      const jobs = new ProposalJobs(transport);
      const job = jobs.start(goal);
      await vi.waitFor(() => expect(isolatedSuggestion).toHaveBeenCalledOnce());
      expect(jobs.get(job.id, true)?.status).toBe('cancelled');
      await vi.waitFor(() => expect(isolatedSuggestion.mock.calls[0][2].aborted).toBe(true));
      expect(local).not.toHaveBeenCalled();
    } finally {
      gateways.close();
      http.close();
      db.close();
    }
  });

  it('rejects overfull checkbox and legacy drafts, allowing the last valid selection to be undone', async () => {
    const host = server('codex');
    host.sessions = Array.from({ length: 18 }, (_, i) => ({ ...host.sessions[0], cwd: '/repo-' + i }));
    const db = createDb(':memory:');
    const transport = { servers: async () => [host] } as unknown as TeamTransport;
    const engine = new TeamEngine(db.teams, transport, () => {});
    const http = express().use(express.json()).use(teamRoutes(db, engine, transport, () => {}))
      .use((err: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) =>
        res.status(err.status ?? 400).send(err.message)).listen(0, '127.0.0.1');
    await once(http, 'listening');
    const address = http.address();
    const post = (body: object) => fetch('http://127.0.0.1:' + (typeof address === 'object' && address?.port) + '/teams/proposal', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goal, ...body }),
    });
    try {
      const keys = ((await (await post({})).json()) as TeamProposal).projects.map(p => p.key);
      let draft = await (await post({ projects: keys.slice(0, 1) })).json() as TeamProposal;
      const change = (projects: string[]) => post({ projects, members: draft.members,
        previousProjects: draft.projects.filter(p => p.suggested).map(p => p.key) });
      for (let count = 2; count <= 17; count++) draft = await (await change(keys.slice(0, count))).json() as TeamProposal;
      expect(draft.members).toHaveLength(20);
      for (const overflow of [await change(keys), await post({ projects: keys })]) {
        expect(overflow.status).toBe(400);
        expect(await overflow.text()).toContain('20');
      }
      const less = await (await change(keys.slice(0, 16))).json() as TeamProposal;
      expect(less.members).toHaveLength(19);
      expect(less.members.some(m => m.projectKey === keys[16])).toBe(false);
    } finally {
      http.close();
      db.close();
    }
  });

  it('keeps old clients and selection changes free of AI turns and retains edited rows', async () => {
    const db = createDb(':memory:');
    const suggest = vi.fn(async () => JSON.stringify(valid));
    const transport = { servers, suggest } as unknown as TeamTransport;
    const engine = new TeamEngine(db.teams, transport, () => {});
    const http = express().use(express.json()).use(teamRoutes(db, engine, transport, () => {})).listen(0, '127.0.0.1');
    await once(http, 'listening');
    const address = http.address();
    const url = `http://127.0.0.1:${typeof address === 'object' && address?.port}/teams/proposal`;
    const post = (body: object, suffix = '') => fetch(url + suffix, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ goal, ...body }),
    });
    try {
      const rules = await (await post({})).json() as TeamProposal;
      expect(rules.source).toBe('rules');
      const [first, second] = rules.projects;
      const keep = { ...rules.members[1], keep: true, handle: 'Custom', cwd: '/manual', model: 'fixed', duty: '修改后' };
      const members = [rules.members[0], keep, ...rules.members.slice(2)];
      const adjusted = await (await post({ previousProjects: [first.key], projects: [second.key], members })).json() as TeamProposal;
      expect(adjusted.members).toContainEqual(keep);
      expect(adjusted.members.filter(m => m.cwd === '/other' && m.role === 'developer')).toHaveLength(1);
      const back = await (await post({ previousProjects: [second.key], projects: [first.key], members: adjusted.members })).json() as TeamProposal;
      expect(back.members.some(m => m.cwd === '/other')).toBe(false);
      expect(back.members).toContainEqual(keep);
      expect(suggest).not.toHaveBeenCalled();
      const started = await post({ keep: [keep] }, 's');
      expect(started.status).toBe(202);
      const { id } = await started.json();
      const job = await (await fetch(url + 's/' + id)).json();
      expect(job.proposal.source).toBe('ai');
      expect(job.proposal.members).toContainEqual(keep);
      expect(suggest).toHaveBeenCalledOnce();
      expect(db.teams.teams()).toEqual([]);
    } finally {
      http.close();
      db.close();
    }
  });
});
