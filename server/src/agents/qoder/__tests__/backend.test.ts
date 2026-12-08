import { Duplex } from 'node:stream';
import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { createDb } from '../../../db.js';
import { SessionDirectoryRequired } from '../../backend.js';
import { AcpRpc, initializeAcp, type AcpMessage } from '../../acp/rpc.js';
import { createQoderBackend, qoderAdapter } from '../index.js';
import { lookupQoderDirectory } from '../directory.js';

it('keeps the Qoder connection usable when account credits block a prompt', async () => {
  const failure = 'inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?client=qoder"}';
  const methods: string[] = [];
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, done) {
      const { id, method } = JSON.parse(chunk.toString()) as AcpMessage;
      if (method) methods.push(method);
      const reply = (message: AcpMessage) => this.push(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
      switch (method) {
        case 'initialize':
          reply({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } } } });
          break;
        case 'session/list':
          reply({ id, result: { sessions: [{ sessionId: 'older', cwd: '/repo' }] } });
          break;
        case 'session/load':
          reply({ id, result: {} });
          break;
        case 'session/new':
          reply({ id, result: { sessionId: 'new' } });
          break;
        case 'session/prompt':
          reply({ method: 'session/update', params: { sessionId: 'new', update: {
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '[Error] ' + failure },
          } } });
          reply({ id, error: { code: 500, message: failure } });
          break;
      }
      done();
    },
  });
  const backend = createQoderBackend(() => initializeAcp(new AcpRpc(stream), 'Qoder CLI'));
  backend.sync([{ id: 'server', name: 'Dev', host: 'localhost', port: 22, username: 'me',
    authType: 'privateKey', tool: 'qoder', createdAt: 1 }]);
  try {
    const created = await backend.create('server', '/repo');
    const { turnId } = await backend.input('server', created.id, 'Reply with OK.');
    const error = 'Qoder could not run this turn. Check your available credits and plan at qoder.com.';
    await expect.poll(() => backend.turnProgress('server', created.id, turnId)).toEqual({ status: 'failed', error });
    const detail = await backend.detail('server', created.id);
    expect(detail.turnId).toBeNull();
    expect(detail.items.map(({ kind, text }) => [kind, text])).toEqual([
      ['user', 'Reply with OK.'], ['notice', 'Turn failed: ' + error],
    ]);
    expect((await backend.detail('server', 'older')).session.id).toBe('older');
    expect(backend.monitor().servers[0].state).toBe('connected');
    expect(methods.filter(method => method === 'session/prompt')).toHaveLength(1);
    expect(qoderAdapter.installer?.optionalLogin?.signedIn('{"logged_in":true}')).toBe(true);
  } finally { backend.close(); }
});

it('reopens a Qoder session with missing cwd and remembers the working folder across restarts', async () => {
  const db = createDb(':memory:');
  const server = db.createServer({ name: 'Dev', host: 'localhost', port: 22, username: 'me',
    authType: 'privateKey', tool: 'qoder' });
  const attempts: string[] = [];
  const rpc = Object.assign(new EventEmitter(), {
    close() {}, capabilities: {}, projectPaths: async (paths: string[]) => paths,
    listFolders: async () => ({ path: '/home/me', folders: [], truncated: false }),
    async request(method: string, params: { cwd?: string; sessionId?: string }) {
      if (method === 'session/list') return { sessions: [{ sessionId: 'saved', cwd: '' }] };
      if (method !== 'session/load') throw new Error('Unexpected RPC: ' + method);
      attempts.push(params.cwd!);
      if (params.cwd !== '/repo') throw new Error('Invalid session identifier "saved".');
      rpc.emit('event', { method: 'session/update', params: { sessionId: 'saved',
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Original prompt' } } } });
      return { models: { currentModelId: 'flash', availableModels: [{ modelId: 'flash', name: 'Flash' }] } };
    },
  });
  const connect = async () => rpc as unknown as AcpRpc;
  let backend = createQoderBackend(connect, db);
  try {
    backend.sync([server]);
    await expect(backend.detail(server.id, 'saved')).rejects.toBeInstanceOf(SessionDirectoryRequired);
    await expect(backend.models(server.id, 'saved')).rejects.toBeInstanceOf(SessionDirectoryRequired);
    expect(attempts).toEqual(['/home/me']);
    await expect(backend.recoverSession(server.id, 'saved', '/wrong')).rejects.toThrow('selected folder');
    expect(db.qoderSessionDirectory(server.id, 'saved')).toBeUndefined();
    await backend.recoverSession(server.id, 'saved', '/repo');
    expect((await backend.detail(server.id, 'saved')).items.map(item => item.text)).toEqual(['Original prompt']);
    expect((await backend.models(server.id, 'saved'))[0].id).toBe('flash');
    backend.close();

    backend = createQoderBackend(connect, db);
    backend.sync([server]);
    expect((await backend.detail(server.id, 'saved')).session.cwd).toBe('/repo');
    expect(attempts).toEqual(['/home/me', '/wrong', '/repo', '/repo']);
  } finally { backend.close(); db.close(); }
});

it('uses the SSH shell and Qoder metadata to recover a directory without a remote JavaScript runtime', async () => {
  const path = '/home/me/.qoder/projects/-repo/saved/state.json';
  const runTool = vi.fn(async () => `gate-qoder-state:${path}`);
  const readFile = vi.fn(async () => Buffer.from(JSON.stringify({ sessionId: 'saved',
    workspaceDirectories: ['/home/me/.qoder/projects/-repo', '/unrelated', '/repo'],
  })));
  const request = vi.fn(async (_method, { cwd }) => ({ sessions: cwd === '/repo' ? [{ sessionId: 'saved' }] : [] }));
  const rpc = { runTool, readFile, request } as unknown as Pick<AcpRpc, 'runTool' | 'readFile' | 'request'>;

  expect(await lookupQoderDirectory(rpc, 'saved')).toBe('/repo');
  expect(runTool).toHaveBeenCalledOnce();
  expect(runTool.mock.calls[0]).toEqual([['-c', expect.stringContaining('state.json'), 'qoder-session-state', 'saved'],
    5_000, { executable: '/bin/sh', stdin: '', useToolDirectory: false }]);
  expect(readFile).toHaveBeenCalledWith(path, 64 * 1024);
  expect(request.mock.calls.map(([, options]) => options.cwd)).toEqual(['/unrelated', '/repo']);
});
