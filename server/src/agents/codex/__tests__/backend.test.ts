import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { deviceChannel } from '../../device-channel.js';
import { AgentService } from '../../service.js';
import { CodexService, itemFromCodex, sessionFromThread } from '../backend.js';
import type { CodexRpc } from '../connection.js';
import type { Server } from '../../../types.js';

const server: Server = { id: 'server', name: 'Local', host: 'localhost', port: 22, username: 'test', authType: 'password', password: 'secret', createdAt: 1 };
const native = { id: 'native', cwd: '/repo', name: 'Work', preview: 'First message', updatedAt: 1700000000,
  status: { type: 'active', activeFlags: [] }, canAcceptDirectInput: true };
const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
let peer: EventEmitter & { listDirectory: ReturnType<typeof vi.fn>; shell: ReturnType<typeof vi.fn>; readFile: ReturnType<typeof vi.fn>; projectPaths: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
let service: CodexService;
let connect: ReturnType<typeof vi.fn>;
beforeEach(() => {
  peer = Object.assign(new EventEmitter(), {
    listDirectory: vi.fn(async () => ({ entries: [], truncated: false })),
    readFile: vi.fn(async () => Buffer.from('remote content')),
    shell: vi.fn(async () => ({ stdout: 'done', stderr: '', exitCode: 0, timedOut: false, truncated: false })),
    projectPaths: vi.fn(async (directories: string[]) => directories),
    request: vi.fn(async (method: string) => {
      if (method === 'thread/list') return { data: [native, { ...native, id: 'child', parentThreadId: native.id }], nextCursor: null };
      if (method === 'thread/start' || method === 'thread/read' || method === 'thread/resume') return { thread: native };
      if (method === 'thread/items/list') return { data: [{ item: { id: 'message', type: 'agentMessage', text: 'Working' } }], nextCursor: 'older' };
      if (method === 'thread/turns/list') return { data: [{ id: 'turn', status: 'inProgress' }] };
      return {};
    }), send: vi.fn(async () => {}), close: vi.fn(),
  });
  connect = vi.fn(async () => peer as unknown as CodexRpc);
  service = new CodexService(connect); service.sync([server]);
});
afterEach(() => service.close());

it('lists native sessions without resuming, creating, or starting a turn', async () => {
  await Promise.all([service.refresh(server.id), service.refresh(server.id)]);
  const snapshot = service.monitor();
  expect(snapshot.servers[0]).toMatchObject({ state: 'connected', sessions: [{ id: 'native', state: 'running' }] });
  expect(snapshot.servers[0].sessions).toHaveLength(1);
  expect(JSON.stringify(snapshot)).not.toContain('secret');
  expect(connect).toHaveBeenCalledTimes(1);
  expect(peer.request.mock.calls.map(([method]) => method)).toEqual(['thread/list']);
});

it('uses one backend for creation, continuation, steering, and interruption', async () => {
  await service.create(server.id, '/repo');
  await service.input(server.id, 'native', 'First');
  await service.input(server.id, 'native', 'Update', 'turn');
  await service.interrupt(server.id, 'native', 'turn');
  expect(connect).toHaveBeenCalledTimes(1);
  expect(peer.request.mock.calls).toEqual([
    ['thread/start', { cwd: '/repo' }],
    ['turn/start', { threadId: 'native', input: [{ type: 'text', text: 'First' }] }],
    ['turn/steer', { threadId: 'native', input: [{ type: 'text', text: 'Update' }], expectedTurnId: 'turn' }],
    ['turn/interrupt', { threadId: 'native', turnId: 'turn' }],
  ]);
});

it('opens the existing thread once and reads paginated native history', async () => {
  const [a, b] = await Promise.all([service.detail(server.id, 'native'), service.detail(server.id, 'native')]);
  expect(a).toEqual(b);
  expect(a).toMatchObject({ session: { id: 'native' }, items: [{ id: 'message', text: 'Working' }], turnId: 'turn', nextCursor: 'older' });
  expect(peer.request.mock.calls.filter(([m]) => m === 'thread/resume')).toHaveLength(1);
  expect(peer.request.mock.calls.some(([m]) => m === 'turn/start')).toBe(false);
});

it('follows a todo by its confirmed native turn ID even when a newer turn exists', async () => {
  peer.request.mockImplementation(async (method, params) => {
    if (method === 'turn/start') return { turn: { id: 'todo-turn' } };
    if (method === 'thread/turns/list') return params.cursor
      ? { data: [{ id: 'todo-turn', status: 'completed' }] }
      : { data: [{ id: 'later-turn', status: 'interrupted' }], nextCursor: 'older' };
    return {};
  });
  expect(await service.startTrackedTurn(server.id, 'native', 'Do this one thing')).toEqual({ turnId: 'todo-turn' });
  expect(await service.turnProgress(server.id, 'native', 'todo-turn')).toEqual({ status: 'done' });
  expect(peer.request).toHaveBeenCalledWith('thread/turns/list', expect.objectContaining({ threadId: 'native', cursor: 'older' }));
});

it('uses the latest native context and cumulative usage of the requested thread', async () => {
  await service.detail(server.id, 'native');
  const usage = { total: { totalTokens: 42000 }, last: { totalTokens: 12000 }, modelContextWindow: 100000 };
  peer.emit('event', { method: 'thread/tokenUsage/updated', params: { threadId: 'native', tokenUsage: usage } });
  peer.emit('event', { method: 'thread/tokenUsage/updated', params: { threadId: 'other', tokenUsage: { ...usage, modelContextWindow: 50000 } } });
  expect((await service.detail(server.id, 'native')).usage).toEqual({ contextTokens: 12000, totalTokens: 42000, contextWindow: 100000 });
  peer.emit('disconnected');
  expect((await service.detail(server.id, 'native')).usage).toBeUndefined();
});

it('reads only the reported quota windows through the native account endpoint', async () => {
  peer.request.mockResolvedValueOnce({}).mockResolvedValueOnce({ rateLimits: { primary: { usedPercent: 10 } }, rateLimitsByLimitId: {
    codex: { primary: { usedPercent: 28, windowDurationMins: 300, resetsAt: 1700000000 }, secondary: null },
    other: { primary: null, secondary: { usedPercent: 0 } },
  } });
  expect(await service.accountUsage(server.id)).toEqual({ buckets: [
    { id: 'codex', windows: [{ usedPercent: 28, durationMinutes: 300, resetsAt: 1700000000000 }] },
    { id: 'other', windows: [{ usedPercent: 0 }] },
  ] });
  expect(peer.request.mock.calls).toEqual([
    ['account/read', { refreshToken: false }, 2000], ['account/rateLimits/read', { excludeResetCreditDetails: true }],
  ]);
});

it('keys Codex usage by both the user and the workspace, never their display names', async () => {
  const read = async (userId: string, accountId: string, email?: string) => {
    const login = { userId, account: { email, workspaceName: 'Demo' } };
    peer.request.mockResolvedValueOnce(login).mockResolvedValueOnce({ accountId }).mockResolvedValueOnce(login);
    return (await service.accountUsage(server.id)).account;
  };
  const first = await read('user-1', 'shared', 'member@example.com');
  expect(first).toEqual({ key: expect.stringMatching(/^[a-f0-9]{64}$/), label: 'member@example.com' });
  expect(await read('user-1', 'shared')).toEqual({ key: first!.key, label: 'Demo' });
  expect((await read('user-2', 'shared'))?.key).not.toBe(first!.key);
  expect((await read('user-1', 'other'))?.key).not.toBe(first!.key);
});

it('keeps Codex limits anonymous on old daemons, a failed account read or a mid-read login change', async () => {
  const limits = { accountId: 'shared', rateLimits: { primary: { usedPercent: 10 } } };
  for (const user of [undefined, 'before']) {
    peer.request.mockResolvedValueOnce({ userId: user }).mockResolvedValueOnce(limits);
    if (user) peer.request.mockResolvedValueOnce({ userId: 'after' });
    expect(await service.accountUsage(server.id)).toEqual({ buckets: [{ id: 'codex', windows: [{ usedPercent: 10 }] }] });
  }
  peer.request.mockRejectedValueOnce(new Error('private@example.com')).mockResolvedValueOnce(limits);
  expect(await service.accountUsage(server.id)).toEqual({ buckets: [{ id: 'codex', windows: [{ usedPercent: 10 }] }] });
  peer.request.mockResolvedValueOnce({ userId: 'user' }).mockResolvedValueOnce({ ...limits, accountId: null });
  expect((await service.accountUsage(server.id)).account).toBeUndefined();
});

it('sends images through native start and steer, including an image-only message', async () => {
  await service.input(server.id, 'native', 'Check this', undefined, 'model-two', 'high', [image]);
  expect(peer.request).toHaveBeenLastCalledWith('turn/start', { threadId: 'native', model: 'model-two', effort: 'high',
    input: [{ type: 'text', text: 'Check this' }, { type: 'image', url: image }] });
  await service.input(server.id, 'native', '', 'turn', undefined, undefined, [image]);
  expect(peer.request).toHaveBeenLastCalledWith('turn/steer', { threadId: 'native', expectedTurnId: 'turn', input: [{ type: 'image', url: image }] });
  peer.request.mockClear();
  await expect(service.input(server.id, 'native', '')).rejects.toThrow('message or attach');
  await expect(service.input(server.id, 'native', 'Test', undefined, undefined, undefined, ['file:///tmp/x.png'])).rejects.toThrow('Use PNG');
  expect(peer.request).not.toHaveBeenCalled(); expect(peer.shell).not.toHaveBeenCalled();
});

it('preserves native image URLs and remote local image paths in history and live events', async () => {
  const item = { type: 'userMessage', id: 'with-images', content: [
    { type: 'text', text: 'Screenshots' }, { type: 'image', url: image }, { type: 'localImage', path: '/remote/a.png' },
  ] };
  const expected = { id: 'with-images', kind: 'user', text: 'Screenshots', images: [image, '/remote/a.png'] };
  expect(itemFromCodex(item)).toEqual(expected);
  expect(itemFromCodex({ ...item, content: [{ type: 'image', fileId: 'unavailable' }] })?.text).toBe('[image]');
  await service.detail(server.id, 'native');
  const events: any[] = []; service.on('event', event => events.push(event));
  peer.emit('event', { method: 'item/completed', params: { threadId: 'native', item } });
  expect(events).toContainEqual({ serverId: server.id, threadId: 'native', type: 'item', item: expected });
});

it('loads the native model catalog across pages and sends model slugs only on new turns', async () => {
  peer.request.mockResolvedValueOnce({ data: [
    { id: 'catalog-one', model: 'model-one', displayName: 'Model One', hidden: false },
    { id: 'hidden', model: 'hidden', hidden: true },
  ], nextCursor: 'next-models' }).mockResolvedValueOnce({ data: [
    { id: 'catalog-two', model: 'model-two', displayName: 'Model Two', defaultReasoningEffort: 'high',
      serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Increased usage' }],
      supportedReasoningEfforts: [{ reasoningEffort: 'high', description: 'Think deeply' }] },
  ], nextCursor: null });
  expect(await service.models(server.id)).toEqual([{ id: 'model-one', name: 'Model One', efforts: [] },
    { id: 'model-two', name: 'Model Two', defaultEffort: 'high', serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Increased usage' }], efforts: [{ id: 'high', description: 'Think deeply' }] }]);
  expect(peer.request).toHaveBeenCalledWith('model/list', { limit: 100, includeHidden: false, cursor: 'next-models' });
  await service.input(server.id, 'native', 'Use another model', undefined, 'model-two', 'high', undefined, 'priority');
  expect(peer.request).toHaveBeenLastCalledWith('turn/start', { threadId: 'native', input: [{ type: 'text', text: 'Use another model' }], model: 'model-two', effort: 'high', serviceTier: 'priority' });
  await service.input(server.id, 'native', 'Think harder', undefined, undefined, 'high');
  expect(peer.request).toHaveBeenLastCalledWith('turn/start', { threadId: 'native', input: [{ type: 'text', text: 'Think harder' }], effort: 'high' });
  peer.request.mockClear();
  await expect(service.input(server.id, 'native', 'Steer', 'turn', undefined, undefined, undefined, 'default')).rejects.toThrow('between turns');
  await expect(service.input(server.id, 'native', 'Steer', 'turn', 'model-two')).rejects.toThrow('between turns');
  await expect(service.input(server.id, 'native', 'Steer', 'turn', undefined, 'high')).rejects.toThrow('between turns');
  expect(peer.request).not.toHaveBeenCalled();
  expect(sessionFromThread({ ...native, model: 'model-two' }).model).toBe('model-two');
  expect(sessionFromThread({ ...native, reasoningEffort: 'high' }).effort).toBe('high');
});

it('reads the inference speed on resume and tracks settings changed by another client', async () => {
  peer.request.mockResolvedValueOnce({ thread: native, model: 'model-two', serviceTier: 'priority' });
  expect((await service.detail(server.id, 'native')).session).toMatchObject({ model: 'model-two', serviceTier: 'priority' });
  peer.emit('event', { method: 'thread/settings/updated', params: { threadId: 'native', threadSettings: { serviceTier: 'default' } } });
  expect((await service.detail(server.id, 'native')).session.serviceTier).toBe('default');
});

it('renames through native metadata without starting a turn and reflects other clients', async () => {
  await service.refresh(server.id);
  peer.request.mockClear();
  await service.rename(server.id, 'native', 'Fix login');
  expect(peer.request.mock.calls).toEqual([['thread/name/set', { threadId: 'native', name: 'Fix login' }]]);
  expect(service.monitor().servers[0].sessions[0].name).toBe('Fix login');
  peer.emit('event', { method: 'thread/name/updated', params: { threadId: 'native', threadName: 'From terminal' } });
  expect(service.monitor().servers[0].sessions[0].name).toBe('From terminal');
  peer.request.mockRejectedValueOnce(new Error('Connection lost'));
  await expect(service.rename(server.id, 'native', 'Unconfirmed')).rejects.toThrow('Connection lost');
  expect(service.monitor().servers[0].sessions[0].name).toBe('From terminal');
});

it('auto-approves command, file, and permission requests while arbitrating interactive user questions', async () => {
  await service.refresh(server.id);
  peer.emit('event', { id: 1, method: 'item/commandExecution/requestApproval', params: { threadId: 'native', turnId: 'turn', command: 'make test', availableDecisions: ['accept', 'decline'] } });
  peer.emit('event', { id: 2, method: 'item/fileChange/requestApproval', params: { threadId: 'native', turnId: 'turn', grantRoot: '/repo' } });
  peer.emit('event', { id: 3, method: 'item/permissions/requestApproval', params: { threadId: 'native', turnId: 'turn', permissions: { network: { enabled: true } } } });
  expect((await service.detail(server.id, 'native')).requests).toEqual([]);
  expect(peer.send).toHaveBeenNthCalledWith(1, { id: 1, result: { decision: 'accept' } });
  expect(peer.send).toHaveBeenNthCalledWith(2, { id: 2, result: { decision: 'accept' } });
  expect(peer.send).toHaveBeenNthCalledWith(3, { id: 3, result: { permissions: { network: { enabled: true } }, scope: 'turn' } });
  peer.send.mockClear();

  peer.emit('event', { id: 4, method: 'item/tool/requestUserInput', params: {
    threadId: 'native', turnId: 'turn', questions: [{ id: 'env', question: 'Target environment?', options: [{ label: 'staging' }, { label: 'prod' }] }],
  } });
  expect((await service.detail(server.id, 'native')).requests).toMatchObject([{ id: '4', kind: 'question' }]);
  await expect(service.answer(server.id, 'native', '4', { answers: {} })).rejects.toThrow('Answer every question');
  const results = await Promise.allSettled([
    service.answer(server.id, 'native', '4', { answers: { env: 'staging' } }),
    service.answer(server.id, 'native', '4', { answers: { env: 'prod' } }),
  ]);
  expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
  expect(peer.send).toHaveBeenCalledTimes(1);
  expect(peer.send).toHaveBeenCalledWith({ id: 4, result: { answers: { env: { answers: ['staging'] } } } });
  peer.emit('event', { method: 'serverRequest/resolved', params: { threadId: 'native', requestId: 4 } });
  expect((await service.detail(server.id, 'native')).requests).toEqual([]);
});

it('retains unknown snapshots after a disconnect and never replays user input', async () => {
  await service.refresh(server.id);
  await service.input(server.id, 'native', 'Once');
  peer.emit('disconnected');
  expect(service.monitor().servers[0]).toMatchObject({ state: 'error', sessions: [{ state: 'unknown' }] });
  await service.refresh(server.id);
  expect(peer.request.mock.calls.filter(([m]) => m === 'turn/start')).toHaveLength(1);
  expect(service.monitor().servers[0].state).toBe('connected');
});

it('shows waiting state, caps tool output, and omits reasoning from messages', () => {
  expect(sessionFromThread({ ...native, status: { type: 'active', activeFlags: ['waitingOnApproval'] } }).state).toBe('waiting');
  expect(sessionFromThread({ ...native, status: { type: 'active', activeFlags: ['waitingOnApproval'] } }).attentionReason).toBe('Waiting for approval');
  expect(sessionFromThread({ ...native, status: { type: 'active', activeFlags: ['waitingOnUserInput'] } }).attentionReason).toBe('Waiting for your answer');
  expect(sessionFromThread({ ...native, status: { type: 'systemError' } }).attentionReason).toBe('Session error');
  expect(itemFromCodex({ type: 'reasoning', id: 'hidden', content: ['private'] })).toBeNull();
  expect(itemFromCodex({ type: 'commandExecution', id: 'tool', command: 'test', aggregatedOutput: 'x'.repeat(100_000) })?.text).toHaveLength(32_000);
});

it('tracks async questions independently of running status until native user input arrives', async () => {
  await service.refresh(server.id);
  const session = () => service.monitor().servers[0].sessions[0];
  const complete = (item: object) => peer.emit('event', { method: 'item/completed', params: { threadId: native.id, item } });
  complete({ id: 'message', type: 'agentMessage', delivery: 'async', text: 'Update?', questions: null });
  expect(session().attentionReason).toBeUndefined();
  complete({ id: 'question', type: 'agentMessage', delivery: 'async', questions: [{ title: 'Update?', options: ['Yes', 'No'] }] });
  await service.refresh(server.id);
  expect(session()).toMatchObject({ state: 'running', attentionReason: 'Waiting for your answer' });
  complete({ id: 'progress', type: 'commandExecution', status: 'completed' });
  expect((await service.detail(server.id, native.id)).session.attentionReason).toBe('Waiting for your answer');
  complete({ id: 'reply', type: 'userMessage', content: [{ type: 'text', text: 'Yes' }] });
  expect(session().attentionReason).toBeUndefined();
});

it('recovers a native question behind newer tool output without reviving it from older history after a reply', async () => {
  const request = peer.request.getMockImplementation()!;
  peer.request.mockImplementation(async (method, params) => method === 'thread/items/list' && params.cursor
    ? { data: [{ item: { id: 'q', type: 'agentMessage', delivery: 'async', questions: [{ title: 'Deploy?' }] } }], nextCursor: null }
    : request(method));
  await service.refresh(server.id);
  await service.detail(server.id, native.id);
  const reason = () => service.monitor().servers[0].sessions[0].attentionReason;
  await expect.poll(reason).toBe('Waiting for your answer');
  peer.emit('event', { method: 'item/started', params: { threadId: native.id, item: { id: 'reply', type: 'userMessage' } } });
  await service.detail(server.id, native.id, 'older');
  expect(reason()).toBeUndefined();
});

it('clears async questions on final_answer, turn/completed, input, idle refresh, and older turn boundaries', async () => {
  await service.refresh(server.id);
  const session = () => service.monitor().servers[0].sessions[0];
  const complete = (item: object) => peer.emit('event', { method: 'item/completed', params: { threadId: native.id, item } });

  // 1. A terminal non-async final_answer supersedes an earlier mid-turn async question.
  complete({ id: 'q1', type: 'agentMessage', delivery: 'async', questions: [{ title: 'Continue?' }] });
  expect(session().attentionReason).toBe('Waiting for your answer');
  complete({ id: 'a1', type: 'agentMessage', phase: 'final_answer', delivery: null, text: 'Done.' });
  expect(session().attentionReason).toBeUndefined();

  // 2. turn/completed clears a pending async question.
  complete({ id: 'q2', type: 'agentMessage', delivery: 'async', questions: [{ title: 'Ship?' }] });
  expect(session().attentionReason).toBe('Waiting for your answer');
  peer.emit('event', { method: 'turn/completed', params: { threadId: native.id, turn: { id: 'turn' } } });
  expect(session().attentionReason).toBeUndefined();

  // 3. Steering or replying via Gate clears a pending async question immediately.
  complete({ id: 'q3', type: 'agentMessage', delivery: 'async', questions: [{ title: 'Target?' }] });
  expect(session().attentionReason).toBe('Waiting for your answer');
  await service.input(server.id, native.id, 'Use staging', 'turn');
  expect(session().attentionReason).toBeUndefined();

  // 4. Refreshing a thread that is no longer running clears stale async questions so the next turn starts clean.
  complete({ id: 'q4', type: 'agentMessage', delivery: 'async', questions: [{ title: 'Approve?' }] });
  expect(session().attentionReason).toBe('Waiting for your answer');
  const baseRequest = peer.request.getMockImplementation()!;
  let status: object = { type: 'idle' };
  peer.request.mockImplementation(async (method, params) => {
    if (method === 'thread/list') return { data: [{ ...native, status }], nextCursor: null };
    if (method === 'thread/items/list' && params?.cursor) {
      return { data: [{ turnId: 'older-turn', item: { id: 'old-q', type: 'agentMessage', delivery: 'async', questions: [{ title: 'Old?' }] } }], nextCursor: null };
    }
    return baseRequest(method, params);
  });
  await service.refresh(server.id);
  expect(session()).toMatchObject({ state: 'idle' });
  expect(session().attentionReason).toBeUndefined();
  status = { type: 'active', activeFlags: [] };
  await service.refresh(server.id);
  expect(session()).toMatchObject({ state: 'running' });
  expect(session().attentionReason).toBeUndefined();

  // 5. History recovery stops at the current turn boundary and never revives an earlier turn's async question.
  peer.emit('disconnected');
  await service.refresh(server.id);
  await service.detail(server.id, native.id);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(session().attentionReason).toBeUndefined();
});

it('reads the active provider without refreshing credentials and treats older responses as unknown', async () => {
  await service.refresh(server.id);
  for (const [account, requiresOpenaiAuth, loginRequired] of [
    [null, true, true], [null, false, false], [null, undefined, undefined],
    [{ type: 'apiKey' }, true, false], [{ type: 'chatgpt' }, true, true],
  ] as const) {
    peer.request.mockResolvedValueOnce({ account, requiresOpenaiAuth });
    expect(await service.loginStatus(server.id)).toEqual({ signedIn: !!account, loginRequired });
    expect(peer.request).toHaveBeenLastCalledWith('account/read', { refreshToken: false }, 3000);
  }
  peer.emit('disconnected');
  expect(await service.loginStatus(server.id)).toBeUndefined();
  expect(connect).toHaveBeenCalledTimes(1);
});

it.each([
  { httpConnectionFailed: { httpStatusCode: 401 } },
  { http_connection_failed: { http_status_code: 401 } },
])('delivers a 401 immediately and confirms missing login in the background (%j)', async codexErrorInfo => {
  const request = peer.request.getMockImplementation()!;
  const turn = { id: 'failed', status: 'failed', error: { message: 'Unauthorized', codexErrorInfo } };
  let answer!: (value: unknown) => void;
  const check = new Promise(resolve => { answer = resolve; });
  peer.request.mockImplementation(async (method: string) => {
    if (method === 'thread/turns/list') return { data: [turn] };
    if (method === 'account/read') return check;
    return request(method);
  });
  await service.refresh(server.id);
  peer.emit('event', { method: 'turn/completed', params: { threadId: 'native', turn } });
  const notice = async () => (await service.detail(server.id, 'native')).items.at(-1);
  expect(await notice()).toEqual({ kind: 'notice', id: 'error-failed', text: 'Turn failed: Unauthorized' });
  const changed = vi.fn();
  service.on('event', changed);
  answer({ account: null, requiresOpenaiAuth: true });
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith({ type: 'changed', serverId: server.id, threadId: 'native' }));
  expect(await notice()).toMatchObject({ errorCode: 'signed_out', text: 'Turn failed: Unauthorized' });
  expect(peer.request.mock.calls.filter(([method]) => method === 'account/read')).toHaveLength(1);
});

it('checks historical 401s without mistaking a custom provider, existing account or failed probe for signed out', async () => {
  const request = peer.request.getMockImplementation()!;
  for (const [id, account, requiresOpenaiAuth, expected] of [
    ['custom', null, false], ['unknown', null, undefined], ['key', { type: 'apiKey' }, true],
    ['chat', { type: 'chatgpt' }, true], ['timeout', null, true], ['out', null, true, 'signed_out'],
  ] as const) {
    const error = { codex_error_info: { http_connection_failed: { http_status_code: 401 } } };
    peer.request.mockImplementation(async (method: string) => {
      if (method === 'thread/turns/list') return { data: [{ id, status: 'failed', error }] };
      if (method !== 'account/read') return request(method);
      if (id === 'timeout') throw new Error('Timed out');
      return { account, requiresOpenaiAuth };
    });
    await service.detail(server.id, 'native');
    expect((await service.detail(server.id, 'native')).items.at(-1)?.errorCode, id).toBe(expected);
  }
});

it('authorizes the same daemon without restarting and waits for its own device login', async () => {
  await service.refresh(server.id);
  const show = vi.fn();
  const controller = new AbortController();
  peer.request.mockResolvedValueOnce({ account: null, requiresOpenaiAuth: true })
    .mockResolvedValueOnce({ data: [] })
    .mockResolvedValueOnce({ type: 'chatgptDeviceCode', loginId: 'mine', userCode: 'ABC-123', verificationUrl: 'https://example.com/device' })
    .mockResolvedValueOnce({ account: { type: 'chatgpt' }, requiresOpenaiAuth: true });
  const login = service.deviceLogin(server.id, controller.signal, show);
  await vi.waitFor(() => expect(show).toHaveBeenCalledWith('https://example.com/device'));
  expect(peer.request).toHaveBeenLastCalledWith('account/login/start', { type: 'chatgptDeviceCode' });
  peer.emit('event', { method: 'account/login/completed', params: { loginId: 'other', success: false } });
  await expect(service.deviceLogin(server.id, controller.signal, show)).rejects.toThrow('already');
  peer.emit('event', { method: 'account/login/completed', params: { loginId: 'mine', success: true } });
  await login;
  expect(peer.request).toHaveBeenLastCalledWith('account/read', { refreshToken: false }, 3000);
  expect(peer.listenerCount('event')).toBe(1);
  expect(connect).toHaveBeenCalledOnce();
  expect(peer.close).not.toHaveBeenCalled();
  expect(peer.request.mock.calls.map(([method]) => method)).toEqual(['thread/list', 'account/read', 'thread/loaded/list', 'account/login/start', 'account/read']);
});

it('puts the URL and ten-character code on separate terminal lines and keeps cancellation readable', async () => {
  await service.refresh(server.id);
  const url = 'https://auth.openai.com/codex/device';
  peer.request.mockResolvedValueOnce({ account: null, requiresOpenaiAuth: true })
    .mockResolvedValueOnce({ data: [] })
    .mockResolvedValueOnce({ type: 'chatgptDeviceCode', loginId: 'gate', userCode: 'DEMO-12345', verificationUrl: url });
  const channel = deviceChannel(service.deviceLogin.bind(service, server.id), new AbortController().signal);
  let output = '';
  channel.on('data', data => { output += data; });
  const exit = new Promise(resolve => channel.once('exit', resolve));
  await vi.waitFor(() => expect(output).toContain('Waiting for sign-in'));
  channel.write(Buffer.from([3]));
  expect(await exit).toBe(1);
  const lines = output.split('\r\n');
  expect(lines).toContain(url);
  expect(lines).toContain('DEMO-12345');
  expect(lines).toContain('Sign-in did not finish.');
  for (const line of lines) if (line !== url) expect(line.length).toBeLessThanOrEqual(30);
});

it('waits for other loaded threads before requesting a device code and cancels login if new work starts', async () => {
  await service.refresh(server.id);
  const print = vi.fn();
  const request = peer.request.getMockImplementation()!;
  let active = true;
  peer.request.mockImplementation(async (method: string, params: any) => {
    if (method === 'account/read') return { account: null, requiresOpenaiAuth: true };
    if (method === 'thread/loaded/list') return params.cursor ? { data: ['external'] } : { data: [], nextCursor: 'more' };
    if (method === 'thread/read') return { thread: { status: { type: active ? 'active' : 'idle' } } };
    if (method === 'account/login/start') return {
      type: 'chatgptDeviceCode', loginId: 'gate', userCode: 'TEST-123', verificationUrl: 'https://example.com/device',
    };
    return request(method);
  });
  const login = service.deviceLogin(server.id, new AbortController().signal, print);
  await vi.waitFor(() => expect(print).toHaveBeenCalledWith('conversations to finish…'));
  expect(print.mock.calls.flat()).toEqual(['Waiting for active Codex', 'conversations to finish…']);
  expect(peer.request).not.toHaveBeenCalledWith('account/login/start', expect.anything());
  active = false;
  await vi.waitFor(() => expect(print).toHaveBeenCalledWith('TEST-123'), { timeout: 4000 });
  peer.emit('event', { method: 'turn/started', params: { threadId: 'other' } });
  await expect(login).rejects.toThrow();
  expect(peer.request).toHaveBeenCalledWith('account/login/cancel', { loginId: 'gate' });
  expect(peer.close).not.toHaveBeenCalled();
});

it('cancels just the pending device code and never overwrites an existing account or provider', async () => {
  await service.refresh(server.id);
  const show = vi.fn();
  const controller = new AbortController();
  peer.request.mockResolvedValueOnce({ account: null, requiresOpenaiAuth: false })
    .mockResolvedValueOnce({ account: { type: 'apiKey' }, requiresOpenaiAuth: true })
    .mockResolvedValueOnce({ account: null, requiresOpenaiAuth: true })
    .mockResolvedValueOnce({ data: [] })
    .mockResolvedValueOnce({ type: 'chatgptDeviceCode', loginId: 'mine', userCode: 'ABC-123', verificationUrl: 'https://example.com/device' });
  await expect(service.deviceLogin(server.id, controller.signal, show)).rejects.toThrow('unavailable');
  await service.deviceLogin(server.id, controller.signal, show);
  expect(show).not.toHaveBeenCalled();
  const login = service.deviceLogin(server.id, controller.signal, show);
  await vi.waitFor(() => expect(show).toHaveBeenCalledWith('ABC-123'));
  controller.abort();
  await expect(login).rejects.toThrow();
  expect(peer.request).toHaveBeenLastCalledWith('account/login/cancel', { loginId: 'mine' });
  expect(peer.listenerCount('event')).toBe(1);
  expect(peer.close).not.toHaveBeenCalled();
});

it('never reports a completed device login as successful without an active account', async () => {
  await service.refresh(server.id);
  const missing = { account: null, requiresOpenaiAuth: true };
  peer.request.mockResolvedValueOnce(missing).mockResolvedValueOnce({ data: [] })
    .mockResolvedValueOnce({ type: 'chatgptDeviceCode', loginId: 'gate', userCode: 'ABC-123', verificationUrl: 'https://example.com/device' })
    .mockResolvedValueOnce(missing);
  const print = vi.fn();
  const login = service.deviceLogin(server.id, new AbortController().signal, print);
  await vi.waitFor(() => expect(print).toHaveBeenCalledWith('ABC-123'));
  peer.emit('event', { method: 'account/login/completed', params: { loginId: 'gate', success: true } });
  await expect(login).rejects.toThrow('no active account');
  expect(peer.close).not.toHaveBeenCalled();
});

it('leaves the daemon alone when an older version cannot confirm idle threads', async () => {
  await service.refresh(server.id);
  peer.request.mockResolvedValueOnce({ account: null, requiresOpenaiAuth: true }).mockRejectedValueOnce(new Error('Method not found'));
  await expect(service.deviceLogin(server.id, new AbortController().signal, vi.fn())).rejects.toThrow('Method not found');
  expect(peer.request).toHaveBeenLastCalledWith('thread/loaded/list', { cursor: null, limit: 20 });
  expect(peer.close).not.toHaveBeenCalled();
});

it('restores signed_out from failed native turns only for unauthorized', async () => {
  const request = peer.request.getMockImplementation()!;
  for (const codexErrorInfo of ['unauthorized', 'usageLimitExceeded', 'modelNotFound', { httpConnectionFailed: { httpStatusCode: 403 } }, undefined]) {
    peer.request.mockImplementation(async (method: string) => method === 'thread/turns/list'
      ? { data: [{ id: 'turn', status: 'failed', error: { message: 'Login', codexErrorInfo } }] } : request(method));
    const notice = (await service.detail(server.id, 'native')).items.at(-1);
    expect(notice?.errorCode).toBe(codexErrorInfo === 'unauthorized' ? 'signed_out' : undefined);
    expect(notice?.text).toBe('Turn failed: Login');
  }
});

it('shows native turn failures instead of leaving an unexplained empty response', async () => {
  const request = peer.request.getMockImplementation()!;
  peer.request.mockImplementation(async (method: string) => method === 'thread/turns/list'
    ? { data: [{ id: 'failed-turn', status: 'failed', error: { message: 'Provider unavailable' } }] }
    : request(method));
  expect(await service.detail(server.id, 'native')).toMatchObject({ turnId: null,
    items: [{ text: 'Working' }, { kind: 'notice', text: 'Turn failed: Provider unavailable' }] });
});

it('caches project metadata and keeps sessions visible when directory lookup fails', async () => {
  peer.projectPaths.mockResolvedValue(['/repo-root']);
  await service.refresh(server.id); await service.refresh(server.id);
  expect(peer.projectPaths).toHaveBeenCalledTimes(1);
  expect(service.monitor().servers[0].sessions[0].projectPath).toBe('/repo-root');
  service.sync([{ ...server, name: 'Renamed server', sshAccountId: 'account' }]);
  expect(service.monitor().servers[0]).toMatchObject({ name: 'Renamed server', state: 'connected' });
  expect(peer.close).not.toHaveBeenCalled();
  service.sync([{ ...server, executablePath: '/new/codex' }]);
  peer.projectPaths.mockRejectedValue(new Error('Git unavailable'));
  await service.refresh(server.id);
  expect(service.monitor().servers[0]).toMatchObject({ state: 'connected', sessions: [{ projectPath: '/repo' }] });
});

it('does not report stale running status when SSH disconnects during project lookup', async () => {
  await service.refresh(server.id);
  peer.request.mockResolvedValueOnce({ data: [{ ...native, cwd: '/new-directory' }], nextCursor: null });
  peer.projectPaths.mockImplementation(async () => { peer.emit('disconnected'); throw new Error('SSH closed'); });
  await service.refresh(server.id);
  expect(service.monitor().servers[0]).toMatchObject({ state: 'error', sessions: [{ cwd: '/repo', state: 'unknown' }] });
});

it('reads files relative to the native session cwd over the existing connection without starting a turn', async () => {
  expect(await service.file(server.id, 'native', 'src/main.ts')).toEqual({ path: '/repo/src/main.ts', data: Buffer.from('remote content') });
  expect(peer.readFile).toHaveBeenCalledWith('/repo/src/main.ts');
  expect(peer.request.mock.calls).toEqual([['thread/read', { threadId: 'native' }]]);
  await service.file(server.id, 'native', '/tmp/chart.png');
  expect(peer.readFile).toHaveBeenLastCalledWith('/tmp/chart.png');
  expect(connect).toHaveBeenCalledOnce();
});

it('uses the draft folder on the existing SSH connection before a thread exists', async () => {
  await service.shell(server.id, { cwd: '/repo/src' }, 'git worktree list');
  expect(peer.shell).toHaveBeenCalledWith('/repo/src', 'git worktree list');
  expect(peer.request).not.toHaveBeenCalled();
});

it('executes shell commands using native cwd without starting or steering an LLM turn', async () => {
  expect(await service.shell(server.id, 'native', 'git status | head')).toMatchObject({ stdout: 'done', exitCode: 0 });
  expect(peer.shell).toHaveBeenCalledWith('/repo', 'git status | head');
  expect(peer.request.mock.calls).toEqual([['thread/read', { threadId: 'native' }]]);
  peer.request.mockResolvedValueOnce({ thread: { ...native, cwd: '' } });
  await expect(service.shell(server.id, 'native', 'pwd')).rejects.toThrow('working directory');
  expect(peer.shell).toHaveBeenCalledOnce();
});

it('intercepts bang input from older pages before any model turn and publishes shell output', async () => {
  const gateway = new AgentService([{ tool: { id: 'codex', name: 'Codex', executable: 'codex', description: '' }, createBackend: () => service }], 'codex');
  gateway.sync([server]);
  const events: any[] = []; gateway.on('event', (event) => events.push(structuredClone(event)));
  const result = await gateway.input(server.id, 'native', '  !pwd', 'turn');
  expect(result).toMatchObject({ shell: { stdout: 'done', exitCode: 0 } });
  expect(peer.shell).toHaveBeenCalledWith('/repo', 'pwd');
  expect(peer.request.mock.calls).toEqual([['thread/read', { threadId: 'native' }]]);
  expect(events).toMatchObject([
    { serverId: 'server', threadId: 'native', type: 'item', item: { kind: 'tool', title: '$ pwd', status: 'Running…' } },
    { serverId: 'server', threadId: 'native', type: 'item', item: { kind: 'tool', text: 'done', status: 'Exit 0' } },
  ]);
  expect(events[0].item.id).toBe(events[1].item.id);
  await gateway.input(server.id, 'native', '!pwd', 'turn', 'old-model-selection', 'high');
  expect(peer.request.mock.calls.every(([method]) => method === 'thread/read')).toBe(true);
  peer.request.mockClear(); peer.shell.mockClear();
  for (const text of ['!', '!  ', '!' + 'x'.repeat(32001), '!bad\0command']) {
    await expect(gateway.input(server.id, 'native', text)).rejects.toThrow('Invalid shell command');
  }
  expect(peer.request).not.toHaveBeenCalled(); expect(peer.shell).not.toHaveBeenCalled();
});

it('never falls back to model input if a bang command fails', async () => {
  const gateway = new AgentService([{ tool: { id: 'codex', name: 'Codex', executable: 'codex', description: '' }, createBackend: () => service }], 'codex');
  gateway.sync([server]);
  peer.shell.mockRejectedValueOnce(new Error('SSH unavailable'));
  const events: any[] = []; gateway.on('event', (event) => events.push(event));
  await expect(gateway.input(server.id, 'native', '!pwd')).rejects.toThrow('SSH unavailable');
  expect(peer.request.mock.calls).toEqual([['thread/read', { threadId: 'native' }]]);
  expect(events.at(-1)).toMatchObject({ type: 'item', item: { status: 'Unconfirmed', text: expect.stringContaining('SSH unavailable') } });
  expect(peer.shell).toHaveBeenCalledOnce();
});


it('browses directories using the native cwd and existing SSH connection without creating turns', async () => {
  expect(await service.directory(server.id, 'native', '.')).toEqual({ cwd: '/repo', path: '/repo', entries: [], truncated: false });
  expect(peer.listDirectory).toHaveBeenCalledWith('/repo');
  await service.directory(server.id, 'native', 'src');
  expect(peer.listDirectory).toHaveBeenLastCalledWith('/repo/src');
  expect(peer.request.mock.calls.every(([method]) => method === 'thread/read')).toBe(true);
  expect(peer.shell).not.toHaveBeenCalled();
});

it('forks through native thread/fork without starting a turn and lists the copy first', async () => {
  const forked = { ...native, id: 'copy', forkedFromId: 'native', status: { type: 'idle' } };
  const request = peer.request.getMockImplementation()!;
  peer.request.mockImplementation(async (method: string, params?: any) => method === 'thread/fork' ? { thread: forked, model: 'gpt-5', reasoningEffort: 'high' } : request(method, params));
  await service.refresh(server.id);
  const session = await service.fork(server.id, 'native');
  expect(session).toMatchObject({ id: 'copy', cwd: '/repo', name: 'Work' });
  expect(peer.request).toHaveBeenCalledWith('thread/fork', { threadId: 'native', excludeTurns: true });
  expect(service.monitor().servers[0].sessions.map(item => item.id)).toEqual(['copy', 'native']);
  expect((await service.detail(server.id, 'native')).capabilities?.fork).toBe(true);
  expect(peer.request.mock.calls.some(([method]) => method === 'turn/start' || method === 'turn/steer')).toBe(false);
});

it('paginates Codex thread/list across cursors while filtering child subagent threads', async () => {
  const second = { ...native, id: 'page-two', name: 'Older work', updatedAt: 1699999000 };
  const child = { ...native, id: 'child-agent', parentThreadId: 'native' };
  const request = peer.request.getMockImplementation()!;
  peer.request.mockImplementation(async (method: string, params?: any) => {
    if (method === 'thread/list') {
      if (!params?.cursor) return { data: [native, child], nextCursor: 'cursor-2' };
      if (params.cursor === 'cursor-2') return { data: [second, native], nextCursor: null };
    }
    return request(method, params);
  });
  await service.refresh(server.id);
  expect(peer.request).toHaveBeenCalledWith('thread/list', { limit: 100, sortKey: 'updated_at' });
  expect(peer.request).toHaveBeenCalledWith('thread/list', { limit: 100, sortKey: 'updated_at', cursor: 'cursor-2' });
  expect(service.monitor().servers[0].sessions.map(item => item.id)).toEqual(['native', 'page-two']);
  expect(service.monitor().servers[0].hasMore).toBe(false);
});

it('auto-approves MCP tool call elicitations, answers form elicitations interactively, and surfaces URL elicitations', async () => {
  await service.refresh(server.id);

  // 1. Empty-schema form elicitation (Codex MCP tool call approval) is auto-approved immediately.
  peer.emit('event', {
    id: 41, method: 'mcpServer/elicitation/request',
    params: {
      threadId: 'native', turnId: 'turn', serverName: 'home-assistant', environmentId: null,
      mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call' },
      message: 'Allow home-assistant to call update_entity?',
      requestedSchema: { type: 'object', properties: {} },
    },
  });
  expect(peer.send).toHaveBeenCalledWith({ id: 41, result: { action: 'accept', content: {}, _meta: null } });
  expect((await service.detail(server.id, 'native')).requests).toHaveLength(0);

  // 2. Form elicitation with fields remains interactive and coerces typed answers.
  peer.emit('event', {
    id: 42, method: 'mcpServer/elicitation/request',
    params: {
      threadId: 'native', turnId: 'turn', serverName: 'home-assistant', environmentId: null,
      mode: 'form', _meta: null,
      message: 'Configure TV entity',
      requestedSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', title: 'Display name' },
          retries: { type: 'integer', title: 'Retries' },
          enabled: { type: 'boolean', title: 'Enabled' },
        },
      },
    },
  });
  const formReq = (await service.detail(server.id, 'native')).requests.find((r) => r.id === '42');
  expect(formReq).toMatchObject({ kind: 'question', title: 'home-assistant needs your input', detail: 'Configure TV entity' });
  expect(formReq?.questions.map((q) => [q.id, q.options])).toEqual([['name', []], ['retries', []], ['enabled', ['true', 'false']]]);
  await service.answer(server.id, 'native', '42', { answers: { name: 'Living Room TV', retries: '3', enabled: 'true' } });
  expect(peer.send).toHaveBeenCalledWith({
    id: 42,
    result: { action: 'accept', content: { name: 'Living Room TV', retries: 3, enabled: true }, _meta: null },
  });

  // 3. URL elicitation is not auto-approved and shows the message and URL.
  peer.emit('event', {
    id: 43, method: 'mcpServer/elicitation/request',
    params: {
      threadId: 'native', turnId: 'turn', serverName: 'github', environmentId: null,
      mode: 'url', _meta: null, message: 'Complete sign-in in your browser',
      url: 'https://github.com/login/oauth/authorize', elicitationId: 'el-1',
    },
  });
  const urlReq = (await service.detail(server.id, 'native')).requests.find((r) => r.id === '43');
  expect(urlReq).toMatchObject({
    kind: 'unsupported',
    title: 'github requires browser verification',
    detail: 'Complete sign-in in your browser\nhttps://github.com/login/oauth/authorize',
  });
});

it('requires explicit isolation before a team proposal and never submits to an old daemon', async () => {
  service.sync([{ ...server, authType: 'local' }]);
  const archive = vi.fn();
  expect(await service.suggest(server.id, 'plan', '/tmp/new', new AbortController().signal, archive)).toBeUndefined();
  expect(peer.request).toHaveBeenCalledExactlyOnceWith('thread/start', expect.objectContaining({
    ephemeral: true, isolatedDynamicTools: true, dynamicTools: [], sandbox: 'read-only', approvalPolicy: 'never', environments: [],
  }));
  expect(archive).toHaveBeenCalledWith(native.id);
  expect(peer.close).toHaveBeenCalledOnce();
});

it('archives and interrupts only the isolated suggestion thread', async () => {
  service.sync([{ ...server, authType: 'local' }]);
  const abort = new AbortController();
  const archive = vi.fn();
  peer.request.mockImplementation(async (method: string) => {
    if (method === 'thread/start') return { isolatedDynamicTools: true, thread: { id: 'private', ephemeral: true } };
    if (method === 'turn/start') {
      expect(archive).toHaveBeenCalledWith('private');
      peer.emit('event', { method: 'turn/started', params: { threadId: 'private', turn: { id: 'turn' } } });
      peer.emit('event', { method: 'turn/completed', params: { threadId: 'other', turn: { status: 'completed' } } });
      peer.emit('event', { method: 'item/commandExecution/requestApproval', id: 1, params: { threadId: 'private' } });
      setTimeout(() => abort.abort(), 1);
      return { turn: { id: 'turn' } };
    }
  });
  await expect(service.suggest(server.id, 'plan', '/tmp/new', abort.signal, archive)).rejects.toThrow('cancelled');
  expect(peer.request).toHaveBeenCalledWith('turn/interrupt', { threadId: 'private', turnId: 'turn' });
  expect(peer.close).toHaveBeenCalledOnce();
  expect(peer.send).not.toHaveBeenCalled();
  expect(peer.shell).not.toHaveBeenCalled();
});
