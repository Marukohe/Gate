import { once } from 'node:events';
import express from 'express';
import { expect, it, onTestFinished, vi } from 'vitest';
import { SessionDirectoryRequired } from '../agents/backend.js';
import type { AgentService } from '../agents/service.js';
import { createDb } from '../db.js';
import { Gateways } from '../gateways.js';
import { httpStatus } from '../http-error.js';
import { routes } from '../routes.js';
import { teamRoutes } from '../routes/teams.js';
import { createScheduleRunner } from '../schedules.js';
import { isRoutineSystemMessage, placeTeamMessage } from '../team-visibility.js';
import { TeamEngine } from '../teams/engine.js';
import { createTeamTransport } from '../teams/transport.js';
import { createTodoRunner } from '../todos.js';
import type { Session, TeamDetail, TeamList } from '../types.js';

async function listen(app: express.Express) {
  const http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  onTestFinished(() => { http.close(); });
  const address = http.address();
  return 'http://127.0.0.1:' + (typeof address === 'object' && address?.port);
}

async function fixture(peer?: string) {
  const db = createDb(':memory:');
  const store = db.teams;
  const server = db.createServer({ name: 'Demo', host: 'example.invalid', username: 'demo', port: 22, authType: 'privateKey' });
  const serverId = server.id;
  const session: Session = { id: 'native', name: 'My chat', cwd: '/demo', state: 'idle', canInput: true,
    updatedAt: 1, preview: '', model: 'current', effort: 'high' };
  const lead = { handle: 'Sam', role: 'lead' as const, serverId, cwd: session.cwd, sessionId: session.id, duty: 'Lead' };
  const dev = { handle: 'Dev', role: 'developer' as const, serverId, cwd: session.cwd, duty: 'Build' };
  const changed = vi.fn(), notice = vi.fn();
  store.onTaskNotice(notice);
  const agents = {
    sync: vi.fn(), monitorVersion: () => 1,
    monitor: () => ({ servers: [{ ...server, state: 'connected', sessions: [session] }] }),
    detail: vi.fn(async (_id: string, thread: string) => {
      if (thread !== session.id) throw new Error('Session not found.');
      return { session, items: [], requests: [], turnId: session.state === 'running' ? 'original' : null };
    }),
    input: vi.fn(async () => ({ turnId: 'team' })), interrupt: vi.fn(), rename: vi.fn(), create: vi.fn(),
  };
  if (peer) db.saveGateway({ id: 'peer', name: 'Peer', url: peer, token: 'test', instanceId: 'other' });
  const gateways = new Gateways(db, () => {});
  onTestFinished(() => { gateways.close(); db.close(); });
  const service = agents as unknown as AgentService;
  const transport = createTeamTransport(service, gateways);
  const engine = new TeamEngine(store, transport, changed, { pollInterval: 0 });
  const app = express().use(express.json()).use('/api', routes(db, service, undefined, undefined, gateways))
    .use('/api', teamRoutes(db, engine, transport, changed));
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(httpStatus(error)).json({ error: error.message });
  });
  const base = await listen(app) + '/api';
  const post = (path: string, body: object) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const create = (members: object[] = [dev, lead]) => post('/teams', { name: 'Demo', goal: 'Example', members });
  const detail = async (id: string): Promise<TeamDetail> => (await fetch(base + '/teams/' + id)).json();
  const list = async (): Promise<TeamList> => (await fetch(base + '/teams')).json();
  return { db, store, agents, session, lead, dev, serverId, engine, transport, changed, notice, base, create, detail, list };
}

it('binds the lead without sending, and lists the conversation again after renewal or team deletion', async () => {
  const { db, store, session, serverId, agents, changed, notice, base, create, detail, list } = await fixture();
  db.setSessionDisplayName(serverId, session.id, 'Display title');
  const monitor = async () => (await (await fetch(base + '/monitor')).json()).servers[0].sessions[0];
  expect((await list()).leadSession).toBe(true);
  expect((await monitor()).teamId).toBeUndefined();
  const response = await create();
  expect(response.status).toBe(201);
  const { id } = await response.json();
  const { members, messages, activity, tasks } = await detail(id);
  const lead = members[1];
  expect(lead).toMatchObject({ role: 'lead', sessionId: session.id });
  expect(store.session(lead.id)?.told.adopted).toBe(true);
  expect(messages).toMatchObject([{ from: lead.id, kind: 'system', text: expect.stringContaining('Display title'),
    payload: { leadSession: true, routine: true, serverId, sessionId: session.id, sessionName: 'Display title' } }]);
  expect(isRoutineSystemMessage(messages[0])).toBe(true);
  expect(placeTeamMessage(messages[0])).toBe('show');
  expect(activity).toEqual([]);
  expect(tasks).toEqual([]);
  const [summary] = (await list()).teams;
  expect(summary).toMatchObject({ needsUser: 0, activeTasks: 0, running: 0 });
  expect(summary.last).toBeUndefined();
  expect(summary.latest).toBeUndefined();
  expect(notice).not.toHaveBeenCalled();
  expect(changed).toHaveBeenCalledExactlyOnceWith(id);
  expect(agents.input).not.toHaveBeenCalled();
  expect((await monitor()).teamId).toBe(id);
  expect((await fetch(base + '/teams/' + id + '/members/' + lead.id + '/new-session', { method: 'POST' })).status).toBe(204);
  expect((await monitor()).teamId).toBeUndefined();
  const again = await (await create()).json();
  expect((await monitor()).teamId).toBe(again.id);
  expect((await fetch(base + '/teams/' + again.id, { method: 'DELETE' })).status).toBe(204);
  expect((await monitor()).teamId).toBeUndefined();
  expect((await monitor()).name).toBe('Display title');
});

it('releases an adopted conversation when the lead is removed, even with the old binding on record', async () => {
  const { store, dev, lead, create, detail, base } = await fixture();
  const team = await (await create()).json();
  const { members } = await detail(team.id);
  const replacement = { ...lead, handle: 'NewLead', sessionId: undefined };
  const update = await fetch(base + '/teams/' + team.id, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ members: [{ ...dev, id: members[0].id }, replacement] }),
  });
  expect(update.status).toBe(200);
  expect(store.session(members[1].id)?.sessionId).toBe(lead.sessionId);
  expect(store.sessionOwners().get(lead.serverId)?.has(lead.sessionId)).toBeFalsy();
  expect((await create()).status).toBe(201);
});

it('waits through restart for the original turn, then uses the same conversation without changing its settings', async () => {
  const { store, session, serverId, agents, create, detail, engine, transport } = await fixture();
  session.state = 'running';
  const team = await (await create()).json();
  engine.say(team, 'First message');
  await engine.tick();
  expect((await detail(team.id)).activity).toMatchObject([{ state: 'queued', note: 'finishes its current work first' }]);
  const restarted = new TeamEngine(store, transport, () => {}, { pollInterval: 0 });
  await restarted.tick();
  expect(restarted.activity(team.id)[0].note).toBe('finishes its current work first');
  expect(agents.input).not.toHaveBeenCalled();
  expect(agents.interrupt).not.toHaveBeenCalled();
  session.state = 'idle';
  await restarted.tick();
  expect(agents.input).toHaveBeenCalledExactlyOnceWith(serverId, session.id, expect.stringContaining('First message'),
    undefined, undefined, undefined, undefined);
  expect(agents.create).not.toHaveBeenCalled();
  expect(agents.rename).not.toHaveBeenCalled();
  expect(store.session(store.members(team.id)[1].id)?.told).toMatchObject({ adopted: true });
});

it('preserves ordinary creation and applies only explicit settings on a bound lead', async () => {
  const { agents, lead, dev, create, detail, engine } = await fixture();
  const regular = await (await create([{ ...lead, sessionId: undefined }, dev])).json();
  expect((await detail(regular.id)).messages).toEqual([]);
  expect(agents.detail).not.toHaveBeenCalled();
  const team = await (await create([{ ...lead, model: 'chosen' }, dev])).json();
  engine.say(team, 'Go');
  await engine.tick();
  expect(agents.input).toHaveBeenCalledExactlyOnceWith(lead.serverId, lead.sessionId, expect.any(String),
    undefined, 'chosen', undefined, undefined);
});

it('rejects invalid requests, missing, read-only and disconnected sessions without creating a team', async () => {
  const { store, agents, session, lead, dev, create, changed } = await fixture();
  const reject = async (members: object[], reason: RegExp) => {
    const response = await create(members);
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(reason);
    expect(store.teams()).toEqual([]);
    expect(store.sessionOwners().size).toBe(0);
    expect(changed).not.toHaveBeenCalled();
  };
  await reject([lead, { ...dev, sessionId: 'other' }], /only the lead/i);
  await reject([lead, { ...dev, role: 'lead' }], /exactly one/i);
  for (const sessionId of [null, '', 42, '  ', 'x'.repeat(301)]) await reject([{ ...lead, sessionId }, dev], /conversation/i);
  expect(agents.detail).not.toHaveBeenCalled();
  await reject([{ ...lead, cwd: '/wrong' }, dev], /directory/i);
  await reject([{ ...lead, sessionId: 'absent' }, dev], /not found/i);
  agents.detail.mockRejectedValueOnce(new SessionDirectoryRequired('Choose the original directory.'));
  await reject([lead, dev], /original directory/i);
  session.canInput = false;
  await reject([lead, dev], /cannot receive/i);
  agents.detail.mockRejectedValueOnce(new Error('Could not reach Demo.'));
  await reject([lead, dev], /Could not reach Demo/);
});

it('refuses a team-created conversation even after replacement', async () => {
  const { store, lead, dev, create, changed } = await fixture();
  const original = store.createTeam('Original', 'Goal', [dev]);
  const member = store.members(original.id)[0];
  store.saveSession(member.id, { ...lead, told: {} });
  store.forgetSession(member.id);
  expect((await create()).status).toBe(409);
  expect(store.teams()).toEqual([original]);
  expect(changed).not.toHaveBeenCalled();
});

it('rolls back members, binding, ownership and the message together on a failed write', async () => {
  const { store, create, changed, notice } = await fixture();
  const write = store.addMessage;
  vi.spyOn(store, 'addMessage').mockImplementationOnce(value => { write(value); throw new Error('Failed to write'); });
  expect((await create()).status).toBe(400);
  expect(store.teams()).toEqual([]);
  expect(store.summaryMembers().size).toBe(0);
  expect(store.sessionOwners().size).toBe(0);
  expect(changed).not.toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalled();
  expect((await create()).status).toBe(201);
});

it('rechecks ownership inside the transaction after two requests read the same unowned conversation', async () => {
  const { agents, store, create, changed } = await fixture();
  const read = agents.detail.getMockImplementation()!;
  let release!: () => void;
  const ready = new Promise<void>(resolve => { release = resolve; });
  agents.detail.mockImplementation(async (...args) => {
    if (agents.detail.mock.calls.length === 2) release();
    await ready;
    return read(...args);
  });
  const responses = await Promise.all([create(), create()]);
  expect(responses.map(r => r.status).sort()).toEqual([201, 409]);
  expect((await responses.find(r => r.status === 409)!.json()).error).toMatch(/already belongs/);
  expect(store.teams()).toHaveLength(1);
  expect(changed).toHaveBeenCalledOnce();
  expect((await create()).status).toBe(409);
  expect(agents.detail).toHaveBeenCalledTimes(2);
});

it('uses the Gateway-qualified connection, checks peer ownership and sends to the remote conversation', async () => {
  const remote: Session = { id: 'native', cwd: '/demo', name: 'Peer display title', canInput: true,
    state: 'idle', updatedAt: 1, preview: '', teamId: 'elsewhere' };
  const received: object[] = [];
  const peer = express().use(express.json())
    .get('/api/monitor', (_req, res) => res.json({ servers: [{ id: 'tool', state: 'connected', host: 'peer.invalid', sessions: [remote] }] }))
    .get('/api/servers/tool/sessions/native', (_req, res) => {
      const { teamId: _team, ...session } = remote;
      res.json({ session, items: [], requests: [], turnId: null });
    })
    .post('/api/servers/tool/sessions/native/input', (req, res) => {
      received.push(req.body);
      res.json({ turnId: 'new' });
    });
  const { lead, dev, store, create, detail, engine, agents, db } = await fixture(await listen(peer));
  vi.spyOn(db, 'sessionDisplayName').mockReturnValue('Stale alias');
  const serverId = 'peer~tool';
  const members = [{ ...lead, serverId }, dev];
  expect((await create(members)).status).toBe(409);
  expect(store.teams()).toEqual([]);
  delete remote.teamId;
  const response = await create(members);
  expect(response.status).toBe(201);
  const team = await response.json();
  expect((await detail(team.id)).messages[0].payload).toMatchObject({ serverId, sessionName: remote.name, sessionId: remote.id });
  expect(store.sessionOwners().get(serverId)?.get(remote.id)).toBe(team.id);
  expect(store.sessionOwners().has(lead.serverId)).toBe(false);
  engine.say(team, 'Remote request');
  await engine.tick();
  expect(received).toEqual([{ text: expect.stringContaining('Remote request') }]);
  expect(agents.detail).not.toHaveBeenCalled();
  expect(agents.input).not.toHaveBeenCalled();
});

it('keeps existing schedules and todos on the same conversation and respects their busy policies', async () => {
  const { db, serverId, session, create } = await fixture();
  const due = Date.now();
  const settings = { prompt: 'Check', cwd: session.cwd, time: '00:00', timeZone: 'UTC', weekday: null, intervalSeconds: 60 };
  const schedule = db.schedules.create(serverId, settings, due, session.id);
  db.todos.add(serverId, session.id, 'Before');
  db.todos.add(serverId, session.id, 'After');
  const sent: string[] = [];
  const scheduledInput = vi.fn<AgentService['scheduledInput']>(async () => session.state === 'running' ? 'busy' : 'submitted');
  const schedules = createScheduleRunner(db, { scheduledInput, create: vi.fn(), input: vi.fn(), scheduleAvailability: vi.fn() });
  const todos = createTodoRunner(db.todos, {
    async todoInput(_server, _session, prompt, claim) {
      if (session.state === 'running' || !claim()) return 'busy';
      sent.push(prompt);
      return { turnId: prompt };
    },
    async todoProgress() { return { status: 'done' }; },
  });
  await schedules.tick(due);
  await todos.tick();
  await todos.tick();
  expect(sent).toEqual(['Before']);
  const saved = db.schedules.get(serverId, schedule.id)!;
  const queue = db.todos.list(serverId, session.id);
  expect(saved.lastStatus).toBe('submitted');
  session.state = 'running';
  expect((await create()).status).toBe(201);
  expect(db.schedules.get(serverId, schedule.id)).toEqual(saved);
  expect(db.todos.list(serverId, session.id)).toEqual(queue);
  await schedules.tick(due + 60_000);
  await todos.tick();
  expect(db.schedules.get(serverId, schedule.id)?.lastStatus).toBe('skipped');
  expect(sent).toEqual(['Before']);
  session.state = 'idle';
  await schedules.tick(due + 120_000);
  await todos.tick();
  expect(db.schedules.get(serverId, schedule.id)?.lastStatus).toBe('submitted');
  expect(scheduledInput.mock.calls).toEqual(Array(3).fill([serverId, session.id, 'Check']));
  expect(sent).toEqual(['Before', 'After']);
  schedules.close();
  todos.close();
});
