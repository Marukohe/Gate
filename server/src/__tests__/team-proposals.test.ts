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
const member = (preset: string) => ({ preset, handle: preset, duty: '实现界面', reason: '负责界面设计', project: 1, tool: 'claude' });
const valid = {
  name: '移动界面改进', projects: [{ id: 1, reason: '服务端代码' }],
  members: [member('lead'), member('ux-designer'), member('reviewer')],
};
const goal = '改进 host 的移动界面';
const threeRepos = async () => [server('claude', 'alpha'), server('codex', 'beta'), server('pi', 'gamma')];
async function proposal(reply: unknown, inventory = servers) {
  const jobs = new ProposalJobs({ servers: inventory, suggest: async () => JSON.stringify(reply) });
  const job = jobs.start(goal);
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
    for (const term of [goal, '/host', 'machine', 'codex', 'ux-designer', 'marketing', 'language of the goal']) expect(prompt).toContain(term);
    expect(prompt).toContain('refer to repositories by name');
    expect(prompt).not.toMatch(/private|secret|hidden transcript/);
    expect(job.proposal).toMatchObject({ source: 'ai', name: valid.name, members: [
      { role: 'lead' }, { role: 'developer', title: 'UX designer', duty: '实现界面', reason: '负责界面设计' },
      { role: 'reviewer', serverId: 'codex' },
    ] });
    expect(job.proposal!.projects[0]).toMatchObject({ suggested: true, reason: '服务端代码' });
    expect(new ProposalJobs({ servers, suggest }).get(job.id)).toBeUndefined();
    expect(suggest).toHaveBeenCalledTimes(2);
  });

  it('keeps repository names and meaningful numbers and parentheses in user-facing reasons', async () => {
    const p = await proposal({ ...valid, projects: [{ id: 1, reason: 'host (id 1) contains V8 (12.2) and shop-app (2).' }],
      members: [
        { ...member('lead'), reason: '协调 host（ID：1） 与 other [id 2]，支持 iOS 17（含 iPad）。' },
        { ...member('developer'), reason: 'Works on host (repo ID: 1), Android 2 and build-id-2.' },
        { ...member('reviewer'), reason: 'Checks repository ID 1 (2 rounds).' },
      ] });
    expect(p.source).toBe('ai');
    expect(p.projects[0]).toMatchObject({ name: 'host', suggested: true, reason: 'host contains V8 (12.2) and shop-app (2).' });
    expect(p.members.map(m => m.reason)).toEqual([
      '协调 host 与 other，支持 iOS 17（含 iPad）。',
      'Works on host, Android 2 and build-id-2.',
      'Checks host (2 rounds).',
    ]);
  });

  it('preserves unrelated IDs and out-of-range numbers even when a candidate has the same ID', async () => {
    const projectReason = '处理用户 ID 1 的权限迁移';
    const reasons = ['Handles OAuth client ID 2 flow', '修复 issue ID 54 的回归问题', '排查工单 (ID 1024) 的超时'];
    const p = await proposal({ ...valid, projects: [{ id: 1, reason: projectReason }],
      members: valid.members.map((m, i) => ({ ...m, reason: reasons[i] })) });
    expect(p.projects[0].reason).toBe(projectReason);
    expect(p.members.map(m => m.reason)).toEqual(reasons);
    const reason = '项目编号：0、repository ID 3、(id 0) 和（编号 3）不在列表中。';
    const none = await proposal({ ...valid, reason, projects: [], members: valid.members.map(m => ({ ...m, project: null })) });
    expect(none.reason).toBe(reason);
  });

  it('removes lists of repository annotations and names the repositories when the list is the subject', async () => {
    const p = await proposal({ ...valid, projects: [{ id: 1, reason: 'alpha and beta (id 1, id 2) share code.' }],
      members: [
        { ...member('lead'), reason: 'Coordinates alpha and beta (id 1 and 2).' },
        { ...member('developer'), reason: '负责 alpha 和 beta（编号 1、编号 2） 的开发。' },
        { ...member('reviewer'), reason: '检查仓库（ID 1 和 2），保留版本号（2.1）。' },
      ] }, threeRepos);
    expect(p.projects[0].reason).toBe('alpha and beta share code.');
    expect(p.members.map(m => m.reason)).toEqual([
      'Coordinates alpha and beta.', '负责 alpha 和 beta 的开发。', '检查仓库，保留版本号（2.1）。',
    ]);
    const none = { ...valid, projects: [], members: valid.members.map(m => ({ ...m, project: null })) };
    const result = await proposal({ ...none, reason: 'None of (ids 1, 2, 3) fits' }, threeRepos);
    expect(result.reason).toBe('None of alpha, beta and gamma fits');
    expect((await proposal({ ...none, reason: '(id 1 and 2)' }, threeRepos)).reason).toBe((await proposal(none)).reason);
  });

  it('preserves parenthesized IDs without repository context even inside the candidate range', async () => {
    const reason = '工单 (ID 2) 的超时';
    const reasons = ['Fix ticket (id 3)', '用户 (ID 2)', 'Check tickets (ids 1, 2) and OAuth client (id 1).'];
    const p = await proposal({ ...valid, projects: [{ id: 1, reason }],
      members: valid.members.map((m, i) => ({ ...m, reason: reasons[i] })) }, threeRepos);
    expect(p.projects[0].reason).toBe(reason);
    expect(p.members.map(m => m.reason)).toEqual(reasons);
    const mixed = 'Status of (id 2), alpha (id 2), not-alpha (id 1), alpha (ids 1, 4), alpha (1, 2), alpha (id 1, version 2)';
    const none = await proposal({ ...valid, reason: mixed, projects: [], members: valid.members.map(m => ({ ...m, project: null })) }, threeRepos);
    expect(none.reason).toBe(mixed);
  });

  it('resolves explicit Chinese repository references with or without punctuation', async () => {
    const p = await proposal({ ...valid, projects: [{ id: 1, reason: '负责仓库编号 1 的开发与维护' }],
      members: [
        { ...member('lead'), reason: '项目编号：2 负责 iOS 端' },
        { ...member('developer'), reason: '负责仓库编号1 的接口' },
      ] });
    expect(p.projects[0].reason).toBe('负责host 的开发与维护');
    expect(p.members.map(m => m.reason)).toEqual(['other 负责 iOS 端', '负责host 的接口']);
  });

  it('removes candidate IDs from no-match explanations and falls back if nothing remains', async () => {
    const none = { ...valid, projects: [], members: valid.members.map(m => ({ ...m, project: null })) };
    const p = await proposal({ ...none, reason: 'host (ID 1) 和 other（编号 2） 均不包含 V8（引擎）。' });
    expect(p).toMatchObject({ source: 'ai', reason: 'host 和 other 均不包含 V8（引擎）。' });
    expect((await proposal({ ...none, reason: '(id 2)' })).reason).toBe((await proposal(none)).reason);
  });

  it('resolves candidate paths and tools locally, repairs handles, and ignores injected fields', async () => {
    const p = await proposal({ ...valid, name: 'host', members: [member('lead'),
      { ...member('developer'), title: '产品设计', tool: 'pi', handle: 'Lead', serverId: 'pi', cwd: '/secret', model: 'other', id: 'internal' },
      { ...member('reviewer'), handle: 'gate', title: 'invalid\nrole' },
      { ...member('tester'), project: 2 }, member('unknown'), null] });
    expect(p.name).toBe(goal);
    expect(p.members).toHaveLength(3);
    expect(p.members[1]).toMatchObject({ role: 'developer', title: '产品设计', handle: 'Lead-2', serverId: 'claude', cwd: '/host' });
    expect(p.members[2]).toMatchObject({ handle: 'gate-2', title: 'Reviewer', serverId: 'codex' });
    expect(JSON.stringify(p.members)).not.toMatch(/internal|secret|"model"/);
  });

  it('restores repository coverage after keeping a lead with an edited directory', async () => {
    const host = server('codex');
    host.sessions = ['/w/gate', '/w/gate-mobile'].map((cwd, i) => ({ ...host.sessions[0], cwd, updatedAt: 2 - i }));
    const suggest = async () => JSON.stringify({ ...valid, projects: [...valid.projects, { id: 2, reason: 'iOS' }],
      members: [member('lead'), { ...member('mobile-developer'), project: 2 }] });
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
    for (const reply of [null, 'x'.repeat(32_001), { ...valid, projects: [{ id: 99, reason: 'bad' }] },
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
