// Keeps each SSH account's Gate reachable: deploys it, moves the account's connections into it once,
// tunnels to its socket and joins it as an account peer. This Gate never runs those tools itself.
import { join } from 'node:path';
import { Router } from 'express';
import type { Database } from '../db.js';
import type { Gateways } from '../gateways.js';
import type { Server } from '../types.js';
import { connectSsh } from '../ssh.js';
import { log } from '../logger.js';
import { AccountGateUnsupported, deployAccountGate, retireDesktopChild, type AccountGate } from './deploy.js';
import type { AccountGateRecord } from './store.js';
import { AccountTunnel } from './tunnel.js';

type Entry = { tunnel: AccountTunnel; record: AccountGateRecord; recovering?: Promise<void>; recoveredAt: number; nextUpdate: number };
export type AccountStatus = { state: 'connecting' | 'error'; error?: string };
type Setup = { running?: Promise<void>; nextAttempt: number; failures: number; status: AccountStatus };

export class AccountGates {
  private entries = new Map<string, Entry>();
  private setups = new Map<string, Setup>();
  private timer?: NodeJS.Timeout;
  private started = false;
  private closed = false;

  private rev = 1;
  constructor(private db: Database, private gateways: Gateways, private cacheDir: string) {}
  private changed() { this.rev++; }
  version() { return this.rev; }

  start() {
    this.started = true;
    this.reconcile();
    this.timer = setInterval(() => this.reconcile(), 5_000);
    this.timer.unref();
  }

  // Profiles for the same user and endpoint reach the same machine account, so they share one account Gate.
  // The oldest profile deploys it and is the only one joined as a peer.
  private groups() {
    const hosted = this.db.hostedLocalAccountId();
    const accounts = this.db.listServers().filter((server) => server.tool === 'ssh' && server.id !== hosted)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const groups = new Map<string, Server[]>();
    for (const account of accounts) {
      const key = JSON.stringify([account.host.trim().toLowerCase(), account.port ?? 22, account.username]);
      groups.set(key, [...groups.get(key) ?? [], account]);
    }
    return [...groups.values()];
  }

  // Accounts without an adopted Gate are set up in the background, with backoff after failures.
  reconcile() {
    if (this.closed || !this.started) return;
    const groups = this.groups();
    this.primaries = new Map(groups.flatMap((group) => group.map((account) => [account.id, group[0].id] as const)));
    const ids = new Set(groups.map((group) => group[0].id));
    for (const id of [...this.entries.keys()]) if (!ids.has(id)) this.detach(id);
    for (const id of [...this.setups.keys()]) if (!ids.has(id)) this.setups.delete(id);
    for (const group of groups) {
      const account = group[0];
      const records = group.map(({ id }) => this.db.accountGates.get(id));
      if (records.every((record) => record?.adopted)) {
        const entry = this.entries.get(account.id);
        if (!entry) void this.open(records[0]!).catch(() => {});
        // Bring the account Gate to this Gate's build once per start, retrying while its conversations are busy.
        else if (!entry.recovering && Date.now() >= entry.nextUpdate) this.refresh(account.id, entry, 'update');
        continue;
      }
      let setup = this.setups.get(account.id);
      if (!setup) { setup = { nextAttempt: 0, failures: 0, status: { state: 'connecting' } }; this.setups.set(account.id, setup); this.changed(); }
      if (setup.running || Date.now() < setup.nextAttempt) continue;
      const current = setup;
      current.running = this.migrate(account.id).then(() => {
        this.setups.delete(account.id);
      }, (error: Error) => {
        current.failures++;
        // An unsupported system will not change on its own; check it again only occasionally.
        current.nextAttempt = Date.now() + (error instanceof AccountGateUnsupported ? 30 * 60_000 : Math.min(30 * 60_000, 15_000 * 2 ** current.failures));
        current.status = { state: 'error', error: error.message };
      }).finally(() => { current.running = undefined; this.changed(); });
    }
  }

  private primaries = new Map<string, string>();
  status(accountId: string): AccountStatus | undefined { return this.setups.get(this.primaries.get(accountId) ?? accountId)?.status; }

  private account(id: string) {
    const account = this.db.getServer(id);
    if (account?.tool !== 'ssh') throw new Error('SSH account not found.');
    return account;
  }

  private async open(record: AccountGateRecord) {
    let entry = this.entries.get(record.accountId);
    if (!entry) {
      const tunnel = new AccountTunnel(() => connectWithin(this.account(record.accountId), 20_000),
        () => this.entries.get(record.accountId)?.record.socket ?? record.socket,
        () => this.recover(record.accountId));
      entry = { tunnel, record, recoveredAt: 0, nextUpdate: 0 };
      this.entries.set(record.accountId, entry);
    }
    entry.record = record;
    const url = await entry.tunnel.listen();
    if (this.closed || this.entries.get(record.accountId) !== entry) return url;
    const name = this.db.getServer(record.accountId)?.name ?? 'SSH account';
    this.gateways.attachAccount({ id: record.accountId, name, url, instanceId: record.instanceId, token: record.token },
      (connectionId) => {
        // A connection the parent saved before adoption keeps its owning profile and that profile's name.
        const saved = connectionId ? this.db.getServer(connectionId) : undefined;
        return saved?.tool !== 'ssh' && saved?.sshAccountId ? saved : this.db.getServer(record.accountId);
      });
    this.changed();
    return url;
  }

  private async deploy(accountId: string, known?: AccountGateRecord) {
    const ssh = await connectSsh(this.account(accountId), AbortSignal.timeout(300_000));
    try { return await deployAccountGate(ssh, { cacheDir: this.cacheDir, known }); } finally { ssh.end(); }
  }

  private save(accountId: string, { socket, token, instanceId, release }: AccountGate) {
    this.db.accountGates.save({ accountId, socket, token, instanceId, release });
    return this.db.accountGates.get(accountId)!;
  }

  // Deploy the account Gate, hand it the connections of every profile for this SSH user and their data,
  // then stop running them here.
  private async migrate(accountId: string) {
    const record = this.save(accountId, await this.deploy(accountId, this.db.accountGates.get(accountId)));
    const url = await this.open(record);
    const group = this.groups().find((accounts) => accounts[0].id === accountId) ?? [this.account(accountId)];
    for (const account of group) {
      const bundle = this.db.exportAccount(account.id);
      const response = await fetch(`${url}/api/account/adopt`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000),
        headers: { Authorization: `Bearer ${record.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(bundle),
      });
      if (!response.ok) {
        const message = await response.json().then((body: { error?: string }) => body?.error, () => undefined);
        throw new Error(`The account Gate did not accept this account's connections${message ? `: ${message}` : '.'}`);
      }
      if (account.id !== accountId) this.db.accountGates.save({ ...record, accountId: account.id });
      this.db.finishAdoption(account.id, bundle.connections.map(({ id }) => id));
    }
    const ssh = await connectSsh(this.account(accountId), AbortSignal.timeout(30_000));
    try { await retireDesktopChild(ssh); } catch (error) { log.error('Could not stop old Mac desktop Gate', { error: (error as Error).message }); }
    finally { ssh.end(); }
  }

  // A failed forward usually means the SSH connection dropped or the account Gate stopped. Restart it at most
  // once a minute; reconnecting never replays requests, which already failed for their callers.
  private recover(accountId: string) {
    const entry = this.entries.get(accountId);
    if (!entry || entry.recovering || Date.now() - entry.recoveredAt < 60_000) return;
    entry.recoveredAt = Date.now();
    this.refresh(accountId, entry, 'restart');
  }

  private refresh(accountId: string, entry: Entry, reason: 'restart' | 'update') {
    const previousNextUpdate = entry.nextUpdate;
    entry.nextUpdate = Number.POSITIVE_INFINITY;
    entry.recovering = (async () => {
      const gate = await this.deploy(accountId, entry.record);
      if (this.entries.get(accountId) !== entry) return;
      if (gate.outdated) entry.nextUpdate = Date.now() + 10 * 60_000;
      const changed = Boolean(gate.restarted) || gate.token !== entry.record.token ||
        gate.instanceId !== entry.record.instanceId || gate.socket !== entry.record.socket;
      const record = this.save(accountId, gate);
      entry.record = record;
      // Keep healthy channels; only a restarted account Gate invalidates them.
      if (changed) { entry.tunnel.reset(); await this.open(record); }
    })().catch((error: Error) => {
      entry.nextUpdate = reason === 'update' ? Date.now() + 10 * 60_000 : previousNextUpdate;
      log.error(`Could not ${reason} account Gate`, { error: error.message });
    }).finally(() => { entry.recovering = undefined; });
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
      const id = this.account(req.params.id).id;
      const setup = this.setups.get(this.primaries.get(id) ?? id);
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

// connectSsh closes the connection whenever its signal aborts, so a tunnel only bounds the connection attempt.
async function connectWithin(settings: Server, timeout: number) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try { return await connectSsh(settings, controller.signal); } finally { clearTimeout(timer); }
}

export const accountCacheDir = (dataDir: string) => join(dataDir, 'cache', 'standalone');
