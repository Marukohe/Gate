import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApnsPushService } from '../apns.js';
import type { AgentService } from '../agents/service.js';
import { createDb } from '../db.js';
import type { Gateways } from '../gateways.js';
import { TeamEngine } from '../teams/engine.js';
import type { TeamTransport } from '../teams/transport.js';
import type { Session } from '../types.js';

it('keeps compaction out of completion alerts and live activities, then alerts once for real work', async () => {
  const session: Session = { id: 't', name: 'Test', cwd: '/test', preview: '', updatedAt: 1, state: 'idle', canInput: true };
  const db = createDb(':memory:');
  const agents = { monitor: () => ({ servers: [] }) } as unknown as AgentService;
  const gateways = { monitor: async () => ({ servers: [{
    id: 'remote', host: 'test', name: 'Test', state: 'connected', tool: 'claude', sessions: [session],
  }] }) } as unknown as Gateways;
  const sent: string[] = [];
  vi.stubEnv('GATE_APNS_KEY_PATH', '');
  const push = new ApnsPushService('', db, agents, gateways);
  vi.unstubAllEnvs();
  // Only an in-memory sender and synthetic tokens. No device registry or APNs connection.
  Object.assign(push, {
    config: { bundleId: 'test' },
    sender: { send: async (_env: string, _token: string, _headers: unknown, body: { aps: { event?: string } }) => {
      sent.push(body.aps.event ?? 'alert');
      return { status: 200 };
    }, close: () => {} },
  });
  push['devices'].set('test', {
    deviceId: 'test', deviceToken: 'fake', pushToStartToken: 'fake', environment: 'sandbox', accentName: 'blue',
    isChinese: false, notifyCompleted: true, notifyAttention: true, sound: true, liveActivityEnabled: true, updatedAt: 1,
  });
  const tick = async (state: Session['state'], compacting?: boolean) => {
    Object.assign(session, { state, compacting });
    await push['evaluate']();
  };
  try {
    await tick('idle');
    await tick('running', true);
    await tick('idle');
    expect(sent).toEqual([]);
    await tick('running', true);
    await tick('running');
    await tick('idle');
    await tick('idle');
    expect(sent).toEqual(['start', 'alert']);
  } finally { push.stop(); db.close(); }
});

const phone = {
  deviceId: 'phone', deviceToken: 'fake-phone', environment: 'sandbox', accentName: 'blue',
  isChinese: false, notifyCompleted: true, notifyAttention: true, sound: true, liveActivityEnabled: true, updatedAt: 1,
};
const tablet = { ...phone, deviceId: 'tablet', deviceToken: 'fake-tablet', isChinese: true, sound: false };
type Payload = {
  teamId?: string; taskId?: string; kind?: string; serverId?: string; threadId?: string;
  aps: { alert?: { title: string; body: string }; event?: string; sound?: string; 'thread-id'?: string };
};

function fixture(devices: (typeof phone & { pushToStartToken?: string })[] = [phone]) {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), 'gate-team-push-'));
  const db = createDb(':memory:');
  const store = db.teams;
  const team = store.createTeam('Orchard', 'Grow fruit', [
    { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'remote', cwd: '/test' },
    { handle: 'dev', role: 'developer', duty: 'Code', serverId: 'remote', cwd: '/test' },
  ]);
  const [lead, dev] = store.members(team.id);
  const task = () => store.createTask(team.id, 'Pick apples', 40);
  const ask = (taskId: string, text = 'Which variety?', from = lead.id) => store.addMessage({
    teamId: team.id, taskId, from, to: 'user', kind: 'question', text, payload: { open: true },
  });
  const sessions: Session[] = [];
  const agents = { monitor: () => ({ servers: [] }) } as unknown as AgentService;
  const gateways = { monitor: async () => ({ servers: [{
    id: 'remote', host: 'test', name: 'Test', state: 'connected', tool: 'claude', sessions,
  }] }) } as unknown as Gateways;
  const sent: { token: string; body: Payload }[] = [];
  const send = vi.fn(async (_env: string, token: string, headers: Record<string, string>, body: Payload) => {
    expect(headers['apns-topic']).toBe(body.aps.event ? 'test.push-type.liveactivity' : 'test');
    sent.push({ token, body });
    return { status: 200 };
  });
  // Load a synthetic registry on every boot. Replace the sender before any
  // timers or events can run, without loading machine credentials.
  const key = join(dir, 'dummy');
  writeFileSync(key, 'not a key');
  writeFileSync(join(dir, 'apns-devices.json'), JSON.stringify(devices));
  vi.stubEnv('GATE_APNS_KEY_PATH', key);
  vi.stubEnv('GATE_APNS_KEY_ID', 'dummy');
  vi.stubEnv('GATE_APNS_TEAM_ID', 'dummy');
  vi.stubEnv('GATE_APNS_BUNDLE_ID', 'test');
  let push: ApnsPushService;
  const boot = () => {
    push?.stop();
    push = new ApnsPushService(dir, db, agents, gateways);
    Object.assign(push, { sender: { send, close: () => {} } });
    push.start();
    return push;
  };
  const engine = () => new TeamEngine(store, {} as TeamTransport, () => push.notifyEvent());
  const flush = () => vi.advanceTimersByTimeAsync(1_000);
  return { db, store, team, lead, dev, task, ask, engine, sessions, sent, send, boot, flush, close: () => {
    push?.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  } };
}

describe('team alerts', () => {
  let f: ReturnType<typeof fixture>;
  afterEach(() => {
    f.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('sends only new committed questions and completions, once across polls and restarts', async () => {
    f = fixture();
    const { task, store, ask, team, sent, flush } = f;
    ask(task().id);
    store.updateTask(task().id, { phase: 'done' });
    const push = f.boot();
    const work = task();
    expect(() => store.transaction(() => {
      ask(work.id);
      store.updateTask(work.id, { phase: 'done' });
      throw new Error('rollback');
    })).toThrow('rollback');
    await flush();
    expect(sent).toEqual([]);
    const question = store.transaction(() => store.transaction(() => ask(work.id)));
    push.notifyEvent();
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toEqual({
      kind: 'team-question', teamId: team.id, taskId: work.id,
      aps: { 'thread-id': `team:${team.id}`, 'interruption-level': 'time-sensitive', sound: 'default',
        alert: { title: team.name, body: 'Pick apples · Needs your decision: Which variety?' } },
    });
    store.updateMessage(question.id, { payload: { open: false } });
    store.updateTask(work.id, { phase: 'done', finishedAt: Date.now() });
    await flush();
    store.updateTask(work.id, { phase: 'done' });
    await vi.advanceTimersByTimeAsync(12_000);
    f.boot();
    await vi.advanceTimersByTimeAsync(8_000);
    expect(sent.map(x => x.body.kind)).toEqual(['team-question', 'team-done']);
    expect(sent[1].body.aps).toMatchObject({ 'thread-id': `team:${team.id}`, alert: { body: 'Pick apples · Task completed.' } });
    store.updateTask(work.id, { phase: 'working', finishedAt: undefined });
    store.updateTask(work.id, { phase: 'done' });
    await flush();
    expect(sent).toHaveLength(3);
  });

  it('drops pending alerts after an answer, stop, reopen, or deletion', async () => {
    f = fixture();
    f.boot();
    const { task, ask, store, team } = f;
    const engine = f.engine();
    engine.answer(ask(task().id).id, 'Gala');
    const stopped = task();
    ask(stopped.id);
    await engine.cancel(stopped.id);
    const reopened = task();
    store.updateTask(reopened.id, { phase: 'done' });
    store.updateTask(reopened.id, { phase: 'working' });
    await f.flush();
    expect(f.sent).toEqual([]);
    ask(task().id);
    store.deleteTeam(team.id);
    await f.flush();
    expect(f.sent).toEqual([]);
  });

  it.each(['sent', 'pending'] as const)('keeps just one %s completion when the member names the task late', async state => {
    f = fixture();
    const push = f.boot();
    const { task, store, team, lead, dev, sent, flush } = f;
    const target = task();
    const engine = f.engine();
    const fields = { recipients: [], after: [], evidence: [], unverified: [], reasons: [], options: [] };
    const finish = (text: string) => {
      const turn = store.addDelivery({ teamId: team.id, taskId: target.id, memberId: lead.id, purpose: 'report', event: 'Report' });
      store.updateDelivery(turn.id, { status: 'done' });
      store.updateTask(target.id, { phase: 'reporting' });
      engine['apply'](store.task(target.id)!, lead, turn, { say: '', actions: [{ ...fields, type: 'report', text }] });
    };
    const { taskId: extra } = engine.say(team, 'Choose the larger one', { memberIds: [dev.id] });
    const [chat] = store.deliveries('queued');
    finish('Ready');
    if (state === 'sent') await flush();
    store.updateDelivery(chat.id, { status: 'done' });
    engine['apply'](store.task(extra)!, dev, chat, { say: '', actions: [
      { ...fields, type: 'start', task: target.number, title: 'Confirm size', detail: 'Check size', files: false },
    ] });
    expect(store.task(extra)?.phase).toBe('cancelled');
    await flush();
    expect(sent).toHaveLength(state === 'sent' ? 1 : 0);
    const [work] = store.deliveries('queued');
    store.updateDelivery(work.id, { status: 'done' });
    store.updateItem(work.itemId!, { status: 'done' });
    finish('Larger size confirmed');
    await flush();
    await push['evaluate']();
    await push['evaluate']();
    expect(store.taskMessages(target.id).filter(m => m.kind === 'report').map(m => m.text)).toEqual(['Larger size confirmed']);
    expect(sent.map(x => [x.body.kind, x.body.taskId])).toEqual([['team-done', target.id]]);
  });

  it('keeps a pending question visible and never pushes a second result for a completed supplement', async () => {
    f = fixture();
    f.boot();
    const { task, ask, store, team, lead, dev, sent, flush } = f;
    const engine = f.engine();
    const target = task(), source = task();
    const item = store.addItem(source.id, { key: 'choice', title: 'Choose', detail: 'Confirm size', files: false,
      review: false, assigneeId: dev.id, after: [] });
    store.updateItem(item.id, { status: 'done' });
    store.updateTask(source.id, { phase: 'reporting' });
    const fields = { recipients: [], after: [], evidence: [], unverified: [], reasons: [], options: [] };
    const turn = (taskId: string) => store.addDelivery({ teamId: team.id, taskId, memberId: lead.id, purpose: 'report', event: 'Report' });
    const first = turn(target.id);
    store.updateDelivery(first.id, { status: 'done' });
    store.updateTask(target.id, { phase: 'reporting' });
    engine['apply'](store.task(target.id)!, lead, first, { say: 'Ready', actions: [{ ...fields, type: 'report' }] });
    await flush();
    const question = ask(source.id);
    const merge = (delivery: typeof first) => store.transaction(() => {
      store.updateDelivery(delivery.id, { status: 'done' });
      engine['apply'](store.task(source.id)!, lead, delivery, { say: '', actions: [{ ...fields, type: 'merge_into', task: target.number }] });
    });
    merge(turn(source.id));
    expect(store.task(source.id)?.phase).toBe('reporting');
    await flush();
    expect(sent.map(x => x.body.kind)).toEqual(['team-done', 'team-question']);
    store.updateMessage(question.id, { payload: { open: false, answer: 'Gala' } });
    merge(store.deliveries('queued')[0]);
    expect(store.task(source.id)?.phase).toBe('cancelled');
    expect(store.taskMessages(target.id).filter(m => m.kind === 'report')).toHaveLength(1);
    await flush();
    f.boot();
    await flush();
    expect(sent.map(x => [x.body.kind, x.body.taskId])).toEqual([['team-done', target.id], ['team-question', source.id]]);
  });

  it('ignores member work and lead-resolvable blocks, alerts only on escalation to the user', async () => {
    f = fixture();
    f.boot();
    const { store, team, task, dev, lead, sent } = f;
    const taskId = task().id;
    const engine = f.engine();
    const work = store.addDelivery({ teamId: team.id, taskId, memberId: dev.id, purpose: 'work', event: 'work' });
    engine['stuck'](work, 'failed');
    const turn = store.deliveries('queued').find(d => d.memberId === lead.id)!;
    expect(turn).toBeDefined();
    for (const kind of ['notify', 'done', 'reject', 'ask'] as const) {
      store.addMessage({ teamId: team.id, taskId, from: dev.id, to: lead.id, kind, text: 'issue', payload: { blocked: true, open: true } });
    }
    f.ask(task().id, 'Member question', dev.id);
    await f.flush();
    expect(sent).toEqual([]);
    engine['stuck'](turn, 'lead failed');
    await f.flush();
    expect(sent.map(x => x.body.kind)).toEqual(['team-failed']);
    engine.answer(store.openQuestions(team.id).find(m => m.taskId === taskId)!.id, 'Try again');
    await f.flush();
    expect(sent).toHaveLength(1);
    const stalled = task();
    engine['advance'](stalled, { ...turn, taskId: stalled.id, nudged: true });
    await f.flush();
    expect(sent.map(x => x.body.taskId)).toEqual([taskId, stalled.id]);
    expect(sent[1].body.kind).toBe('team-failed');
  });

  it('respects preferences, language, sound, grouping and payload limits including permanent hires', async () => {
    f = fixture([{ ...phone, notifyAttention: false }, { ...tablet, notifyCompleted: false }]);
    f.boot();
    const { store, task, team, lead, sent } = f;
    const taskId = task().id;
    store.addMessage({ teamId: team.id, taskId, kind: 'question', from: lead.id, to: 'user', text: 'Hire @sam?',
      payload: { open: true, hire: { handle: 'sam', role: 'developer', duty: 'Build', serverId: 'remote', cwd: '/test' } } });
    store.addMessage({ teamId: team.id, taskId, kind: 'question', from: 'gate', to: 'user', text: 'Merge failed',
      payload: { open: true, mergeId: 'merge' } });
    f.ask(taskId, '怎么选？\n' + '🍎'.repeat(6000));
    store.updateTask(task().id, { phase: 'done' });
    await f.flush();
    expect(sent.map(x => [x.token, x.body.kind])).toEqual([
      [tablet.deviceToken, 'team-question'], [tablet.deviceToken, 'team-failed'],
      [tablet.deviceToken, 'team-question'], [phone.deviceToken, 'team-done'],
    ]);
    expect(sent[0].body.aps.alert?.body).toContain('同意 @sam 成为长期成员吗？');
    expect(sent[1].body.aps.alert?.body).toContain('需要你处理');
    expect(sent[2].body.aps.alert?.body).toMatch(/怎么选？ 🍎+…$/u);
    expect(Buffer.byteLength(JSON.stringify(sent[2].body))).toBeLessThan(4096);
    expect(sent.every(x => x.body.aps['thread-id'] === `team:${team.id}`)).toBe(true);
    expect(sent.slice(0, 3).every(x => !x.body.aps.sound)).toBe(true);
    expect(sent[3].body.aps.sound).toBe('default');
  });

  it('isolates a rejected device, deduplicates tokens and does not replay failed sends', async () => {
    f = fixture([phone, tablet, { ...tablet, deviceId: 'another' }]);
    f.boot();
    f.send.mockRejectedValueOnce(new Error('simulated failure'));
    f.store.updateTask(f.task().id, { phase: 'done' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.sent[0].token).toBe(tablet.deviceToken);
    expect(f.sent[0].body.aps.alert?.body).toContain('任务已完成');
  });

  it('does not track changes when disabled or without devices', async () => {
    f = fixture([]);
    const watch = vi.spyOn(f.store, 'onTaskNotice');
    f.boot();
    f.ask(f.task().id);
    vi.stubEnv('GATE_APNS_KEY_PATH', '');
    f.boot();
    f.store.updateTask(f.task().id, { phase: 'done' });
    await f.flush();
    expect(watch.mock.calls.every(([callback]) => !callback)).toBe(true);
    expect(f.send).not.toHaveBeenCalled();
  });

  it('does not replay queued alerts to newly registered devices or keep sending to a retired token', async () => {
    f = fixture();
    const push = f.boot();
    f.ask(f.task().id);
    push['devices'].set(tablet.deviceId, { ...tablet, environment: 'sandbox' });
    push['saveDevices']();
    f.send.mockResolvedValueOnce({ status: 410 });
    await f.flush();
    expect(f.send).toHaveBeenCalledTimes(1);
    expect(f.send.mock.calls[0][1]).toBe(phone.deviceToken);
    f.boot();
    f.ask(f.task().id);
    await f.flush();
    expect(f.send).toHaveBeenCalledTimes(2);
    expect(f.send.mock.calls[1][1]).toBe(tablet.deviceToken);
  });

  it('counts active sessions once on remote start and updates even when only the total changes', async () => {
    f = fixture([{ ...phone, pushToStartToken: 'start', notifyCompleted: false, notifyAttention: false }]);
    const { sessions, sent } = f;
    const push = f.boot();
    await push['evaluate']();
    const running = (id: number): Session => ({
      id: String(id), name: `Session ${id}`, cwd: '/test', preview: '', updatedAt: 10 - id, state: 'running', canInput: true,
    });
    sessions.push({ ...running(1), attentionReason: 'Question' }, running(2), running(3), running(4));
    await push['evaluate']();
    const state = {
      totalCount: 4, runningCount: 4, attentionCount: 1,
      items: [{ threadId: '1', status: 'waiting' }, { threadId: '2' }, { threadId: '3' }],
    };
    expect(sent[0].body.aps).toMatchObject({ event: 'start', 'content-state': state });

    push['devices'].get(phone.deviceId)!.liveActivityToken = 'live';
    await push['evaluate']();
    expect(sent[1].body.aps).toMatchObject({ event: 'update', 'content-state': state });

    // The first session still needs attention. A fifth replaces it in the running count only.
    sessions[0].state = 'waiting';
    sessions.push(running(5));
    await push['evaluate']();
    await push['evaluate']();
    expect(sent).toHaveLength(3);
    expect(sent[2].body.aps).toMatchObject({ event: 'update', 'content-state': { ...state, totalCount: 5 } });

    sessions.length = 0;
    await push['evaluate']();
    expect(sent[3].body.aps).toMatchObject({ event: 'end', 'content-state': { totalCount: 0, items: [] } });
  });

  it('shows each working or waiting team once, including questions with no running members', async () => {
    f = fixture([{ ...phone, pushToStartToken: 'start', notifyAttention: false }]);
    const { store, team, lead, dev, sessions, sent, ask, task } = f;
    const push = f.boot();
    const tick = () => push['evaluate']();
    const work = task();
    const turn = (memberId: string, sessionId: string) => {
      store.saveSession(memberId, { serverId: 'remote', cwd: '/test', sessionId, told: {} });
      const d = store.addDelivery({ teamId: team.id, taskId: work.id, memberId, purpose: 'work', event: 'test' });
      store.updateDelivery(d.id, { status: 'running', serverId: 'remote', sessionId, startedAt: 100 });
      sessions.push({ id: sessionId, name: sessionId, cwd: '/test', state: 'running', updatedAt: 5, preview: '', canInput: true });
      return d.id;
    };
    await tick();
    const a = turn(lead.id, 'first'), b = turn(dev.id, 'second');
    await tick();
    const row = { teamId: team.id, name: team.name, members: 2, serverId: 'remote', threadId: 'first', status: 'running' };
    expect(sent[0].body.aps).toMatchObject({ event: 'start', 'content-state': {
      runningCount: 1, attentionCount: 0, totalCount: 1, items: [row],
    } });
    push['devices'].get(phone.deviceId)!.liveActivityToken = 'live';
    const question = ask(work.id);
    sessions.push({ ...sessions[0], id: 'plain' });
    await tick();
    expect(sent[1].body.aps).toMatchObject({ event: 'update', 'content-state': {
      runningCount: 1, attentionCount: 1, totalCount: 2, items: [{ ...row, status: 'waiting' }, { threadId: 'plain' }],
    } });
    store.updateDelivery(a, { status: 'done' });
    store.updateDelivery(b, { status: 'done' });
    const other = store.createTeam('Other', 'Goal', [{ handle: 'lead', role: 'lead', duty: '', serverId: 'remote', cwd: '/test' }]);
    const second = store.members(other.id)[0];
    store.saveSession(second.id, { serverId: 'remote', cwd: '/test', sessionId: 'third', told: {} });
    const d = store.addDelivery({ teamId: other.id, taskId: store.createTask(other.id, 'Task', 5).id, memberId: second.id,
      purpose: 'lead', event: 'test' });
    store.updateDelivery(d.id, { status: 'sending' });
    await tick();
    expect(sent[2].body.aps).toMatchObject({ event: 'update', 'content-state': {
      runningCount: 2, attentionCount: 1, totalCount: 3,
      items: [{ ...row, status: 'waiting', members: 0 }, { teamId: other.id, members: 1 }, { threadId: 'plain' }],
    } });
    store.updateMessage(question.id, { payload: { open: false } });
    store.updateDelivery(d.id, { status: 'done' });
    await tick();
    expect(sent[3].body.aps).toMatchObject({ event: 'update', 'content-state': {
      runningCount: 1, attentionCount: 0, totalCount: 1, items: [{ threadId: 'plain' }],
    } });
    await tick();
    expect(sent).toHaveLength(4);
  });

  it('resumes ordinary alerts on release of an adopted session even if its task is still open', async () => {
    f = fixture();
    const { store, team, dev, sessions, sent } = f;
    const push = f.boot();
    const session: Session = { id: 'mine', name: 'Private', cwd: dev.cwd, state: 'running', updatedAt: 2, preview: '', canInput: true };
    sessions.push(session);
    store.saveSession(dev.id, { serverId: dev.serverId, cwd: dev.cwd, sessionId: session.id, told: { adopted: true } });
    const d = store.addDelivery({ teamId: team.id, taskId: f.task().id, memberId: dev.id, purpose: 'work', event: 'test' });
    store.updateDelivery(d.id, { status: 'done', serverId: dev.serverId, sessionId: session.id });
    await push['evaluate']();
    session.state = 'idle';
    await push['evaluate']();
    expect(sent).toHaveLength(0);
    store.forgetSession(dev.id);
    session.state = 'running';
    await push['evaluate']();
    session.state = 'idle';
    await push['evaluate']();
    expect(sent.map(s => s.body.threadId)).toEqual(['mine']);
  });

  it('keeps Live Activities and ordinary alerts but silences member sessions even between tasks', async () => {
    f = fixture([{ ...phone, pushToStartToken: 'start' }]);
    const { store, team, dev, lead, sessions, sent } = f;
    const push = f.boot();
    store.saveSession(dev.id, { serverId: 'remote', cwd: '/test', sessionId: 'bound', told: {} });
    const delivery = store.addDelivery({ teamId: team.id, taskId: f.task().id, memberId: lead.id, purpose: 'lead', event: 'turn' });
    store.updateDelivery(delivery.id, { serverId: 'remote', sessionId: 'running' });
    for (const id of ['bound', 'running', 'ordinary']) {
      sessions.push({ id, name: id, cwd: '/test', preview: '', updatedAt: 1, state: 'idle', canInput: true });
    }
    for (const state of ['idle', 'running', 'waiting', 'idle', 'error', 'running', 'idle'] as const) {
      for (const session of sessions) session.state = state;
      await push['evaluate']();
    }
    expect(sent.map(x => x.body.aps.event ?? x.body.threadId)).toEqual(['start', 'ordinary', 'start', 'ordinary', 'ordinary']);
  });

  it('marks teams as waiting in Live Activities for native member-session waits even when idle or paused, without alert push', async () => {
    f = fixture([{ ...phone, pushToStartToken: 'start' }]);
    const { store, team, lead, dev, sent, ask, task } = f;
    const push = f.boot();
    const tick = () => push['evaluate']();
    store.saveSession(lead.id, { serverId: 'remote', cwd: '/test', sessionId: 'lead-s', told: {} });
    store.saveSession(dev.id, { serverId: 'remote', cwd: '/test', sessionId: 'dev-s', told: {} });
    store.updateTeam(team.id, { paused: true });
    await tick();

    // Idle paused team with one native session wait -> starts Live Activity as waiting (0 running members), no alert push.
    expect(store.observeSessionQuestion(dev.id, 'remote', 'dev-s', true)).toBe(team.id);
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0].body.aps.alert).toBeUndefined();
    expect(sent[0].body.aps).toMatchObject({
      event: 'start',
      'content-state': {
        totalCount: 1, runningCount: 0, attentionCount: 1,
        items: [{ teamId: team.id, name: team.name, members: 0, status: 'waiting' }],
      },
    });

    push['devices'].get(phone.deviceId)!.liveActivityToken = 'live';
    await tick();
    expect(sent).toHaveLength(2);
    expect(sent[1].body.aps).toMatchObject({ event: 'update' });

    // Adding a second waiting session + an open group question + running members still counts the team once as waiting.
    const work = task();
    const d = store.addDelivery({ teamId: team.id, taskId: work.id, memberId: lead.id, purpose: 'work', event: 'test' });
    store.updateDelivery(d.id, { status: 'running', serverId: 'remote', sessionId: 'lead-s', startedAt: 100 });
    expect(store.observeSessionQuestion(lead.id, 'remote', 'lead-s', true, store.delivery(d.id))).toBe(team.id);
    const question = ask(work.id);
    await tick();
    expect(sent.at(-1)!.body.aps).toMatchObject({
      event: 'update',
      'content-state': {
        totalCount: 1, runningCount: 0, attentionCount: 1,
        items: [{ teamId: team.id, members: 1, status: 'waiting' }],
      },
    });

    // Clearing the group question and finishing the turn still keeps waiting while dev's native wait remains.
    store.updateMessage(question.id, { payload: { open: false } });
    store.observeSessionQuestion(lead.id, 'remote', 'lead-s', false, store.delivery(d.id));
    store.updateDelivery(d.id, { status: 'done' });
    await tick();
    expect(sent.at(-1)!.body.aps).toMatchObject({
      event: 'update',
      'content-state': {
        totalCount: 1, runningCount: 0, attentionCount: 1,
        items: [{ teamId: team.id, members: 0, status: 'waiting' }],
      },
    });

    // Clearing the final native session wait ends the Live Activity.
    expect(store.observeSessionQuestion(dev.id, 'remote', 'dev-s', false)).toBe(team.id);
    await tick();
    expect(sent.at(-1)!.body.aps).toMatchObject({
      event: 'end',
      'content-state': { totalCount: 0, runningCount: 0, attentionCount: 0, items: [] },
    });
    expect(sent.filter(item => item.body.aps.alert)).toHaveLength(0);
  });
});
