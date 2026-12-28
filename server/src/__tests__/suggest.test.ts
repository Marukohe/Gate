import { once } from 'node:events';
import type { Server } from 'node:http';
import express from 'express';
import { expect, it, vi } from 'vitest';
import { createDb } from '../db.js';
import { Gateways } from '../gateways.js';
import type { RouteContext } from '../routes/helpers.js';
import { registerSessionRoutes } from '../routes/sessions.js';

it('forwards suggestion capability, input and cancellation across both hops without retrying a lost response', async () => {
  const listeners: Server[] = [];
  const listen = async (app: express.Express) => {
    const http = app.listen(0, '127.0.0.1');
    listeners.push(http);
    await once(http, 'listening');
    return `http://127.0.0.1:${(http.address() as { port: number }).port}`;
  };
  const db = createDb(':memory:');
  const parent = new Gateways(db, () => {});
  let front: Gateways | undefined;
  const isolatedSuggestion = vi.fn(async (_id: string, prompt: string, signal: AbortSignal) => {
    if (prompt === 'wait') await once(signal, 'abort');
    return 'answer';
  });
  try {
    const owner = express().use(express.json());
    owner.get('/api/monitor', (_req, res) => res.json({ servers: [
      { id: 'local', tool: 'claude', state: 'connected', supportsSuggestions: true, sessions: [] },
    ] }));
    const api = express.Router();
    const lost = vi.fn();
    api.use((req, res, next) => {
      if (req.body?.prompt === 'lost') { lost(); res.destroy(); return; }
      next();
    });
    registerSessionRoutes(api, { agents: { isolatedSuggestion } } as unknown as RouteContext);
    owner.use('/api', api);
    parent.attachAccount({ id: 'account', name: 'Account', url: await listen(owner), token: 'test', instanceId: 'a' }, () => undefined);
    const relay = express().use(express.json());
    relay.get('/api/monitor', async (_req, res) => res.json(await parent.monitor(true)));
    relay.use('/api', parent.router());
    db.saveGateway({ id: 'peer', name: 'Peer', url: await listen(relay), token: 'test', instanceId: 'p' });
    front = new Gateways(db, () => {});
    expect((await front.monitor()).servers).toMatchObject([{ id: 'peer~local', supportsSuggestions: true }]);
    const url = await listen(express().use(express.json()).use('/api', front.router()));
    const send = (prompt: string, signal?: AbortSignal) => fetch(url + '/api/servers/peer~local/suggest', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt }), signal,
    });
    expect(await (await send('plan')).json()).toEqual({ result: 'answer' });
    expect(isolatedSuggestion).toHaveBeenCalledWith('local', 'plan', expect.any(AbortSignal));
    const cancel = new AbortController();
    const waiting = send('wait', cancel.signal);
    await vi.waitFor(() => expect(isolatedSuggestion).toHaveBeenCalledTimes(2));
    cancel.abort();
    await expect(waiting).rejects.toThrow();
    await vi.waitFor(() => expect(isolatedSuggestion.mock.calls[1][2].aborted).toBe(true));
    expect((await send('lost')).status).toBe(502);
    expect(lost).toHaveBeenCalledOnce();
    expect(isolatedSuggestion).toHaveBeenCalledTimes(2);
  } finally {
    front?.close();
    parent.close();
    for (const http of listeners) { http.close(); http.closeAllConnections(); }
    db.close();
  }
});
