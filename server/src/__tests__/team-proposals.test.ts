import { once } from 'node:events';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../db.js';
import { teamRoutes } from '../routes/teams.js';
import { TeamEngine } from '../teams/engine.js';
import { ProposalJobs } from '../teams/proposal-jobs.js';
import { proposeTeam } from '../teams/propose.js';
import { TEAM_ROLE_PRESETS } from '../teams/roles.js';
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
    expect(prompt).toContain('never pick a platform the user says to skip, defer, or exclude');
    expect(prompt).toContain('Only pick windows-developer when Windows is explicitly requested');
    expect(prompt).toContain('pick macos-developer and state macOS in the duty');
    expect(prompt).toContain("Use each platform's matching preset");
    expect(prompt).toContain("Gate already gives each member their preset's general duty.");
    expect(prompt).toContain('leave duty as "" when there is nothing project-specific to add');
    const instructions = prompt.slice(0, prompt.lastIndexOf('\n'));
    expect(instructions).not.toContain('title');
    expect(prompt).toContain('keep duties and reasons consistent with the chosen platform');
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
    expect(p.members[1]).toMatchObject({ role: 'developer', title: 'Developer', handle: 'Lead-2', serverId: 'claude', cwd: '/host' });
    expect(p.members[2]).toMatchObject({ handle: 'gate-2', title: 'Reviewer', serverId: 'codex' });
    expect(JSON.stringify(p.members)).not.toMatch(/internal|secret|"model"/);
  });

  it('uses the chosen preset for every role even when the model supplies a translated title', async () => {
    const helpers = TEAM_ROLE_PRESETS.filter(p => p.role !== 'lead');
    const lead = TEAM_ROLE_PRESETS.find(p => p.role === 'lead')!;
    for (let i = 0; i < helpers.length; i += 5) {
      const presets = [lead, ...helpers.slice(i, i + 5)];
      const members = presets.map(({ id }) => ({ ...member(id), title: 'iOS 开发' }));
      const result = await proposal({ ...valid, members }, servers, '开发并发布 host 的多端应用');
      expect(result.source).toBe('ai');
      expect(result.members).toMatchObject(presets.map(({ role, title }) => ({
        role, title, duty: '实现界面', reason: '负责界面设计',
      })));
    }
  });

  it('accepts platform presets and maps retired mobile-developer to the Developer preset', async () => {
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
    });
    expect(platformReply.source).toBe('ai');
    expect(platformReply.members).toMatchObject([
      { role: 'lead', title: 'Lead' },
      { handle: 'ios', role: 'developer', title: 'iOS developer', duty: '开发 iOS 客户端' },
      { handle: 'android', role: 'developer', title: 'Android developer', duty: '开发 Android 客户端' },
      { handle: 'macos', role: 'developer', title: 'macOS developer', duty: '开发 macOS 桌面端' },
      { handle: 'windows', role: 'developer', title: 'Windows developer', duty: '开发 Windows 桌面端' },
    ]);

    const retiredIdReply = await proposal({
      name: '移动优化',
      projects: [{ id: 'repo_1', reason: '客户端代码' }],
      members: [
        member('lead'),
        { ...member('mobile-developer'), handle: '', duty: '负责移动端实现' },
        { ...member('mobile-developer'), handle: 'app', title: 'Flutter 开发', duty: '维护跨端组件' },
      ],
    });
    expect(retiredIdReply.source).toBe('ai');
    expect(retiredIdReply.members).toMatchObject([
      { role: 'lead', title: 'Lead' },
      { handle: 'developer', role: 'developer', title: 'Developer', duty: '负责移动端实现' },
      { handle: 'app', role: 'developer', title: 'Developer', duty: '维护跨端组件' },
    ]);
  });

  it('restores repository coverage after keeping a lead with an edited directory', async () => {
    const host = server('codex');
    host.sessions = ['/w/api', '/w/mobile'].map((cwd, i) => ({ ...host.sessions[0], cwd, updatedAt: 2 - i }));
    const suggest = async () => JSON.stringify({ ...valid, projects: [...valid.projects, { id: 'repo_2', reason: 'iOS' }],
      members: [member('lead'), { ...member('ios-developer'), project: 'repo_2' }] });
    const jobs = new ProposalJobs({ servers: async () => [host], suggest });
    const request = 'API 服务端加 iOS';
    const original = jobs.start(request);
    await vi.waitFor(() => expect(original.status).toBe('done'), { interval: 1 });
    const lead = { ...original.proposal!.members[0], keep: true, title: '项目负责人', cwd: '/w/mobile' };
    expect(lead.projectKey).toBe(original.proposal!.projects[0].key); // stale after editing cwd
    const job = jobs.start(request, undefined, [lead]);
    await vi.waitFor(() => expect(job.status).toBe('done'), { interval: 1 });
    const result = job.proposal!;
    expect(result.source).toBe('ai');
    expect(result.members).toContainEqual(lead);
    expect(result.projects.filter(p => p.suggested)).toHaveLength(2);
    expect(result.members).toContainEqual(expect.objectContaining({
      role: 'developer', title: 'Developer', serverId: 'codex', cwd: '/w/api', projectKey: lead.projectKey,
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
      { ...valid, members: [member('lead'), { ...member('developer'), duty: 'x'.repeat(501) }] },
      { ...valid, members: [member('lead'), { ...member('developer'), duty: 123 }] },
      { ...valid, members: [member('lead'), ...Array(6).fill(member('tester'))] }]) {
      expect(await proposal(reply)).toMatchObject({ source: 'rules', fallback: 'invalid' });
    }
  });

  it('accepts empty or omitted duties in AI suggestions, strips verbatim preset copies, and leaves generic rule duties blank', async () => {
    const revPreset = TEAM_ROLE_PRESETS.find((p) => p.id === 'reviewer')!;
    const leadPreset = TEAM_ROLE_PRESETS.find((p) => p.id === 'lead')!;
    const ai = await proposal({
      name: '移动界面改进',
      projects: [{ id: 'repo_1', reason: '服务端代码' }],
      members: [
        { ...member('lead'), duty: '' },
        { ...member('ux-designer'), duty: '负责移动端设计稿' },
        { ...member('reviewer'), duty: revPreset.duty },
        { preset: 'tester', handle: 'tester', reason: '回归测试', project: 'repo_1', tool: 'claude' },
      ],
    });
    expect(ai.source).toBe('ai');
    expect(ai.members).toMatchObject([
      { role: 'lead', title: 'Lead', duty: '' },
      { role: 'developer', title: 'UX designer', duty: '负责移动端设计稿' },
      { role: 'reviewer', title: 'Reviewer', duty: '' },
      { role: 'tester', title: 'Tester', duty: '' },
    ]);

    const verbatimLead = await proposal({
      ...valid,
      members: [
        { ...member('lead'), duty: `${leadPreset.duty}.` },
        { ...member('developer'), duty: null },
      ],
    });
    expect(verbatimLead.source).toBe('ai');
    expect(verbatimLead.members.map((m) => m.duty)).toEqual(['', '']);

    const matchedRules = proposeTeam(await servers(), goal);
    expect(matchedRules.members.map((m) => ({ role: m.role, title: m.title, duty: m.duty }))).toEqual([
      { role: 'lead', title: 'Lead', duty: '' },
      { role: 'developer', title: 'Developer', duty: '开发 host' },
      { role: 'reviewer', title: 'Reviewer', duty: '' },
      { role: 'tester', title: 'Tester', duty: '' },
    ]);

    const unmatchedRules = proposeTeam(await servers(), 'Build an unrelated app');
    expect(unmatchedRules.members.map((m) => ({ role: m.role, title: m.title, duty: m.duty }))).toEqual([
      { role: 'lead', title: 'Lead', duty: '' },
      { role: 'developer', title: 'Developer', duty: '' },
    ]);
  });

  it('sends kept member titles and matched presets to the model without adding title to the output schema', async () => {
    const suggest = vi.fn(async (_id: string, _prompt: string) => JSON.stringify(valid));
    const jobs = new ProposalJobs({ servers, suggest });
    const kept = [
      { handle: 'Kai', role: 'developer' as const, title: '宣发主管', duty: '', keep: true, serverId: 'claude', cwd: '/host' },
      { handle: 'promo', role: 'developer' as const, title: 'Marketing', duty: '', keep: true, serverId: 'claude', cwd: '/host' },
      { handle: 'rev', role: 'reviewer' as const, duty: '', keep: true, serverId: 'codex', cwd: '/host' },
      { handle: 'legacy', role: 'developer' as const, title: 'Mobile developer', duty: '', keep: true, serverId: 'codex', cwd: '/host' },
    ];
    const job = jobs.start('发布产品官网并优化客户端', undefined, kept);
    await vi.waitFor(() => expect(job.status).toBe('done'), { interval: 1 });
    const prompt = suggest.mock.calls[0][1];
    const instructions = prompt.slice(0, prompt.lastIndexOf('\n'));
    expect(instructions).not.toContain('title');
    const payload = JSON.parse(prompt.split('\n').at(-1)!);
    expect(payload.keptMembers).toEqual([
      { handle: 'Kai', role: 'developer', title: '宣发主管', duty: '' },
      { handle: 'promo', role: 'developer', title: 'Marketing', preset: 'marketing', duty: '' },
      { handle: 'rev', role: 'reviewer', preset: 'reviewer', duty: '' },
      { handle: 'legacy', role: 'developer', title: 'Mobile developer', duty: '' },
    ]);
    expect(job.proposal!.members).toEqual(expect.arrayContaining(kept));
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
      expect(rules.members.map(m => m.title)).toEqual(['Lead', 'Developer', 'Reviewer', 'Tester']);
      const keep = { ...rules.members[1], keep: true, title: '自定义角色', handle: 'Custom', cwd: '/manual', model: 'fixed', duty: '修改后' };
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

      const lead = { ...keep, role: 'lead', sessionId: 'private-thread', effort: 'high' };
      const start = await (await post({ keep: [lead] }, 's')).json();
      const result = (await (await fetch(url + 's/' + start.id)).json()).proposal as TeamProposal;
      expect(result.source).toBe('ai');
      expect(result.members.filter(m => m.role === 'lead')).toEqual([lead]);
      expect(result.members.length).toBeGreaterThan(1);
      expect(JSON.stringify(suggest.mock.calls)).not.toMatch(/private-thread|hidden transcript/);
      expect(JSON.stringify(suggest.mock.calls)).toContain('自定义角色');
      expect(db.teams.teams()).toEqual([]);
    } finally {
      http.close();
      db.close();
    }
  });

  it('does not select a Desktop directory when matching repositories for a goal mentioning Windows', () => {
    const host = server('claude');
    host.sessions = [
      { ...host.sessions[0], id: 's1', cwd: '/Users/me/Desktop', updatedAt: 2 },
      { ...host.sessions[0], id: 's2', cwd: '/repos/notes', updatedAt: 1 },
    ];
    const result = proposeTeam([host], 'notes 只做 iOS，不做 Windows');
    expect(result.projects.filter((project) => project.suggested).map((project) => project.path)).toEqual(['/repos/notes']);
  });
});
