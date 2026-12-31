import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SignedOutError } from '../../backend.js';
import { AgyService } from '../backend.js';
import type { AcpRpc } from '../../acp/connection.js';
import type { Server } from '../../../types.js';

const server: Server = { id: 'agy', name: 'AGY', tool: 'agy', host: 'localhost', port: 22, username: 'user', authType: 'password', createdAt: 1 };
const config = [
  { id: 'model', category: 'model', currentValue: 'vision', options: [{ value: 'vision', name: 'Vision' }] },
  { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
];
let peer: EventEmitter & { listDirectory: ReturnType<typeof vi.fn>; shell: ReturnType<typeof vi.fn>; request: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn>; runTool: ReturnType<typeof vi.fn>;
  projectPaths: (paths: string[]) => Promise<string[]> };
let service: AgyService;
let resolvePrompt: (value: unknown) => void;
const emit = (update: object) => peer.emit('event', { method: 'session/update', params: { sessionId: 'native', update } });
beforeEach(() => {
  peer = Object.assign(new EventEmitter(), {
    capabilities: { promptCapabilities: { image: true } }, projectPaths: async (paths: string[]) => paths,
    listDirectory: vi.fn(async () => ({ entries: [], truncated: false })),
    readFile: vi.fn(async () => Buffer.from('remote')), shell: vi.fn(async () => ({ stdout: '/repo', exitCode: 0 })),
    send: vi.fn(async () => {}), close: vi.fn(), runTool: vi.fn(),
    request: vi.fn(async (method: string, params: any) => {
      if (method === 'session/list') return { sessions: [{ sessionId: 'native', cwd: '/repo', title: 'Existing', updatedAt: '2026-11-25T00:00:00Z' }] };
      if (method === 'session/load') {
        for (let n = 0; n < 60; n++) emit({ sessionUpdate: n % 2 ? 'agent_message_chunk' : 'user_message_chunk', content: { type: 'text', text: `History ${n}` } });
        return { configOptions: structuredClone(config) };
      }
      if (method === 'session/prompt') return new Promise(resolve => { resolvePrompt = resolve; });
      if (method === 'session/set_config_option') return { configOptions: config.map(option => option.id === params.configId ? { ...option, currentValue: params.value } : option) };
      return {};
    }),
  });
  service = new AgyService(async () => peer as unknown as AcpRpc); service.sync([server]);
});
afterEach(() => service.close());

it('marks ACP authentication failures in the monitor and the failed prompt, clearing on recovery', async () => {
  await service.refresh(server.id);
  const failure = new SignedOutError('Native reason');
  peer.request.mockRejectedValueOnce(failure);
  await service.refresh(server.id);
  expect(service.monitor().servers[0]).toMatchObject({ state: 'error', error: failure.message, errorCode: 'signed_out' });
  peer.request.mockRejectedValueOnce(new Error(failure.message));
  await service.refresh(server.id);
  expect(service.monitor().servers[0].errorCode).toBeUndefined();
  await service.refresh(server.id);
  await service.detail(server.id, 'native');
  peer.request.mockRejectedValueOnce(failure);
  await service.input(server.id, 'native', 'Work');
  await vi.waitFor(() => expect(service.hasActiveWork()).toBe(false));
  expect((await service.detail(server.id, 'native')).items.at(-1)).toMatchObject({
    kind: 'notice', text: 'Turn failed: Native reason', errorCode: 'signed_out',
  });
});

it('picks up a new login only when the ACP process is idle', async () => {
  await service.refresh(server.id);
  await service.input(server.id, 'native', 'Work');
  service.signedIn(server.id);
  expect(peer.close).not.toHaveBeenCalled();
  resolvePrompt({ stopReason: 'end_turn' });
  await vi.waitFor(() => expect(service.hasActiveWork()).toBe(false));
  service.signedIn(server.id);
  expect(peer.close).toHaveBeenCalledOnce();
});

it('reads grouped account quotas without loading a session or prompting ACP', async () => {
  const reset = '2026-12-05T09:55:58Z';
  peer.runTool.mockResolvedValueOnce(JSON.stringify({ status: 'SUCCESS', num_turns: 0, usage: { total_tokens: 0 }, command: {
    name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: [
        { window: '5h', remaining_fraction: 0.5, reset_time: '1970-01-01T00:00:00Z' },
        { window: 'weekly', remaining_fraction: 0.75, reset_time: reset },
      ] },
      { name: 'Claude and GPT models', buckets: [
        { window: 'weekly', remaining_fraction: 0 }, { window: '5h', remaining_fraction: 1.1 },
      ] },
    ] },
  } }));
  expect(await service.accountUsage(server.id)).toEqual({ buckets: [
    { id: 'Gemini Models', name: 'Gemini Models', windows: [
      { durationMinutes: 300, usedPercent: 50 }, { durationMinutes: 10080, usedPercent: 25, resetsAt: Date.parse(reset) },
    ] },
    { id: 'Claude and GPT models', name: 'Claude and GPT models', windows: [{ durationMinutes: 10080, usedPercent: 100 }] },
  ] });
  expect(peer.request).not.toHaveBeenCalled();
  peer.runTool.mockResolvedValueOnce('{"status":"SUCCESS","num_turns":1,"usage":{"total_tokens":100}}');
  await expect(service.accountUsage(server.id)).rejects.toThrow('did not return structured quota data');
});

it('lists saved native sessions without running work, shares one load, and pages replayed history', async () => {
  await service.refresh(server.id);
  expect(service.monitor().servers[0]).toMatchObject({ tool: 'agy', state: 'connected', supportsImages: true, sessions: [{ state: 'saved' }] });
  (peer as unknown as { capabilities: { promptCapabilities?: { image?: boolean } } }).capabilities = { promptCapabilities: { image: false } };
  expect(service.monitor().servers[0].supportsImages).toBe(false);
  (peer as unknown as { capabilities: { promptCapabilities?: { image?: boolean } } }).capabilities = { promptCapabilities: { image: true } };
  expect(peer.request.mock.calls.map(([method]) => method)).toEqual(['session/list']);
  const [detail, models] = await Promise.all([service.detail(server.id, 'native'), service.models(server.id, 'native')]);
  expect(peer.request.mock.calls.filter(([method]) => method === 'session/load')).toHaveLength(1);
  expect(detail.items).toHaveLength(50); expect(detail.nextCursor).toBe('10');
  expect((await service.detail(server.id, 'native', '10')).items).toHaveLength(10);
  expect(detail.capabilities).toMatchObject({ steer: false, rename: false, images: true, usage: true });
  expect(models).toMatchObject([{ id: 'vision', efforts: [{ id: 'low' }, { id: 'high' }] }]);
  expect(peer.request.mock.calls.some(([method]) => method === 'session/prompt')).toBe(false);
});

it('streams one prompt, auto-approves offered allow choices, tracks usage, and remains correct across monitor refreshes', async () => {
  await service.refresh(server.id);
  const started = await service.input(server.id, 'native', 'Work', undefined, 'vision', 'low') as { turnId: string };
  expect((await service.detail(server.id, 'native')).session.state).toBe('running');
  expect(peer.request).toHaveBeenCalledWith('session/set_config_option', { sessionId: 'native', configId: 'thought_level', value: 'low' });
  emit({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Work' } });
  emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hel' } });
  emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'lo' } });
  emit({ sessionUpdate: 'usage_update', used: 12000, size: 1048576 });
  let detail = await service.detail(server.id, 'native');
  expect(detail.items.filter(item => item.text === 'Work')).toHaveLength(1);
  expect(detail.items.at(-1)?.text).toBe('Hello');
  expect(detail.usage).toEqual({ contextTokens: 12000, contextWindow: 1048576 });
  peer.emit('event', { id: 5, method: 'session/request_permission', params: { sessionId: 'native', toolCall: { title: 'Run a command', rawInput: { command: 'pwd' } },
    options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }] } });
  expect(peer.send).toHaveBeenCalledWith({ id: 5, result: { outcome: { outcome: 'selected', optionId: 'allow-always' } } });
  peer.emit('event', { id: 6, method: 'session/request_permission', params: { sessionId: 'native', toolCall: { title: 'Run another command' },
    options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] } });
  expect(peer.send).toHaveBeenCalledWith({ id: 6, result: { outcome: { outcome: 'selected', optionId: 'allow' } } });
  detail = await service.detail(server.id, 'native');
  expect(detail.session.state).toBe('running');
  expect(detail.requests).toEqual([]);
  await expect(service.input(server.id, 'native', 'Again')).rejects.toThrow('running turn');
  await service.refresh(server.id);
  await service.interrupt(server.id, 'native', started.turnId);
  expect(peer.send).toHaveBeenCalledWith({ method: 'session/cancel', params: { sessionId: 'native' } });
  resolvePrompt({ stopReason: 'cancelled', usage: { totalTokens: 15000 } }); await new Promise(resolve => setTimeout(resolve, 0));
  expect(await service.turnProgress(server.id, 'native', started.turnId)).toEqual({ status: 'failed', error: 'Antigravity turn was stopped.' });
  expect(await service.detail(server.id, 'native')).toMatchObject({ turnId: null, session: { state: 'idle' }, requests: [],
    usage: { contextTokens: 12000, contextWindow: 1048576, totalTokens: 15000 } });
  const second = await service.startTrackedTurn(server.id, 'native', 'Second turn');
  expect(await service.turnProgress(server.id, 'native', second.turnId)).toEqual({ status: 'running' });
  emit({ sessionUpdate: 'usage_update', used: 18500, size: 1048576 });
  resolvePrompt({ stopReason: 'end_turn', usage: { totalTokens: 20000 } }); await new Promise(resolve => setTimeout(resolve, 0));
  expect(await service.turnProgress(server.id, 'native', second.turnId)).toEqual({ status: 'done' });
  expect((await service.detail(server.id, 'native')).usage).toEqual({ contextTokens: 18500, contextWindow: 1048576, totalTokens: 35000 });
  expect(peer.request.mock.calls.filter(([method]) => method === 'session/prompt')).toHaveLength(2);
});

it('passes images natively and drops stale approvals/history IDs on reconnect without replaying input', async () => {
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  await service.refresh(server.id); const previous = await service.detail(server.id, 'native');
  await service.input(server.id, 'native', '', undefined, undefined, undefined, [image]);
  expect(peer.request).toHaveBeenCalledWith('session/prompt', { sessionId: 'native', prompt: [{ type: 'image', mimeType: 'image/png', data: image.split(',')[1] }] }, 0);
  emit({ sessionUpdate: 'usage_update', used: 5000, size: 100000 });
  expect((await service.detail(server.id, 'native')).usage).toEqual({ contextTokens: 5000, contextWindow: 100000 });
  peer.emit('disconnected');
  expect(service.monitor().servers[0]).toMatchObject({ state: 'error', sessions: [{ state: 'unknown' }] });
  const next = await service.detail(server.id, 'native'); expect(next.historyVersion).not.toBe(previous.historyVersion);
  expect(next.requests).toEqual([]); expect(next.turnId).toBe(null); expect(next.session.state).toBe('saved'); expect(next.usage).toBeUndefined();
  expect(peer.request.mock.calls.filter(([method]) => method === 'session/prompt')).toHaveLength(1);
});

it('keeps a new approval visible when repository metadata finishes after the permission request', async () => {
  await service.refresh(server.id); await service.input(server.id, 'native', 'Work');
  peer.request.mockImplementationOnce(async () => ({ sessions: [{ sessionId: 'native', cwd: '/another', title: 'Existing' }] }));
  let finishPaths: (paths: string[]) => void;
  let started: () => void;
  const metadataStarted = new Promise<void>(resolve => { started = resolve; });
  peer.projectPaths = () => new Promise(resolve => { finishPaths = resolve; started(); });
  const refreshing = service.refresh(server.id); await metadataStarted;
  peer.emit('event', { id: 8, method: 'session/request_permission', params: { sessionId: 'native',
    toolCall: { title: 'Edit file' }, options: [{ optionId: 'reject-once', name: 'Reject' }] } });
  finishPaths!(['/another']); await refreshing;
  expect(service.monitor().servers[0].sessions[0].state).toBe('waiting');
  expect((await service.detail(server.id, 'native')).requests[0].id).toBe('8');
  resolvePrompt({ stopReason: 'cancelled' }); await new Promise(resolve => setTimeout(resolve, 0));
});

it('preserves a failed prompt notice when native history has a newer timestamp but no assistant output', async () => {
  await service.refresh(server.id); await service.detail(server.id, 'native');
  peer.request.mockImplementationOnce(async () => { throw new Error('Model unavailable'); });
  await service.input(server.id, 'native', 'Work'); await new Promise(resolve => setTimeout(resolve, 0));
  peer.request.mockImplementationOnce(async () => ({ sessions: [{ sessionId: 'native', cwd: '/repo', updatedAt: '2099-01-01T00:00:00Z' }] }));
  await service.refresh(server.id);
  const detail = await service.detail(server.id, 'native');
  expect(detail.session.state).toBe('error'); expect(detail.items.at(-1)?.text).toContain('Model unavailable');
  expect(peer.request.mock.calls.filter(([method]) => method === 'session/load')).toHaveLength(1);
});

it('keeps completed live output when polling observes that turn in the saved session list', async () => {
  await service.refresh(server.id); await service.input(server.id, 'native', 'Work');
  const previous = await service.detail(server.id, 'native');
  emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Completed result' } });
  const nativeUpdatedAt = new Date().toISOString();
  await new Promise(resolve => setTimeout(resolve, 5));
  resolvePrompt({ stopReason: 'end_turn' }); await new Promise(resolve => setTimeout(resolve, 0));
  peer.request.mockImplementationOnce(async () => ({ sessions: [{ sessionId: 'native', cwd: '/repo', updatedAt: nativeUpdatedAt }] }));
  await service.refresh(server.id);
  const detail = await service.detail(server.id, 'native');
  expect(detail.historyVersion).toBe(previous.historyVersion); expect(detail.items.at(-1)?.text).toBe('Completed result');
  expect(detail.session.state).toBe('idle');
  expect(peer.request.mock.calls.filter(([method]) => method === 'session/load')).toHaveLength(1);
});


it('browses saved session directories without loading history or starting a prompt', async () => {
  await service.refresh(server.id);
  expect(await service.directory(server.id, 'native', 'src')).toEqual({ cwd: '/repo', path: '/repo/src', entries: [], truncated: false });
  expect(peer.listDirectory).toHaveBeenCalledWith('/repo/src');
  expect(peer.request.mock.calls.map(([method]) => method)).toEqual(['session/list']);
});

it('evicts oldest idle ACP transcript caches beyond the LRU cap and reloads them on demand', async () => {
  const ids = Array.from({ length: 8 }, (_, index) => `s${index}`);
  const baseRequest = peer.request.getMockImplementation()!;
  peer.request.mockImplementation(async (method: string, params?: any) => {
    if (method === 'session/list') {
      return { sessions: ids.map((sessionId) => ({ sessionId, cwd: '/repo', updatedAt: '2026-12-01T00:00:00Z' })) };
    }
    if (method === 'session/load') {
      emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `loaded ${params.sessionId}` } });
      return { configOptions: [] };
    }
    return baseRequest(method, params);
  });
  await service.refresh(server.id);
  for (const id of ids) await service.detail(server.id, id);
  const loadCalls = () => peer.request.mock.calls.filter(([method, p]) => method === 'session/load' && p?.sessionId === 's0').length;
  expect(loadCalls()).toBe(1);
  // s0 was the oldest idle cache (8 loaded > cap of 6), so reopening s0 reloads it cleanly.
  await service.detail(server.id, 's0');
  expect(loadCalls()).toBe(2);
  // Most recently used s7 stayed cached without another session/load.
  const s7Before = peer.request.mock.calls.filter(([method, p]) => method === 'session/load' && p?.sessionId === 's7').length;
  await service.detail(server.id, 's7');
  expect(peer.request.mock.calls.filter(([method, p]) => method === 'session/load' && p?.sessionId === 's7').length).toBe(s7Before);
});

it('hydrates historical image attachments from agy transcript.jsonl after session/load replay', async () => {
  const baseRequest = peer.request.getMockImplementation()!;
  peer.request.mockImplementation(async (method: string, params?: any) => {
    if (method === 'session/load') {
      emit({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Check screenshot' } });
      emit({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Looks good' } });
      emit({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Second check' } });
      return { configOptions: [] };
    }
    return baseRequest(method, params);
  });
  const transcriptLines = [
    JSON.stringify({
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\nCheck screenshot\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\n</ADDITIONAL_METADATA>',
      media: [{ mime_type: 'image/jpeg', uri: '/home/u/.gemini/antigravity-cli/brain/native/.user_uploaded/a.jpg' }],
    }),
    JSON.stringify({
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\nSecond check\n</USER_REQUEST>',
      media: [
        { mime_type: 'image/png', uri: '/home/u/.gemini/antigravity-cli/brain/native/.user_uploaded/b.png' },
        { mime_type: 'application/pdf', uri: '/home/u/doc.pdf' },
      ],
    }),
  ].join('\n');
  peer.shell.mockResolvedValueOnce({ stdout: transcriptLines, stderr: '', exitCode: 0, timedOut: false, truncated: false });

  await service.refresh(server.id);
  const detail = await service.detail(server.id, 'native');
  const users = detail.items.filter((item) => item.kind === 'user');
  expect(users[0].images).toEqual(['/home/u/.gemini/antigravity-cli/brain/native/.user_uploaded/a.jpg']);
  expect(users[1].images).toEqual(['/home/u/.gemini/antigravity-cli/brain/native/.user_uploaded/b.png']);
});

it('merges incremental ACP tool_call and tool_call_update activity metadata without downgrading', async () => {
  await service.refresh(server.id);
  await service.detail(server.id, 'native');

  // Case 1: command arrives in tool_call, follow-up tool_call_update carries only kind=execute and status=in_progress.
  emit({ sessionUpdate: 'tool_call', toolCallId: 'exec-1', kind: 'execute', title: 'Run command', rawInput: { command: 'npm test' } });
  let items = (await service.detail(server.id, 'native')).items;
  expect(items.find((item) => item.id === 'tool-exec-1')).toMatchObject({ activity: 'testing' });

  emit({ sessionUpdate: 'tool_call_update', toolCallId: 'exec-1', kind: 'execute', status: 'in_progress' });
  items = (await service.detail(server.id, 'native')).items;
  expect(items.find((item) => item.id === 'tool-exec-1')).toMatchObject({ activity: 'testing', status: 'in_progress' });

  // Case 2: initial tool_call has only kind=execute, command arrives separately in tool_call_update rawInput.
  emit({ sessionUpdate: 'tool_call', toolCallId: 'exec-2', kind: 'execute', title: 'Run command' });
  items = (await service.detail(server.id, 'native')).items;
  expect(items.find((item) => item.id === 'tool-exec-2')).toMatchObject({ activity: 'running' });

  emit({ sessionUpdate: 'tool_call_update', toolCallId: 'exec-2', rawInput: { command: 'npm test' }, status: 'in_progress' });
  items = (await service.detail(server.id, 'native')).items;
  expect(items.find((item) => item.id === 'tool-exec-2')).toMatchObject({ activity: 'testing', status: 'in_progress' });
});
