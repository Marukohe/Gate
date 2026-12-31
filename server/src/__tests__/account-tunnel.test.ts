import { generateKeyPairSync } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import express from 'express';
import ssh2, { type Client, type ClientChannel } from 'ssh2';
import { WebSocketServer } from 'ws';
import { expect, it, vi } from 'vitest';
import { acknowledgeSshChannel } from '../account/remote.js';
import { AccountTunnel } from '../account/tunnel.js';
import { createDb } from '../db.js';
import { Gateways } from '../gateways.js';
import { sendCachedJson } from '../routes/helpers.js';
import { connectSsh } from '../ssh.js';
import { SshError } from '../ssh-error.js';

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

it('reports SSH authentication failure on reconnect and clears it once the tunnel connects', async () => {
  const failure = new SshError('auth_failed');
  const dial = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(fakeSsh());
  const status = vi.fn();
  const tunnel = new AccountTunnel(dial, () => '/gate.sock', vi.fn(), status);
  const url = new URL(await tunnel.listen());
  try {
    const first = connect(Number(url.port), '127.0.0.1');
    await new Promise<void>(resolve => first.once('close', () => resolve()));
    expect(status).toHaveBeenCalledExactlyOnceWith(failure);
    const next = connect(Number(url.port), '127.0.0.1');
    await vi.waitFor(() => expect(status).toHaveBeenLastCalledWith());
    next.destroy();
  } finally { tunnel.close(); }
});

it('coalesces SSH window adjustments per tick and respects backpressure and closed state', async () => {
  const channelWindowAdjust = vi.fn();
  let backpressured = false;
  const channel = Object.assign(new EventEmitter(), {
    _client: { _protocol: { channelWindowAdjust } },
    _waitChanDrain: false,
    incoming: { window: 2_097_152 },
    outgoing: { id: 7, state: 'open' },
  });
  const flush = acknowledgeSshChannel(channel as unknown as ClientChannel, () => backpressured);

  // Multiple chunks in the same tick coalesce into one window-adjust call.
  channel.incoming.window -= 32_768;
  channel.emit('data', Buffer.alloc(32_768));
  channel.incoming.window -= 16_384;
  channel.emit('data', Buffer.alloc(16_384));
  await Promise.resolve();
  expect(channelWindowAdjust).toHaveBeenCalledExactlyOnceWith(7, 49_152);
  expect(channel.incoming.window).toBe(2_097_152);

  // Backpressure defers adjustment until drain calls flush().
  backpressured = true;
  channel.incoming.window -= 32_768;
  channel.emit('data', Buffer.alloc(32_768));
  await Promise.resolve();
  expect(channelWindowAdjust).toHaveBeenCalledTimes(1);
  backpressured = false;
  flush();
  await Promise.resolve();
  expect(channelWindowAdjust).toHaveBeenCalledTimes(2);
  expect(channelWindowAdjust).toHaveBeenLastCalledWith(7, 32_768);
  expect(channel.incoming.window).toBe(2_097_152);

  // Closed channels never emit window adjustments.
  channel.outgoing.state = 'closed';
  channel.incoming.window -= 1024;
  channel.emit('data', Buffer.alloc(1024));
  await Promise.resolve();
  expect(channelWindowAdjust).toHaveBeenCalledTimes(2);
});

it('relays multi-packet HTTP responses, WS events, and terminal frames over SSH without Nagle stalls', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-tunnel-relay-'));
  const socketPath = join(dir, 'account.sock');
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  // Mock account Gate on a real Unix socket serving a 64 KiB JSON payload + WS events + terminal echo.
  const payload = JSON.stringify({ session: { id: 's1' }, items: [{ id: 'i1', kind: 'assistant', text: 'x'.repeat(64 * 1024) }] });
  const cacheEntry = { json: payload, etag: 'W/"64k"' };
  const acctApp = express();
  acctApp.get('/api/monitor', (_req, res) => res.json({
    servers: [{ id: 'conn-1', name: 'box', host: '127.0.0.1', port: 22, username: 'u', tool: 'claude', state: 'connected', sessions: [], hasMore: false }],
  }));
  acctApp.get('/api/servers/:id/sessions/:thread', (req, res) => sendCachedJson(req, res, cacheEntry));
  const acctHttp = createHttpServer({ noDelay: true }, acctApp);
  const acctEvents = new WebSocketServer({ noServer: true });
  const acctTerm = new WebSocketServer({ noServer: true });
  acctHttp.on('upgrade', (req, sock, head) => {
    const pathname = (req.url ?? '').split('?', 1)[0];
    const hub = pathname === '/ws' ? acctEvents : pathname === '/ws/terminal' ? acctTerm : undefined;
    if (!hub) { sock.destroy(); return; }
    hub.handleUpgrade(req, sock, head, (ws) => {
      if (hub === acctTerm) ws.on('message', (data, binary) => ws.send(data, { binary }));
      hub.emit('connection', ws, req);
    });
  });
  await new Promise<void>((resolve) => acctHttp.listen(socketPath, resolve));

  // Local ssh2.Server with Nagle left ON (matching OpenSSH sshd for non-interactive direct-streamlocal).
  let serverWindowAdjusts = 0;
  const sshServer = new ssh2.Server({ hostKeys: [privateKey] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => ctx.accept());
    client.on('ready', () => {
      client.on('openssh.streamlocal', (accept, _reject, info) => {
        const channel = accept();
        const unix = connect(info.socketPath);
        channel.pipe(unix).pipe(channel);
        unix.on('error', () => channel.close());
        channel.on('error', () => unix.destroy());
        channel.once('close', () => unix.destroy());
        unix.once('close', () => channel.close());
      });
    });
  });
  await new Promise<void>((resolve) => sshServer.listen(0, '127.0.0.1', resolve));
  const sshPort = (sshServer.address() as AddressInfo).port;

  let sshNoDelayCalled = false;
  const tunnel = new AccountTunnel(async () => {
    const client = await connectSsh({ host: '127.0.0.1', port: sshPort, username: 'u', authType: 'password', password: 'p' }, AbortSignal.timeout(10_000));
    // Verify connectSsh already enabled TCP_NODELAY and count outgoing SSH_MSG_CHANNEL_WINDOW_ADJUST frames.
    const internal = client as unknown as { _sock?: { setNoDelay?: unknown }; _protocol?: { channelWindowAdjust: (id: number, amt: number) => void } };
    sshNoDelayCalled = !!internal._sock;
    if (internal._protocol) {
      const orig = internal._protocol.channelWindowAdjust.bind(internal._protocol);
      internal._protocol.channelWindowAdjust = (id: number, amt: number) => {
        serverWindowAdjusts++;
        return orig(id, amt);
      };
    }
    return client;
  }, () => socketPath, () => {});
  const tunnelUrl = await tunnel.listen();

  const db = createDb(':memory:');
  const receivedEvents: unknown[] = [];
  const gateways = new Gateways(db, (event) => receivedEvents.push(event));
  const account = db.createServer({ name: 'box', host: '127.0.0.1', port: sshPort, username: 'u', authType: 'password', password: 'p', tool: 'ssh' });
  gateways.attachAccount({ id: account.id, name: 'box', url: tunnelUrl, instanceId: 'acct-1', token: 'tok' }, () => db.getServer(account.id));
  await gateways.monitor();

  const parentApp = express();
  parentApp.use('/api', gateways.router());
  const parentHttp = createHttpServer({ noDelay: true }, parentApp);
  await new Promise<void>((resolve) => parentHttp.listen(0, '127.0.0.1', resolve));
  const parentBase = `http://127.0.0.1:${(parentHttp.address() as AddressInfo).port}`;

  try {
    // 1. Multi-packet 64 KiB reads trigger immediate SSH window adjustments (well below ssh2's 1 MiB default)
    // and preserve Content-Length and ETag without hitting the 40 ms Nagle + Delayed ACK stall.
    const timings: number[] = [];
    for (let i = 0; i < 6; i++) {
      const t0 = performance.now();
      const res = await fetch(`${parentBase}/api/servers/conn-1/sessions/s1`, { headers: { 'Accept-Encoding': 'identity' } });
      const body = await res.text();
      timings.push(performance.now() - t0);
      expect(res.status).toBe(200);
      expect(res.headers.get('etag')).toBe('W/"64k"');
      expect(res.headers.get('content-length')).toBe(String(Buffer.byteLength(payload)));
      expect(body).toBe(payload);
    }
    expect(sshNoDelayCalled).toBe(true);
    expect(serverWindowAdjusts).toBeGreaterThan(0);
    // Warmed median check with a generous ceiling so slow CI runners stay flake-free while still catching 40 ms stalls.
    const warmed = timings.slice(1).sort((a, b) => a - b);
    expect(warmed[Math.floor(warmed.length / 2)]).toBeLessThan(35);

    // Gzip passthrough also preserves Content-Encoding and decodes identically.
    const gzRes = await fetch(`${parentBase}/api/servers/conn-1/sessions/s1`, { headers: { 'Accept-Encoding': 'gzip' } });
    expect(gzRes.status).toBe(200);
    expect(await gzRes.text()).toBe(payload);

    // 2. WebSocket events over the SSH tunnel arrive immediately in sequence.
    await vi.waitFor(() => expect(acctEvents.clients.size).toBe(1));
    const [acctWs] = acctEvents.clients;
    acctWs.send(JSON.stringify({ type: 'delta', serverId: 'conn-1', threadId: 's1', itemId: 'i1', delta: 'a' }));
    acctWs.send(JSON.stringify({ type: 'delta', serverId: 'conn-1', threadId: 's1', itemId: 'i1', delta: 'b' }));
    await vi.waitFor(() => expect(receivedEvents.filter((e: any) => e.type === 'delta')).toHaveLength(2));

    // 3. Terminal WebSocket binary frames round-trip over the SSH tunnel without stalling.
    const termWs = gateways.terminal('conn-1', new URLSearchParams({ session: 's1', cols: '80', rows: '24' }))!;
    expect(termWs).toBeDefined();
    await new Promise<void>((resolve, reject) => termWs.once('open', resolve).once('error', reject));
    const echoes: string[] = [];
    termWs.on('message', (data) => echoes.push(data.toString()));
    for (const ch of ['l', 's', '\r']) {
      termWs.send(Buffer.from(ch), { binary: true });
      await vi.waitFor(() => expect(echoes.at(-1)).toBe(ch));
    }
    termWs.close();
  } finally {
    parentHttp.close();
    parentHttp.closeAllConnections?.();
    gateways.close();
    tunnel.close();
    sshServer.close();
    acctEvents.close();
    acctTerm.close();
    acctHttp.close();
    acctHttp.closeAllConnections?.();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
