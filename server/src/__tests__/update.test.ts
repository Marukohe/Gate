import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { expect, it, vi } from 'vitest';
import { gateAuth } from '../auth.js';
import { createUpdateControl } from '../update.js';

it('acknowledges authenticated updates as JSON and only drains an idle worker', async () => {
  const originalSend = process.send;
  const originalConnected = process.connected;
  const originalListeners = process.listeners('message');
  const send = vi.fn();
  vi.stubEnv('GATE_UPDATE_WORKER', '1');
  process.send = send;
  process.connected = true;
  let busy = true;
  const control = createUpdateControl(() => busy);
  const receive = process.listeners('message').find((listener) => !originalListeners.includes(listener))!;
  const app = express();
  app.use('/api', gateAuth('test-update-token', 'test-worker').router, express.json(), control.router);
  app.post('/api/work', (_req, res) => res.sendStatus(204));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const headers = { Authorization: 'Bearer test-update-token', 'Content-Type': 'application/json' };
  const install = (headers?: Record<string, string>) => fetch(base + '/update', {
    method: 'POST', headers, body: JSON.stringify({ action: 'install' }),
  });
  try {
    expect((await install()).status).toBe(401);
    expect((await install({ ...headers, Origin: 'https://elsewhere.test' })).status).toBe(403);
    receive({
      type: 'gate:update-status', status: { version: '1.4.0', latestVersion: '1.4.1', phase: 'idle' },
    }, undefined);
    const accepted = await install(headers);
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ accepted: true });
    expect(send).toHaveBeenCalledWith({ type: 'gate:install-update' }, expect.any(Function));
    expect((await install(headers)).status).toBe(409);

    receive({ type: 'gate:prepare-update' }, undefined);
    expect(control.draining).toBe(false);
    busy = false;
    receive({ type: 'gate:prepare-update' }, undefined);
    expect(control.draining).toBe(true);
    expect(send).toHaveBeenCalledWith({ type: 'gate:update-ready' }, expect.any(Function));
    expect((await fetch(base + '/work', { method: 'POST', headers })).status).toBe(503);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const listener of process.listeners('message')) {
      if (!originalListeners.includes(listener)) process.off('message', listener);
    }
    process.send = originalSend;
    process.connected = originalConnected;
    vi.unstubAllEnvs();
  }
});
