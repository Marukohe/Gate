// A loopback HTTP endpoint for one account Gate. Each connection is forwarded to the account Gate's
// Unix socket over a shared SSH connection, so peer requests and event sockets work unchanged.
import { createServer, type Server as NetServer, type Socket } from 'node:net';
import type { Client } from 'ssh2';
import { openSocket } from './remote.js';

export class AccountTunnel {
  private listener?: NetServer;
  private client?: Promise<Client>;
  private sockets = new Set<Socket>();
  url = '';

  constructor(private connect: () => Promise<Client>, private socketPath: () => string, private lost: (error: Error) => void) {}

  async listen() {
    if (this.listener) return this.url;
    const listener = createServer((socket) => void this.forward(socket));
    this.listener = listener;
    await new Promise<void>((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', () => resolve()));
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Could not open the account Gate tunnel.');
    this.url = `http://127.0.0.1:${address.port}`;
    return this.url;
  }

  private ssh() {
    if (!this.client) {
      const pending = this.connect();
      this.client = pending;
      pending.then((ssh) => ssh.once('close', () => { if (this.client === pending) this.client = undefined; }),
        () => { if (this.client === pending) this.client = undefined; });
    }
    return this.client;
  }

  private async forward(socket: Socket) {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    try {
      const channel = await openSocket(await this.ssh(), this.socketPath());
      if (socket.destroyed) { channel.close(); return; }
      socket.pipe(channel).pipe(socket);
      channel.on('error', () => socket.destroy());
      channel.once('close', () => socket.destroy());
      socket.once('close', () => channel.close());
    } catch (error) {
      socket.destroy();
      this.lost(error as Error);
    }
  }

  // Drop the SSH connection so the next request reconnects, for example after the account Gate restarts.
  reset() {
    const client = this.client;
    this.client = undefined;
    void client?.then((ssh) => ssh.end(), () => {});
  }

  close() {
    this.listener?.close();
    this.listener = undefined;
    for (const socket of this.sockets) socket.destroy();
    this.reset();
  }
}
