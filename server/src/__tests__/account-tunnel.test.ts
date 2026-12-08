import { EventEmitter } from 'node:events';
import { connect } from 'node:net';
import { PassThrough } from 'node:stream';
import type { Client } from 'ssh2';
import { expect, it, vi } from 'vitest';
import { AccountTunnel } from '../account/tunnel.js';

// A fake SSH connection that enforces OpenSSH's default limit of 10 sessions.
function fakeSsh() {
  const client = Object.assign(new EventEmitter(), { open: 0, end: vi.fn(),
    openssh_forwardOutStreamLocal(_path: string, done: (error: Error | undefined, stream: unknown) => void) {
      if (client.open >= 10) { done(new Error('(SSH) Channel open failure: open failed'), undefined); return; }
      client.open++;
      const channel = Object.assign(new PassThrough(), { close() { channel.destroy(); } });
      channel.once('close', () => { client.open--; });
      done(undefined, channel);
    } });
  return client;
}

it('spreads channels across SSH connections below the session limit', async () => {
  const clients: ReturnType<typeof fakeSsh>[] = [];
  const lost = vi.fn();
  const tunnel = new AccountTunnel(async () => { const client = fakeSsh(); clients.push(client); return client as unknown as Client; },
    () => '/gate.sock', lost);
  const url = new URL(await tunnel.listen());
  try {
    const sockets = await Promise.all(Array.from({ length: 20 }, () => new Promise<ReturnType<typeof connect>>((resolve) => {
      const socket = connect(Number(url.port), '127.0.0.1', () => resolve(socket));
    })));
    await vi.waitFor(() => expect(clients.reduce((sum, client) => sum + client.open, 0)).toBe(20));
    expect(clients.length).toBe(3);
    expect(Math.max(...clients.map((client) => client.open))).toBeLessThanOrEqual(8);
    expect(lost).not.toHaveBeenCalled();
    for (const socket of sockets) socket.destroy();
    // Extra connections close once idle; one stays for the next request.
    await vi.waitFor(() => expect(clients.filter((client) => client.end.mock.calls.length).length).toBe(2));
  } finally { tunnel.close(); }
});
