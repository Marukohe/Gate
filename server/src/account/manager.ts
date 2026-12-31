// Keeps each SSH account's Gate reachable: deploys it, moves the account's connections into it once,
// tunnels to its socket and joins it as an account peer. This Gate never runs those tools itself.
import { join } from 'node:path';
import { Router } from 'express';
import type { Database } from '../db.js';
import type { Gateways } from '../gateways.js';
import type { MonitorServer, Server, SshErrorCode } from '../types.js';
import { connectSsh } from '../ssh.js';
import { SshError } from '../ssh-error.js';
import { log } from '../logger.js';
import { AccountGateUnsupported, deployAccountGate, retireDesktopChild, type AccountGate } from './deploy.js';
import type { AccountGateRecord } from './store.js';
import { AccountTunnel } from './tunnel.js';

export type AccountYieldMode = 'draining' | 'updating';

export interface AccountYieldHook {
  /** Whether a team delivery on this connection should yield for a pending account Gate update. */
  mode(serverId: string): AccountYieldMode | undefined;
  /** Called by TeamEngine when active team work ends on a connection so that account can recheck immediately. */
  notifyIdle(serverId: string): void;
}

export interface ActiveTeamWork {
  deliveryId: string;
  serverId: string;
  sessionId?: string;
  memberHandle: string;
  startedAt?: number;
}

export interface AccountTeamObserver {
  hasActiveWork(serverIds: ReadonlySet<string>): boolean;
  isCompacting(serverId: string): boolean;
  activeSessions(serverIds: ReadonlySet<string>): ReadonlyMap<string, ReadonlySet<string>>;
  activeWork?(serverIds: ReadonlySet<string>): ActiveTeamWork[];
  onYieldChanged(serverIds: ReadonlySet<string>, resumed: boolean): void;
}

export interface AccountGatesOptions {
  /** Max time to hold queued automatic team turns while waiting for running turns to finish (default 5 min). */
  yieldTimeoutMs?: number;
  /** Base delay before retrying a busy or failed account Gate update (default 10 min). */
  retryIntervalMs?: number;
  /** Max backoff delay after consecutive failed drain attempts (default 60 min). */
  maxRetryIntervalMs?: number;
  /** Skip starting drain (or abort an active drain early) when an active team turn has run at least this long (default 10 min). */
  longTurnAgeMs?: number;
  /** Recheck interval while waiting for native tool monitor state to settle to idle after team turns end (default 1s). */
  settlePollMs?: number;
}

const DEFAULT_YIELD_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_RETRY_INTERVAL_MS = 10 * 60_000;
const DEFAULT_MAX_RETRY_INTERVAL_MS = 60 * 60_000;
const DEFAULT_LONG_TURN_AGE_MS = 10 * 60_000;
const DEFAULT_SETTLE_POLL_MS = 1_000;

type UpdateYield = { state: AccountYieldMode; startedAt: number };
type AccountActivity = 'disconnected' | 'standalone_busy' | 'team_busy' | 'idle';
type ActivityClassification = { state: AccountActivity; busy: string[] };

type Entry = {
  tunnel: AccountTunnel;
  tunnelError?: SshError;
  record: AccountGateRecord;
  recovering?: Promise<void>;
  checkingDrain?: Promise<void>;
  recheckDrain?: boolean;
  settleTimer?: NodeJS.Timeout;
  drainTimer?: NodeJS.Timeout;
  recoveredAt: number;
  nextUpdate: number;
  updatePending?: boolean;
  pendingTargetRelease?: string;
  drainFailures?: number;
  drainBackoffUntil?: number;
  deferredForLongTurn?: boolean;
  lastDeployErrorAt?: number;
  updateYield?: UpdateYield;
  loggedLegacyHiddenCheck?: string;
  serverIds: Set<string>;
};
export type AccountStatus = { state: 'connecting' | 'error'; error?: string; errorCode?: SshErrorCode; system?: string; arch?: string };
type Setup = { running?: Promise<void>; nextAttempt: number; failures: number; status: AccountStatus };

export class AccountGates {
  private entries = new Map<string, Entry>();
  private setups = new Map<string, Setup>();
  private timer?: NodeJS.Timeout;
  private started = false;
  private closed = false;
  private teamObserver?: AccountTeamObserver;
  private readonly yieldTimeoutMs: number;
  private readonly retryIntervalMs: number;
  private readonly maxRetryIntervalMs: number;
  private readonly longTurnAgeMs: number;
  private readonly settlePollMs: number;

  private rev = 1;
  constructor(private db: Database, private gateways: Gateways, private cacheDir: string, options: AccountGatesOptions = {}) {
    this.yieldTimeoutMs = options.yieldTimeoutMs ?? DEFAULT_YIELD_TIMEOUT_MS;
    this.retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
    this.maxRetryIntervalMs = Math.max(this.retryIntervalMs, options.maxRetryIntervalMs ?? DEFAULT_MAX_RETRY_INTERVAL_MS);
    this.longTurnAgeMs = options.longTurnAgeMs ?? DEFAULT_LONG_TURN_AGE_MS;
    this.settlePollMs = options.settlePollMs ?? DEFAULT_SETTLE_POLL_MS;
  }
  private changed() { this.rev++; }
  version() { return this.rev; }

  attachTeams(observer: AccountTeamObserver) { this.teamObserver = observer; }

  yieldHook(): AccountYieldHook {
    return {
      mode: (serverId) => this.yieldMode(serverId),
      notifyIdle: (serverId) => this.notifyTeamIdle(serverId),
    };
  }

  yieldMode(serverId: string): AccountYieldMode | undefined {
    for (const [accountId, entry] of this.entries) {
      if (!entry.updateYield) continue;
      if (entry.serverIds?.has(serverId)) return entry.updateYield.state;
      this.syncServerIds(accountId, entry);
      if (entry.serverIds.has(serverId)) return entry.updateYield.state;
    }
    return undefined;
  }

  private syncServerIds(accountId: string, entry: Entry) {
    entry.serverIds ??= new Set();
    for (const id of this.gateways.accountServerIds?.(accountId) ?? []) entry.serverIds.add(id);
    for (const server of this.db.listServers()) {
      if (server.tool === 'ssh' || !server.sshAccountId) continue;
      const primary = this.primaries.get(server.sshAccountId) ?? server.sshAccountId;
      if (primary === accountId) entry.serverIds.add(server.id);
    }
  }

  private clearSettleTimer(entry: Entry) {
    if (entry.settleTimer) {
      clearTimeout(entry.settleTimer);
      entry.settleTimer = undefined;
    }
  }

  private clearDrainTimer(entry: Entry) {
    if (entry.drainTimer) {
      clearTimeout(entry.drainTimer);
      entry.drainTimer = undefined;
    }
  }

  private clearTimers(entry: Entry) {
    this.clearSettleTimer(entry);
    this.clearDrainTimer(entry);
  }

  private activeWork(entry: Entry): ActiveTeamWork[] {
    return this.teamObserver?.activeWork?.(entry.serverIds) ?? [];
  }

  private longTurns(entry: Entry, now: number): ActiveTeamWork[] {
    return this.activeWork(entry).filter((work) =>
      typeof work.startedAt === 'number' && Number.isFinite(work.startedAt) && work.startedAt > 0 &&
      now - work.startedAt >= this.longTurnAgeMs);
  }

  private nextBackoffDelay(entry: Entry) {
    const failures = Math.max(1, entry.drainFailures ?? 1);
    return Math.min(this.maxRetryIntervalMs, this.retryIntervalMs * (2 ** (failures - 1)));
  }

  private resetUpdateBackoff(entry: Entry) {
    entry.updatePending = false;
    entry.pendingTargetRelease = undefined;
    entry.drainFailures = 0;
    entry.drainBackoffUntil = 0;
    entry.deferredForLongTurn = false;
    entry.lastDeployErrorAt = undefined;
  }

  private memberHandleForSession(teamId: string | undefined, sessionId: string, work: ActiveTeamWork[], serverId: string) {
    const active = work.find((w) => w.serverId === serverId && w.sessionId === sessionId);
    if (active) return active.memberHandle;
    if (teamId) {
      const member = this.db.teams.members(teamId).find((m) => m.sessionId === sessionId);
      if (member?.handle) return member.handle;
    }
    return 'team';
  }

  private scheduleDrainWatch(accountId: string, entry: Entry, now = Date.now()) {
    this.clearDrainTimer(entry);
    if (this.closed || entry.updateYield?.state !== 'draining') return;
    let delay = Math.max(1, entry.updateYield.startedAt + this.yieldTimeoutMs - now);
    for (const work of this.activeWork(entry)) {
      if (typeof work.startedAt !== 'number' || !Number.isFinite(work.startedAt) || work.startedAt <= 0) continue;
      const untilLong = Math.max(1, work.startedAt + this.longTurnAgeMs - now);
      if (untilLong < delay) delay = untilLong;
    }
    entry.drainTimer = setTimeout(() => {
      entry.drainTimer = undefined;
      this.checkDraining(accountId, entry);
    }, delay);
    entry.drainTimer.unref();
  }

  private setYield(accountId: string, entry: Entry, next: UpdateYield | undefined) {
    const prev = entry.updateYield?.state;
    if (prev === next?.state) return;
    if (next?.state !== 'draining') this.clearTimers(entry);
    entry.updateYield = next;
    this.syncServerIds(accountId, entry);
    if (next?.state === 'draining') this.scheduleDrainWatch(accountId, entry, next.startedAt);
    if (this.teamObserver && entry.serverIds.size) {
      this.teamObserver.onYieldChanged(new Set(entry.serverIds), !next);
    }
  }

  private classifyActivity(accountId: string, entry: Entry, snapshot: { servers: MonitorServer[]; error?: string } | undefined): ActivityClassification {
    if (!snapshot || snapshot.error || !Array.isArray(snapshot.servers) || snapshot.servers.length === 0) {
      return { state: 'disconnected', busy: [] };
    }
    const owners = this.db.teams.sessionOwners();
    const activeTeamSessions = this.teamObserver?.activeSessions(entry.serverIds);
    const work = this.activeWork(entry);
    const busySet = new Set<string>();
    let hasStandaloneBusy = false;
    let hasTeamBusy = false;
    const noteTeam = (handle: string) => { hasTeamBusy = true; busySet.add(handle); };
    const noteStandalone = () => { hasStandaloneBusy = true; busySet.add('standalone'); };
    for (const w of work) busySet.add(w.memberHandle);
    for (const server of snapshot.servers) {
      if (!server || typeof server !== 'object' || !Array.isArray(server.sessions)) return { state: 'disconnected', busy: [] };
      if (server.tool !== 'ssh' && server.state === 'connecting') return { state: 'disconnected', busy: [] };
      if (server.compacting) {
        if (this.teamObserver?.isCompacting(server.id)) {
          const compacting = work.filter((w) => w.serverId === server.id);
          if (compacting.length) for (const w of compacting) noteTeam(w.memberHandle);
          else noteTeam('team');
        } else {
          noteStandalone();
        }
      }
      const hiddenBusy = (server as { hiddenBusy?: unknown }).hiddenBusy;
      const rawHiddenIds = (server as { hiddenBusySessions?: unknown }).hiddenBusySessions;
      if (hiddenBusy !== undefined && typeof hiddenBusy !== 'boolean') {
        noteStandalone();
      } else if (rawHiddenIds !== undefined && !Array.isArray(rawHiddenIds)) {
        noteStandalone();
      } else {
        const hiddenIds = Array.isArray(rawHiddenIds) ? rawHiddenIds : [];
        if (hiddenBusy === true || hiddenIds.length > 0) {
          if (hiddenIds.length === 0) {
            noteStandalone();
          } else {
            for (const sessionId of hiddenIds) {
              if (typeof sessionId !== 'string' || !sessionId) {
                noteStandalone();
                continue;
              }
              const ownerTeam = owners.get(server.id)?.get(sessionId);
              const ownedByTeam = Boolean(ownerTeam || activeTeamSessions?.get(server.id)?.has(sessionId));
              if (ownedByTeam) noteTeam(this.memberHandleForSession(ownerTeam, sessionId, work, server.id));
              else noteStandalone();
            }
          }
        } else if (server.hasFilters && hiddenBusy === undefined && entry.loggedLegacyHiddenCheck !== entry.record.release) {
          entry.loggedLegacyHiddenCheck = entry.record.release;
          log.info('Older account Gate does not report hiddenBusy; using legacy visible-session check for this update.', { accountId });
        }
      }
      for (const session of server.sessions) {
        const isBusy = !session || typeof session.state !== 'string' || !session.state ||
          session.state === 'running' || session.state === 'waiting';
        if (!isBusy) continue;
        const ownerTeam = session.id ? owners.get(server.id)?.get(session.id) : undefined;
        const ownedByTeam = Boolean(session.id && (ownerTeam || activeTeamSessions?.get(server.id)?.has(session.id)));
        if (ownedByTeam) noteTeam(this.memberHandleForSession(ownerTeam, session.id, work, server.id));
        else noteStandalone();
      }
    }
    if (hasStandaloneBusy) return { state: 'standalone_busy', busy: [...busySet] };
    if (hasTeamBusy || this.teamObserver?.hasActiveWork(entry.serverIds)) return { state: 'team_busy', busy: [...busySet] };
    return { state: 'idle', busy: [] };
  }

  private notifyTeamIdle(serverId: string) {
    if (this.closed || !serverId) return;
    const now = Date.now();
    for (const [accountId, entry] of this.entries) {
      if (!entry.serverIds?.has(serverId)) {
        this.syncServerIds(accountId, entry);
        if (!entry.serverIds.has(serverId)) continue;
      }
      if (entry.recovering || this.setups.get(accountId)?.running) continue;
      if (entry.updateYield?.state === 'draining') {
        const hasWork = this.teamObserver?.hasActiveWork(entry.serverIds) ?? false;
        if (hasWork && this.longTurns(entry, now).length === 0) {
          this.scheduleDrainWatch(accountId, entry, now);
          continue;
        }
        if (entry.checkingDrain) entry.recheckDrain = true;
        else this.checkDraining(accountId, entry);
        continue;
      }
      if (entry.updateYield || !entry.updatePending) continue;
      if (entry.lastDeployErrorAt && now - entry.lastDeployErrorAt < this.retryIntervalMs) continue;
      const hasWork = this.teamObserver?.hasActiveWork(entry.serverIds) ?? false;
      const inBackoff = (entry.drainBackoffUntil ?? 0) > now;
      if (!hasWork) {
        // Zero active team work: check immediately even during drain backoff (zero team wait if truly idle).
        void this.maybeStartDrain(accountId, entry, { onlyIfIdle: inBackoff });
        continue;
      }
      if (entry.deferredForLongTurn && this.longTurns(entry, now).length === 0 && !inBackoff) {
        // A long turn that previously skipped draining just ended, backoff has already elapsed, and remaining work is young.
        entry.deferredForLongTurn = false;
        void this.maybeStartDrain(accountId, entry);
      }
    }
  }

  private async maybeStartDrain(accountId: string, entry: Entry, options?: { onlyIfIdle?: boolean }) {
    if (this.closed || this.entries.get(accountId) !== entry || !this.teamObserver) return;
    if (entry.recovering || entry.checkingDrain || entry.updateYield || this.setups.get(accountId)?.running) return;
    const check = (async () => {
      const snap = await this.gateways.refreshAccountMonitor?.(accountId);
      if (this.closed || this.entries.get(accountId) !== entry || entry.recovering || entry.updateYield || this.setups.get(accountId)?.running) return;
      this.syncServerIds(accountId, entry);
      const now = Date.now();
      const { state, busy } = this.classifyActivity(accountId, entry, snap);
      if (state === 'idle' && !this.teamObserver?.hasActiveWork(entry.serverIds)) {
        entry.deferredForLongTurn = false;
        this.setYield(accountId, entry, { state: 'updating', startedAt: now });
        this.refresh(accountId, entry, 'update');
        return;
      }
      if (options?.onlyIfIdle) return;
      if (state === 'team_busy') {
        const longActive = this.longTurns(entry, now);
        if (longActive.length > 0) {
          entry.deferredForLongTurn = true;
          entry.nextUpdate = Math.max(entry.nextUpdate, now + this.retryIntervalMs);
          log.info('Account Gate update yield skipped', { reason: 'long_turn', busy });
          return;
        }
        entry.deferredForLongTurn = false;
        log.info('Account Gate update yield started', { busy });
        this.setYield(accountId, entry, { state: 'draining', startedAt: now });
        if (!this.teamObserver?.hasActiveWork(entry.serverIds)) {
          this.scheduleSettleCheck(accountId, entry);
        }
      } else {
        entry.deferredForLongTurn = false;
        log.info('Account Gate update yield skipped', { reason: state, ...(busy.length ? { busy } : {}) });
      }
    })().catch(() => {}).finally(() => {
      if (entry.checkingDrain === check) entry.checkingDrain = undefined;
      if (entry.recheckDrain && entry.updateYield?.state === 'draining') {
        entry.recheckDrain = false;
        this.checkDraining(accountId, entry);
      }
    });
    entry.checkingDrain = check;
  }

  private scheduleSettleCheck(accountId: string, entry: Entry) {
    if (this.closed || entry.settleTimer || entry.updateYield?.state !== 'draining') return;
    entry.settleTimer = setTimeout(() => {
      entry.settleTimer = undefined;
      this.checkDraining(accountId, entry);
    }, this.settlePollMs);
    entry.settleTimer.unref();
  }

  private abortDrain(accountId: string, entry: Entry, outcome: 'timeout' | 'early_abort_long_turn' | 'standalone_busy' | 'disconnected', now: number, busy: string[]) {
    const durationMs = entry.updateYield ? Math.max(0, now - entry.updateYield.startedAt) : 0;
    entry.drainFailures = (entry.drainFailures ?? 0) + 1;
    entry.deferredForLongTurn = false;
    const nextRetryMs = this.nextBackoffDelay(entry);
    entry.drainBackoffUntil = now + nextRetryMs;
    entry.nextUpdate = entry.drainBackoffUntil;
    log.info('Account Gate update yield ended', { outcome, durationMs, ...(busy.length ? { busy } : {}), nextRetryMs });
    this.setYield(accountId, entry, undefined);
  }

  private checkDraining(accountId: string, entry: Entry) {
    if (this.closed || this.entries.get(accountId) !== entry) return;
    if (entry.recovering || entry.checkingDrain || this.setups.get(accountId)?.running || entry.updateYield?.state !== 'draining') return;
    const now = Date.now();
    if (now - entry.updateYield.startedAt >= this.yieldTimeoutMs) {
      const busy = [...new Set(this.activeWork(entry).map((w) => w.memberHandle))];
      this.abortDrain(accountId, entry, 'timeout', now, busy);
      return;
    }
    const longNow = this.longTurns(entry, now);
    if (longNow.length > 0) {
      const busy = [...new Set(this.activeWork(entry).map((w) => w.memberHandle))];
      this.abortDrain(accountId, entry, 'early_abort_long_turn', now, busy);
      return;
    }
    const check = (async () => {
      const snap = await this.gateways.refreshAccountMonitor?.(accountId);
      if (this.closed || this.entries.get(accountId) !== entry || entry.recovering || this.setups.get(accountId)?.running || entry.updateYield?.state !== 'draining') return;
      this.syncServerIds(accountId, entry);
      const currentNow = Date.now();
      const { state, busy } = this.classifyActivity(accountId, entry, snap);
      if (currentNow - entry.updateYield.startedAt >= this.yieldTimeoutMs) {
        this.abortDrain(accountId, entry, 'timeout', currentNow, busy);
        return;
      }
      if (this.longTurns(entry, currentNow).length > 0) {
        this.abortDrain(accountId, entry, 'early_abort_long_turn', currentNow, busy);
        return;
      }
      if (state === 'disconnected' || state === 'standalone_busy') {
        this.abortDrain(accountId, entry, state, currentNow, busy);
        return;
      }
      if (state === 'idle' && !this.teamObserver?.hasActiveWork(entry.serverIds)) {
        const durationMs = Math.max(0, currentNow - entry.updateYield.startedAt);
        log.info('Account Gate update yield ended', { outcome: 'updating', durationMs });
        this.setYield(accountId, entry, { state: 'updating', startedAt: currentNow });
        this.refresh(accountId, entry, 'update');
        return;
      }
      this.scheduleDrainWatch(accountId, entry, currentNow);
      if (!this.teamObserver?.hasActiveWork(entry.serverIds)) {
        this.scheduleSettleCheck(accountId, entry);
      }
    })().catch(() => {}).finally(() => {
      if (entry.checkingDrain === check) entry.checkingDrain = undefined;
      if (entry.recheckDrain && entry.updateYield?.state === 'draining') {
        entry.recheckDrain = false;
        this.checkDraining(accountId, entry);
      }
    });
    entry.checkingDrain = check;
  }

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
        else if (entry.updateYield?.state === 'draining') this.checkDraining(account.id, entry);
        // Bring the account Gate to this Gate's build once per start, retrying while its conversations are busy.
        else if (!entry.recovering && Date.now() >= entry.nextUpdate) this.refresh(account.id, entry, 'update');
        continue;
      }
      let setup = this.setups.get(account.id);
      if (!setup) { setup = { nextAttempt: 0, failures: 0, status: { state: 'connecting' } }; this.setups.set(account.id, setup); this.changed(); }
      if (setup.running || this.entries.get(account.id)?.recovering || Date.now() < setup.nextAttempt) continue;
      const current = setup;
      current.running = this.migrate(account.id).then(() => {
        this.setups.delete(account.id);
      }, (error: Error) => {
        current.failures++;
        // An unsupported system will not change on its own; check it again only occasionally.
        current.nextAttempt = Date.now() + (error instanceof AccountGateUnsupported ? 30 * 60_000 : Math.min(30 * 60_000, 15_000 * 2 ** current.failures));
        current.status = { state: 'error', error: error.message, errorCode: error instanceof SshError ? error.errorCode : 'other',
          ...(error instanceof SshError && error.platform) };
      }).finally(() => { current.running = undefined; this.changed(); });
    }
  }

  private primaries = new Map<string, string>();
  status(accountId: string): AccountStatus | undefined {
    const id = this.primaries.get(accountId) ?? accountId;
    const failure = this.entries.get(id)?.tunnelError;
    return this.setups.get(id)?.status ?? (failure && { state: 'error', error: failure.message, errorCode: failure.errorCode });
  }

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
        () => this.recover(record.accountId), failure => {
          const current = this.entries.get(record.accountId);
          if (!current || current.tunnelError?.errorCode === failure?.errorCode) return;
          current.tunnelError = failure;
          this.changed();
        });
      entry = { tunnel, record, recoveredAt: 0, nextUpdate: 0, serverIds: new Set() };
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
    this.syncServerIds(record.accountId, entry);
    this.changed();
    return url;
  }

  private async deploy(accountId: string, known?: AccountGateRecord, beforeStop?: () => boolean | Promise<boolean>) {
    const ssh = await connectSsh(this.account(accountId), AbortSignal.timeout(300_000));
    try { return await deployAccountGate(ssh, { cacheDir: this.cacheDir, known, beforeStop }); } finally { ssh.end(); }
  }

  // Single guarded deploy/upgrade entrypoint for scheduled updates, tunnel recovery, and shared-account migration.
  // When an existing live entry is attached, holds new team dispatches before stopping the old process, resets and
  // reopens the tunnel plus refreshes monitor state if the process changed, and always releases the hold on completion
  // or failure. First-time deployment with no live entry does not hold anything.
  private async deployGate(accountId: string, known?: AccountGateRecord, options?: { openAlways?: boolean }) {
    const existing = this.entries.get(accountId);
    const beforeStop = () => {
      if (this.closed) return false;
      const current = this.entries.get(accountId);
      if (!current) return true;
      if (existing && current !== existing) return false;
      this.syncServerIds(accountId, current);
      if (this.teamObserver?.hasActiveWork(current.serverIds)) return false;
      if (current.updateYield?.state !== 'updating') {
        this.setYield(accountId, current, { state: 'updating', startedAt: Date.now() });
      }
      return true;
    };
    try {
      const gate = await this.deploy(accountId, known, beforeStop);
      const current = this.entries.get(accountId);
      if (existing && current !== existing) return { gate, record: undefined, url: undefined };
      const previous = current?.record ?? known;
      const changed = !current || Boolean(gate.restarted) || !previous || gate.token !== previous.token ||
        gate.instanceId !== previous.instanceId || gate.socket !== previous.socket;
      const record = this.save(accountId, gate);
      if (current) current.record = record;
      let url: string | undefined;
      // Keep healthy channels; only a restarted or newly deployed account Gate invalidates them.
      if (changed) {
        current?.tunnel.reset();
        url = await this.open(record);
        await this.gateways.refreshAccountMonitor?.(accountId).catch(() => {});
      } else if (options?.openAlways) {
        url = await this.open(record);
      }
      if (current && !gate.outdated) this.resetUpdateBackoff(current);
      if (current?.updateYield) this.setYield(accountId, current, undefined);
      return { gate, record, url };
    } catch (error) {
      const current = this.entries.get(accountId);
      if (current && (!existing || current === existing) && current.updateYield) {
        this.setYield(accountId, current, undefined);
      }
      throw error;
    }
  }

  private save(accountId: string, { socket, token, instanceId, release }: AccountGate) {
    this.db.accountGates.save({ accountId, socket, token, instanceId, release });
    return this.db.accountGates.get(accountId)!;
  }

  // Deploy the account Gate, hand it the connections of every profile for this SSH user and their data,
  // then stop running them here.
  private async migrate(accountId: string) {
    const { record, url } = await this.deployGate(accountId, this.db.accountGates.get(accountId), { openAlways: true });
    if (!record || !url) return;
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
    if (!entry || entry.recovering || this.setups.get(accountId)?.running || Date.now() - entry.recoveredAt < 60_000) return;
    entry.recoveredAt = Date.now();
    if (entry.updateYield?.state === 'draining') {
      const durationMs = Math.max(0, Date.now() - entry.updateYield.startedAt);
      log.info('Account Gate update yield ended', { outcome: 'cancelled', durationMs });
      this.setYield(accountId, entry, undefined);
    }
    this.refresh(accountId, entry, 'restart');
  }

  private refresh(accountId: string, entry: Entry, reason: 'restart' | 'update') {
    const previousNextUpdate = entry.nextUpdate;
    const wasUpdating = entry.updateYield?.state === 'updating';
    const updateStartedAt = entry.updateYield?.startedAt ?? Date.now();
    let startDrain = false;
    entry.nextUpdate = Number.POSITIVE_INFINITY;
    entry.recovering = (async () => {
      const { gate } = await this.deployGate(accountId, entry.record);
      if (this.entries.get(accountId) !== entry) return;
      if (gate.outdated) {
        entry.updatePending = true;
        entry.lastDeployErrorAt = undefined;
        if (gate.targetRelease && entry.pendingTargetRelease && gate.targetRelease !== entry.pendingTargetRelease) {
          entry.drainFailures = 0;
          entry.drainBackoffUntil = 0;
          entry.deferredForLongTurn = false;
        }
        if (gate.targetRelease) entry.pendingTargetRelease = gate.targetRelease;
        const delay = (entry.drainFailures ?? 0) > 0 ? this.nextBackoffDelay(entry) : this.retryIntervalMs;
        entry.nextUpdate = Date.now() + delay;
        if (wasUpdating) {
          const busy = [...new Set(this.activeWork(entry).map((w) => w.memberHandle))];
          log.info('Account Gate update finished', {
            outcome: 'still_busy',
            durationMs: Math.max(0, Date.now() - updateStartedAt),
            ...(busy.length ? { busy } : {}),
            nextRetryMs: delay,
          });
        } else if (reason === 'update') {
          startDrain = true;
        }
      } else {
        this.resetUpdateBackoff(entry);
        if (wasUpdating || gate.restarted) {
          log.info('Account Gate update finished', { outcome: 'updated', durationMs: Math.max(0, Date.now() - updateStartedAt) });
        }
      }
    })().catch((error: Error) => {
      const now = Date.now();
      entry.lastDeployErrorAt = now;
      entry.nextUpdate = reason === 'update' ? now + this.retryIntervalMs : previousNextUpdate;
      if (entry.updateYield) this.setYield(accountId, entry, undefined);
      if (wasUpdating) {
        log.info('Account Gate update finished', { outcome: 'error', durationMs: Math.max(0, now - updateStartedAt), nextRetryMs: this.retryIntervalMs });
      }
      log.error(`Could not ${reason} account Gate`, { error: error.message });
    }).finally(() => {
      entry.recovering = undefined;
      if (startDrain && !this.closed && this.entries.get(accountId) === entry) {
        void this.maybeStartDrain(accountId, entry);
      }
    });
  }

  private detach(accountId: string) {
    const entry = this.entries.get(accountId);
    if (entry) {
      this.clearTimers(entry);
      if (entry.updateYield) {
        if (entry.updateYield.state === 'draining') {
          log.info('Account Gate update yield ended', { outcome: 'detached', durationMs: Math.max(0, Date.now() - entry.updateYield.startedAt) });
        }
        this.setYield(accountId, entry, undefined);
      }
    }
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
    for (const entry of this.entries.values()) {
      this.clearTimers(entry);
      entry.tunnel.close();
    }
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
