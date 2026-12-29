import express from 'express';
import { expect, it, vi } from 'vitest';
import type { AgentService } from '../agents/service.js';
import { createDb } from '../db.js';
import type { Gateways } from '../gateways.js';
import { routes } from '../routes.js';
import { openSqlite } from '../sqlite.js';
import { TeamEngine } from '../teams/engine.js';
import { deliveryTag } from '../teams/protocol.js';
import { createTeamStore } from '../teams/store.js';
import { createTeamTransport } from '../teams/transport.js';
import { placeTeamMessage } from '../team-visibility.js';

const lead = { serverId: 'local', cwd: '/demo', handle: 'lead', duty: 'Lead', role: 'lead' as const };
const binding = (sessionId: string, adopted = false) =>
  ({ serverId: lead.serverId, cwd: lead.cwd, sessionId, told: adopted ? { adopted } : {} });

it('marks only owned sessions in cached local and gateway monitors without mutating native snapshots', async () => {
  const db = createDb(':memory:');
  const store = db.teams;
  const team = store.createTeam('Demo', 'Goal', [lead]);
  const [member] = store.members(team.id);
  const task = store.createTask(team.id, 'Example', 10);
  const temporary = store.addMember(team.id, { ...lead, handle: 'guest', role: 'developer', serverId: 'peer~local' }, task.id);
  const sessions = ['same', 'mine', 'next', 'plain'].map(id => ({
    id, name: 'Same name', cwd: '/elsewhere', state: 'idle', updatedAt: 1, preview: '', canInput: true,
  }));
  const monitor = vi.fn(() => ({ servers: [{ id: 'local', tool: 'codex', sessions }] }));
  const agents = { monitor, monitorVersion: () => 1, sync: () => {}, supportsNativeRename: () => true,
    detail: async () => ({ session: sessions[0], items: [], requests: [] }) };
  const gateways = { monitorVersion: () => 1, monitor: async (local: boolean) => ({
    servers: local ? [] : [{ id: 'peer~local', sessions }], gateways: [],
  }) };
  const app = express();
  app.use(routes(db, agents as unknown as AgentService, undefined, undefined, gateways as unknown as Gateways));
  const http = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => http.once('listening', resolve));
  const address = http.address();
  const url = 'http://127.0.0.1:' + (typeof address === 'object' && address?.port);
  const read = (tag = '', local = false) => fetch(url + '/monitor' + (local ? '?local=1' : ''),
    { headers: { 'If-None-Match': tag } });
  const check = async (ids: string[], tag = '', local = false) => {
    const response = await read(tag, local);
    expect(response.status).toBe(200);
    const { servers } = await response.json();
    for (const server of servers) {
      expect(server.sessions).toEqual(sessions.map(s => ids.includes(server.id + '/' + s.id) ? { ...s, teamId: team.id } : s));
    }
    expect(servers.length).toBe(local ? 1 : 2);
    return response.headers.get('etag')!;
  };
  try {
    const initial = await check([]);
    const localTag = await check([], '', true);
    const calls = monitor.mock.calls.length;
    expect((await read(initial)).status).toBe(304);
    expect(monitor).toHaveBeenCalledTimes(calls);
    store.saveSession(member.id, binding('same'));
    const first = await check(['local/same'], initial);
    const detail = await fetch(url + '/servers/local/sessions/same');
    expect((await detail.json()).session).toEqual(sessions[0]);
    await check(['local/same'], localTag, true);
    store.saveSession(temporary.id, { ...binding('same'), serverId: temporary.serverId });
    const both = ['local/same', 'peer~local/same'];
    const second = await check(both, first);
    store.updateMember(member.id, { cwd: '/new' });
    expect((await read(second)).status).toBe(304);
    store.saveSession(member.id, { ...binding('mine', true), cwd: '/new' });
    const adopted = await check([...both, 'local/mine'], second);
    store.saveSession(member.id, { ...binding('next'), cwd: '/new' });
    const replaced = await check([...both, 'local/next'], adopted);
    store.updateMember(temporary.id, { removed: true });
    store.saveSession(member.id, { ...binding('mine', true), cwd: '/new' });
    const rejoined = await check([...both, 'local/next', 'local/mine'], replaced);
    store.updateMember(member.id, { removed: true });
    const removed = await check([...both, 'local/next'], rejoined);
    expect(sessions.every(s => !('teamId' in s))).toBe(true);
    store.deleteTeam(team.id);
    expect(await check([], removed)).toBe(initial);
  } finally {
    await new Promise<void>(resolve => http.close(() => resolve()));
    db.close();
  }
});

it('backfills origin before delivery history and keeps it across renewals, restarts and legacy writes', () => {
  const db = openSqlite(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = ON');
    let store = createTeamStore(db);
    const team = store.createTeam('Demo', 'Goal', [lead]);
    const [member] = store.members(team.id);
    const task = store.createTask(team.id, 'Example', 10);
    for (const sessionId of ['historical', 'mine']) {
      const d = store.addDelivery({ teamId: team.id, taskId: task.id, memberId: member.id, purpose: 'lead', event: 'test' });
      store.updateDelivery(d.id, { serverId: lead.serverId, sessionId, status: 'done' });
    }
    store.saveSession(member.id, binding('mine', true));
    db.exec(`DROP TRIGGER team_session_origin_insert; DROP TRIGGER team_session_origin_replace;
      DROP TABLE team_session_origins; DELETE FROM team_migrations WHERE name = 'session-origins-v1'`);
    const owners = () => store.sessionOwners().get(lead.serverId);
    store = createTeamStore(db);
    expect(owners()).toEqual(new Map([['historical', team.id], ['mine', team.id]]));
    store.saveSession(member.id, binding('mine')); // Prompt cursor replaced.
    store.forgetSession(member.id);
    expect(owners()).toEqual(new Map([['historical', team.id]]));
    store.saveSession(member.id, binding('created'));
    store.forgetSession(member.id);
    store.saveSession(member.id, binding('created', true)); // Re-selecting a team thread.
    store.forgetSession(member.id);
    // Old builds can still use the original table and replace a binding.
    db.prepare(`INSERT INTO team_sessions (memberId, serverId, sessionId, cwd) VALUES (?, 'local', 'old', '/demo')`).run(member.id);
    db.exec(`UPDATE team_sessions SET sessionId = 'user', told = '{"adopted":true}'; DELETE FROM team_sessions`);
    store = createTeamStore(db);
    expect([...owners()!.keys()].sort()).toEqual(['created', 'historical', 'old']);
    expect(() => store.transaction(() => {
      store.saveSession(member.id, binding('rollback'));
      expect(owners()?.has('rollback')).toBe(true);
      throw new Error('rollback');
    })).toThrow('rollback');
    expect(owners()?.has('rollback')).toBe(false);
    store.deleteTeam(team.id);
    expect(store.sessionOwners().size).toBe(0);
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
  } finally { db.close(); }
});

it('shows a native question in team chat once per waiting interval, including asynchronous questions', async () => {
  const db = createDb(':memory:');
  try {
    const store = db.teams;
    const team = store.createTeam('Demo', 'Goal', [lead]);
    const [member] = store.members(team.id);
    const task = store.createTask(team.id, 'Example', 10);
    store.saveSession(member.id, binding('active'));
    const d = store.addDelivery({ teamId: team.id, taskId: task.id, memberId: member.id, purpose: 'lead', event: 'test' });
    store.updateDelivery(d.id, { serverId: lead.serverId, sessionId: 'active', status: 'running' });
    const session = { state: 'running', attentionReason: 'Waiting for your answer' };
    const agents = { detail: async () => ({ session, items: [], requests: [], turnId: 'running' }), monitor: () => ({ servers: [] }) };
    const gateways = { call: async () => undefined, monitor: async () => ({ servers: [] }) };
    const transport = createTeamTransport(agents as unknown as AgentService, gateways as unknown as Gateways);
    const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 0 });
    await engine.tick();
    await engine.tick();
    expect(engine.activity(team.id)[0].note).toContain('answer inside the session');
    session.attentionReason = '';
    await engine.tick();
    expect(engine.activity(team.id)[0].note).toBeUndefined();
    session.state = 'waiting';
    await engine.tick();
    const messages = store.messages(team.id, 20).filter(m => m.text.includes('Open the session to reply'));
    expect(messages).toHaveLength(2);
    for (const m of messages) {
      expect(m).toMatchObject({ to: 'user', serverId: 'local', sessionId: 'active', taskId: task.id });
      expect(placeTeamMessage(m)).toBe('alert');
    }
    expect(store.openQuestions(team.id)).toHaveLength(0);
  } finally { db.close(); }
});

it.each(['directory change', 'connection change', 'held report'])('keeps native questions on the running delivery after a %s', async mode => {
  const db = createDb(':memory:');
  try {
    const store = db.teams;
    const team = store.createTeam('Demo', 'Goal', [lead, { ...lead, handle: 'dev', role: 'developer' }]);
    const [member, dev] = store.members(team.id);
    const task = store.createTask(team.id, 'Example', 10);
    store.saveSession(member.id, binding('original'));
    const d = store.addDelivery({ teamId: team.id, taskId: task.id, memberId: member.id, purpose: 'report', event: 'test' });
    store.updateTask(task.id, { phase: 'reporting' });
    store.updateDelivery(d.id, { serverId: lead.serverId, sessionId: 'original', status: 'running' });
    const session = { state: 'running' };
    const detail = vi.fn(async () => ({ session, requests: [], items: [
      { id: 'prompt', kind: 'user', text: deliveryTag(d.id) },
      { id: 'reply', kind: 'assistant', text: '```gate-team\n{"actions":[{"type":"report","text":"Ready."}]}\n```' },
    ] }));
    const agents = { detail, monitor: () => ({ servers: [] }) };
    const gateways = { call: async () => undefined, monitor: async () => ({ servers: [] }) };
    const transport = createTeamTransport(agents as unknown as AgentService, gateways as unknown as Gateways);
    const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 0, settleTime: 0 });
    await engine.tick();
    if (mode === 'directory change') store.updateMember(member.id, { cwd: '/other' });
    if (mode === 'connection change') store.updateMember(member.id, { serverId: 'other' });
    if (mode === 'held report') {
      store.updateMember(dev.id, { paused: true });
      engine.say(team, 'Follow up', { taskId: task.id, memberIds: [dev.id] });
    }
    session.state = 'waiting';
    for (let i = 0; i < 5; i++) await engine.tick();
    expect(detail).toHaveBeenLastCalledWith('local', 'original', undefined);
    const notices = () => store.taskMessages(task.id).filter(m => m.text.includes('Open the session to reply'));
    expect(notices()).toMatchObject([{ serverId: 'local', sessionId: 'original', to: 'user', taskId: task.id }]);
    const note = () => engine.activity(team.id).find(a => a.memberId === member.id)?.note;
    expect(note()).toContain('answer inside the session');
    session.state = 'idle';
    await engine.tick();
    if (mode === 'held report') {
      expect(note() ?? '').not.toContain('answer inside the session');
      expect(store.delivery(d.id)?.status).toBe('running');
      expect(store.taskMessages(task.id).some(m => m.kind === 'report')).toBe(false);
      const followup = store.deliveries('queued').find(turn => turn.memberId === dev.id)!;
      store.updateDelivery(followup.id, { status: 'done' });
      await engine.tick();
    }
    expect(store.delivery(d.id)?.status).toBe('done');
    expect(store.taskMessages(task.id).filter(m => m.kind === 'report')).toHaveLength(1);
    if (mode !== 'held report') {
      // A late read cannot keep the old session eligible once this delivery has ended.
      expect(store.observeSessionQuestion(member.id, 'local', 'original', true, d)).toBeUndefined();
    }
    expect(notices()).toHaveLength(1);
  } finally { db.close(); }
});

it.each(['no turn', 'paused member', 'paused team'])('alerts from the monitor with %s, once per wait even after restart', async mode => {
  const db = createDb(':memory:');
  try {
    const store = db.teams;
    const team = store.createTeam('Demo', 'Goal', [lead, { ...lead, handle: 'dev', role: 'developer' }]);
    const member = store.members(team.id).find(m => m.handle === 'dev')!;
    store.saveSession(member.id, binding('old'));
    store.saveSession(member.id, binding('active', true));
    if (mode !== 'no turn') {
      const task = store.createTask(team.id, 'Example', 10);
      store.addDelivery({ teamId: team.id, taskId: task.id, memberId: member.id, purpose: 'chat', event: 'test' });
      if (mode === 'paused team') store.updateTeam(team.id, { paused: true });
      else store.updateMember(member.id, { paused: true });
    }
    const active = { id: 'active', state: 'waiting', attentionReason: '' };
    const local = { id: 'local', state: 'connected', sessions: [active, { id: 'old', state: 'waiting' }] };
    const agents = { detail: vi.fn(), monitor: () => ({ servers: [{ ...local, id: 'other' }] }) };
    const gateways = { call: vi.fn(), monitor: async () => ({ servers: [local] }) };
    const transport = createTeamTransport(agents as unknown as AgentService, gateways as unknown as Gateways);
    const create = () => new TeamEngine(store, transport, () => {}, { pollInterval: 0 });
    let engine = create();
    const read = () => store.messages(team.id, 20);
    await engine.tick();
    await engine.tick();
    expect(read()).toMatchObject([{ from: 'gate', kind: 'system', to: 'user', serverId: 'local', sessionId: 'active' }]);
    expect(placeTeamMessage(read()[0])).toBe('alert');
    expect(store.openQuestions(team.id)).toHaveLength(0);
    engine = create();
    local.state = 'error';
    active.state = 'idle';
    await engine.tick();
    local.state = 'connected';
    active.state = 'unknown';
    await engine.tick();
    active.state = 'waiting';
    await engine.tick();
    expect(read()).toHaveLength(1);
    active.state = 'running';
    await engine.tick();
    active.attentionReason = 'Waiting for your answer';
    await engine.tick();
    await engine.tick();
    expect(read()).toHaveLength(2);
    if (mode === 'no turn') {
      active.attentionReason = '';
      await engine.tick();
      store.updateMember(member.id, { removed: true });
      active.state = 'waiting';
      await engine.tick();
      expect(read()).toHaveLength(2);
    }
    expect(agents.detail).not.toHaveBeenCalled();
    expect(gateways.call).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it('shares a rate-limited monitor across idle members and rechecks bindings after the read', async () => {
  const db = createDb(':memory:');
  try {
    const store = db.teams;
    const team = store.createTeam('Demo', 'Goal', [lead, { ...lead, handle: 'dev', role: 'developer' }]);
    const [first, second] = store.members(team.id);
    store.saveSession(first.id, binding('a'));
    store.saveSession(second.id, binding('b'));
    const monitor = vi.fn(async () => {
      store.saveSession(first.id, binding('replacement'));
      return { servers: [{ id: 'local', state: 'connected', sessions: ['a', 'b', 'replacement'].map(id => ({ id, state: 'waiting' })) }] };
    });
    const transport = createTeamTransport({ monitor: () => ({ servers: [] }) } as unknown as AgentService, { monitor } as unknown as Gateways);
    const engine = new TeamEngine(store, transport, () => {});
    await engine.tick(1000);
    await engine.tick(2000);
    expect(monitor).toHaveBeenCalledOnce();
    expect(store.messages(team.id, 20).map(m => m.sessionId)).toEqual(['b']);
    await engine.tick(4000);
    expect(monitor).toHaveBeenCalledTimes(2);
    expect(store.messages(team.id, 20).map(m => m.sessionId)).toEqual(['b', 'replacement']);
  } finally { db.close(); }
});

it.each([false, true])('flags a pre-existing question once while a queued turn waits (initially paused: %s)', async paused => {
  const db = createDb(':memory:');
  try {
    const store = db.teams;
    const team = store.createTeam('Demo', 'Goal', [lead]);
    const [member] = store.members(team.id);
    const task = store.createTask(team.id, 'Example', 10);
    store.saveSession(member.id, binding('mine', true));
    const d = store.addDelivery({ teamId: team.id, taskId: task.id, memberId: member.id, purpose: 'lead', event: 'test' });
    const agents = {
      detail: async () => ({ session: { state: 'waiting' }, items: [], requests: [{ id: 'decision' }] }),
      monitor: () => ({ servers: [{ id: 'local', state: 'connected', host: 'example.invalid', sessions: [{ id: 'mine', state: 'waiting' }] }] }),
    };
    const gateways = { call: async () => undefined, monitor: async () => ({ servers: [] }) };
    const transport = createTeamTransport(agents as unknown as AgentService, gateways as unknown as Gateways);
    const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 0 });
    if (paused) {
      store.updateMember(member.id, { paused: true });
      await engine.tick();
      expect(store.messages(team.id, 20)).toHaveLength(1);
      store.updateMember(member.id, { paused: false });
    }
    await engine.tick();
    await engine.tick();
    expect(store.delivery(d.id)?.status).toBe('queued');
    expect(engine.activity(team.id)[0].note).toContain('answer inside the session');
    expect(store.messages(team.id, 20)).toMatchObject([{ to: 'user', serverId: 'local', sessionId: 'mine' }]);
  } finally { db.close(); }
});
