import { Router } from 'express';
import type { GateUpdateStatus } from './types.js';

export function createUpdateControl(isBusy: () => boolean) {
  const router = Router();
  const managed = process.env.GATE_UPDATE_WORKER === '1' && typeof process.send === 'function';
  let status: GateUpdateStatus | null = null;
  let draining = false;
  let mutations = 0;
  const send = (type: string) => {
    if (managed && process.connected) process.send?.({ type }, () => {});
  };

  if (managed) process.on('message', (message: { type?: string; status?: GateUpdateStatus }) => {
    if (message?.type === 'gate:update-status' && message.status) status = message.status;
    if (message?.type === 'gate:prepare-update' && !draining && mutations === 0 && !isBusy()) {
      draining = true;
      send('gate:update-ready');
    }
  });

  router.get('/update', (_req, res) => res.json(status));
  router.post('/update', (req, res) => {
    if (!managed || !process.connected) return res.status(409).json({ error: 'Web updates require starting Gate with an installed gate launcher.' });
    const action = req.body?.action;
    if (action !== 'check' && action !== 'install') return res.status(400).json({ error: 'Invalid update action.' });
    if (!status || (status.phase !== 'idle' && status.phase !== 'failed')) {
      return res.status(409).json({ error: 'Gate is already checking or applying an update.' });
    }
    if (action === 'install' && (!status.latestVersion || status.latestVersion.localeCompare(status.version, 'en', { numeric: true }) <= 0)) {
      return res.status(409).json({ error: 'Check for an available release first.' });
    }
    status = { ...status, phase: action === 'check' ? 'checking' : 'installing', error: undefined };
    send(action === 'check' ? 'gate:check-update' : 'gate:install-update');
    res.status(202).json({ accepted: true });
  });
  router.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') { next(); return; }
    if (draining) { res.status(503).json({ error: 'Gate is restarting for an update. Try again after it reconnects.' }); return; }
    mutations++;
    res.once('close', () => { mutations--; });
    next();
  });
  return { router, get draining() { return draining; }, ready: () => send('gate:ready') };
}
