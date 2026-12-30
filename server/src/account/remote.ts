// Talk to an account Gate's private Unix socket through an existing SSH connection.
import type { Client, ClientChannel } from 'ssh2';

// OpenSSH sshd leaves Nagle enabled on non-interactive direct-streamlocal connections, while ssh2
// only sends SSH_MSG_CHANNEL_WINDOW_ADJUST after 1 MiB of its 2 MiB window is consumed. On loopback
// (MSS 65483 B) or small multi-frame writes, sshd's 32 KiB channel packets stall for Linux's 40 ms
// delayed-ACK timeout waiting for Packet #1 to be ACKed. Coalescing an immediate window-adjust
// over the TCP_NODELAY SSH socket piggybacks the TCP ACK in the same tick without breaking flow control.
interface Ssh2ChannelInternals {
  _client?: { _protocol?: { channelWindowAdjust?(id: number, amount: number): void } };
  _waitChanDrain?: boolean;
  incoming?: { window: number };
  outgoing?: { id: number; state: string };
}

export function acknowledgeSshChannel(channel: ClientChannel, isBackpressured?: () => boolean): () => void {
  const ssh = channel as unknown as Ssh2ChannelInternals;
  const initialWindow = ssh.incoming?.window;
  if (typeof initialWindow !== 'number' || initialWindow <= 0) return () => {};
  if (typeof ssh._client?._protocol?.channelWindowAdjust !== 'function') return () => {};
  let scheduled = false;
  const flush = () => {
    scheduled = false;
    if (ssh.outgoing?.state !== 'open' || ssh._waitChanDrain || isBackpressured?.()) return;
    const incoming = ssh.incoming;
    const proto = ssh._client?._protocol;
    if (!incoming || typeof proto?.channelWindowAdjust !== 'function') return;
    const amount = initialWindow - incoming.window;
    if (amount <= 0) return;
    incoming.window += amount;
    proto.channelWindowAdjust(ssh.outgoing.id, amount);
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(flush);
  };
  channel.on('data', schedule);
  return schedule;
}

export function openSocket(ssh: Client, path: string) {
  return new Promise<ClientChannel>((resolve, reject) =>
    ssh.openssh_forwardOutStreamLocal(path, (error, stream) => error ? reject(error) : resolve(stream)));
}

// A minimal HTTP/1.0 exchange keeps health checks independent of the runtime's HTTP client.
export async function socketJson<T>(
  ssh: Client,
  path: string,
  token: string,
  route: string,
  timeout = 5_000,
  maxBytes = 1024 * 1024,
): Promise<T> {
  const stream = await openSocket(ssh, path);
  acknowledgeSshChannel(stream);
  return new Promise<T>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => { stream.close(); reject(new Error('Account Gate did not respond.')); }, timeout);
    stream.on('data', (data: Buffer) => {
      size += data.length;
      if (size > maxBytes) { stream.close(); reject(new Error('Unexpected account Gate response size.')); }
      else chunks.push(data);
    });
    stream.on('error', (error: Error) => { clearTimeout(timer); reject(error); });
    // The server closes after an HTTP/1.0 response; an SSH channel closes once both sides have ended.
    stream.once('end', () => stream.end());
    stream.on('close', () => {
      clearTimeout(timer);
      const response = Buffer.concat(chunks).toString();
      const status = Number(/^HTTP\/1\.[01] (\d{3})/.exec(response)?.[1]);
      const body = response.slice(response.indexOf('\r\n\r\n') + 4);
      if (status !== 200) {
        let detail = '';
        try {
          const parsed = JSON.parse(body) as { error?: unknown };
          if (typeof parsed?.error === 'string' && parsed.error.trim()) detail = `: ${parsed.error.trim()}`;
        } catch { /* Non-JSON error body. */ }
        reject(new Error(`Account Gate returned HTTP ${status || 'error'}${detail}.`));
        return;
      }
      try { resolve(JSON.parse(body) as T); } catch { reject(new Error('Invalid account Gate response.')); }
    });
    // Do not half-close: Node HTTP servers drop a connection once the client ends its side.
    stream.write(`GET ${route} HTTP/1.0\r\nHost: gate\r\nAuthorization: Bearer ${token}\r\nAccept-Encoding: identity\r\n\r\n`);
  });
}
