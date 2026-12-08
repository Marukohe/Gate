import { Duplex } from 'node:stream';
import { expect, it } from 'vitest';
import { AcpRpc, initializeAcp, type AcpMessage } from '../../acp/rpc.js';
import { createQoderBackend, qoderAdapter } from '../index.js';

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
