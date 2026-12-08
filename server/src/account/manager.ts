// Keeps each SSH account's Gate reachable: deploys it, tunnels to its socket and joins it as an account peer.
import { join } from 'node:path';
import { Router } from 'express';
import type { Database } from '../db.js';
import type { Gateways } from '../gateways.js';
import { connectSsh } from '../ssh.js';
import { deployAccountGate, type AccountGate } from './deploy.js';
import type { AccountGateRecord } from './store.js';
import { AccountTunnel } from './tunnel.js';

type Entry = { tunnel: AccountTunnel; record: AccountGateRecord; recovering?: Promise<void>; recoveredAt: number };

export class AccountGates {
  private entries = new Map<string, Entry>();
  private closed = false;

  constructor(private db: Database, private gateways: Gateways, private cacheDir: string) {}

  start() {
    for (const record of this.db.accountGates.list()) void this.open(record).catch((error: Error) =>
      console.error('Could not open account Gate tunnel.', error.message));
  }

  private account(id: string) {
    const account = this.db.getServer(id);
    if (account?.tool !== 'ssh') throw new Error('SSH account not found.');
    return account;
  }

  private async open(record: AccountGateRecord) {
    let entry = this.entries.get(record.accountId);
    if (!entry) {
      const tunnel = new AccountTunnel(() => connectSsh(this.account(record.accountId), AbortSignal.timeout(20_000)),
        () => this.entries.get(record.accountId)?.record.socket ?? record.socket,
        () => this.recover(record.accountId));
      entry = { tunnel, record, recoveredAt: 0 };
      this.entries.set(record.accountId, entry);
    }
    entry.record = record;
    const url = await entry.tunnel.listen();
    if (this.closed || this.entries.get(record.accountId) !== entry) return;
    const name = this.db.getServer(record.accountId)?.name ?? 'SSH account';
    this.gateways.attachAccount({ id: record.accountId, name, url, instanceId: record.instanceId, token: record.token },
      () => this.db.getServer(record.accountId));
  }

  private async deploy(accountId: string, known?: AccountGateRecord) {
    const ssh = await connectSsh(this.account(accountId), AbortSignal.timeout(300_000));
    try { return await deployAccountGate(ssh, { cacheDir: this.cacheDir, known }); } finally { ssh.end(); }
  }

  private save(accountId: string, gate: AccountGate) {
    const record = { accountId, ...gate };
    this.db.accountGates.save(record);
    return record;
  }

  // Deploy (or reuse) the account's Gate and route its connections through this Gate.
  async enable(accountId: string) {
    const record = this.save(accountId, await this.deploy(accountId, this.db.accountGates.get(accountId)));
    await this.open(record);
    return record;
  }

  // A failed forward usually means the SSH connection dropped or the account Gate stopped. Restart it at most
  // once a minute; reconnecting never replays requests, which already failed for their callers.
  private recover(accountId: string) {
    const entry = this.entries.get(accountId);
    if (!entry || entry.recovering || Date.now() - entry.recoveredAt < 60_000) return;
    entry.recoveredAt = Date.now();
    entry.tunnel.reset();
    entry.recovering = (async () => {
      const gate = await this.deploy(accountId, entry.record);
      if (this.entries.get(accountId) !== entry) return;
      const changed = gate.token !== entry.record.token || gate.instanceId !== entry.record.instanceId || gate.socket !== entry.record.socket;
      const record = this.save(accountId, gate);
      entry.record = record;
      if (changed) await this.open(record);
    })().catch((error: Error) => console.error('Could not restart the account Gate.', error.message))
      .finally(() => { entry.recovering = undefined; });
  }

  disable(accountId: string) {
    const entry = this.entries.get(accountId);
    this.entries.delete(accountId);
    entry?.tunnel.close();
    this.gateways.detachAccount(accountId);
    this.db.accountGates.remove(accountId);
  }

  router() {
    const router = Router();
    router.post('/ssh/accounts/:id/account-gate', async (req, res) => {
      const { instanceId, release } = await this.enable(this.account(req.params.id).id);
      res.json({ instanceId, release });
    });
    router.delete('/ssh/accounts/:id/account-gate', (req, res) => { this.disable(req.params.id); res.sendStatus(204); });
    return router;
  }

  close() {
    this.closed = true;
    for (const entry of this.entries.values()) entry.tunnel.close();
    this.entries.clear();
  }
}

export const accountCacheDir = (dataDir: string) => join(dataDir, 'cache', 'standalone');
