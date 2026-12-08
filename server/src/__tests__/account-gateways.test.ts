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
  peer.get('/api/monitor', (_req, res) => res.json({ servers: [
    { id: 'remote-account', name: 'host', host: 'localhost', port: 0, username: 'me', tool: 'ssh', state: 'connected', sessions: [], hasMore: false },
    { id: 'conn-1', name: 'host', host: 'localhost', port: 0, username: 'me', tool: 'codex', state: 'connected', sessions: [], hasMore: false },
  ] }));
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
    gateways.attachAccount({ id: account.id, name: 'Build box', url, instanceId: 'remote', token: 't' }, () => db.getServer(account.id));
    const { servers, gateways: listed } = await gateways.monitor();
    expect(listed).toEqual([]);
    expect(servers).toEqual([expect.objectContaining({ id: 'conn-1', name: 'Build box', host: 'build.example', port: 2222, sshAccountId: account.id })]);
    expect(servers[0].gatewayId).toBeUndefined();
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
