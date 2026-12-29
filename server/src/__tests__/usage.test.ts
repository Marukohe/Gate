import { once } from 'node:events';
import type { Server } from 'node:http';
import express from 'express';
import { expect, it, vi } from 'vitest';
import { createDb } from '../db.js';
import { gateAuth } from '../auth.js';
import { Gateways } from '../gateways.js';
import { usageAccount, UsageError } from '../agents/usage-account.js';
import { registerServerRoutes } from '../routes/servers.js';
import type { RouteContext } from '../routes/helpers.js';

it('keeps usage keys stable across machines and separates tools, fields and case-sensitive IDs', () => {
  const first = usageAccount('codex', ['a', 'bc'], 'name@example.com');
  // The same fixture must match on every Node and Bun account Gate.
  expect(first.key).toBe('cd14eb157cce647689378d55d42c8566ce601d8df5b4608987a953fb0e5e4498');
  expect(usageAccount('codex', ['a', 'bc'])).toEqual({ key: first.key });
  expect(usageAccount('qoder', ['a', 'bc']).key).not.toBe(first.key);
  expect(usageAccount('codex', ['ab', 'c']).key).not.toBe(first.key);
  expect(usageAccount('codex', ['A', 'bc']).key).not.toBe(first.key);
});

it('only exposes usage identity on authenticated reads through account and external Gateways', async () => {
  const servers: Server[] = [];
  const listen = async (app: express.Express) => {
    const http = app.listen(0, '127.0.0.1');
    servers.push(http);
    await once(http, 'listening');
    return 'http://127.0.0.1:' + (http.address() as { port: number }).port;
  };
  const db = createDb(':memory:');
  const publish = vi.fn();
  const parent = new Gateways(db, publish);
  let front: Gateways | undefined;
  try {
    const account = usageAccount('codex', ['u', 'w'], 'user@example.com');
    const sample = { account, buckets: [{ id: 'codex', windows: [{ usedPercent: 80 }] }], ageMs: 375 };
    const accountUsage = vi.fn().mockResolvedValue(sample);
    const owner = express().use('/api', gateAuth('test', 'a').router);
    owner.get('/api/monitor', (_req, res) => res.json({ servers: [{ id: 'local', tool: 'codex', state: 'connected', sessions: [] }] }));
    const api = express.Router();
    registerServerRoutes(api, { agents: { accountUsage } } as unknown as RouteContext);
    owner.use('/api', api);
    owner.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) =>
      res.status(400).json({ error: error.message }));
    parent.attachAccount({ id: 'account', name: 'Account', url: await listen(owner), token: 'test', instanceId: 'a' }, () => undefined);
    const relay = express().use('/api', gateAuth('test', 'p').router);
    relay.get('/api/monitor', async (_req, res) => res.json(await parent.monitor(true)));
    relay.use('/api', parent.router());
    db.saveGateway({ id: 'peer', name: 'Peer', url: await listen(relay), token: 'test', instanceId: 'p' });
    front = new Gateways(db, publish);
    const url = await listen(express().use('/api', gateAuth('test', 'f').router, front.router())) + '/api/servers/peer~local/usage';
    const auth = { headers: { Authorization: 'Bearer test' } };
    expect((await fetch(url)).status).toBe(401);
    expect(accountUsage).not.toHaveBeenCalled();
    await front.monitor();
    const res = await fetch(url + '?refresh=1', auth);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual(sample);
    expect(accountUsage).toHaveBeenCalledWith('local', { force: true });
    const outside = JSON.stringify([await front.monitor(), publish.mock.calls]);
    expect(outside).not.toContain(account.key);
    expect(outside).not.toContain(account.label);
    accountUsage.mockResolvedValueOnce({ buckets: [] });
    expect(await (await fetch(url, auth)).json()).toEqual({ buckets: [] });
    accountUsage.mockRejectedValueOnce(new Error(JSON.stringify(account)));
    const error = await fetch(url, auth);
    expect(error.status).toBe(400);
    expect(await error.json()).toEqual({ error: 'Could not read usage. Check the tool connection and sign-in, then retry.' });
    accountUsage.mockRejectedValueOnce(new UsageError('Check the plan.'));
    expect(await (await fetch(url, auth)).json()).toEqual({ error: 'Check the plan.' });
  } finally {
    front?.close();
    parent.close();
    for (const server of servers) { server.close(); server.closeAllConnections(); }
    db.close();
  }
});
