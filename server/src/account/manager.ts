// Keeps each SSH account's Gate reachable: deploys it, moves the account's connections into it once,
// tunnels to its socket and joins it as an account peer. This Gate never runs those tools itself.
import { join } from 'node:path';
import { Router } from 'express';
import type { Database } from '../db.js';
import type { Gateways } from '../gateways.js';
import { connectSsh } from '../ssh.js';
import { AccountGateUnsupported, deployAccountGate, type AccountGate } from './deploy.js';
import type { AccountGateRecord } from './store.js';
import { AccountTunnel } from './tunnel.js';

type Entry = { tunnel: AccountTunnel; record: AccountGateRecord; recovering?: Promise<void>; recoveredAt: number };
export type AccountStatus = { state: 'connecting' | 'error'; error?: string };
type Setup = { running?: Promise<void>; nextAttempt: number; failures: number; status: AccountStatus };

export class AccountGates {
  private entries = new Map<string, Entry>();
  private setups = new Map<string, Setup>();
  private timer?: NodeJS.Timeout;
  private closed = false;

  private rev = 1;
  constructor(private db: Database, private gateways: Gateways, private cacheDir: string) {}
  private changed() { this.rev++; }
  version() { return this.rev; }

  start() {
    for (const record of this.db.accountGates.list()) {
      if (record.adopted) void this.open(record).catch((error: Error) => console.error('Could not open account Gate tunnel.', error.message));
    }
    this.reconcile();
    this.timer = setInterval(() => this.reconcile(), 5_000);
    this.timer.unref();
  }

  // Accounts without an adopted Gate are set up in the background, with backoff after failures.
  private reconcile() {
    if (this.closed) return;
    const accounts = this.db.listServers().filter((server) => server.tool === 'ssh' && server.authType !== 'local');
    const ids = new Set(accounts.map(({ id }) => id));
    for (const id of [...this.entries.keys()]) if (!ids.has(id)) this.detach(id);
    for (const id of [...this.setups.keys()]) if (!ids.has(id)) this.setups.delete(id);
    for (const account of accounts) {
      if (this.db.accountGates.get(account.id)?.adopted) continue;
      let setup = this.setups.get(account.id);
      if (!setup) { setup = { nextAttempt: 0, failures: 0, status: { state: 'connecting' } }; this.setups.set(account.id, setup); this.changed(); }
      if (setup.running || Date.now() < setup.nextAttempt) continue;
      const current = setup;
      current.running = this.migrate(account.id).then(() => {
        this.setups.delete(account.id);
      }, (error: Error) => {
        current.failures++;
        // An unsupported system will not change on its own; check it again only occasionally.
        current.nextAttempt = Date.now() + (error instanceof AccountGateUnsupported ? 30 * 60_000 : Math.min(30 * 60_000, 15_000 * 2 ** setup.failures));
        current.status = { state: 'error', error: error.message };
      }).finally(() => { current.running = undefined; this.changed(); });
    }
  }

  status(accountId: string): AccountStatus | undefined { return this.setups.get(accountId)?.status; }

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
    if (this.closed || this.entries.get(record.accountId) !== entry) return url;
    const name = this.db.getServer(record.accountId)?.name ?? 'SSH account';
    this.gateways.attachAccount({ id: record.accountId, name, url, instanceId: record.instanceId, token: record.token },
      () => this.db.getServer(record.accountId));
    this.changed();
    return url;
  }

  private async deploy(accountId: string, known?: AccountGateRecord) {
    const ssh = await connectSsh(this.account(accountId), AbortSignal.timeout(300_000));
    try { return await deployAccountGate(ssh, { cacheDir: this.cacheDir, known }); } finally { ssh.end(); }
  }

  private save(accountId: string, gate: AccountGate) {
    this.db.accountGates.save({ accountId, ...gate });
    return this.db.accountGates.get(accountId)!;
  }

  // Deploy the account Gate, hand it this account's connections and their data, then stop running them here.
  private async migrate(accountId: string) {
    const record = this.save(accountId, await this.deploy(accountId, this.db.accountGates.get(accountId)));
    const url = await this.open(record);
    const bundle = this.db.exportAccount(accountId);
    const response = await fetch(`${url}/api/account/adopt`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
      headers: { Authorization: `Bearer ${record.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(bundle),
    });
    if (!response.ok) {
      const message = await response.json().then((body: { error?: string }) => body?.error, () => undefined);
      throw new Error(`The account Gate did not accept this account's connections${message ? `: ${message}` : '.'}`);
    }
    this.db.finishAdoption(accountId, bundle.connections.map(({ id }) => id));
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

  private detach(accountId: string) {
    const entry = this.entries.get(accountId);
    this.entries.delete(accountId);
    entry?.tunnel.close();
    this.gateways.detachAccount(accountId);
  }

  router() {
    const router = Router();
    // Retry setup now instead of waiting for the backoff.
    router.post('/ssh/accounts/:id/account-gate', (req, res) => {
      const setup = this.setups.get(this.account(req.params.id).id);
      if (setup && !setup.running) { setup.nextAttempt = 0; setup.status = { state: 'connecting' }; this.reconcile(); }
      res.status(202).json({ status: this.status(req.params.id) ?? null });
    });
    return router;
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    for (const entry of this.entries.values()) entry.tunnel.close();
    this.entries.clear();
  }
}

export const accountCacheDir = (dataDir: string) => join(dataDir, 'cache', 'standalone');
