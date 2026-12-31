import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { WebSocketServer } from 'ws';
import { afterEach, expect, it } from 'vitest';
import { createDb } from '../db.js';
import { Gateways } from '../gateways.js';

let http: HttpServer | undefined;
afterEach(() => { http?.close(); http = undefined; });

it('shows account Gate connections as the parent SSH account and routes their requests', async () => {
  const peer = express();
  const seen: string[] = [];
  const remote = [
    { id: 'remote-account', name: 'host', host: 'localhost', port: 0, username: 'me', tool: 'ssh', state: 'connected', sessions: [], hasMore: false },
    { id: 'conn-1', name: 'host', host: 'localhost', port: 0, username: 'me', tool: 'codex', state: 'connected', sessions: [], hasMore: false },
  ];
  let monitorReads = 0;
  peer.get('/api/monitor', (_req, res) => { monitorReads++; res.json({ servers: remote }); });
  peer.get('/api/servers', (_req, res) => res.json([]));
  peer.get('/api/schedules', (_req, res) => res.json({ schedules: [{ id: 's', serverId: 'conn-1' }] }));
  peer.use('/api/servers/:id', (req, res) => { seen.push(req.params.id + req.url); res.json({ ok: true }); });
  http = createServer(peer);
  new WebSocketServer({ server: http });
  await new Promise<void>((resolve) => http!.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  const db = createDb(':memory:');
  const gateways = new Gateways(db, () => {});
  try {
    const account = db.createServer({ name: 'Build box', host: 'build.example', port: 2222, username: 'me', authType: 'privateKey', tool: 'ssh' });
    const lookup = (id?: string) => { const row = id ? db.getServer(id) : undefined; return row?.sshAccountId ? row : db.getServer(account.id); };
    gateways.attachAccount({ id: account.id, name: 'Build box', url, instanceId: 'remote', token: 't' }, lookup);
    const { servers, gateways: listed } = await gateways.monitor();
    expect(listed).toEqual([]);
    expect(servers).toEqual([expect.objectContaining({ id: 'conn-1', name: 'Build box', host: 'build.example', port: 2222, sshAccountId: account.id })]);
    expect(servers[0].gatewayId).toBeUndefined();
    // Between turns the team engine can reuse this snapshot. Normal polls still revalidate.
    const reads = monitorReads;
    expect((await gateways.monitor(false, 3000)).servers).toEqual(servers);
    expect(monitorReads).toBe(reads);
    // Peers read local data only; account Gates serve this Gate's own connections, so they are included.
    expect((await gateways.monitor(true)).servers.map(({ id }) => id)).toEqual(['conn-1']);
    expect(monitorReads).toBe(reads + 1);
    expect((await gateways.schedules(true)).schedules).toEqual([expect.objectContaining({ serverId: 'conn-1' })]);
    // A connection saved here before adoption keeps its owning profile, whose name it displays.
    const other = db.createServer({ name: 'Older profile', host: 'build.example', port: 2222, username: 'me', authType: 'privateKey', tool: 'ssh' });
    const saved = db.createServer({ name: 'Original name', host: 'build.example', port: 2222, username: 'me', authType: 'privateKey', tool: 'agy', sshAccountId: other.id });
    remote.push({ ...remote[1], id: saved.id, tool: 'agy' });
    gateways.attachAccount({ id: account.id, name: 'Build box', url, instanceId: 'remote', token: 't' }, lookup);
    expect((await gateways.monitor()).servers.find((server) => server.id === saved.id))
      .toMatchObject({ name: 'Older profile', sshAccountId: other.id, host: 'build.example' });
    remote.pop();
    gateways.attachAccount({ id: account.id, name: 'Build box', url, instanceId: 'remote', token: 't' }, lookup);
    await gateways.monitor();
    expect((await gateways.schedules()).schedules).toEqual([expect.objectContaining({ serverId: 'conn-1' })]);

    const app = express();
    app.use(express.json());
    app.use('/api', gateways.router());
    app.use('/api', (_req, res) => res.status(418).json({ local: true }));
    const parent = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => parent.once('listening', resolve));
    try {
      const base = `http://127.0.0.1:${(parent.address() as AddressInfo).port}/api`;
      expect((await fetch(`${base}/servers/conn-1/sessions/x`)).status).toBe(200);
      expect(seen).toEqual(['conn-1/sessions/x']);
      expect((await fetch(`${base}/servers/other/sessions/x`)).status).toBe(418);
      expect((await fetch(`${base}/gateways/${account.id}`, { method: 'DELETE' })).status).toBe(404);
    } finally { parent.close(); }
  } finally { gateways.close(); db.close(); }
});

it('forwards login queries, failures and notices through a Gateway and an account Gate, including legacy replies', async () => {
  const remote = express();
  const servers: HttpServer[] = [];
  const serve = async (app: express.Express) => {
    const server = createServer(app);
    servers.push(server);
    new WebSocketServer({ server });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  };
  const db = createDb(':memory:');
  const front = createDb(':memory:');
  const account = db.createServer({ name: 'Test', host: 'box.test', port: 22, username: 'dev', authType: 'privateKey', tool: 'ssh' });
  const middle = new Gateways(db, () => {});
  let gateway: Gateways | undefined;
  let legacy = false;
  const error = () => legacy ? { error: 'Login' } : { error: 'Login', errorCode: 'signed_out' };
  remote.get('/api/monitor', (_req, res) => res.json({ servers: [
    { id: 'local', tool: 'ssh', state: 'connected', sessions: [] },
    { id: 'tool', tool: 'agy', state: 'error', sessions: [], ...error() },
  ] }));
  remote.get('/api/servers/local/ai-tools', (req, res) => {
    if (req.query.login !== '1') return res.sendStatus(400);
    res.json({ tools: [{ id: 'agy', signedIn: false, ...(!legacy && { loginRequired: true }) }] });
  });
  remote.get('/api/servers/tool/sessions/s', (_req, res) => res.json({ items: [{ kind: 'notice', text: 'Login', ...(!legacy && { errorCode: 'signed_out' }) }] }));
  remote.post('/api/servers/tool/sessions/s/input', (_req, res) => res.status(400).json(error()));
  try {
    middle.attachAccount({ id: account.id, name: 'Test', url: await serve(remote), instanceId: 'r', token: 'test' }, () => account);
    const parent = express();
    parent.use('/api', middle.router());
    parent.get('/api/monitor', async (_req, res) => res.json(await middle.monitor(true)));
    front.saveGateway({ id: 'g', name: 'Gateway', url: await serve(parent), instanceId: 'p', token: 'test' });
    gateway = new Gateways(front, () => {});
    const app = express();
    app.use('/api', gateway.router());
    const base = await serve(app) + '/api/servers/g~';
    for (legacy of [false, true]) {
      const { servers: snapshot } = await gateway.monitor();
      expect(snapshot[0]).toMatchObject({ id: 'g~tool', ...error() });
      expect(snapshot[0].errorCode).toBe(legacy ? undefined : 'signed_out');
      const info = await (await fetch(base + account.id + '/ai-tools?login=1')).json();
      expect(info).toEqual({ tools: [{ id: 'agy', signedIn: false, ...(!legacy && { loginRequired: true }) }] });
      const url = base + 'tool/sessions/s';
      expect(await (await fetch(url)).json()).toEqual({ items: [{ kind: 'notice', text: 'Login', ...(!legacy && { errorCode: 'signed_out' }) }] });
      const response = await fetch(url + '/input', { method: 'POST' });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual(error());
    }
  } finally {
    gateway?.close(); middle.close();
    for (const server of servers) server.close();
    db.close(); front.close();
  }
});

it('qualifies and deduplicates unavailable schedule sources while keeping schedules from older Gates', async () => {
  const db = createDb(':memory:');
  const servers: HttpServer[] = [];
  let gateways: Gateways | undefined;
  const addPeer = async (name: string, body?: object) => {
    const peer = express();
    peer.get('/api/schedules', (req, res) => {
      if (req.query.local !== '1') return res.sendStatus(400);
      if (!body) return res.sendStatus(503);
      res.json(body);
    });
    const server = createServer(peer);
    servers.push(server);
    new WebSocketServer({ server });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    db.saveGateway({ id: name, name, url, token: 'test', instanceId: name });
  };
  try {
    await addPeer('East', { schedules: [], unavailable: ['Office box', 'Build box', 'Office box'] });
    await addPeer('Invalid', { schedules: [], unavailable: [null] });
    await addPeer('Legacy', { schedules: [{ id: 'old', serverId: 'conn' }] });
    await addPeer('Offline');
    await addPeer('West', { schedules: [{ id: 'new', serverId: 'conn' }], unavailable: ['Office box'] });
    gateways = new Gateways(db, () => {});
    expect(await gateways.schedules()).toEqual({
      schedules: [{ id: 'old', serverId: 'Legacy~conn' }, { id: 'new', serverId: 'West~conn' }],
      unavailable: ['Office box · East', 'Build box · East', 'Invalid', 'Offline', 'Office box · West'],
    });
    expect(await gateways.schedules(true)).toEqual({ schedules: [], unavailable: [] });
  } finally {
    gateways?.close();
    for (const server of servers) server.close();
    db.close();
  }
});

it('retries idempotent GET once when a peer drops a pooled connection, but never replays failed POST writes', async () => {
  let getAttempts = 0;
  let postAttempts = 0;
  const peer = express();
  peer.get('/api/monitor', (_req, res) => res.json({
    servers: [{ id: 'conn-1', name: 'office', host: 'office', port: 22, username: 'me', tool: 'codex', state: 'connected', sessions: [], hasMore: false }],
  }));
  peer.get('/api/servers/:id/sessions/:thread', (_req, res) => {
    getAttempts++;
    // Simulate a keep-alive close race on the first attempt of the second GET.
    if (getAttempts === 2) { res.socket?.destroy(); return; }
    res.json({ ok: true, attempts: getAttempts });
  });
  peer.post('/api/servers/:id/sessions/:thread/input', (_req, res) => {
    postAttempts++;
    res.socket?.destroy();
  });
  http = createServer(peer);
  new WebSocketServer({ server: http });
  await new Promise<void>((resolve) => http!.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

  const db = createDb(':memory:');
  const gateways = new Gateways(db, () => {});
  try {
    const account = db.createServer({ name: 'office', host: 'office', port: 22, username: 'me', authType: 'privateKey', tool: 'ssh' });
    gateways.attachAccount({ id: account.id, name: 'office', url, instanceId: 'office-id', token: 't' }, () => db.getServer(account.id));
    await gateways.monitor();

    const app = express();
    app.use(express.json());
    app.use('/api', gateways.router());
    const parent = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => parent.once('listening', resolve));
    try {
      const base = `http://127.0.0.1:${(parent.address() as AddressInfo).port}/api`;
      // First GET warms the keep-alive pool.
      expect((await fetch(`${base}/servers/conn-1/sessions/x`)).status).toBe(200);
      // Second GET hits the dropped socket on attempt 2, retries once on a fresh socket (attempt 3), and succeeds.
      const retried = await fetch(`${base}/servers/conn-1/sessions/x`);
      expect(retried.status).toBe(200);
      expect(await retried.json()).toEqual({ ok: true, attempts: 3 });
      // POST write must never be replayed on disconnect.
      const failedPost = await fetch(`${base}/servers/conn-1/sessions/x/input`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hello' }),
      });
      expect(failedPost.status).toBe(502);
      expect(postAttempts).toBe(1);
    } finally { parent.close(); }
  } finally { gateways.close(); db.close(); }
});
