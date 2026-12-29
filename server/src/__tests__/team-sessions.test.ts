import { EventEmitter } from 'node:events';
import express from 'express';
import { expect, it, vi } from 'vitest';
import { AcpBackend } from '../agents/acp/backend.js';
import type { AcpRpc } from '../agents/acp/rpc.js';
import { CodexService } from '../agents/codex/backend.js';
import type { CodexRpc } from '../agents/codex/connection.js';
import type { AgentService } from '../agents/service.js';
import { ApnsPushService } from '../apns.js';
import { createDb } from '../db.js';
import type { Gateways } from '../gateways.js';
import { routes } from '../routes.js';
import { teamRoutes } from '../routes/teams.js';
import { openSqlite } from '../sqlite.js';
import { TeamEngine } from '../teams/engine.js';
import { deliveryTag } from '../teams/protocol.js';
import { createTeamStore } from '../teams/store.js';
import { createTeamTransport, type TeamTransport } from '../teams/transport.js';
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

it('counts native session waits in GET /teams, GET /teams/:id, and deltas alongside group questions and multiple members', async () => {
  const db = createDb(':memory:');
  const store = db.teams;
  const team = store.createTeam('Demo', 'Goal', [
    lead,
    { ...lead, handle: 'dev1', role: 'developer' },
    { ...lead, handle: 'dev2', role: 'developer' },
  ]);
  const [, dev1, dev2] = store.members(team.id);
  store.saveSession(dev1.id, binding('s1'));
  store.saveSession(dev2.id, binding('s2'));
  const s1 = { id: 's1', state: 'idle', attentionReason: '' };
  const s2 = { id: 's2', state: 'idle', attentionReason: '' };
  const server = { id: 'local', state: 'connected', sessions: [s1, s2] };
  const agents = { detail: vi.fn(), monitor: () => ({ servers: [server] }) };
  const gateways = { call: vi.fn(async () => undefined), monitor: async () => ({ servers: [] }) };
  const transport = createTeamTransport(
    agents as unknown as AgentService,
    gateways as unknown as Gateways,
    (serverId, sessionId) => db.cachedVisibility(serverId).archivedIds.has(sessionId),
  );
  const published: string[] = [];
  const engine = new TeamEngine(store, transport, (id) => published.push(id), { pollInterval: 0 });
  const app = express().use(express.json()).use('/api', teamRoutes(db, engine, transport, (id) => published.push(id)));
  const http = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => http.once('listening', resolve));
  const address = http.address();
  const base = 'http://127.0.0.1:' + (typeof address === 'object' && address?.port);
  const list = async () => (await (await fetch(`${base}/api/teams`)).json()).teams[0];
  const detail = async (version?: string) => (await fetch(`${base}/api/teams/${team.id}`,
    version ? { headers: { 'X-Gate-Team-Version': version } } : undefined)).json();
  try {
    expect(await list()).toMatchObject({ needsUser: 0 });
    expect((await list()).waitingSessions).toBeUndefined();
    const initial = await detail('init');
    expect(initial.waitingSessions).toBeUndefined();
    expect(initial.questions).toEqual([]);

    // One member starts waiting in its own session -> publishes, increments needsUser, enters delta; questions/latest unchanged.
    s1.state = 'waiting';
    await engine.tick();
    expect(published).toEqual([team.id]);
    const summary1 = await list();
    expect(summary1.needsUser).toBe(1);
    expect(summary1.latest).toBeUndefined();
    expect(summary1.waitingSessions).toEqual([{ memberId: dev1.id, handle: 'dev1', serverId: 'local', sessionId: 's1' }]);
    const d1 = await detail(initial.version);
    expect(d1).toMatchObject({
      delta: true,
      waitingSessions: [{ memberId: dev1.id, handle: 'dev1', serverId: 'local', sessionId: 's1' }],
    });
    expect((await detail(d1.version)).waitingSessions).toBeUndefined();

    // Add an open group question + a second waiting member -> needsUser = 3, questions/latest stay scoped to group messages.
    const task = store.createTask(team.id, 'Ship', 10);
    const question = store.addMessage({
      teamId: team.id, taskId: task.id, from: store.members(team.id)[0].id, to: 'user',
      kind: 'question', text: 'Ship today?', payload: { open: true, options: ['Yes', 'No'] },
    });
    s2.state = 'running';
    s2.attentionReason = 'Approve command';
    await engine.tick();
    expect(published).toHaveLength(2);
    const summary2 = await list();
    expect(summary2.needsUser).toBe(3);
    expect(summary2.latest).toMatchObject({ id: question.id, kind: 'question', text: 'Ship today?' });
    expect(summary2.waitingSessions).toEqual([
      { memberId: dev1.id, handle: 'dev1', serverId: 'local', sessionId: 's1' },
      { memberId: dev2.id, handle: 'dev2', serverId: 'local', sessionId: 's2' },
    ]);
    const full = await detail();
    expect(full.questions).toHaveLength(1);
    expect(full.waitingSessions).toEqual(summary2.waitingSessions);

    // First member answers -> publishes on wait end, delta carries remaining waiting member.
    s1.state = 'idle';
    await engine.tick();
    expect(published).toHaveLength(3);
    expect((await list()).needsUser).toBe(2);
    const d2 = await detail(d1.version);
    expect(d2).toMatchObject({
      delta: true,
      waitingSessions: [{ memberId: dev2.id, handle: 'dev2', serverId: 'local', sessionId: 's2' }],
    });

    // Second member answers -> publishes on wait end, delta sends empty array [], full endpoints omit waitingSessions.
    s2.attentionReason = '';
    await engine.tick();
    expect(published).toHaveLength(4);
    const summary3 = await list();
    expect(summary3.needsUser).toBe(1);
    expect(summary3.waitingSessions).toBeUndefined();
    const d3 = await detail(d2.version);
    expect(d3).toMatchObject({ delta: true, waitingSessions: [] });
    expect((await detail()).waitingSessions).toBeUndefined();
    expect(store.messages(team.id, 50).filter(m => m.text.includes('Open the session to reply'))).toHaveLength(2);
  } finally {
    await new Promise<void>(resolve => http.close(() => resolve()));
    db.close();
  }
});

it('clears native session waits on interrupt/stop, renew, adopt, member edits, removal, delete/archive, and restart while preserving across disconnects', async () => {
  const db = createDb(':memory:');
  const srv = db.createServer({ name: 'Local', host: '127.0.0.1', port: 22, username: 'me', authType: 'local', tool: 'codex' });
  const localId = srv.id;
  const localLead = { ...lead, serverId: localId };
  const localBinding = (sessionId: string) => ({ serverId: localId, cwd: lead.cwd, sessionId, told: {} });
  const store = db.teams;
  const team = store.createTeam('Demo', 'Goal', [
    localLead,
    { ...localLead, handle: 'dev', role: 'developer' },
    { ...localLead, handle: 'helper', role: 'developer' },
  ]);
  const [, dev, helper] = store.members(team.id);
  const sessions: { id: string; state: string; attentionReason?: string; cwd?: string }[] = [
    { id: 'sess-1', state: 'waiting', cwd: lead.cwd },
    { id: 'sess-2', state: 'idle', cwd: lead.cwd },
  ];
  let serverState: 'connected' | 'error' | 'connecting' = 'connected';
  let throwServers = false;
  const detailState = { busy: true, asking: true, turnId: 'turn-1', items: [] as unknown[], cwd: lead.cwd };
  const interrupt = vi.fn(async () => {
    detailState.busy = false;
    detailState.asking = false;
    detailState.turnId = '';
    const found = sessions.find(s => s.id === 'sess-1');
    if (found) found.state = 'idle';
  });
  const agents = {
    detail: vi.fn(async (_serverId: string, sessionId: string) => ({
      session: { id: sessionId, state: detailState.asking ? 'waiting' : 'idle', cwd: lead.cwd },
      requests: detailState.asking ? [{ id: 'req-1' }] : [],
      turnId: detailState.turnId || null,
      items: detailState.items,
    })),
    interrupt,
    monitor: () => {
      if (throwServers) throw new Error('offline');
      return { servers: [{ id: localId, state: serverState, sessions }] };
    },
  };
  const gateways = { call: vi.fn(async () => undefined), monitor: async () => ({ servers: [] }) };
  const transport = createTeamTransport(
    agents as unknown as AgentService,
    gateways as unknown as Gateways,
    (serverId, sessionId) => db.cachedVisibility(serverId).archivedIds.has(sessionId),
  );
  const published: string[] = [];
  let engine = new TeamEngine(store, transport, (id) => published.push(id), { pollInterval: 0 });
  const app = express().use(express.json()).use('/api', teamRoutes(db, engine, transport, (id) => published.push(id)));
  const http = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => http.once('listening', resolve));
  const address = http.address();
  const base = 'http://127.0.0.1:' + (typeof address === 'object' && address?.port);
  const waitCount = () => store.teamWaitingSessions(team.id).length;
  const notices = () => store.messages(team.id, 100).filter(m => m.text.includes('Open the session to reply')).length;

  try {
    // 1. Disconnect + restart preserves wait; reconnect while still waiting keeps 1 notice; reconnect after answer clears + publishes.
    store.saveSession(dev.id, localBinding('sess-1'));
    await engine.tick();
    expect(waitCount()).toBe(1);
    expect(notices()).toBe(1);

    serverState = 'error';
    await engine.tick();
    expect(waitCount()).toBe(1);
    serverState = 'connecting';
    await engine.tick();
    expect(waitCount()).toBe(1);
    throwServers = true;
    await engine.tick();
    expect(waitCount()).toBe(1);

    // Service restart while offline still preserves the wait and does not duplicate notice on reconnect.
    engine = new TeamEngine(store, transport, (id) => published.push(id), { pollInterval: 0 });
    await engine.tick();
    expect(waitCount()).toBe(1);
    throwServers = false;
    serverState = 'connected';
    await engine.tick();
    expect(waitCount()).toBe(1);
    expect(notices()).toBe(1);

    // Answer while disconnected, then reconnect -> clears wait and publishes.
    serverState = 'error';
    sessions[0].state = 'idle';
    await engine.tick();
    expect(waitCount()).toBe(1);
    const beforeReconnect = published.length;
    serverState = 'connected';
    await engine.tick();
    expect(waitCount()).toBe(0);
    expect(published.length).toBe(beforeReconnect + 1);

    // 2. Stop/interrupt a running turn that is waiting -> clears wait and publishes on next tick immediately.
    sessions[0].state = 'waiting';
    detailState.busy = true;
    detailState.asking = true;
    detailState.turnId = 'turn-1';
    const task = store.createTask(team.id, 'Run', 10);
    const d = store.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev.id, purpose: 'work', event: 'test' });
    store.updateDelivery(d.id, { status: 'running', serverId: localId, sessionId: 'sess-1' });
    await engine.tick();
    expect(waitCount()).toBe(1);
    await engine.cancel(task.id);
    expect(interrupt).toHaveBeenCalledOnce();
    const beforeAfterCancelTick = published.length;
    await engine.tick();
    expect(waitCount()).toBe(0);
    expect(published.length).toBe(beforeAfterCancelTick + 1);

    // 3. Running delivery after service restart where user answered during downtime -> first poll clears + publishes.
    sessions[0].state = 'waiting';
    detailState.asking = true;
    detailState.busy = true;
    const task2 = store.createTask(team.id, 'Restart running', 10);
    const d2 = store.addDelivery({ teamId: team.id, taskId: task2.id, memberId: dev.id, purpose: 'work', event: 'test' });
    store.updateDelivery(d2.id, { status: 'running', serverId: localId, sessionId: 'sess-1' });
    await engine.tick();
    expect(waitCount()).toBe(1);
    detailState.asking = false;
    detailState.busy = true;
    sessions[0].state = 'running';
    engine = new TeamEngine(store, transport, (id) => published.push(id), { pollInterval: 0 });
    const beforeRestartPoll = published.length;
    await engine.tick();
    expect(waitCount()).toBe(0);
    expect(published.slice(beforeRestartPoll)).toContain(team.id);
    store.updateDelivery(d2.id, { status: 'done' });
    sessions[0].state = 'idle';

    // 4. Renew (new-session) clears wait and triggers changed.
    sessions[0].state = 'waiting';
    await engine.tick();
    expect(waitCount()).toBe(1);
    const beforeRenew = published.length;
    expect((await fetch(`${base}/api/teams/${team.id}/members/${dev.id}/new-session`, { method: 'POST' })).status).toBe(204);
    expect(waitCount()).toBe(0);
    expect(published.length).toBe(beforeRenew + 1);

    // 5. Adopt another session clears previous wait and triggers changed.
    store.saveSession(dev.id, localBinding('sess-1'));
    await engine.tick();
    expect(waitCount()).toBe(1);
    const beforeAdopt = published.length;
    expect((await fetch(`${base}/api/teams/${team.id}/members/${dev.id}/session`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sessionId: 'sess-2' }),
    })).status).toBe(204);
    expect(waitCount()).toBe(0);
    expect(published.length).toBe(beforeAdopt + 1);

    // 6. Changing member's directory or tool connection via PUT /api/teams/:id while idle clears wait and publishes.
    const [leadMember] = store.members(team.id);
    const saveMembers = (list: { id?: string; handle: string; role: string; serverId: string; cwd: string; duty: string }[]) =>
      fetch(`${base}/api/teams/${team.id}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ members: list }),
      });
    store.saveSession(dev.id, localBinding('sess-1'));
    await engine.tick();
    expect(waitCount()).toBe(1);
    const beforeCwdEdit = published.length;
    expect((await saveMembers([
      { id: leadMember.id, handle: leadMember.handle, role: leadMember.role, serverId: leadMember.serverId, cwd: leadMember.cwd, duty: leadMember.duty },
      { id: dev.id, handle: dev.handle, role: dev.role, serverId: dev.serverId, cwd: '/other', duty: dev.duty },
      { id: helper.id, handle: helper.handle, role: helper.role, serverId: helper.serverId, cwd: helper.cwd, duty: helper.duty },
    ])).status).toBe(200);
    expect(waitCount()).toBe(0);
    expect(published.length).toBe(beforeCwdEdit + 1);
    store.updateMember(dev.id, { cwd: lead.cwd });
    await engine.tick();
    expect(waitCount()).toBe(1);
    const beforeServerEdit = published.length;
    expect((await saveMembers([
      { id: leadMember.id, handle: leadMember.handle, role: leadMember.role, serverId: leadMember.serverId, cwd: leadMember.cwd, duty: leadMember.duty },
      { id: dev.id, handle: dev.handle, role: dev.role, serverId: 'other-server', cwd: dev.cwd, duty: dev.duty },
      { id: helper.id, handle: helper.handle, role: helper.role, serverId: helper.serverId, cwd: helper.cwd, duty: helper.duty },
    ])).status).toBe(200);
    expect(waitCount()).toBe(0);
    expect(published.length).toBe(beforeServerEdit + 1);
    store.updateMember(dev.id, { serverId: localId });

    // 7. Changing directory during a running delivery preserves wait until delivery ends, then clears.
    const task3 = store.createTask(team.id, 'Dir edit running', 10);
    const d3 = store.addDelivery({ teamId: team.id, taskId: task3.id, memberId: dev.id, purpose: 'work', event: 'test' });
    store.updateDelivery(d3.id, { status: 'running', serverId: localId, sessionId: 'sess-1' });
    detailState.asking = true;
    await engine.tick();
    expect(waitCount()).toBe(1);
    store.updateMember(dev.id, { cwd: '/moved' });
    expect(waitCount()).toBe(1);
    store.updateDelivery(d3.id, { status: 'dropped' });
    expect(waitCount()).toBe(0);
    store.updateMember(dev.id, { cwd: lead.cwd });

    // 8. Removing a member via PUT /api/teams/:id clears wait immediately and publishes.
    store.saveSession(helper.id, localBinding('sess-1'));
    store.forgetSession(dev.id);
    await engine.tick();
    expect(waitCount()).toBe(1);
    const beforeRemove = published.length;
    expect((await saveMembers([
      { id: leadMember.id, handle: leadMember.handle, role: leadMember.role, serverId: leadMember.serverId, cwd: leadMember.cwd, duty: leadMember.duty },
      { id: dev.id, handle: dev.handle, role: dev.role, serverId: dev.serverId, cwd: dev.cwd, duty: dev.duty },
    ])).status).toBe(200);
    expect(waitCount()).toBe(0);
    expect(published.length).toBe(beforeRemove + 1);

    // 9. Deleted session (vanished from connected server) clears wait and publishes.
    store.saveSession(dev.id, localBinding('sess-1'));
    await engine.tick();
    expect(waitCount()).toBe(1);
    const beforeDelete = published.length;
    sessions.splice(0, 1);
    await engine.tick();
    expect(waitCount()).toBe(0);
    expect(published.length).toBe(beforeDelete + 1);

    // 10. Archived session (local archive) clears wait and publishes, and does not re-alert while archived.
    sessions.unshift({ id: 'sess-1', state: 'waiting', cwd: lead.cwd });
    await engine.tick();
    expect(waitCount()).toBe(1);
    const noticeCountBeforeArchive = notices();
    const beforeArchive = published.length;
    db.archiveSession(localId, { id: 'sess-1', name: 'Demo', cwd: lead.cwd });
    await engine.tick();
    expect(waitCount()).toBe(0);
    expect(published.length).toBe(beforeArchive + 1);
    await engine.tick();
    expect(waitCount()).toBe(0);
    expect(notices()).toBe(noticeCountBeforeArchive);

    // 11. Deleting the team cascades and removes active waits.
    db.restoreSession(localId, 'sess-1');
    await engine.tick();
    expect(waitCount()).toBe(1);
    expect((await fetch(`${base}/api/teams/${team.id}`, { method: 'DELETE' })).status).toBe(204);
    expect(store.waitingSessions().size).toBe(0);
  } finally {
    await new Promise<void>(resolve => http.close(() => resolve()));
    db.close();
  }
});

it('migrates legacy team_session_waits rows without createdAt cleanly', () => {
  const raw = openSqlite(':memory:');
  try {
    raw.exec('PRAGMA foreign_keys = ON');
    const initial = createTeamStore(raw);
    const team = initial.createTeam('Legacy', 'Goal', [lead]);
    const [member] = initial.members(team.id);
    initial.saveSession(member.id, binding('s1'));
    // Recreate table without createdAt to simulate an existing database before this change.
    raw.exec(`DROP TABLE team_session_waits;
      CREATE TABLE team_session_waits (
        memberId TEXT PRIMARY KEY REFERENCES team_sessions(memberId) ON DELETE CASCADE,
        serverId TEXT NOT NULL, sessionId TEXT NOT NULL
      );
      INSERT INTO team_session_waits (memberId, serverId, sessionId) VALUES ('${member.id}', 'local', 's1');`);
    const upgraded = createTeamStore(raw);
    expect(upgraded.teamWaitingSessions(team.id)).toEqual([
      { memberId: member.id, handle: 'lead', serverId: 'local', sessionId: 's1' },
    ]);
    expect(upgraded.liveTeams()).toMatchObject([{ id: team.id, members: 0, waiting: 1 }]);
  } finally { raw.close(); }
});

it('preserves waits while Codex or ACP is connected at RPC level before its first session list arrives', async () => {
  const db = createDb(':memory:');
  const codexSrv = db.createServer({ name: 'Codex', host: '127.0.0.1', port: 22, username: 'me', authType: 'local', tool: 'codex' });
  const acpSrv = db.createServer({ name: 'ACP', host: '127.0.0.1', port: 22, username: 'me', authType: 'local', tool: 'agy' });
  let releaseCodex!: () => void;
  const codexListGate = new Promise<void>(resolve => { releaseCodex = resolve; });
  const codexRpc = Object.assign(new EventEmitter(), {
    close: vi.fn(),
    projectPaths: vi.fn(async (dirs: string[]) => dirs),
    request: vi.fn(async (method: string) => {
      if (method === 'thread/list') {
        await codexListGate;
        return {
          data: [{
            id: 'codex-t1', cwd: lead.cwd, name: 'Wait', preview: '', updatedAt: 10,
            status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
          }],
          nextCursor: null,
        };
      }
      return {};
    }),
  });
  const codex = new CodexService(async () => codexRpc as unknown as CodexRpc);
  codex.sync([codexSrv]);

  let releaseAcp!: () => void;
  const acpListGate = new Promise<void>(resolve => { releaseAcp = resolve; });
  const acpRpc = Object.assign(new EventEmitter(), {
    close: vi.fn(),
    capabilities: { promptCapabilities: {} },
    projectPaths: vi.fn(async (dirs: string[]) => dirs),
    request: vi.fn(async (method: string) => {
      if (method === 'session/list') {
        await acpListGate;
        return { sessions: [{ sessionId: 'acp-s1', cwd: lead.cwd, title: 'Wait', updatedAt: 10 }], nextCursor: null };
      }
      return {};
    }),
  });
  const acp = new AcpBackend({ id: 'agy', name: 'Antigravity', executable: 'agy' }, async () => acpRpc as unknown as AcpRpc);
  acp.sync([acpSrv]);

  const store = db.teams;
  const team = store.createTeam('Demo', 'Goal', [
    { ...lead, serverId: codexSrv.id, handle: 'lead' },
    { ...lead, serverId: acpSrv.id, handle: 'dev', role: 'developer' },
  ]);
  const [codexMember, acpMember] = store.members(team.id);
  store.saveSession(codexMember.id, { serverId: codexSrv.id, cwd: lead.cwd, sessionId: 'codex-t1', told: {} });
  store.saveSession(acpMember.id, { serverId: acpSrv.id, cwd: lead.cwd, sessionId: 'acp-s1', told: {} });
  // Simulate pre-existing waits before restart/reconnect (1 alert each).
  expect(store.observeSessionQuestion(codexMember.id, codexSrv.id, 'codex-t1', true)).toBe(team.id);
  expect(store.observeSessionQuestion(acpMember.id, acpSrv.id, 'acp-s1', true)).toBe(team.id);

  const agents = {
    monitor: () => ({ servers: [...codex.monitor().servers, ...acp.monitor().servers] }),
    detail: vi.fn(),
  };
  const gateways = { call: vi.fn(async () => undefined), monitor: async () => ({ servers: [] }) };
  const transport = createTeamTransport(agents as unknown as AgentService, gateways as unknown as Gateways);
  const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 0 });
  const notices = () => store.messages(team.id, 50).filter(m => m.text.includes('Open the session to reply'));

  try {
    // Trigger initial refresh: RPC connects immediately, while thread/list & session/list remain pending.
    const codexRefresh = codex.refresh(codexSrv.id);
    const acpRefresh = acp.refresh(acpSrv.id);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(codex.monitor().servers[0].state).toBe('connecting');
    expect(acp.monitor().servers[0].state).toBe('connecting');

    await engine.tick();
    expect(store.teamWaitingSessions(team.id)).toHaveLength(2);
    expect(notices()).toHaveLength(2);

    // Once lists arrive, Codex stays waiting (still 1 alert, no duplicate); ACP session is saved (idle), so its wait clears cleanly.
    releaseCodex();
    releaseAcp();
    await Promise.all([codexRefresh, acpRefresh]);
    expect(codex.monitor().servers[0].state).toBe('connected');
    expect(acp.monitor().servers[0].state).toBe('connected');

    await engine.tick();
    expect(store.teamWaitingSessions(team.id)).toEqual([
      { memberId: codexMember.id, handle: 'lead', serverId: codexSrv.id, sessionId: 'codex-t1' },
    ]);
    expect(notices()).toHaveLength(2);
  } finally {
    codex.close();
    acp.close();
    db.close();
  }
});

it('does not flap or repeat alerts with a queued turn when session is locally archived, directory-hidden (hasFilters), or truncated (hasMore)', async () => {
  const db = createDb(':memory:');
  const localSrv = db.createServer({ name: 'Local', host: '127.0.0.1', port: 22, username: 'me', authType: 'local', tool: 'codex' });
  const store = db.teams;
  const team = store.createTeam('Demo', 'Goal', [
    { ...lead, serverId: localSrv.id, handle: 'lead' },
    { ...lead, serverId: 'acct-codex', handle: 'dev', role: 'developer' },
  ]);
  const [localMember, remoteMember] = store.members(team.id);
  store.saveSession(localMember.id, { serverId: localSrv.id, cwd: lead.cwd, sessionId: 'loc-1', told: {} });
  store.saveSession(remoteMember.id, { serverId: 'acct-codex', cwd: lead.cwd, sessionId: 'rem-1', told: {} });

  // Archive local session before queued work starts; remote session is hidden by directory rule (not archived).
  db.archiveSession(localSrv.id, { id: 'loc-1', name: 'Local wait', cwd: lead.cwd });
  let remoteArchived = false;
  let remoteAsking = true;
  let remoteDeleted = false;
  let remoteHasFilters = true;
  let remoteHasMore = false;

  const task = store.createTask(team.id, 'Queued', 10);
  store.addDelivery({ teamId: team.id, taskId: task.id, memberId: localMember.id, purpose: 'lead', event: 'test' });
  store.addDelivery({ teamId: team.id, taskId: task.id, memberId: remoteMember.id, purpose: 'work', event: 'test' });

  const agents = {
    monitor: () => ({
      servers: [{
        id: localSrv.id, name: 'Local', host: '127.0.0.1', port: 22, username: 'me',
        state: 'connected', hasMore: false, sessions: [{ id: 'loc-1', state: 'waiting', cwd: lead.cwd }],
      }],
    }),
    detail: vi.fn(async () => ({
      session: { id: 'loc-1', state: 'waiting', cwd: lead.cwd },
      requests: [{ id: 'req-loc' }],
      turnId: 'turn-loc',
      items: [],
    })),
  };
  const gateways = {
    monitor: async () => ({
      servers: [{
        id: 'acct-codex', name: 'Remote', host: 'remote.invalid', port: 22, username: 'me',
        state: 'connected', hasFilters: remoteHasFilters, hasMore: remoteHasMore, sessions: [],
      }],
    }),
    call: vi.fn(async (id: string, path: string) => {
      if (id !== 'acct-codex') return undefined;
      if (path === '/visibility') {
        return {
          value: {
            excludedDirectories: [lead.cwd],
            archivedSessions: remoteArchived ? [{ id: 'rem-1', name: 'Remote wait', cwd: lead.cwd, archivedAt: 1 }] : [],
          },
        };
      }
      if (path.startsWith('/sessions/rem-1')) {
        if (remoteDeleted) throw new Error('Session not found');
        return {
          value: {
            session: { id: 'rem-1', state: remoteAsking ? 'waiting' : 'idle', cwd: lead.cwd },
            requests: remoteAsking ? [{ id: 'req-rem' }] : [],
            turnId: remoteAsking ? 'turn-rem' : null,
            items: [],
          },
        };
      }
      return undefined;
    }),
  };
  const transport = createTeamTransport(
    agents as unknown as AgentService,
    gateways as unknown as Gateways,
    (serverId, sessionId) => db.cachedVisibility(serverId).archivedIds.has(sessionId),
  );
  const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 20 });
  const noticesFor = (sessionId: string) =>
    store.messages(team.id, 100).filter(m => m.text.includes('Open the session to reply') && m.sessionId === sessionId);

  try {
    const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
    // Run 40 ticks at 10ms intervals with non-zero pollInterval (20ms), matching the exact flapping repro.
    for (let i = 0; i < 40; i++) {
      await engine.tick();
      // Local archived session never counts and never alerts; directory-hidden remote session stays stably at 1.
      expect(store.teamWaitingSessions(team.id)).toEqual([
        { memberId: remoteMember.id, handle: 'dev', serverId: 'acct-codex', sessionId: 'rem-1' },
      ]);
      expect(noticesFor('loc-1')).toHaveLength(0);
      expect(noticesFor('rem-1')).toHaveLength(1);
      await sleep(10);
    }

    // Truncated unfiltered list (hasFilters: false, hasMore: true) also verifies via direct read and keeps wait.
    remoteHasFilters = false;
    remoteHasMore = true;
    for (let i = 0; i < 10; i++) {
      await engine.tick();
      expect(store.teamWaitingSessions(team.id)).toHaveLength(1);
      expect(noticesFor('rem-1')).toHaveLength(1);
      await sleep(10);
    }

    // Archiving the remote session clears the wait across both checkSessionQuestions and queued waitForSession, with no flapping.
    remoteHasFilters = true;
    remoteHasMore = false;
    remoteArchived = true;
    for (let i = 0; i < 15; i++) {
      await engine.tick();
      await sleep(10);
    }
    expect(store.teamWaitingSessions(team.id)).toEqual([]);
    expect(noticesFor('rem-1')).toHaveLength(1);

    // Unarchive, let queued retry observe it again, then confirm answering clears it cleanly.
    remoteArchived = false;
    await sleep(90);
    await engine.tick();
    expect(store.teamWaitingSessions(team.id)).toHaveLength(1);
    remoteAsking = false;
    store.updateMember(remoteMember.id, { paused: true });
    await sleep(30);
    await engine.tick();
    expect(store.teamWaitingSessions(team.id)).toEqual([]);

    // Re-trigger wait and confirm deleting the session on a filtered server clears it once read reports not found.
    remoteAsking = true;
    store.updateMember(remoteMember.id, { paused: false });
    await sleep(90);
    await engine.tick();
    expect(store.teamWaitingSessions(team.id)).toHaveLength(1);
    remoteDeleted = true;
    store.updateMember(remoteMember.id, { paused: true });
    await sleep(30);
    await engine.tick();
    expect(store.teamWaitingSessions(team.id)).toEqual([]);
  } finally {
    db.close();
  }
});

it('clears waits on real Codex native delete/archive errors under hasFilters while preserving unsupported-items, disconnects, and timeouts', async () => {
  const db = createDb(':memory:');
  const codexSrv = db.createServer({ name: 'Codex', host: '127.0.0.1', port: 22, username: 'me', authType: 'local', tool: 'codex' });
  let listedIds = ['thread-del', 'thread-arch', 'thread-unsupported', 'thread-net'];
  let netError = 'Disconnected from Codex; reconnecting automatically.';
  const codexRpc = Object.assign(new EventEmitter(), {
    close: vi.fn(),
    projectPaths: vi.fn(async (dirs: string[]) => dirs),
    request: vi.fn(async (method: string, params?: { threadId?: string }) => {
      const id = params?.threadId;
      if (method === 'thread/list') {
        return {
          data: listedIds.map(threadId => ({
            id: threadId, cwd: lead.cwd, name: threadId, preview: '', updatedAt: 10,
            status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
          })),
          nextCursor: null,
        };
      }
      if (method === 'thread/resume') {
        if (id === 'thread-arch' && !listedIds.includes(id)) {
          throw new Error('session thread-arch is archived. Run `codex unarchive thread-arch` to unarchive it first.');
        }
        if (id === 'thread-net' && !listedIds.includes(id)) {
          throw new Error(netError);
        }
        return {};
      }
      if (method === 'thread/items/list') {
        // Real Codex fails thread/items/list immediately (-32601) before thread/read settles.
        if ((id === 'thread-del' || id === 'thread-unsupported') && !listedIds.includes(id)) {
          throw new Error('thread/items/list is not supported yet');
        }
        return { data: [], nextCursor: null };
      }
      if (method === 'thread/read') {
        if (id === 'thread-del' && !listedIds.includes(id)) {
          await new Promise(resolve => setTimeout(resolve, 15));
          throw new Error('thread not loaded: thread-del');
        }
        if (id === 'thread-unsupported' && !listedIds.includes(id)) {
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        return {
          thread: {
            id, cwd: lead.cwd, name: id, preview: '', updatedAt: 10,
            status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
          },
        };
      }
      if (method === 'thread/turns/list') {
        if (id === 'thread-del' && !listedIds.includes(id)) {
          await new Promise(resolve => setTimeout(resolve, 15));
          throw new Error('thread not loaded: thread-del');
        }
        return { data: [] };
      }
      return {};
    }),
  });
  const codex = new CodexService(async () => codexRpc as unknown as CodexRpc);
  codex.sync([codexSrv]);
  await codex.refresh(codexSrv.id);

  const store = db.teams;
  const team = store.createTeam('Demo', 'Goal', [
    { ...lead, serverId: codexSrv.id, handle: 'lead' },
    { ...lead, serverId: codexSrv.id, handle: 'dev1', role: 'developer' },
    { ...lead, serverId: codexSrv.id, handle: 'dev2', role: 'developer' },
    { ...lead, serverId: codexSrv.id, handle: 'dev3', role: 'developer' },
  ]);
  const [mDel, mArch, mUnsupported, mNet] = store.members(team.id);
  store.saveSession(mDel.id, { serverId: codexSrv.id, cwd: lead.cwd, sessionId: 'thread-del', told: {} });
  store.saveSession(mArch.id, { serverId: codexSrv.id, cwd: lead.cwd, sessionId: 'thread-arch', told: {} });
  store.saveSession(mUnsupported.id, { serverId: codexSrv.id, cwd: lead.cwd, sessionId: 'thread-unsupported', told: {} });
  store.saveSession(mNet.id, { serverId: codexSrv.id, cwd: lead.cwd, sessionId: 'thread-net', told: {} });

  // Pre-subscribe thread-del and thread-unsupported via real CodexService.detail so reads skip thread/resume.
  await codex.detail(codexSrv.id, 'thread-del');
  await codex.detail(codexSrv.id, 'thread-unsupported');

  // Simulate an account Gate monitor with hasFilters: true wrapping real CodexService.
  const gateways = {
    monitor: async () => ({
      servers: codex.monitor().servers.map(s => ({ ...s, hasFilters: true })),
    }),
    call: vi.fn(async (id: string, path: string) => {
      if (id !== codexSrv.id) return undefined;
      if (path === '/visibility') return { value: { excludedDirectories: [], archivedSessions: [] } };
      const match = /^\/sessions\/([^?]+)/.exec(path);
      if (match) return { value: await codex.detail(id, decodeURIComponent(match[1])) };
      return undefined;
    }),
  };
  const agents = { monitor: () => ({ servers: [] }), detail: vi.fn() };
  const transport = createTeamTransport(agents as unknown as AgentService, gateways as unknown as Gateways);
  const published: string[] = [];
  const engine = new TeamEngine(store, transport, (id) => published.push(id), { pollInterval: 0 });

  try {
    await engine.tick();
    expect(store.teamWaitingSessions(team.id).map(w => w.sessionId)).toEqual([
      'thread-del', 'thread-arch', 'thread-unsupported', 'thread-net',
    ]);

    // Delete thread-del (items/list fails first with unsupported, then read fails with thread not loaded) and archive thread-arch;
    // thread-unsupported has thread/read succeeding while items/list reports unsupported -> must preserve wait.
    listedIds = [];
    await codex.refresh(codexSrv.id);
    const beforeClear = published.length;
    await engine.tick();
    expect(store.teamWaitingSessions(team.id).map(w => w.sessionId)).toEqual(['thread-unsupported', 'thread-net']);
    expect(published.length).toBe(beforeClear + 2);

    // Timeout error on thread-net also preserves its wait.
    netError = 'Request timed out';
    const beforeTimeout = published.length;
    await engine.tick();
    expect(store.teamWaitingSessions(team.id).map(w => w.sessionId)).toEqual(['thread-unsupported', 'thread-net']);
    expect(published.length).toBe(beforeTimeout);
  } finally {
    codex.close();
    db.close();
  }
});

it.each([
  { name: 'running + deleted', error: new Error('thread not loaded: run-s'), clears: true },
  { name: 'running + archived', error: new Error('session run-s is archived. Run `codex unarchive run-s` to unarchive it first.'), clears: true },
  { name: 'running + disconnect', error: new Error('Disconnected from Codex; reconnecting automatically.'), clears: false },
  { name: 'running + timeout', error: new Error('Request timed out'), clears: false },
  { name: 'running + still asking', error: null, clears: false },
] as const)('handles running-delivery session wait across 5 consecutive polls ($name)', async ({ error, clears }) => {
  const db = createDb(':memory:');
  const store = db.teams;
  const team = store.createTeam('Demo', 'Goal', [lead]);
  const [member] = store.members(team.id);
  const task = store.createTask(team.id, 'Work', 40);
  store.saveSession(member.id, binding('run-s'));
  const delivery = store.addDelivery({ teamId: team.id, taskId: task.id, memberId: member.id, purpose: 'lead', event: 'go' });
  store.updateDelivery(delivery.id, { status: 'running', serverId: lead.serverId, sessionId: 'run-s', startedAt: 100 });

  let phase: 'asking' | 'after' = 'asking';
  const send = vi.fn(async () => ({ sessionId: 'run-s' }));
  const transport = {
    servers: async () => [{ id: lead.serverId, state: 'connected', sessions: [] }],
    read: vi.fn(async () => {
      if (phase === 'after' && error) throw error;
      return {
        busy: true,
        asking: true,
        turnId: 't1',
        items: [{ id: 'p1', kind: 'user', text: `${deliveryTag(delivery.id)}\ngo` }],
      };
    }),
    send,
    create: vi.fn(),
    interrupt: vi.fn(),
    shell: vi.fn(),
    rename: vi.fn(),
    archived: async () => false,
  };
  const published: string[] = [];
  const engine = new TeamEngine(store, transport as unknown as TeamTransport, (id) => published.push(id), { pollInterval: 0 });

  const liveStates: { event?: string; state?: { totalCount: number; runningCount: number; attentionCount: number; items: { teamId?: string; members?: number; status: string }[] } }[] = [];
  const agents = { monitor: () => ({ servers: [] }) } as unknown as AgentService;
  const gateways = { monitor: async () => ({ servers: [] }) } as unknown as Gateways;
  vi.stubEnv('GATE_APNS_KEY_PATH', '');
  const push = new ApnsPushService('', db, agents, gateways);
  vi.unstubAllEnvs();
  Object.assign(push, {
    config: { bundleId: 'test' },
    sender: {
      send: async (_env: string, _token: string, _headers: unknown, body: { aps: { event?: string; 'content-state'?: { totalCount: number; runningCount: number; attentionCount: number; items: { teamId?: string; members?: number; status: string }[] } } }) => {
        liveStates.push({ event: body.aps.event, state: body.aps['content-state'] });
        return { status: 200 };
      },
      close: () => {},
    },
  });
  push['devices'].set('phone', {
    deviceId: 'phone', deviceToken: 'fake-phone', liveActivityToken: 'live', environment: 'sandbox', accentName: 'blue',
    isChinese: false, notifyCompleted: true, notifyAttention: true, sound: true, liveActivityEnabled: true, updatedAt: 1,
  });

  try {
    // Establish native wait during the running turn.
    await engine.tick();
    expect(store.teamWaitingSessions(team.id)).toHaveLength(1);
    expect(store.liveTeams()).toEqual([expect.objectContaining({ id: team.id, members: 1, waiting: 1 })]);
    expect(engine.activity(team.id)[0]?.note).toBe('is waiting for an answer inside the session');
    await push['evaluate']();
    expect(liveStates.at(-1)?.state).toMatchObject({
      totalCount: 1, runningCount: 0, attentionCount: 1,
      items: [{ teamId: team.id, members: 1, status: 'waiting' }],
    });

    phase = 'after';
    const publishedBefore = published.length;
    const noticesBefore = store.messages(team.id, 50).length;

    for (let i = 0; i < 5; i++) {
      await engine.tick();
      await push['evaluate']();
      if (clears) {
        expect(store.teamWaitingSessions(team.id)).toEqual([]);
        expect(store.liveTeams()).toEqual([expect.objectContaining({ id: team.id, members: 1, waiting: 0 })]);
        expect(engine.activity(team.id)[0]?.note).not.toBe('is waiting for an answer inside the session');
        expect(liveStates.at(-1)?.state).toMatchObject({
          totalCount: 1, runningCount: 1, attentionCount: 0,
          items: [{ teamId: team.id, members: 1, status: 'running' }],
        });
      } else {
        expect(store.teamWaitingSessions(team.id)).toHaveLength(1);
        expect(store.liveTeams()).toEqual([expect.objectContaining({ id: team.id, members: 1, waiting: 1 })]);
        expect(engine.activity(team.id)[0]?.note).toBe('is waiting for an answer inside the session');
        expect(liveStates.at(-1)?.state).toMatchObject({
          totalCount: 1, runningCount: 0, attentionCount: 1,
          items: [{ teamId: team.id, members: 1, status: 'waiting' }],
        });
      }
      // Delivery itself stays running and is never retried or resent.
      expect(store.delivery(delivery.id)?.status).toBe('running');
      expect(send).not.toHaveBeenCalled();
    }

    // Notify exactly once when cleared, and never emit duplicate publishes or chat notices across 5 polls.
    expect(published.length).toBe(publishedBefore + (clears ? 1 : 0));
    expect(store.messages(team.id, 50).length).toBe(noticesBefore);
    expect(liveStates).toHaveLength(clears ? 2 : 1);
  } finally {
    push.stop();
    db.close();
  }
});

it('clears a persisted running-delivery wait once after restart when the session is missing', async () => {
  const db = createDb(':memory:');
  const store = db.teams;
  const team = store.createTeam('Demo', 'Goal', [lead]);
  const [member] = store.members(team.id);
  const task = store.createTask(team.id, 'Work', 40);
  store.saveSession(member.id, binding('run-s'));
  const delivery = store.addDelivery({ teamId: team.id, taskId: task.id, memberId: member.id, purpose: 'lead', event: 'go' });
  store.updateDelivery(delivery.id, { status: 'running', serverId: lead.serverId, sessionId: 'run-s', startedAt: 100 });
  // Simulate a wait persisted before Gate restarted (fresh TeamEngine has no in-memory watch.asked yet).
  expect(store.observeSessionQuestion(member.id, lead.serverId, 'run-s', true, store.delivery(delivery.id))).toBe(team.id);

  const send = vi.fn();
  const transport = {
    servers: async () => [{ id: lead.serverId, state: 'connected', sessions: [] }],
    read: vi.fn(async () => { throw new Error('Session not found'); }),
    send,
    create: vi.fn(),
    interrupt: vi.fn(),
    shell: vi.fn(),
    rename: vi.fn(),
    archived: async () => false,
  };
  const published: string[] = [];
  const engine = new TeamEngine(store, transport as unknown as TeamTransport, (id) => published.push(id), { pollInterval: 0 });

  try {
    for (let i = 0; i < 5; i++) {
      await engine.tick();
      expect(store.teamWaitingSessions(team.id)).toEqual([]);
      expect(store.liveTeams()).toEqual([expect.objectContaining({ id: team.id, members: 1, waiting: 0 })]);
      expect(store.delivery(delivery.id)?.status).toBe('running');
      expect(send).not.toHaveBeenCalled();
    }
    expect(published).toEqual([team.id]);
  } finally {
    db.close();
  }
});
