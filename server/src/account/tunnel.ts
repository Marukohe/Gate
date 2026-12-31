// A loopback HTTP endpoint for one account Gate. Each connection is forwarded to the account Gate's
// Unix socket through an SSH channel, so peer requests and event sockets work unchanged.
import { createServer, type Server as NetServer, type Socket } from 'node:net';
import type { Client } from 'ssh2';
import { SshError } from '../ssh-error.js';
import { acknowledgeSshChannel, openSocket } from './remote.js';

// OpenSSH allows 10 sessions per connection by default (MaxSessions). Stay below it and add connections instead,
// so a busy panel never makes a channel open fail and an open failure means the account Gate is unreachable.
const channelsPerConnection = 8;
type Slot = { client: Promise<Client>; channels: number; closed: boolean };

export class AccountTunnel {
  private listener?: NetServer;
  private slots: Slot[] = [];
  private sockets = new Set<Socket>();
  url = '';

  constructor(private connect: () => Promise<Client>, private socketPath: () => string, private lost: (error: Error) => void,
    private sshStatus?: (failure?: SshError) => void) {}

  async listen() {
    if (this.listener) return this.url;
    const listener = createServer({ noDelay: true }, (socket) => void this.forward(socket));
    this.listener = listener;
    await new Promise<void>((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', () => resolve()));
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('Could not open the account Gate tunnel.');
    this.url = `http://127.0.0.1:${address.port}`;
    return this.url;
  }

  private lease() {
    let slot = this.slots.find((candidate) => !candidate.closed && candidate.channels < channelsPerConnection);
    if (!slot) {
      const created: Slot = { client: this.connect(), channels: 0, closed: false };
      const drop = () => { created.closed = true; this.slots = this.slots.filter((item) => item !== created); };
      created.client.then(ssh => {
        if (created.closed) return;
        ssh.once('close', drop);
        this.sshStatus?.();
      }, error => {
        if (created.closed) return;
        drop();
        // A failed extra connection doesn't make a working account unavailable.
        if (!this.slots.length && error instanceof SshError) this.sshStatus?.(error);
      });
      this.slots.push(created);
      slot = created;
    }
    slot.channels++;
    const current = slot;
    let released = false;
    return { slot: current, release: () => {
      if (released) return;
      released = true;
      current.channels--;
      // Keep one connection warm; close extra ones once they are idle.
      if (!current.channels && this.slots.filter((item) => !item.closed).length > 1) {
        current.closed = true;
        this.slots = this.slots.filter((item) => item !== current);
        void current.client.then((ssh) => ssh.end(), () => {});
      }
    } };
  }

  private async forward(socket: Socket) {
    socket.setNoDelay(true);
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    const { slot, release } = this.lease();
    try {
      const channel = await openSocket(await slot.client, this.socketPath());
      if (socket.destroyed) { channel.close(); release(); return; }
      const flushWindow = acknowledgeSshChannel(channel, () => socket.writableNeedDrain);
      socket.on('drain', flushWindow);
      socket.pipe(channel).pipe(socket);
      channel.on('error', () => socket.destroy());
      channel.once('close', () => { release(); socket.destroy(); });
      socket.once('close', () => channel.close());
    } catch (error) {
      release();
      socket.destroy();
      this.lost(error as Error);
    }
  }

  // Drop the SSH connections so the next request reconnects, for example after the account Gate restarts.
  reset() {
    const slots = this.slots;
    this.slots = [];
    for (const slot of slots) { slot.closed = true; void slot.client.then((ssh) => ssh.end(), () => {}); }
  }

  close() {
    this.listener?.close();
    this.listener = undefined;
    for (const socket of this.sockets) socket.destroy();
    this.reset();
  }
}
