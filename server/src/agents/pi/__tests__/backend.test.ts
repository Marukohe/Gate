import { EventEmitter } from 'node:events';
import { Duplex } from 'node:stream';
import { expect, it, vi } from 'vitest';
import type { Server } from '../../../types.js';
import { PiBackend } from '../backend.js';
import { PiRpc, type PiConnection } from '../connection.js';

it('frames split Pi records and correlates commands even when replies arrive out of order', async () => {
  const sent: Array<{ type: string; id: string }> = [];
  const stream = new Duplex({ read() {}, write(chunk, _encoding, done) { sent.push(JSON.parse(chunk.toString())); done(); } });
  const client = new PiRpc(stream);
  const event = vi.fn(); client.on('event', event);
  const a = client.request('get_state');
  const b = client.request('get_messages');
  stream.push(JSON.stringify({ type: 'response', id: sent[1].id, command: 'get_messages', success: true, data: 'one\u2028two' }) + '\n');
  stream.push('{"type":"agent_settled","aborted":false}\n');
  stream.push('{"type":"response","id":"gate-1","command":"get_');
  stream.push('state","success":true,"data":{"sessionId":"native"}}\n');
  expect(await b).toBe('one\u2028two'); expect(await a).toEqual({ sessionId: 'native' });
  expect(event).toHaveBeenCalledWith({ type: 'agent_settled', aborted: false });
  const next = client.request('prompt', { message: 'Accepted or uncertain' });
  const rejected = expect(next).rejects.toThrow('connection lost');
  stream.destroy(); await rejected;
  expect(sent.filter(({ type }) => type === 'prompt')).toHaveLength(1);
});

it('continues the same native file, waits for settle and reloads an externally changed session before sending', async () => {
  const file = '/home/dev/.pi/agent/sessions/work/native.jsonl';
  const server: Server = { id: 'server', tool: 'pi', name: 'Dev', host: 'localhost', port: 22,
    username: 'dev', authType: 'privateKey', createdAt: 1 };
  let stamp = '1:200';
  let messages = [{ role: 'user', content: 'Terminal message' }];
  const peer = () => Object.assign(new EventEmitter(), { close: vi.fn(), send: vi.fn(async () => {}),
    request: vi.fn(async (method: string) => {
      if (method === 'get_state') return { sessionFile: file, sessionName: 'Native Pi session' };
      if (method === 'get_messages') return { messages };
      if (method === 'get_session_stats') return { tokens: { total: 10 } };
      if (method === 'prompt') return { disposition: 'started' };
      throw new Error(`Unexpected Pi method ${method}`);
    }) });
  const first = peer(); const second = peer();
  const connection = Object.assign(new EventEmitter(), {
    list: async () => ({ sessions: [{ path: file, cwd: '/work', name: 'Native Pi session', preview: 'Terminal message', updatedAt: 1 }], hasMore: false }),
    projectPaths: async (paths: string[]) => paths, stamp: async () => stamp,
    open: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second), close: vi.fn(),
  });
  const backend = new PiBackend(async () => connection as unknown as PiConnection);
  backend.sync([server]);
  try {
    await backend.refresh(server.id);
    const [{ id, state }] = backend.monitor().servers[0].sessions;
    expect(state).toBe('saved'); expect(connection.open).not.toHaveBeenCalled();
    const [detail, repeat] = await Promise.all([backend.detail(server.id, id), backend.detail(server.id, id)]);
    expect(detail.items).toEqual(repeat.items);
    expect(detail.items[0].text).toBe('Terminal message');
    expect(connection.open).toHaveBeenCalledExactlyOnceWith('/work', file);
    const { turnId } = await backend.input(server.id, id, 'Continue');
    first.emit('event', { type: 'agent_end', willRetry: true });
    expect(await backend.turnProgress(server.id, id, turnId)).toEqual({ status: 'running' });
    first.emit('event', { type: 'extension_ui_request', id: 'confirm', method: 'confirm', title: 'Run?' });
    expect(first.send).toHaveBeenCalledWith({ type: 'extension_ui_response', id: 'confirm', confirmed: true });
    expect(backend.monitor().servers[0].sessions[0].state).toBe('running');
    first.emit('event', { type: 'extension_ui_request', id: 'pick', method: 'select', title: 'Target?', options: ['staging', 'prod'] });
    expect(backend.monitor().servers[0].sessions[0].state).toBe('waiting');
    await backend.answer(server.id, id, 'pick', { decision: '0' });
    expect(first.send).toHaveBeenCalledWith({ type: 'extension_ui_response', id: 'pick', value: 'staging' });
    first.emit('event', { type: 'message_start', message: { role: 'assistant', content: [] } });
    first.emit('event', { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Partial' } });
    expect((await backend.detail(server.id, id)).items.at(-1)?.text).toBe('Partial');
    first.emit('event', { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Final' }] } });
    first.emit('event', { type: 'agent_settled', aborted: false });
    await vi.waitFor(async () => expect(await backend.turnProgress(server.id, id, turnId)).toEqual({ status: 'done' }));
    stamp = '2:400'; messages = [...messages, { role: 'user', content: 'Externally added' }];
    await backend.input(server.id, id, 'Continue after the terminal');
    expect(first.close).toHaveBeenCalledOnce(); expect(connection.open).toHaveBeenCalledTimes(2);
    expect((await backend.detail(server.id, id)).items.at(-1)?.text).toBe('Externally added');
    expect(second.request).toHaveBeenCalledWith('prompt', { message: 'Continue after the terminal', images: [] });
  } finally { backend.close(); }
});

it('forks by cloning the saved file in a separate RPC process that then serves the copy', async () => {
  const file = '/home/dev/.pi/agent/sessions/work/native.jsonl';
  const copy = '/home/dev/.pi/agent/sessions/work/copy.jsonl';
  const server: Server = { id: 'server', tool: 'pi', name: 'Dev', host: 'localhost', port: 22, username: 'dev', authType: 'privateKey', createdAt: 1 };
  let current = file;
  const rpc = Object.assign(new EventEmitter(), { close: vi.fn(), send: vi.fn(async () => {}),
    request: vi.fn(async (method: string) => {
      if (method === 'get_state') return { sessionFile: current, sessionName: 'Native Pi session' };
      if (method === 'clone') { current = copy; return { cancelled: false }; }
      if (method === 'get_messages') return { messages: [{ role: 'user', content: 'Terminal message' }] };
      if (method === 'get_session_stats') return { tokens: { total: 10 } };
      throw new Error(`Unexpected Pi method ${method}`);
    }) });
  const connection = Object.assign(new EventEmitter(), {
    list: async () => ({ sessions: [{ path: file, cwd: '/work', name: 'Native Pi session', preview: 'Terminal message', updatedAt: 1 }], hasMore: false }),
    projectPaths: async (paths: string[]) => paths, stamp: async () => '1:200', open: vi.fn(async () => rpc), close: vi.fn(),
  });
  const backend = new PiBackend(async () => connection as unknown as PiConnection);
  backend.sync([server]);
  try {
    await backend.refresh(server.id);
    const [{ id }] = backend.monitor().servers[0].sessions;
    const session = await backend.fork(server.id, id);
    expect(connection.open).toHaveBeenCalledExactlyOnceWith('/work', file);
    expect(session).toMatchObject({ name: 'Native Pi session', cwd: '/work', state: 'idle' });
    expect(session.id).not.toBe(id);
    const detail = await backend.detail(server.id, session.id);
    expect(detail.items[0].text).toBe('Terminal message');
    expect(detail.capabilities?.fork).toBe(true);
    expect(connection.open).toHaveBeenCalledOnce();
    expect(rpc.request.mock.calls.map(([method]) => method)).not.toContain('prompt');
  } finally { backend.close(); }
});
