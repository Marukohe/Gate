import { EventEmitter } from 'node:events';
import type { Client } from 'ssh2';
import { WebSocket } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import * as transport from '../ssh.js';
import { SshError } from '../ssh-error.js';
import { Terminals } from '../terminal/session.js';
import type { Database } from '../db.js';
import type { AgentService } from '../agents/service.js';
import type { Gateways } from '../gateways.js';

function browser() {
  const socket = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN as number, bufferedAmount: 0, send: vi.fn(),
    close(code: number) { socket.readyState = WebSocket.CLOSED; socket.emit('close', code); },
  });
  return { socket, ws: socket as unknown as WebSocket };
}

function fixture() {
  const channel = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), writableLength: 0, write: vi.fn(), setWindow: vi.fn() });
  const ssh = Object.assign(new EventEmitter(), { exec: vi.fn((_command, _options, callback) => callback(null, channel)) });
  const connect = vi.spyOn(transport, 'connectSsh').mockResolvedValue(ssh as unknown as Client);
  const terminals = new Terminals(
    { getServer: () => ({ tool: 'codex' }) } as unknown as Database,
    { workingDirectory: async () => '/repo' } as unknown as AgentService,
    { terminal: () => undefined } as unknown as Gateways,
  );
  const query = (values: Record<string, string> = {}) => new URLSearchParams({
    server: 'server', session: 'thread', cols: '80', rows: '24', ...values,
  });
  return { terminals, channel, connect, query };
}

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it('returns the SSH failure code alongside the terminal error message', async () => {
  const { terminals, connect, query } = fixture();
  connect.mockRejectedValueOnce(new SshError('passphrase_required'));
  const client = browser();
  await terminals.open(client.ws, query());
  expect(JSON.parse(client.socket.send.mock.calls[0][0])).toEqual({
    type: 'error', errorCode: 'passphrase_required', message: expect.any(String),
  });
});

it('resumes the same PTY, replays only missing output, and never replays input', async () => {
  const { terminals, channel, connect, query } = fixture();
  const initial = browser();
  await terminals.open(initial.ws, query());
  const { terminalId } = JSON.parse(initial.socket.send.mock.calls[0][0]);
  const [, signal] = connect.mock.calls[0];
  channel.emit('data', Buffer.from('before'));
  initial.socket.emit('message', Buffer.from('command'), true);
  initial.socket.close(1006);
  expect(signal.aborted).toBe(false);
  channel.emit('data', Buffer.from('while disconnected'));

  const wrong = browser();
  await terminals.open(wrong.ws, query({ session: 'other', resume: terminalId, offset: '6' }));
  expect(JSON.parse(wrong.socket.send.mock.calls[0][0]).type).toBe('error');
  const resumed = browser();
  await terminals.open(resumed.ws, query({ resume: terminalId, offset: '6' }));
  expect(JSON.parse(resumed.socket.send.mock.calls[0][0])).toMatchObject({ terminalId, cwd: '/repo' });
  expect(resumed.socket.send.mock.calls[1][0]).toEqual(Buffer.from('while disconnected'));
  expect(connect).toHaveBeenCalledOnce();
  expect(channel.write.mock.calls).toEqual([[Buffer.from('command')]]);
  resumed.socket.close(1000);
  expect(signal.aborted).toBe(true);
  expect(terminals.busy).toBe(false);
});

it('expires a detached terminal and closes its SSH connection', async () => {
  vi.useFakeTimers();
  const { terminals, connect, query } = fixture();
  const { socket, ws } = browser();
  await terminals.open(ws, query());
  socket.close(1006);
  expect(terminals.busy).toBe(true);
  vi.advanceTimersByTime(60_000);
  expect(connect.mock.calls[0][1].aborted).toBe(true);
  expect(terminals.busy).toBe(false);
});
