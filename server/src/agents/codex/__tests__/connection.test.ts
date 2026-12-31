import { afterEach, beforeEach, expect, it } from 'vitest';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { CodexRpc, ensureCodexDaemon } from '../connection.js';
import { quote } from '../../../ssh.js';

let server: WebSocketServer;
let peer: WebSocket;
let rpc: CodexRpc;
beforeEach(async () => {
  server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  const connected = once(server, 'connection');
  const socket = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  rpc = new CodexRpc(socket, 200);
  [peer] = await connected;
  await once(socket, 'open');
});
afterEach(async () => { rpc.close(); for (const client of server.clients) client.terminate(); await new Promise<void>((r) => server.close(() => r())); });

it('correlates concurrent responses and forwards approvals instead of confusing them with responses', async () => {
  const requests: any[] = [];
  peer.on('message', (data) => {
    requests.push(JSON.parse(data.toString()));
    if (requests.length === 2) {
      peer.send(JSON.stringify({ id: 9, method: 'item/commandExecution/requestApproval', params: { threadId: 'native' } }));
      for (const request of [...requests].reverse()) peer.send(JSON.stringify({ id: request.id, result: request.method }));
    }
  });
  const event = once(rpc, 'event');
  expect(await Promise.all([rpc.request('thread/read'), rpc.request('thread/list')])).toEqual(['thread/read', 'thread/list']);
  expect((await event)[0]).toMatchObject({ id: 9, method: 'item/commandExecution/requestApproval' });
  const reply = once(peer, 'message');
  await rpc.send({ id: 9, result: { decision: 'decline' } });
  expect(JSON.parse((await reply)[0].toString())).toEqual({ id: 9, result: { decision: 'decline' } });
});

it('distinguishes structured authorization failures from other RPC errors with identical text', async () => {
  for (const codexErrorInfo of ['unauthorized', 'usageLimitExceeded', 'modelNotFound', undefined]) {
    const request = once(peer, 'message');
    const result = rpc.request('turn/start').catch(error => error);
    const id = JSON.parse((await request)[0].toString()).id;
    peer.send(JSON.stringify({ id, error: { message: 'Sign in', data: { codexErrorInfo } } }));
    expect((await result).errorCode).toBe(codexErrorInfo === 'unauthorized' ? 'signed_out' : undefined);
  }
});

it('does not replay a turn after timeout or disconnection', async () => {
  const messages: unknown[] = [];
  peer.on('message', (data) => messages.push(JSON.parse(data.toString())));
  await expect(rpc.request('turn/start', { input: [{ type: 'text', text: 'Work' }] })).rejects.toThrow('timed out');
  const pending = rpc.request('turn/start');
  const rejected = expect(pending).rejects.toThrow('connection lost');
  peer.close(); await rejected;
  expect(messages).toHaveLength(2);
});

it('quotes executable paths without shell expansion', () => {
  expect(quote("/path with spaces/it's $(a)`b`/codex")).toBe("'/path with spaces/it'\\''s $(a)`b`/codex'");
});

it('starts the shared daemon when its control socket is missing, but never restarts a running one', async () => {
  const running = JSON.stringify({ status: 'running', socketPath: '/home/me/.codex/app-server-control/app-server-control.sock' });
  const calls: string[] = [];
  let socketMissing = true;
  const run = async (action: string) => {
    calls.push(action);
    if (action === 'start') { socketMissing = false; return '{"status":"started"}'; }
    if (socketMissing) throw new Error('Error: failed to connect to /home/me/.codex/app-server-control/app-server-control.sock\n\nCaused by:\n    No such file or directory (os error 2)');
    return running;
  };
  expect(await ensureCodexDaemon(run)).toMatchObject({ status: 'running' });
  expect(calls).toEqual(['version', 'start', 'version']);
  calls.length = 0;
  await ensureCodexDaemon(run);
  expect(calls).toEqual(['version']);
  await expect(ensureCodexDaemon(async () => { throw new Error('Permission denied'); })).rejects.toThrow('Permission denied');
  await expect(ensureCodexDaemon(async () => { throw new Error("error: unrecognized subcommand 'daemon'"); })).rejects.toThrow('does not support the shared backend');
});
