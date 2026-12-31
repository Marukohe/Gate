import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountBusy, deployAccountGate, type AccountGate } from '../account/deploy.js';
import { AccountGates, type AccountGatesOptions } from '../account/manager.js';
import type { AccountGateRecord } from '../account/store.js';
import { createDb } from '../db.js';
import { Gateways } from '../gateways.js';
import { connectLocal } from '../local.js';
import { log } from '../logger.js';
import { routes } from '../routes.js';
import { TeamEngine } from '../teams/engine.js';
import { deliveryTag } from '../teams/protocol.js';
import { createTeamTransport, type TeamTransport } from '../teams/transport.js';
import type { AgentService } from '../agents/service.js';
import type { MonitorServer } from '../types.js';
import { version } from '../../../package.json';

const linuxTarget = process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64';
const doneReply = (say: string) => `${say}\n\`\`\`gate-team\n{"say":${JSON.stringify(say)},"actions":[{"type":"done","summary":${JSON.stringify(say)}}]}\n\`\`\``;

async function waitUntil(check: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('Timed out waiting for condition.');
}

function isAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

type MockSession = { id: string; state: 'idle' | 'running' | 'waiting'; cwd?: string; busy?: boolean; prompt?: string; doneText?: string };

function createHarness(options: AccountGatesOptions & { accounts?: { name: string; host: string; serverId: string }[] } = {}) {
  const db = createDb(':memory:');
  const accountsSpec = options.accounts ?? [{ name: 'BoxA', host: 'box-a', serverId: 'srv-a' }];
  const snapshots = new Map<string, { servers: MonitorServer[]; error?: string }>();
  const sessionsByServer = new Map<string, Map<string, MockSession>>();
  const deploys = new Map<string, ReturnType<typeof vi.fn<() => Promise<AccountGate>>>>();
  const opens = new Map<string, ReturnType<typeof vi.fn<() => Promise<string>>>>();
  const resets = new Map<string, ReturnType<typeof vi.fn>>();
  const accountIds: string[] = [];

  for (const spec of accountsSpec) {
    const account = db.createServer({ name: spec.name, host: spec.host, port: 22, username: 'me', authType: 'privateKey', tool: 'ssh' });
    accountIds.push(account.id);
    const rec: AccountGateRecord = {
      accountId: account.id, instanceId: `inst-${account.id}`, token: `tok-${account.id}`,
      socket: `/tmp/${account.id}.sock`, release: 'oldrel0000000000', adopted: 1,
    };
    db.accountGates.save(rec);
    db.accountGates.markAdopted(account.id);
    sessionsByServer.set(spec.serverId, new Map());
    snapshots.set(account.id, {
      servers: [
        { id: `ssh-${account.id}`, name: spec.name, host: spec.host, port: 22, username: 'me', tool: 'ssh', state: 'connected', sessions: [], hasMore: false },
        { id: spec.serverId, name: spec.name, host: spec.host, port: 22, username: 'me', tool: 'codex', state: 'connected', sessions: [], hasMore: false },
      ],
    });
    deploys.set(account.id, vi.fn<() => Promise<AccountGate>>());
    opens.set(account.id, vi.fn(async () => `http://127.0.0.1:1`));
    resets.set(account.id, vi.fn());
  }

  const syncMonitor = () => {
    for (let i = 0; i < accountsSpec.length; i++) {
      const accountId = accountIds[i];
      const spec = accountsSpec[i];
      const snap = snapshots.get(accountId)!;
      const toolServer = snap.servers.find((s) => s.id === spec.serverId)!;
      const map = sessionsByServer.get(spec.serverId)!;
      toolServer.sessions = [...map.values()].map((s) => ({
        id: s.id, name: s.id, cwd: s.cwd ?? '/repo', preview: '', updatedAt: 1, state: s.state, canInput: true,
      }));
    }
  };

  const gateways = {
    accountServerIds: (accountId: string) => {
      const snap = snapshots.get(accountId);
      return snap ? snap.servers.filter((s) => s.tool !== 'ssh').map((s) => s.id) : [];
    },
    refreshAccountMonitor: vi.fn(async (accountId: string) => {
      syncMonitor();
      const snap = snapshots.get(accountId);
      if (!snap) return undefined;
      return { servers: snap.servers.map((s) => ({ ...s, sessions: [...s.sessions] })), error: snap.error };
    }),
    attachAccount: vi.fn(),
    detachAccount: vi.fn(),
    close: vi.fn(),
  } as unknown as Gateways;

  const manager = new AccountGates(db, gateways, tmpdir(), {
    yieldTimeoutMs: options.yieldTimeoutMs ?? 5_000,
    retryIntervalMs: options.retryIntervalMs ?? 10 * 60_000,
    maxRetryIntervalMs: options.maxRetryIntervalMs,
    longTurnAgeMs: options.longTurnAgeMs,
    settlePollMs: options.settlePollMs ?? 20,
  });

  const internal = manager as unknown as {
    entries: Map<string, {
      tunnel: { reset(): void; close(): void; listen(): Promise<string> };
      record: AccountGateRecord;
      recovering?: Promise<void>;
      checkingDrain?: Promise<void>;
      recoveredAt: number;
      nextUpdate: number;
      updateYield?: { state: 'draining' | 'updating'; startedAt: number };
      serverIds: Set<string>;
    }>;
    started: boolean;
    deploy: (accountId: string, known?: AccountGateRecord) => Promise<AccountGate>;
    open: (record: AccountGateRecord) => Promise<string>;
    recover: (accountId: string) => void;
    refresh: (accountId: string, entry: unknown, reason: 'restart' | 'update') => void;
  };
  internal.started = true;
  internal.deploy = async (accountId: string) => deploys.get(accountId)!();
  internal.open = async (record: AccountGateRecord) => opens.get(record.accountId)!();

  for (let i = 0; i < accountsSpec.length; i++) {
    const accountId = accountIds[i];
    const spec = accountsSpec[i];
    const rec = db.accountGates.get(accountId)!;
    internal.entries.set(accountId, {
      tunnel: { reset: () => resets.get(accountId)!(), close() {}, listen: async () => 'http://127.0.0.1:1' },
      record: rec,
      recoveredAt: 0,
      nextUpdate: Number.POSITIVE_INFINITY,
      serverIds: new Set([spec.serverId]),
    });
  }

  const sent: { serverId: string; sessionId: string; prompt: string }[] = [];
  const transport: TeamTransport = {
    servers: async () => {
      syncMonitor();
      return [...snapshots.values()].flatMap((s) => s.servers.filter((srv) => srv.tool !== 'ssh'));
    },
    start: vi.fn(async (serverId, cwd, prompt) => {
      const id = `new-${sent.length + 1}`;
      sessionsByServer.get(serverId)!.set(id, { id, state: 'running', cwd, busy: true, prompt });
      sent.push({ serverId, sessionId: id, prompt });
      return { sessionId: id, turnId: `t-${sent.length}` };
    }),
    send: vi.fn(async (serverId, sessionId, prompt) => {
      const session: MockSession = sessionsByServer.get(serverId)!.get(sessionId) ?? { id: sessionId, state: 'running' };
      session.state = 'running';
      session.busy = true;
      session.prompt = prompt;
      session.doneText = undefined;
      sessionsByServer.get(serverId)!.set(sessionId, session);
      sent.push({ serverId, sessionId, prompt });
      return { turnId: `t-${sent.length}` };
    }),
    read: vi.fn(async (serverId, sessionId) => {
      const session = sessionsByServer.get(serverId)!.get(sessionId);
      const items = [
        ...(session?.prompt ? [{ id: 'u1', kind: 'user' as const, text: session.prompt }] : []),
        ...(session?.doneText ? [{ id: 'a1', kind: 'assistant' as const, text: session.doneText }] : []),
      ];
      return {
        busy: session?.busy ?? false,
        asking: session?.state === 'waiting',
        turnId: session?.busy ? 't1' : null,
        items,
      };
    }),
    shell: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false })),
    worktrees: vi.fn(async () => null),
    addWorktree: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
    rename: vi.fn(async () => {}),
    isArchived: async () => false,
  };

  const published: string[] = [];
  const engine = new TeamEngine(db.teams, transport, (teamId) => published.push(teamId), {
    pollInterval: 0,
    settleTime: 0,
    accountUpdateYield: manager.yieldHook(),
  });
  manager.attachTeams(engine.accountUpdateObserver());

  const finishSession = (serverId: string, sessionId: string, say = 'Done') => {
    const session = sessionsByServer.get(serverId)!.get(sessionId)!;
    session.state = 'idle';
    session.busy = false;
    session.doneText = doneReply(say);
  };

  return {
    db, manager, engine, gateways, internal, accountIds, snapshots, sessionsByServer, deploys, opens, resets, sent, published, transport, finishSession,
    cleanup() { manager.close(); db.close(); },
  };
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('Account Gate update yielding for teams', () => {
  it('drains staggered running team members, updates immediately once idle, shows waiting note, and runs queued turns once each', async () => {
    const h = createHarness();
    try {
      const accId = h.accountIds[0];
      const team = h.db.teams.createTeam('Demo', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Code', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev2', role: 'developer', duty: 'Test', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const [, dev1, dev2] = h.db.teams.members(team.id);
      const task = h.db.teams.createTask(team.id, 'Task', 40);
      h.db.teams.saveSession(dev1.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's1', told: {} });
      h.db.teams.saveSession(dev2.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's2', told: {} });

      // Both dev1 and dev2 are currently running turns on accId.
      const d1 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'chat', event: 'run1' });
      const d2 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev2.id, purpose: 'chat', event: 'run2' });
      h.db.teams.updateDelivery(d1.id, { status: 'running', serverId: 'srv-a', sessionId: 's1', startedAt: Date.now() });
      h.db.teams.updateDelivery(d2.id, { status: 'running', serverId: 'srv-a', sessionId: 's2', startedAt: Date.now() });
      h.sessionsByServer.get('srv-a')!.set('s1', { id: 's1', state: 'running', busy: true, prompt: `${deliveryTag(d1.id)}\nrun1` });
      h.sessionsByServer.get('srv-a')!.set('s2', { id: 's2', state: 'running', busy: true, prompt: `${deliveryTag(d2.id)}\nrun2` });

      // Queue follow-up automatic turns for both members.
      const q1 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'chat', event: 'next1' });
      const q2 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev2.id, purpose: 'chat', event: 'next2' });

      // Initial update check finds the account Gate outdated while busy -> enters draining.
      const entry = h.internal.entries.get(accId)!;
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true,
      });
      // Second deploy (triggered immediately when idle) completes the upgrade.
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'newrel1111111111', restarted: true,
      });

      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => entry.updateYield?.state === 'draining');

      // dev1 finishes first; its queued automatic turn must stay deferred (not keep the account busy) and show the note.
      h.finishSession('srv-a', 's1', 'Done 1');
      await h.engine.tick();
      expect(h.db.teams.delivery(d1.id)?.status).toBe('done');
      expect(h.db.teams.delivery(q1.id)?.status).toBe('queued');
      expect(h.sent).toHaveLength(0);
      const q1Activity = h.engine.activity(team.id).find((a) => a.memberId === dev1.id && a.state === 'queued');
      expect(q1Activity?.note).toBe('is waiting for an account Gate update');
      expect(h.deploys.get(accId)!).toHaveBeenCalledTimes(1);

      // dev2 finishes -> account becomes idle -> update triggers IMMEDIATELY without waiting for nextUpdate!
      h.finishSession('srv-a', 's2', 'Done 2');
      await h.engine.tick();
      await waitUntil(() => h.db.accountGates.get(accId)?.release === 'newrel1111111111' && !entry.updateYield);
      expect(h.deploys.get(accId)!).toHaveBeenCalledTimes(2);
      expect(h.resets.get(accId)!).toHaveBeenCalledTimes(1);

      // After the update completes, both queued turns execute once each on the upgraded account Gate.
      await waitUntil(() => h.sent.length === 2);
      expect(h.db.teams.delivery(q1.id)?.status).toBe('running');
      expect(h.db.teams.delivery(q2.id)?.status).toBe('running');
      expect(h.sent.map((s) => s.sessionId).sort()).toEqual(['s1', 's2']);
      await h.engine.tick();
      expect(h.sent).toHaveLength(2);
    } finally {
      h.cleanup();
    }
  });

  it('bounds draining with a timeout for long-running turns, resumes work, and retries after retryIntervalMs', async () => {
    const h = createHarness({ yieldTimeoutMs: 60, retryIntervalMs: 120 });
    try {
      const accId = h.accountIds[0];
      const team = h.db.teams.createTeam('Demo', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Code', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev2', role: 'developer', duty: 'Test', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const [, dev1, dev2] = h.db.teams.members(team.id);
      const task = h.db.teams.createTask(team.id, 'Long', 40);
      h.db.teams.saveSession(dev1.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's1', told: {} });
      h.db.teams.saveSession(dev2.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's2', told: {} });

      // dev1 runs a long turn; dev2 has an automatic turn queued.
      const d1 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'chat', event: 'long' });
      h.db.teams.updateDelivery(d1.id, { status: 'running', serverId: 'srv-a', sessionId: 's1', startedAt: Date.now() });
      h.sessionsByServer.get('srv-a')!.set('s1', { id: 's1', state: 'running', busy: true, prompt: `${deliveryTag(d1.id)}\nlong` });
      h.sessionsByServer.get('srv-a')!.set('s2', { id: 's2', state: 'idle', busy: false });
      const q2 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev2.id, purpose: 'chat', event: 'auto2' });

      const entry = h.internal.entries.get(accId)!;
      h.deploys.get(accId)!.mockResolvedValue({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true,
      });

      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => entry.updateYield?.state === 'draining');

      await h.engine.tick();
      expect(h.db.teams.delivery(q2.id)?.status).toBe('queued');
      expect(h.sent).toHaveLength(0);

      // After yieldTimeoutMs, reconcile exits draining and resumes dev2 immediately.
      await new Promise((resolve) => setTimeout(resolve, 80));
      h.manager.reconcile();
      expect(entry.updateYield).toBeUndefined();
      await waitUntil(() => h.sent.length === 1);
      expect(h.db.teams.delivery(q2.id)?.status).toBe('running');
      expect(h.db.teams.delivery(d1.id)?.status).toBe('running');

      // After retryIntervalMs, reconcile retries the update check.
      await new Promise((resolve) => setTimeout(resolve, 140));
      h.manager.reconcile();
      await waitUntil(() => h.deploys.get(accId)!.mock.calls.length >= 2);
    } finally {
      h.cleanup();
    }
  });

  it('runs user-triggered priority messages immediately during draining while keeping automatic turns deferred', async () => {
    const h = createHarness();
    try {
      const accId = h.accountIds[0];
      const team = h.db.teams.createTeam('Demo', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Code', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev2', role: 'developer', duty: 'Test', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const [lead, dev1, dev2] = h.db.teams.members(team.id);
      const task = h.db.teams.createTask(team.id, 'User', 40);
      h.db.teams.saveSession(dev1.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's1', told: {} });
      h.db.teams.saveSession(dev2.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's2', told: {} });
      h.db.teams.saveSession(lead.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's0', told: {} });

      const d1 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'chat', event: 'busy' });
      h.db.teams.updateDelivery(d1.id, { status: 'running', serverId: 'srv-a', sessionId: 's1', startedAt: Date.now() });
      h.sessionsByServer.get('srv-a')!.set('s1', { id: 's1', state: 'running', busy: true, prompt: `${deliveryTag(d1.id)}\nbusy` });
      h.sessionsByServer.get('srv-a')!.set('s2', { id: 's2', state: 'idle', busy: false });
      h.sessionsByServer.get('srv-a')!.set('s0', { id: 's0', state: 'idle', busy: false });

      const entry = h.internal.entries.get(accId)!;
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true,
      });
      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => entry.updateYield?.state === 'draining');

      const autoTurn = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev2.id, purpose: 'chat', event: 'auto' });
      const userTurn = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: lead.id, purpose: 'lead', event: 'user question', priority: 1 });
      await h.engine.tick();

      expect(h.db.teams.delivery(userTurn.id)?.status).toBe('running');
      expect(h.db.teams.delivery(autoTurn.id)?.status).toBe('queued');
      expect(h.sent.map((s) => s.sessionId)).toEqual(['s0']);
    } finally {
      h.cleanup();
    }
  });

  it('never yields when a standalone user conversation is busy, and cancels active draining if one starts', async () => {
    const h = createHarness();
    try {
      const accId = h.accountIds[0];
      const team = h.db.teams.createTeam('Demo', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Code', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev2', role: 'developer', duty: 'Test', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const [, dev1, dev2] = h.db.teams.members(team.id);
      const task = h.db.teams.createTask(team.id, 'Solo', 40);
      h.db.teams.saveSession(dev1.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's1', told: {} });
      h.db.teams.saveSession(dev2.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's2', told: {} });

      // Standalone user session is running alongside team work -> must NOT enter draining.
      h.sessionsByServer.get('srv-a')!.set('user-solo', { id: 'user-solo', state: 'running', busy: true });
      h.sessionsByServer.get('srv-a')!.set('s1', { id: 's1', state: 'running', busy: true });
      h.sessionsByServer.get('srv-a')!.set('s2', { id: 's2', state: 'idle', busy: false });

      const entry = h.internal.entries.get(accId)!;
      h.deploys.get(accId)!.mockResolvedValue({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true,
      });

      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => h.deploys.get(accId)!.mock.calls.length === 1 && !entry.recovering && !entry.checkingDrain);
      expect(entry.updateYield).toBeUndefined();

      const auto1 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev2.id, purpose: 'chat', event: 'auto1' });
      await h.engine.tick();
      expect(h.db.teams.delivery(auto1.id)?.status).toBe('running');

      // Now standalone user finishes, so the next check enters draining...
      h.sessionsByServer.get('srv-a')!.set('user-solo', { id: 'user-solo', state: 'idle', busy: false });
      h.finishSession('srv-a', 's2', 'Done');
      await h.engine.tick();
      const auto2 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev2.id, purpose: 'chat', event: 'auto2' });
      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => entry.updateYield?.state === 'draining');
      await h.engine.tick();
      expect(h.db.teams.delivery(auto2.id)?.status).toBe('queued');

      // ...then standalone user conversation starts waiting -> draining cancels immediately and auto2 resumes!
      h.sessionsByServer.get('srv-a')!.set('user-solo', { id: 'user-solo', state: 'waiting', busy: true });
      h.manager.reconcile();
      await waitUntil(() => !entry.updateYield);
      await waitUntil(() => h.db.teams.delivery(auto2.id)?.status === 'running');
    } finally {
      h.cleanup();
    }
  });

  it('recovers dispatches on update failure (with retry backoff) and on account disconnect', async () => {
    const h = createHarness({ retryIntervalMs: 10 * 60_000 });
    try {
      const accId = h.accountIds[0];
      const team = h.db.teams.createTeam('Demo', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Code', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev2', role: 'developer', duty: 'Test', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const [, dev1, dev2] = h.db.teams.members(team.id);
      const task = h.db.teams.createTask(team.id, 'Errors', 40);
      h.db.teams.saveSession(dev1.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's1', told: {} });
      h.db.teams.saveSession(dev2.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's2', told: {} });

      // Part 1: Account disconnect during draining cancels draining immediately.
      const d1 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'chat', event: 'busy' });
      h.db.teams.updateDelivery(d1.id, { status: 'running', serverId: 'srv-a', sessionId: 's1', startedAt: Date.now() });
      h.sessionsByServer.get('srv-a')!.set('s1', { id: 's1', state: 'running', busy: true, prompt: `${deliveryTag(d1.id)}\nbusy` });
      h.sessionsByServer.get('srv-a')!.set('s2', { id: 's2', state: 'idle', busy: false });

      const entry = h.internal.entries.get(accId)!;
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true,
      });
      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => entry.updateYield?.state === 'draining');

      const q1 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev2.id, purpose: 'chat', event: 'after-disconnect' });
      h.snapshots.get(accId)!.error = 'Could not reach the Gate API.';
      h.manager.reconcile();
      await waitUntil(() => !entry.updateYield);
      expect(entry.nextUpdate).toBeGreaterThan(Date.now() + 9 * 60_000);
      await waitUntil(() => h.db.teams.delivery(q1.id)?.status === 'running');

      // Part 2: Update failure during updating clears yield, resumes queued work, and applies retry backoff.
      h.snapshots.get(accId)!.error = undefined;
      h.finishSession('srv-a', 's2', 'Done q1');
      await h.engine.tick();
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true,
      });
      h.deploys.get(accId)!.mockRejectedValueOnce(new Error('checksum mismatch'));
      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => entry.updateYield?.state === 'draining');

      const q2 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev2.id, purpose: 'chat', event: 'after-fail' });
      h.finishSession('srv-a', 's1', 'Done d1');
      await h.engine.tick();
      await waitUntil(() => h.deploys.get(accId)!.mock.calls.length === 3 && !entry.recovering && !entry.updateYield);
      expect(entry.nextUpdate).toBeGreaterThan(Date.now() + 9 * 60_000);
      await waitUntil(() => h.db.teams.delivery(q2.id)?.status === 'running');
    } finally {
      h.cleanup();
    }
  });

  it('holds all turns (including priority) between confirming idle and completing restart without duplicating dispatches, and keeps another account unaffected', async () => {
    const h = createHarness({
      accounts: [
        { name: 'BoxA', host: 'box-a', serverId: 'srv-a' },
        { name: 'BoxB', host: 'box-b', serverId: 'srv-b' },
      ],
    });
    try {
      const [accA, accB] = h.accountIds;
      const team = h.db.teams.createTeam('Demo', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'devA', role: 'developer', duty: 'CodeA', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'devB', role: 'developer', duty: 'CodeB', serverId: 'srv-b', cwd: '/repo' },
      ]);
      const [lead, devA, devB] = h.db.teams.members(team.id);
      const task = h.db.teams.createTask(team.id, 'TwoAccounts', 40);
      h.db.teams.saveSession(lead.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's-lead', told: {} });
      h.db.teams.saveSession(devA.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's-a', told: {} });
      h.db.teams.saveSession(devB.id, { serverId: 'srv-b', cwd: '/repo', sessionId: 's-b', told: {} });
      h.sessionsByServer.get('srv-a')!.set('s-lead', { id: 's-lead', state: 'idle', busy: false });
      h.sessionsByServer.get('srv-b')!.set('s-b', { id: 's-b', state: 'idle', busy: false });

      const dA = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: devA.id, purpose: 'chat', event: 'busyA' });
      h.db.teams.updateDelivery(dA.id, { status: 'running', serverId: 'srv-a', sessionId: 's-a', startedAt: Date.now() });
      h.sessionsByServer.get('srv-a')!.set('s-a', { id: 's-a', state: 'running', busy: true, prompt: `${deliveryTag(dA.id)}\nbusyA` });

      const entryA = h.internal.entries.get(accA)!;
      const entryB = h.internal.entries.get(accB)!;
      let releaseUpdate!: (gate: AccountGate) => void;
      const updateInFlight = new Promise<AccountGate>((resolve) => { releaseUpdate = resolve; });

      h.deploys.get(accA)!.mockResolvedValueOnce({
        socket: entryA.record.socket, token: entryA.record.token, instanceId: entryA.record.instanceId,
        release: 'oldrel0000000000', outdated: true,
      });
      h.deploys.get(accA)!.mockImplementationOnce(() => updateInFlight);

      entryA.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => entryA.updateYield?.state === 'draining');
      expect(entryB.updateYield).toBeUndefined();

      // Member on BoxB keeps dispatching normally while BoxA is draining.
      const qB = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: devB.id, purpose: 'chat', event: 'workB' });
      await h.engine.tick();
      expect(h.db.teams.delivery(qB.id)?.status).toBe('running');
      expect(h.sent.map((s) => s.serverId)).toEqual(['srv-b']);

      // Finish devA so BoxA enters 'updating' and blocks in updateInFlight.
      h.finishSession('srv-a', 's-a', 'Done A');
      await h.engine.tick();
      await waitUntil(() => entryA.updateYield?.state === 'updating');

      // Queue BOTH an automatic turn and a priority user turn on BoxA while restart is in flight -> neither may start!
      const qAutoA = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: devA.id, purpose: 'chat', event: 'after-restart-auto' });
      const qUserA = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: lead.id, purpose: 'lead', event: 'after-restart-user', priority: 1 });
      await h.engine.tick();
      await h.engine.tick();
      expect(h.db.teams.delivery(qAutoA.id)?.status).toBe('queued');
      expect(h.db.teams.delivery(qUserA.id)?.status).toBe('queued');
      expect(h.engine.activity(team.id).find((a) => a.memberId === lead.id)?.note).toBe('is waiting for an account Gate update');
      expect(h.sent.filter((s) => s.serverId === 'srv-a')).toHaveLength(0);

      // Complete restart -> both queued turns execute once each (no duplicates, no loss).
      releaseUpdate({
        socket: entryA.record.socket, token: entryA.record.token, instanceId: entryA.record.instanceId,
        release: 'newrel1111111111', restarted: true,
      });
      await waitUntil(() => !entryA.updateYield && h.sent.filter((s) => s.serverId === 'srv-a').length === 2);
      await h.engine.tick();
      expect(h.sent.filter((s) => s.serverId === 'srv-a').map((s) => s.sessionId).sort()).toEqual(['s-a', 's-lead']);
    } finally {
      h.cleanup();
    }
  });

  it('recovers queued and running turns cleanly after parent Gate restarts mid-drain without loss or duplication', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-yield-restart-'));
    const dbFile = join(dir, 'gate.db');
    try {
      const db1 = createDb(dbFile);
      const account = db1.createServer({ name: 'Box', host: 'box', port: 22, username: 'me', authType: 'privateKey', tool: 'ssh' });
      db1.accountGates.save({ accountId: account.id, instanceId: 'i1', token: 't1', socket: '/tmp/r.sock', release: 'oldrel0000000000' });
      db1.accountGates.markAdopted(account.id);
      const team = db1.teams.createTeam('Demo', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Code', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const [lead, dev1] = db1.teams.members(team.id);
      const task = db1.teams.createTask(team.id, 'Restart', 40);
      db1.teams.saveSession(lead.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's0', told: {} });
      db1.teams.saveSession(dev1.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's1', told: {} });
      const dRun = db1.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: lead.id, purpose: 'lead', event: 'running' });
      db1.teams.updateDelivery(dRun.id, { status: 'running', serverId: 'srv-a', sessionId: 's0', startedAt: Date.now() });
      const dQueued = db1.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'chat', event: 'queued' });
      db1.close();

      // Simulated 3030 restart: fresh DB handle, AccountGates (no persisted drain state), and TeamEngine.
      const db2 = createDb(dbFile);
      const sent: string[] = [];
      const gateways2 = {
        accountServerIds: () => ['srv-a'],
        refreshAccountMonitor: async () => ({ servers: [{ id: 'srv-a', tool: 'codex', state: 'connected', sessions: [] }] }),
        close: () => {},
      } as unknown as Gateways;
      const manager2 = new AccountGates(db2, gateways2, dir);
      const transport2: TeamTransport = {
        servers: async () => [{ id: 'srv-a', name: 'Box', host: 'box', port: 22, username: 'me', tool: 'codex', state: 'connected', sessions: [], hasMore: false }],
        start: vi.fn(),
        send: vi.fn(async (_s, sid) => { sent.push(sid); return { turnId: 't2' }; }),
        read: vi.fn(async (_s, sid) => ({
          busy: sid === 's0',
          asking: false,
          turnId: sid === 's0' ? 't1' : null,
          items: sid === 's0' ? [{ id: 'u1', kind: 'user' as const, text: `${deliveryTag(dRun.id)}\nrunning` }] : [],
        })),
        shell: vi.fn(async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false })),
        worktrees: vi.fn(async () => null),
        addWorktree: vi.fn(async () => {}),
        interrupt: vi.fn(async () => {}),
        rename: vi.fn(async () => {}),
        isArchived: async () => false,
      };
      const engine2 = new TeamEngine(db2.teams, transport2, () => {}, { pollInterval: 0, accountUpdateYield: manager2.yieldHook() });
      manager2.attachTeams(engine2.accountUpdateObserver());

      await engine2.tick();
      expect(db2.teams.delivery(dRun.id)?.status).toBe('running');
      expect(db2.teams.delivery(dQueued.id)?.status).toBe('running');
      expect(sent).toEqual(['s1']);
      await engine2.tick();
      expect(sent).toEqual(['s1']);

      manager2.close();
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function writeMockAccountGateServer(file: string, releaseId: string, instanceId: string) {
  writeFileSync(file, `
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';

const socketPath = process.env.GATE_SOCKET;
const dataDir = process.env.GATE_DATA_DIR;
const pidFile = process.env.GATE_PID_FILE;
const tokenFile = join(dataDir, 'token');
if (!existsSync(tokenFile)) writeFileSync(tokenFile, 'iso-token\\n', { mode: 0o600 });
const token = readFileSync(tokenFile, 'utf8').trim();
const sentFile = join(dataDir, 'sent.log');
const busyFile = join(dataDir, 'busy-team');

const stat = lstatSync(socketPath, { throwIfNoEntry: false });
if (stat) {
  const live = await new Promise((resolve) => {
    const s = connect(socketPath);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
  });
  if (live) process.exit(1);
  unlinkSync(socketPath);
}

const server = createServer(async (req, res) => {
  if (req.headers.authorization !== 'Bearer ' + token) { res.statusCode = 401; res.end('{}'); return; }
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname === '/api/gate') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ protocol: 1, instanceId: ${JSON.stringify(instanceId)}, release: ${JSON.stringify(releaseId)}, pid: process.pid }));
    return;
  }
  if (url.pathname === '/api/monitor') {
    const busy = existsSync(busyFile);
    const legacyFilterPath = join(dataDir, 'legacy-filter.json');
    const legacyFilter = existsSync(legacyFilterPath) ? JSON.parse(readFileSync(legacyFilterPath, 'utf8')) : null;
    const isNewRelease = process.env.GATE_ACCOUNT_RELEASE && legacyFilter?.oldRelease && process.env.GATE_ACCOUNT_RELEASE !== legacyFilter.oldRelease;
    const hiddenBusyActive = existsSync(join(dataDir, 'hidden-busy'));
    const filterFields = legacyFilter
      ? (isNewRelease
        ? { hasFilters: true, hiddenBusy: hiddenBusyActive, ...(hiddenBusyActive ? { hiddenBusySessions: ['solo-hidden'] } : {}) }
        : { hasFilters: true })
      : {};
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      servers: [
        { id: 'local-ssh', name: 'Iso', host: '127.0.0.1', port: 22, username: 'me', tool: 'ssh', state: 'connected', sessions: [] },
        {
          id: 'tool-1', name: 'Iso', host: '127.0.0.1', port: 22, username: 'me', tool: 'codex', state: 'connected',
          ...filterFields,
          sessions: [
            { id: 'team-s1', name: 'S1', cwd: '/repo', preview: '', updatedAt: 1, state: busy ? 'running' : 'idle', canInput: true },
            { id: 'team-s2', name: 'S2', cwd: '/repo', preview: '', updatedAt: 1, state: 'idle', canInput: true },
          ],
        },
      ],
    }));
    return;
  }
  const detailMatch = /^\\/api\\/servers\\/tool-1\\/sessions\\/([^/]+)$/.exec(url.pathname);
  if (detailMatch && req.method === 'GET') {
    const sid = decodeURIComponent(detailMatch[1]);
    if (sid.startsWith('arch-')) {
      const reqLog = join(dataDir, 'forbidden.log');
      writeFileSync(reqLog, (existsSync(reqLog) ? readFileSync(reqLog, 'utf8') : '') + url.pathname + '\\n');
    }
    const busy = sid === 'team-s1' && existsSync(busyFile);
    const doneTag = existsSync(join(dataDir, 'done-tag')) ? readFileSync(join(dataDir, 'done-tag'), 'utf8').trim() : '';
    const items = sid === 'team-s1' && doneTag
      ? [
          { id: 'u1', kind: 'user', text: doneTag + '\\nwork1' },
          ...(busy ? [] : [{ id: 'a1', kind: 'assistant', text: 'Done\\n\`\`\`gate-team\\n{"say":"Done","actions":[{"type":"done","summary":"Done"}]}\\n\`\`\`' }]),
        ]
      : [];
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      session: { id: sid, name: sid, cwd: '/repo', preview: '', updatedAt: 1, state: busy ? 'running' : 'idle', canInput: true },
      items,
      requests: [],
      turnId: busy ? 'turn-1' : null,
    }));
    return;
  }
  const inputMatch = /^\\/api\\/servers\\/tool-1\\/sessions\\/([^/]+)\\/input$/.exec(url.pathname);
  if (inputMatch && req.method === 'POST') {
    const sid = decodeURIComponent(inputMatch[1]);
    let body = '';
    for await (const chunk of req) body += chunk;
    const prev = existsSync(sentFile) ? readFileSync(sentFile, 'utf8') : '';
    writeFileSync(sentFile, prev + JSON.stringify({ release: ${JSON.stringify(releaseId)}, sid, len: body.length }) + '\\n');
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ turnId: 'turn-new' }));
    return;
  }
  if (url.pathname === '/api/account/adopt' && req.method === 'POST') {
    for await (const _chunk of req) { /* drain */ }
    res.setHeader('Content-Type', 'application/json');
    res.end('{}');
    return;
  }
  if (url.pathname === '/api/servers/tool-1/visibility') {
    const reqLog = join(dataDir, 'forbidden.log');
    writeFileSync(reqLog, (existsSync(reqLog) ? readFileSync(reqLog, 'utf8') : '') + url.pathname + '\\n');
    const legacyFilterPath = join(dataDir, 'legacy-filter.json');
    const legacyFilter = existsSync(legacyFilterPath) ? JSON.parse(readFileSync(legacyFilterPath, 'utf8')) : null;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      excludedDirectories: legacyFilter?.excludedDirectories ?? [],
      archivedSessions: legacyFilter?.archivedSessions ?? [],
    }));
    return;
  }
  res.statusCode = 404;
  res.end('{}');
});

server.listen(socketPath, () => {
  chmodSync(socketPath, 0o600);
  if (pidFile) {
    const tmp = pidFile + '.' + process.pid + '.tmp';
    writeFileSync(tmp, String(process.pid) + '\\n', { mode: 0o600 });
    renameSync(tmp, pidFile);
  }
});
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`);
}

function makeStandaloneArchive(cacheDir: string, releaseSource: (file: string) => void) {
  const stage = mkdtempSync(join(tmpdir(), 'gate-yield-pkg-'));
  try {
    mkdirSync(join(stage, 'server', 'dist'), { recursive: true });
    writeFileSync(join(stage, 'package.json'), JSON.stringify({ type: 'module', version }));
    const rt = join(stage, 'runtime');
    writeFileSync(rt, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi\nif [ "$1" = "--smol" ]; then shift; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    chmodSync(rt, 0o700);
    releaseSource(join(stage, 'server', 'dist', 'index.js'));
    const outDir = join(cacheDir, version);
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    const archivePath = join(outDir, `gate-bun-${linuxTarget}.tar.gz`);
    execFileSync('tar', ['-czf', archivePath, '-C', stage, '.']);
    const sha = createHash('sha256').update(readFileSync(archivePath)).digest('hex');
    writeFileSync(join(outDir, `gate-bun-${linuxTarget}.json`), JSON.stringify({ version, sha256: sha }));
    return { releaseId: sha.slice(0, 16), archivePath };
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

describe.runIf(process.platform === 'linux')('isolated real old->new account Gate upgrade via team yield', () => {
  it('drains a live team session on an isolated old account Gate, upgrades the real process to the new release, and dispatches the queued turn once on the new release', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gate-iso-yield-'));
    const fakeHome = join(base, 'home');
    const parentData = join(base, 'parent');
    const cacheDir = join(parentData, 'cache', 'standalone');
    const root = join(fakeHome, '.gate', 'account-v1');
    const accountData = join(root, 'data');
    const socket = join(root, 'gate.sock');
    mkdirSync(accountData, { recursive: true, mode: 0o700 });
    mkdirSync(parentData, { recursive: true, mode: 0o700 });

    let oldChild: ReturnType<typeof spawn> | undefined;
    let newPid: number | undefined;
    const db = createDb(join(parentData, 'gate.db'));
    const gateways = new Gateways(db, () => {});
    const manager = new AccountGates(db, gateways, cacheDir, { yieldTimeoutMs: 10_000, retryIntervalMs: 10 * 60_000, settlePollMs: 50 });

    try {
      vi.stubEnv('HOME', fakeHome);
      // 1. Prepare old release & start real old account Gate process on isolated Unix socket.
      const oldRel = 'old0000000000001';
      const oldDir = join(root, 'releases', oldRel);
      mkdirSync(join(oldDir, 'server', 'dist'), { recursive: true });
      writeFileSync(join(oldDir, 'package.json'), JSON.stringify({ type: 'module', version }));
      const oldRt = join(oldDir, 'runtime');
      writeFileSync(oldRt, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi\nif [ "$1" = "--smol" ]; then shift; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
      chmodSync(oldRt, 0o700);
      writeMockAccountGateServer(join(oldDir, 'server', 'dist', 'index.js'), oldRel, 'inst-iso');
      writeFileSync(join(accountData, 'token'), 'iso-token\n', { mode: 0o600 });
      writeFileSync(join(root, 'release'), `${oldRel}\n`, { mode: 0o600 });
      writeFileSync(join(accountData, 'busy-team'), '1\n');

      // 2. Prepare new release archive in parent's isolated standalone dir.
      const realPkg = makeStandaloneArchive(cacheDir, (file) => {
        writeMockAccountGateServer(file, 'placeholder', 'inst-iso');
        const patched = readFileSync(file, 'utf8').replaceAll(
          'release: "placeholder"',
          'release: process.env.GATE_ACCOUNT_RELEASE || "placeholder"',
        );
        writeFileSync(file, patched);
      });
      const newRel = realPkg.releaseId;
      expect(newRel).not.toBe(oldRel);
      vi.stubEnv('GATE_STANDALONE_DIR', join(cacheDir, version));

      oldChild = spawn(process.execPath, [join(oldDir, 'server', 'dist', 'index.js')], {
        env: { ...process.env, HOME: fakeHome, GATE_DATA_DIR: accountData, GATE_SOCKET: socket, GATE_ACCOUNT: '1', GATE_ACCOUNT_RELEASE: oldRel, GATE_PID_FILE: join(root, 'gate.pid') },
        stdio: 'ignore',
      });
      await waitUntil(() => existsSync(socket) && existsSync(join(root, 'gate.pid')), 5_000);
      const oldPid = Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim());
      expect(isAlive(oldPid)).toBe(true);

      // 3. Wire parent DB, AccountGates (using connectLocal against isolated fakeHome), Gateways, and TeamEngine.
      const account = db.createServer({ name: 'Iso', host: '127.0.0.1', port: 22, username: 'me', authType: 'local', tool: 'ssh' });
      db.accountGates.save({ accountId: account.id, instanceId: 'inst-iso', token: 'iso-token', socket, release: oldRel });
      db.accountGates.markAdopted(account.id);

      const internal = manager as unknown as {
        deploy: (accountId: string, known?: AccountGateRecord, beforeStop?: () => boolean | Promise<boolean>) => Promise<AccountGate>;
      };
      internal.deploy = async (_accountId, known, beforeStop) => {
        const ssh = connectLocal();
        try { return await deployAccountGate(ssh, { cacheDir, known, installDir: join(base, 'no-local-install'), startupTimeoutMs: 10_000, stopTimeoutMs: 5_000, beforeStop }); }
        finally { ssh.end(); }
      };

      const agents = { monitor: () => ({ servers: [] }) } as unknown as AgentService;
      const transport = createTeamTransport(agents, gateways);
      const engine = new TeamEngine(db.teams, transport, () => {}, { pollInterval: 0, settleTime: 0, accountUpdateYield: manager.yieldHook() });
      manager.attachTeams(engine.accountUpdateObserver());

      const team = db.teams.createTeam('IsoTeam', 'Upgrade test', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'tool-1', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Dev1', serverId: 'tool-1', cwd: '/repo' },
        { handle: 'dev2', role: 'developer', duty: 'Dev2', serverId: 'tool-1', cwd: '/repo' },
      ]);
      const [, dev1, dev2] = db.teams.members(team.id);
      const task = db.teams.createTask(team.id, 'Upgrade', 40);
      db.teams.saveSession(dev1.id, { serverId: 'tool-1', cwd: '/repo', sessionId: 'team-s1', told: {} });
      db.teams.saveSession(dev2.id, { serverId: 'tool-1', cwd: '/repo', sessionId: 'team-s2', told: {} });
      const d1 = db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'chat', event: 'work1' });
      db.teams.updateDelivery(d1.id, { status: 'running', serverId: 'tool-1', sessionId: 'team-s1', startedAt: Date.now() });
      writeFileSync(join(accountData, 'done-tag'), deliveryTag(d1.id));
      const q2 = db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev2.id, purpose: 'chat', event: 'work2' });

      // Start AccountGates: opens real AccountTunnel to old account Gate, sees outdated + busy -> enters draining!
      manager.start();
      await waitUntil(() => gateways.accountServerIds(account.id).includes('tool-1'), 5_000);
      manager.reconcile();
      await waitUntil(() => manager.yieldMode('tool-1') === 'draining', 10_000);

      // Queued turn q2 stays deferred while team-s1 is running.
      await engine.tick();
      expect(db.teams.delivery(q2.id)?.status).toBe('queued');
      expect(engine.activity(team.id).find((a) => a.memberId === dev2.id)?.note).toBe('is waiting for an account Gate update');
      expect(existsSync(join(accountData, 'sent.log'))).toBe(false);

      // Finish team-s1 -> TeamEngine finishes d1 -> AccountGates upgrades real process oldRel -> newRel!
      rmSync(join(accountData, 'busy-team'), { force: true });
      await engine.tick();
      expect(db.teams.delivery(d1.id)?.status).toBe('done');

      await waitUntil(() => db.accountGates.get(account.id)?.release === newRel && !manager.yieldMode('tool-1'), 15_000);
      newPid = Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim());
      expect(newPid).not.toBe(oldPid);
      expect(isAlive(oldPid)).toBe(false);
      expect(isAlive(newPid)).toBe(true);
      expect(readFileSync(join(root, 'release'), 'utf8').trim()).toBe(newRel);

      // Queued turn q2 now executes ONCE on the NEW release!
      // The child writes sent.log before the parent receives the acknowledgement.
      await waitUntil(() => existsSync(join(accountData, 'sent.log')) && db.teams.delivery(q2.id)?.status === 'running', 5_000);
      const sentLines = readFileSync(join(accountData, 'sent.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { release: string; sid: string; len: number });
      expect(sentLines.map(({ release, sid }) => ({ release, sid }))).toEqual([{ release: newRel, sid: 'team-s2' }]);
      expect(sentLines[0].len).toBeGreaterThan(0);
      expect(db.teams.delivery(q2.id)?.status).toBe('running');
    } finally {
      manager.close();
      gateways.close();
      db.close();
      if (oldChild?.pid && isAlive(oldChild.pid)) { try { process.kill(oldChild.pid, 'SIGKILL'); } catch { /* ignore */ } }
      if (newPid && isAlive(newPid)) { try { process.kill(newPid, 'SIGKILL'); } catch { /* ignore */ } }
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  it('holds new team turns before stopping an already-idle old account Gate on first direct upgrade and runs each turn once after reconnect', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gate-iso-direct-'));
    const fakeHome = join(base, 'home');
    const parentData = join(base, 'parent');
    const cacheDir = join(parentData, 'cache', 'standalone');
    const root = join(fakeHome, '.gate', 'account-v1');
    const accountData = join(root, 'data');
    const socket = join(root, 'gate.sock');
    mkdirSync(accountData, { recursive: true, mode: 0o700 });
    mkdirSync(parentData, { recursive: true, mode: 0o700 });

    let oldChild: ReturnType<typeof spawn> | undefined;
    let newPid: number | undefined;
    const db = createDb(join(parentData, 'gate.db'));
    const gateways = new Gateways(db, () => {});
    const manager = new AccountGates(db, gateways, cacheDir, { yieldTimeoutMs: 10_000, retryIntervalMs: 10 * 60_000, settlePollMs: 50 });

    try {
      vi.stubEnv('HOME', fakeHome);
      const oldRel = 'olddirect0000001';
      const oldDir = join(root, 'releases', oldRel);
      mkdirSync(join(oldDir, 'server', 'dist'), { recursive: true });
      writeFileSync(join(oldDir, 'package.json'), JSON.stringify({ type: 'module', version }));
      const oldRt = join(oldDir, 'runtime');
      writeFileSync(oldRt, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi\nif [ "$1" = "--smol" ]; then shift; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
      chmodSync(oldRt, 0o700);
      writeMockAccountGateServer(join(oldDir, 'server', 'dist', 'index.js'), oldRel, 'inst-direct');
      writeFileSync(join(accountData, 'token'), 'iso-token\n', { mode: 0o600 });
      writeFileSync(join(root, 'release'), `${oldRel}\n`, { mode: 0o600 });
      // No busy-team file: the old account Gate is IDLE on the very first check!

      const realPkg = makeStandaloneArchive(cacheDir, (file) => {
        writeMockAccountGateServer(file, 'placeholder', 'inst-direct');
        const patched = readFileSync(file, 'utf8').replaceAll(
          'release: "placeholder"',
          'release: process.env.GATE_ACCOUNT_RELEASE || "placeholder"',
        );
        writeFileSync(file, patched);
      });
      const newRel = realPkg.releaseId;
      vi.stubEnv('GATE_STANDALONE_DIR', join(cacheDir, version));

      oldChild = spawn(process.execPath, [join(oldDir, 'server', 'dist', 'index.js')], {
        env: { ...process.env, HOME: fakeHome, GATE_DATA_DIR: accountData, GATE_SOCKET: socket, GATE_ACCOUNT: '1', GATE_ACCOUNT_RELEASE: oldRel, GATE_PID_FILE: join(root, 'gate.pid') },
        stdio: 'ignore',
      });
      await waitUntil(() => existsSync(socket) && existsSync(join(root, 'gate.pid')), 5_000);
      const oldPid = Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim());

      const account = db.createServer({ name: 'IsoDirect', host: '127.0.0.1', port: 22, username: 'me', authType: 'local', tool: 'ssh' });
      db.accountGates.save({ accountId: account.id, instanceId: 'inst-direct', token: 'iso-token', socket, release: oldRel });
      db.accountGates.markAdopted(account.id);

      let reachedBeforeStop!: () => void;
      const beforeStopReached = new Promise<void>((resolve) => { reachedBeforeStop = resolve; });
      let releaseStop!: () => void;
      const stopReleased = new Promise<void>((resolve) => { releaseStop = resolve; });

      const internal = manager as unknown as {
        deploy: (accountId: string, known?: AccountGateRecord, beforeStop?: () => boolean | Promise<boolean>) => Promise<AccountGate>;
      };
      internal.deploy = async (_accountId, known, beforeStop) => {
        const ssh = connectLocal();
        try {
          return await deployAccountGate(ssh, {
            cacheDir, known, installDir: join(base, 'no-local-install'), startupTimeoutMs: 10_000, stopTimeoutMs: 5_000,
            beforeStop: async () => {
              const allowed = beforeStop ? await beforeStop() : true;
              reachedBeforeStop();
              await stopReleased;
              return allowed;
            },
          });
        } finally { ssh.end(); }
      };

      const agents = { monitor: () => ({ servers: [] }) } as unknown as AgentService;
      const transport = createTeamTransport(agents, gateways);
      const engine = new TeamEngine(db.teams, transport, () => {}, { pollInterval: 0, settleTime: 0, accountUpdateYield: manager.yieldHook() });
      manager.attachTeams(engine.accountUpdateObserver());

      const team = db.teams.createTeam('DirectTeam', 'Direct upgrade test', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'tool-1', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Dev1', serverId: 'tool-1', cwd: '/repo' },
      ]);
      const [lead, dev1] = db.teams.members(team.id);
      const task = db.teams.createTask(team.id, 'Direct', 40);
      db.teams.saveSession(lead.id, { serverId: 'tool-1', cwd: '/repo', sessionId: 'team-s1', told: {} });
      db.teams.saveSession(dev1.id, { serverId: 'tool-1', cwd: '/repo', sessionId: 'team-s2', told: {} });

      manager.start();
      await waitUntil(() => gateways.accountServerIds(account.id).includes('tool-1'), 5_000);
      expect(manager.yieldMode('tool-1')).toBeUndefined();

      // Trigger first direct update check -> pauses right after beforeStop, before final busy check / stop!
      manager.reconcile();
      await beforeStopReached;
      expect(manager.yieldMode('tool-1')).toBe('updating');

      // Queue both an automatic turn and a priority turn while paused before stopping the old process.
      const qAuto = db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'chat', event: 'auto-direct' });
      const qUser = db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: lead.id, purpose: 'lead', event: 'user-direct', priority: 1 });
      await engine.tick();
      await engine.tick();
      expect(db.teams.delivery(qAuto.id)?.status).toBe('queued');
      expect(db.teams.delivery(qUser.id)?.status).toBe('queued');
      expect(existsSync(join(accountData, 'sent.log'))).toBe(false);

      // Release stop -> old process exits, new process starts, both queued turns execute once each on newRel!
      releaseStop();
      await waitUntil(() => db.accountGates.get(account.id)?.release === newRel && !manager.yieldMode('tool-1'), 15_000);
      newPid = Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim());
      expect(newPid).not.toBe(oldPid);
      expect(isAlive(oldPid)).toBe(false);
      expect(isAlive(newPid)).toBe(true);

      await waitUntil(() => {
        if (!existsSync(join(accountData, 'sent.log'))) return false;
        return readFileSync(join(accountData, 'sent.log'), 'utf8').trim().split('\n').length === 2;
      }, 5_000);
      await engine.tick();
      const sentLines = readFileSync(join(accountData, 'sent.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { release: string; sid: string });
      expect(sentLines.map(({ release, sid }) => ({ release, sid })).sort((a, b) => a.sid.localeCompare(b.sid))).toEqual([
        { release: newRel, sid: 'team-s1' },
        { release: newRel, sid: 'team-s2' },
      ]);
    } finally {
      manager.close();
      gateways.close();
      db.close();
      if (oldChild?.pid && isAlive(oldChild.pid)) { try { process.kill(oldChild.pid, 'SIGKILL'); } catch { /* ignore */ } }
      if (newPid && isAlive(newPid)) { try { process.kill(newPid, 'SIGKILL'); } catch { /* ignore */ } }
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  it('holds new team turns before stopping an outdated old account Gate during tunnel recover() and runs each turn once after reconnect', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gate-iso-recover-'));
    const fakeHome = join(base, 'home');
    const parentData = join(base, 'parent');
    const cacheDir = join(parentData, 'cache', 'standalone');
    const root = join(fakeHome, '.gate', 'account-v1');
    const accountData = join(root, 'data');
    const socket = join(root, 'gate.sock');
    mkdirSync(accountData, { recursive: true, mode: 0o700 });
    mkdirSync(parentData, { recursive: true, mode: 0o700 });

    let oldChild: ReturnType<typeof spawn> | undefined;
    let newPid: number | undefined;
    const db = createDb(join(parentData, 'gate.db'));
    const gateways = new Gateways(db, () => {});
    const manager = new AccountGates(db, gateways, cacheDir, { yieldTimeoutMs: 10_000, retryIntervalMs: 10 * 60_000, settlePollMs: 50 });

    try {
      vi.stubEnv('HOME', fakeHome);
      const oldRel = 'oldrecov00000001';
      const oldDir = join(root, 'releases', oldRel);
      mkdirSync(join(oldDir, 'server', 'dist'), { recursive: true });
      writeFileSync(join(oldDir, 'package.json'), JSON.stringify({ type: 'module', version }));
      const oldRt = join(oldDir, 'runtime');
      writeFileSync(oldRt, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi\nif [ "$1" = "--smol" ]; then shift; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
      chmodSync(oldRt, 0o700);
      writeMockAccountGateServer(join(oldDir, 'server', 'dist', 'index.js'), oldRel, 'inst-recov');
      writeFileSync(join(accountData, 'token'), 'iso-token\n', { mode: 0o600 });
      writeFileSync(join(root, 'release'), `${oldRel}\n`, { mode: 0o600 });

      const realPkg = makeStandaloneArchive(cacheDir, (file) => {
        writeMockAccountGateServer(file, 'placeholder', 'inst-recov');
        const patched = readFileSync(file, 'utf8').replaceAll(
          'release: "placeholder"',
          'release: process.env.GATE_ACCOUNT_RELEASE || "placeholder"',
        );
        writeFileSync(file, patched);
      });
      const newRel = realPkg.releaseId;
      vi.stubEnv('GATE_STANDALONE_DIR', join(cacheDir, version));

      oldChild = spawn(process.execPath, [join(oldDir, 'server', 'dist', 'index.js')], {
        env: { ...process.env, HOME: fakeHome, GATE_DATA_DIR: accountData, GATE_SOCKET: socket, GATE_ACCOUNT: '1', GATE_ACCOUNT_RELEASE: oldRel, GATE_PID_FILE: join(root, 'gate.pid') },
        stdio: 'ignore',
      });
      await waitUntil(() => existsSync(socket) && existsSync(join(root, 'gate.pid')), 5_000);
      const oldPid = Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim());

      const account = db.createServer({ name: 'IsoRecov', host: '127.0.0.1', port: 22, username: 'me', authType: 'local', tool: 'ssh' });
      db.accountGates.save({ accountId: account.id, instanceId: 'inst-recov', token: 'iso-token', socket, release: oldRel });
      db.accountGates.markAdopted(account.id);

      let reachedBeforeStop!: () => void;
      const beforeStopReached = new Promise<void>((resolve) => { reachedBeforeStop = resolve; });
      let releaseStop!: () => void;
      const stopReleased = new Promise<void>((resolve) => { releaseStop = resolve; });

      const internal = manager as unknown as {
        entries: Map<string, { nextUpdate: number }>;
        deploy: (accountId: string, known?: AccountGateRecord, beforeStop?: () => boolean | Promise<boolean>) => Promise<AccountGate>;
        recover: (accountId: string) => void;
      };
      internal.deploy = async (_accountId, known, beforeStop) => {
        const ssh = connectLocal();
        try {
          return await deployAccountGate(ssh, {
            cacheDir, known, installDir: join(base, 'no-local-install'), startupTimeoutMs: 10_000, stopTimeoutMs: 5_000,
            beforeStop: async () => {
              const allowed = beforeStop ? await beforeStop() : true;
              reachedBeforeStop();
              await stopReleased;
              return allowed;
            },
          });
        } finally { ssh.end(); }
      };

      const agents = { monitor: () => ({ servers: [] }) } as unknown as AgentService;
      const transport = createTeamTransport(agents, gateways);
      const engine = new TeamEngine(db.teams, transport, () => {}, { pollInterval: 0, settleTime: 0, accountUpdateYield: manager.yieldHook() });
      manager.attachTeams(engine.accountUpdateObserver());

      const team = db.teams.createTeam('RecovTeam', 'Tunnel recover test', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'tool-1', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Dev1', serverId: 'tool-1', cwd: '/repo' },
      ]);
      const [lead, dev1] = db.teams.members(team.id);
      const task = db.teams.createTask(team.id, 'Recover', 40);
      db.teams.saveSession(lead.id, { serverId: 'tool-1', cwd: '/repo', sessionId: 'team-s1', told: {} });
      db.teams.saveSession(dev1.id, { serverId: 'tool-1', cwd: '/repo', sessionId: 'team-s2', told: {} });

      manager.start();
      await waitUntil(() => gateways.accountServerIds(account.id).includes('tool-1'), 5_000);
      // Suppress scheduled updates so ONLY tunnel recover() triggers the restart!
      internal.entries.get(account.id)!.nextUpdate = Number.POSITIVE_INFINITY;
      expect(manager.yieldMode('tool-1')).toBeUndefined();

      internal.recover(account.id);
      await beforeStopReached;
      expect(manager.yieldMode('tool-1')).toBe('updating');

      const qAuto = db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'chat', event: 'auto-recover' });
      const qUser = db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: lead.id, purpose: 'lead', event: 'user-recover', priority: 1 });
      await engine.tick();
      await engine.tick();
      expect(db.teams.delivery(qAuto.id)?.status).toBe('queued');
      expect(db.teams.delivery(qUser.id)?.status).toBe('queued');
      expect(existsSync(join(accountData, 'sent.log'))).toBe(false);

      releaseStop();
      await waitUntil(() => db.accountGates.get(account.id)?.release === newRel && !manager.yieldMode('tool-1'), 15_000);
      newPid = Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim());
      expect(newPid).not.toBe(oldPid);
      expect(isAlive(oldPid)).toBe(false);
      expect(isAlive(newPid)).toBe(true);

      await waitUntil(() => {
        if (!existsSync(join(accountData, 'sent.log'))) return false;
        return readFileSync(join(accountData, 'sent.log'), 'utf8').trim().split('\n').length === 2;
      }, 5_000);
      await engine.tick();
      const sentLines = readFileSync(join(accountData, 'sent.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { release: string; sid: string });
      expect(sentLines.map(({ release, sid }) => ({ release, sid })).sort((a, b) => a.sid.localeCompare(b.sid))).toEqual([
        { release: newRel, sid: 'team-s1' },
        { release: newRel, sid: 'team-s2' },
      ]);
    } finally {
      manager.close();
      gateways.close();
      db.close();
      if (oldChild?.pid && isAlive(oldChild.pid)) { try { process.kill(oldChild.pid, 'SIGKILL'); } catch { /* ignore */ } }
      if (newPid && isAlive(newPid)) { try { process.kill(newPid, 'SIGKILL'); } catch { /* ignore */ } }
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  it('drains and upgrades a legacy account Gate with excluded directories and archived sessions without reading archives, then blocks future updates when hidden sessions run on the new release', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gate-iso-legacy-'));
    const fakeHome = join(base, 'home');
    const parentData = join(base, 'parent');
    const cacheDir = join(parentData, 'cache', 'standalone');
    const root = join(fakeHome, '.gate', 'account-v1');
    const accountData = join(root, 'data');
    const socket = join(root, 'gate.sock');
    mkdirSync(accountData, { recursive: true, mode: 0o700 });
    mkdirSync(parentData, { recursive: true, mode: 0o700 });

    let oldChild: ReturnType<typeof spawn> | undefined;
    let newPid: number | undefined;
    const db = createDb(join(parentData, 'gate.db'));
    const gateways = new Gateways(db, () => {});
    const manager = new AccountGates(db, gateways, cacheDir, { yieldTimeoutMs: 10_000, retryIntervalMs: 10 * 60_000, settlePollMs: 50 });
    const infoSpy = vi.spyOn(log, 'info');

    try {
      vi.stubEnv('HOME', fakeHome);
      const oldRel = 'oldlegcy00000001';
      const oldDir = join(root, 'releases', oldRel);
      mkdirSync(join(oldDir, 'server', 'dist'), { recursive: true });
      writeFileSync(join(oldDir, 'package.json'), JSON.stringify({ type: 'module', version }));
      const oldRt = join(oldDir, 'runtime');
      writeFileSync(oldRt, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi\nif [ "$1" = "--smol" ]; then shift; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
      chmodSync(oldRt, 0o700);
      writeMockAccountGateServer(join(oldDir, 'server', 'dist', 'index.js'), oldRel, 'inst-legacy');
      writeFileSync(join(accountData, 'token'), 'iso-token\n', { mode: 0o600 });
      writeFileSync(join(root, 'release'), `${oldRel}\n`, { mode: 0o600 });
      writeFileSync(join(accountData, 'busy-team'), '1\n');
      // Exact baseline 4846f67 state: hasFilters: true with NO hiddenBusy, plus excluded directories and archived sessions.
      writeFileSync(join(accountData, 'legacy-filter.json'), JSON.stringify({
        oldRelease: oldRel,
        excludedDirectories: ['/secret/private-dir'],
        archivedSessions: [
          { id: 'arch-1', name: 'Archived Secret 1', cwd: '/repo', archivedAt: 1 },
          { id: 'arch-2', name: 'Archived Secret 2', cwd: '/repo', archivedAt: 2 },
        ],
      }));

      const realPkg = makeStandaloneArchive(cacheDir, (file) => {
        writeMockAccountGateServer(file, 'placeholder', 'inst-legacy');
        const patched = readFileSync(file, 'utf8').replaceAll(
          'release: "placeholder"',
          'release: process.env.GATE_ACCOUNT_RELEASE || "placeholder"',
        );
        writeFileSync(file, patched);
      });
      const newRel = realPkg.releaseId;
      vi.stubEnv('GATE_STANDALONE_DIR', join(cacheDir, version));

      oldChild = spawn(process.execPath, [join(oldDir, 'server', 'dist', 'index.js')], {
        env: { ...process.env, HOME: fakeHome, GATE_DATA_DIR: accountData, GATE_SOCKET: socket, GATE_ACCOUNT: '1', GATE_ACCOUNT_RELEASE: oldRel, GATE_PID_FILE: join(root, 'gate.pid') },
        stdio: 'ignore',
      });
      await waitUntil(() => existsSync(socket) && existsSync(join(root, 'gate.pid')), 5_000);
      const oldPid = Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim());

      const account = db.createServer({ name: 'IsoLegacy', host: '127.0.0.1', port: 22, username: 'me', authType: 'local', tool: 'ssh' });
      db.accountGates.save({ accountId: account.id, instanceId: 'inst-legacy', token: 'iso-token', socket, release: oldRel });
      db.accountGates.markAdopted(account.id);

      const internal = manager as unknown as {
        deploy: (accountId: string, known?: AccountGateRecord, beforeStop?: () => boolean | Promise<boolean>) => Promise<AccountGate>;
      };
      internal.deploy = async (_accountId, known, beforeStop) => {
        const ssh = connectLocal();
        try { return await deployAccountGate(ssh, { cacheDir, known, installDir: join(base, 'no-local-install'), startupTimeoutMs: 10_000, stopTimeoutMs: 5_000, beforeStop }); }
        finally { ssh.end(); }
      };

      const agents = { monitor: () => ({ servers: [] }) } as unknown as AgentService;
      const transport = createTeamTransport(agents, gateways);
      const engine = new TeamEngine(db.teams, transport, () => {}, { pollInterval: 0, settleTime: 0, accountUpdateYield: manager.yieldHook() });
      manager.attachTeams(engine.accountUpdateObserver());

      const team = db.teams.createTeam('LegacyTeam', 'Legacy upgrade', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'tool-1', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Dev1', serverId: 'tool-1', cwd: '/repo' },
        { handle: 'dev2', role: 'developer', duty: 'Dev2', serverId: 'tool-1', cwd: '/repo' },
      ]);
      const [, dev1, dev2] = db.teams.members(team.id);
      const task = db.teams.createTask(team.id, 'Legacy', 40);
      db.teams.saveSession(dev1.id, { serverId: 'tool-1', cwd: '/repo', sessionId: 'team-s1', told: {} });
      db.teams.saveSession(dev2.id, { serverId: 'tool-1', cwd: '/repo', sessionId: 'team-s2', told: {} });
      const d1 = db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'chat', event: 'work1' });
      db.teams.updateDelivery(d1.id, { status: 'running', serverId: 'tool-1', sessionId: 'team-s1', startedAt: Date.now() });
      writeFileSync(join(accountData, 'done-tag'), deliveryTag(d1.id));
      const q2 = db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev2.id, purpose: 'chat', event: 'work2' });

      manager.start();
      await waitUntil(() => gateways.accountServerIds(account.id).includes('tool-1'), 5_000);
      manager.reconcile();
      await waitUntil(() => manager.yieldMode('tool-1') === 'draining', 10_000);

      rmSync(join(accountData, 'busy-team'), { force: true });
      await engine.tick();
      expect(db.teams.delivery(d1.id)?.status).toBe('done');

      await waitUntil(() => db.accountGates.get(account.id)?.release === newRel && !manager.yieldMode('tool-1'), 15_000);
      newPid = Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim());
      expect(newPid).not.toBe(oldPid);
      expect(isAlive(oldPid)).toBe(false);
      expect(isAlive(newPid)).toBe(true);

      await waitUntil(() => existsSync(join(accountData, 'sent.log')) && db.teams.delivery(q2.id)?.status === 'running', 5_000);
      const sentLines = readFileSync(join(accountData, 'sent.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { release: string; sid: string });
      expect(sentLines.map(({ release, sid }) => ({ release, sid }))).toEqual([{ release: newRel, sid: 'team-s2' }]);
      expect(db.teams.delivery(q2.id)?.status).toBe('running');

      // Zero requests to /visibility or archived session endpoints throughout drain + upgrade + resume.
      expect(existsSync(join(accountData, 'forbidden.log'))).toBe(false);

      // Logged legacy fallback note without leaking any directory paths or session names.
      const legacyLogs = infoSpy.mock.calls.filter(([msg]) => typeof msg === 'string' && msg.includes('hiddenBusy'));
      expect(legacyLogs.length).toBeGreaterThan(0);
      for (const call of legacyLogs) {
        const serialized = JSON.stringify(call);
        expect(serialized).not.toContain('/secret/private-dir');
        expect(serialized).not.toContain('arch-1');
        expect(serialized).not.toContain('Archived Secret');
      }

      // Now on the upgraded release (which emits hiddenBusy), a running session in an excluded directory blocks updates!
      writeFileSync(join(accountData, 'hidden-busy'), '1\n');
      const newerCacheDir = join(parentData, 'cache', 'standalone-v2');
      makeStandaloneArchive(newerCacheDir, (file) => {
        writeMockAccountGateServer(file, 'placeholder', 'inst-legacy');
        const patched = readFileSync(file, 'utf8').replaceAll(
          'release: "placeholder"',
          'release: process.env.GATE_ACCOUNT_RELEASE || "placeholder"',
        ) + '\n// newer build marker\n';
        writeFileSync(file, patched);
      });
      vi.stubEnv('GATE_STANDALONE_DIR', join(newerCacheDir, version));
      const ssh = connectLocal();
      try {
        const nextGate = await deployAccountGate(ssh, {
          cacheDir: newerCacheDir, known: { token: 'iso-token' },
          installDir: join(base, 'no-local-install'), startupTimeoutMs: 10_000, stopTimeoutMs: 5_000,
        });
        expect(nextGate.outdated).toBe(true);
        expect(nextGate.release).toBe(newRel);
        expect(nextGate.restarted).toBeUndefined();
      } finally {
        ssh.end();
      }
      expect(isAlive(newPid)).toBe(true);
      expect(Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim())).toBe(newPid);
      expect(existsSync(join(accountData, 'forbidden.log'))).toBe(false);
    } finally {
      infoSpy.mockRestore();
      manager.close();
      gateways.close();
      db.close();
      if (oldChild?.pid && isAlive(oldChild.pid)) { try { process.kill(oldChild.pid, 'SIGKILL'); } catch { /* ignore */ } }
      if (newPid && isAlive(newPid)) { try { process.kill(newPid, 'SIGKILL'); } catch { /* ignore */ } }
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);

  it('holds automatic and priority turns across shared-account migration when adding another login profile, runs each turn once after reconnect, and recovers on migration failure', async () => {
    const base = mkdtempSync(join(tmpdir(), 'gate-iso-migrate-'));
    const fakeHome = join(base, 'home');
    const parentData = join(base, 'parent');
    const cacheDir = join(parentData, 'cache', 'standalone');
    const root = join(fakeHome, '.gate', 'account-v1');
    const accountData = join(root, 'data');
    const socket = join(root, 'gate.sock');
    mkdirSync(accountData, { recursive: true, mode: 0o700 });
    mkdirSync(parentData, { recursive: true, mode: 0o700 });

    let oldChild: ReturnType<typeof spawn> | undefined;
    let newPid: number | undefined;
    const db = createDb(join(parentData, 'gate.db'));
    const gateways = new Gateways(db, () => {});
    const manager = new AccountGates(db, gateways, cacheDir, { yieldTimeoutMs: 10_000, retryIntervalMs: 10 * 60_000, settlePollMs: 50 });

    try {
      vi.stubEnv('HOME', fakeHome);
      const oldRel = 'oldmigrt00000001';
      const oldDir = join(root, 'releases', oldRel);
      mkdirSync(join(oldDir, 'server', 'dist'), { recursive: true });
      writeFileSync(join(oldDir, 'package.json'), JSON.stringify({ type: 'module', version }));
      const oldRt = join(oldDir, 'runtime');
      writeFileSync(oldRt, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi\nif [ "$1" = "--smol" ]; then shift; fi\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
      chmodSync(oldRt, 0o700);
      writeMockAccountGateServer(join(oldDir, 'server', 'dist', 'index.js'), oldRel, 'inst-migrt');
      writeFileSync(join(accountData, 'token'), 'iso-token\n', { mode: 0o600 });
      writeFileSync(join(root, 'release'), `${oldRel}\n`, { mode: 0o600 });

      const realPkg = makeStandaloneArchive(cacheDir, (file) => {
        writeMockAccountGateServer(file, 'placeholder', 'inst-migrt');
        const patched = readFileSync(file, 'utf8').replaceAll(
          'release: "placeholder"',
          'release: process.env.GATE_ACCOUNT_RELEASE || "placeholder"',
        );
        writeFileSync(file, patched);
      });
      const newRel = realPkg.releaseId;
      vi.stubEnv('GATE_STANDALONE_DIR', join(cacheDir, version));

      oldChild = spawn(process.execPath, [join(oldDir, 'server', 'dist', 'index.js')], {
        env: { ...process.env, HOME: fakeHome, GATE_DATA_DIR: accountData, GATE_SOCKET: socket, GATE_ACCOUNT: '1', GATE_ACCOUNT_RELEASE: oldRel, GATE_PID_FILE: join(root, 'gate.pid') },
        stdio: 'ignore',
      });
      await waitUntil(() => existsSync(socket) && existsSync(join(root, 'gate.pid')), 5_000);
      const oldPid = Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim());

      const acc1 = db.createServer({ name: 'IsoMigrate', host: '127.0.0.1', port: 22, username: 'me', authType: 'local', tool: 'ssh' });
      db.accountGates.save({ accountId: acc1.id, instanceId: 'inst-migrt', token: 'iso-token', socket, release: oldRel });
      db.accountGates.markAdopted(acc1.id);

      let reachedBeforeStop!: () => void;
      const beforeStopReached = new Promise<void>((resolve) => { reachedBeforeStop = resolve; });
      let releaseStop!: () => void;
      const stopReleased = new Promise<void>((resolve) => { releaseStop = resolve; });

      let failNextDeploy = false;
      let reachedFailBeforeStop!: () => void;
      const failBeforeStopReached = new Promise<void>((resolve) => { reachedFailBeforeStop = resolve; });
      let releaseFail!: () => void;
      const failReleased = new Promise<void>((resolve) => { releaseFail = resolve; });

      const internal = manager as unknown as {
        entries: Map<string, { nextUpdate: number }>;
        deploy: (accountId: string, known?: AccountGateRecord, beforeStop?: () => boolean | Promise<boolean>) => Promise<AccountGate>;
      };
      internal.deploy = async (_accountId, known, beforeStop) => {
        if (failNextDeploy) {
          const allowed = beforeStop ? await beforeStop() : true;
          expect(allowed).toBe(true);
          reachedFailBeforeStop();
          await failReleased;
          throw new Error('migration deploy failed');
        }
        const ssh = connectLocal();
        try {
          return await deployAccountGate(ssh, {
            cacheDir, known, installDir: join(base, 'no-local-install'), startupTimeoutMs: 10_000, stopTimeoutMs: 5_000,
            beforeStop: async () => {
              const allowed = beforeStop ? await beforeStop() : true;
              reachedBeforeStop();
              await stopReleased;
              return allowed;
            },
          });
        } finally { ssh.end(); }
      };

      const agents = { monitor: () => ({ servers: [] }) } as unknown as AgentService;
      const transport = createTeamTransport(agents, gateways);
      const engine = new TeamEngine(db.teams, transport, () => {}, { pollInterval: 0, settleTime: 0, accountUpdateYield: manager.yieldHook() });
      manager.attachTeams(engine.accountUpdateObserver());

      const team = db.teams.createTeam('MigrateTeam', 'Shared account migration test', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'tool-1', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Dev1', serverId: 'tool-1', cwd: '/repo' },
      ]);
      const [lead, dev1] = db.teams.members(team.id);
      const task = db.teams.createTask(team.id, 'Migrate', 40);
      db.teams.saveSession(lead.id, { serverId: 'tool-1', cwd: '/repo', sessionId: 'team-s1', told: {} });
      db.teams.saveSession(dev1.id, { serverId: 'tool-1', cwd: '/repo', sessionId: 'team-s2', told: {} });

      manager.start();
      await waitUntil(() => gateways.accountServerIds(acc1.id).includes('tool-1'), 5_000);
      // Suppress scheduled updates so ONLY adding a second login profile triggers migration!
      internal.entries.get(acc1.id)!.nextUpdate = Number.POSITIVE_INFINITY;
      expect(manager.yieldMode('tool-1')).toBeUndefined();

      // Part 1: Add another SSH login profile for the same host/port/username -> triggers migrate(acc1.id).
      const acc2 = db.createServer({ name: 'IsoMigrateKey', host: '127.0.0.1', port: 22, username: 'me', authType: 'privateKey', tool: 'ssh' });
      manager.reconcile();
      await beforeStopReached;
      expect(manager.yieldMode('tool-1')).toBe('updating');

      const qAuto = db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'chat', event: 'auto-migrate' });
      const qUser = db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: lead.id, purpose: 'lead', event: 'user-migrate', priority: 1 });
      await engine.tick();
      await engine.tick();
      expect(db.teams.delivery(qAuto.id)?.status).toBe('queued');
      expect(db.teams.delivery(qUser.id)?.status).toBe('queued');
      expect(existsSync(join(accountData, 'sent.log'))).toBe(false);

      releaseStop();
      await waitUntil(() => db.accountGates.get(acc2.id)?.adopted === 1 && db.accountGates.get(acc1.id)?.release === newRel && !manager.yieldMode('tool-1'), 15_000);
      newPid = Number(readFileSync(join(root, 'gate.pid'), 'utf8').trim());
      expect(newPid).not.toBe(oldPid);
      expect(isAlive(oldPid)).toBe(false);
      expect(isAlive(newPid)).toBe(true);

      await waitUntil(() => {
        if (!existsSync(join(accountData, 'sent.log'))) return false;
        return readFileSync(join(accountData, 'sent.log'), 'utf8').trim().split('\n').length === 2;
      }, 5_000);
      await waitUntil(() => db.teams.delivery(qAuto.id)?.status === 'running' && db.teams.delivery(qUser.id)?.status === 'running', 5_000);
      const sentLines = readFileSync(join(accountData, 'sent.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { release: string; sid: string });
      expect(sentLines.map(({ release, sid }) => ({ release, sid })).sort((a, b) => a.sid.localeCompare(b.sid))).toEqual([
        { release: newRel, sid: 'team-s1' },
        { release: newRel, sid: 'team-s2' },
      ]);

      // Mark those two deliveries done so Part 2 can test migration failure recovery with a fresh queued turn.
      db.teams.updateDelivery(qAuto.id, { status: 'done' });
      db.teams.updateDelivery(qUser.id, { status: 'done' });

      // Part 2: Migration fails mid-deploy after beforeStop sets 'updating' -> hold clears and queued turn resumes!
      failNextDeploy = true;
      const acc3 = db.createServer({ name: 'IsoMigratePass', host: '127.0.0.1', port: 22, username: 'me', authType: 'password', tool: 'ssh' });
      manager.reconcile();
      await failBeforeStopReached;
      expect(manager.yieldMode('tool-1')).toBe('updating');

      const qAfterFail = db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'chat', event: 'after-migrate-fail' });
      await engine.tick();
      expect(db.teams.delivery(qAfterFail.id)?.status).toBe('queued');

      releaseFail();
      await waitUntil(() => !manager.yieldMode('tool-1') && manager.status(acc3.id)?.state === 'error', 5_000);
      await waitUntil(() => db.teams.delivery(qAfterFail.id)?.status === 'running' &&
        readFileSync(join(accountData, 'sent.log'), 'utf8').trim().split('\n').length === 3, 5_000);
      expect(db.teams.delivery(qAfterFail.id)?.status).toBe('running');
      const finalLines = readFileSync(join(accountData, 'sent.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { release: string; sid: string });
      expect({ release: finalLines[2].release, sid: finalLines[2].sid }).toEqual({ release: newRel, sid: 'team-s2' });
    } finally {
      manager.close();
      gateways.close();
      db.close();
      if (oldChild?.pid && isAlive(oldChild.pid)) { try { process.kill(oldChild.pid, 'SIGKILL'); } catch { /* ignore */ } }
      if (newPid && isAlive(newPid)) { try { process.kill(newPid, 'SIGKILL'); } catch { /* ignore */ } }
      rmSync(base, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('Unfiltered busy visibility for hidden and archived standalone sessions', () => {
  it('refuses to drain or restart when a running standalone session is hidden by directory exclusion or archive in real /api/monitor', async () => {
    const accountDb = createDb(':memory:');
    const parentDb = createDb(':memory:');
    const localAcc = accountDb.ensureLocalAccount('Box', 'me');
    const toolSrv = accountDb.createServer({ name: 'Codex', host: 'localhost', port: 0, username: 'me', authType: 'local', tool: 'codex', sshAccountId: localAcc.id });
    const rawSessions = [
      { id: 'team-s1', name: 'Team 1', cwd: '/repo', preview: '', updatedAt: 10, state: 'running' as const, canInput: true },
      { id: 'solo-hidden', name: 'Hidden Solo', cwd: '/secret', preview: '', updatedAt: 11, state: 'running' as const, canInput: true },
      { id: 'solo-arch', name: 'Archived Solo', cwd: '/repo', preview: '', updatedAt: 12, state: 'idle' as const, canInput: true },
    ];
    let monitorRev = 1;
    const fakeAgents = {
      monitor: () => ({
        servers: [{
          id: toolSrv.id, name: 'Codex', host: 'localhost', port: 0, username: 'me',
          tool: 'codex', state: 'connected' as const, sessions: rawSessions.map((s) => ({ ...s })), hasMore: false,
        }],
      }),
      monitorVersion: () => monitorRev,
      sync: () => {},
    } as unknown as AgentService;

    const app = express();
    app.use('/api', routes(accountDb, fakeAgents));
    const http = createServer(app);
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

    const parentGateways = new Gateways(parentDb, () => {});
    const manager = new AccountGates(parentDb, parentGateways, tmpdir(), { yieldTimeoutMs: 5_000, retryIntervalMs: 10 * 60_000, settlePollMs: 20 });

    try {
      const acc = parentDb.createServer({ name: 'Box', host: 'box', port: 22, username: 'me', authType: 'privateKey', tool: 'ssh' });
      const rec: AccountGateRecord = { accountId: acc.id, instanceId: accountDb.instanceId, token: 'tok', socket: '/tmp/f.sock', release: 'oldrel0000000000', adopted: 1 };
      parentDb.accountGates.save(rec);
      parentDb.accountGates.markAdopted(acc.id);
      parentGateways.attachAccount({ id: acc.id, name: 'Box', url: origin, instanceId: accountDb.instanceId, token: 'tok' }, () => acc);

      const team = parentDb.teams.createTeam('Demo', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: toolSrv.id, cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Code', serverId: toolSrv.id, cwd: '/repo' },
      ]);
      const [, dev1] = parentDb.teams.members(team.id);
      parentDb.teams.saveSession(dev1.id, { serverId: toolSrv.id, cwd: '/repo', sessionId: 'team-s1', told: {} });

      const deploys = vi.fn<() => Promise<AccountGate>>();
      const internal = manager as unknown as {
        entries: Map<string, { tunnel: { reset(): void; close(): void; listen(): Promise<string> }; record: AccountGateRecord; recovering?: Promise<void>; checkingDrain?: Promise<void>; recoveredAt: number; nextUpdate: number; updateYield?: { state: 'draining' | 'updating'; startedAt: number }; serverIds: Set<string> }>;
        started: boolean;
        deploy: (accountId: string, known?: AccountGateRecord, beforeStop?: () => boolean | Promise<boolean>) => Promise<AccountGate>;
        open: (record: AccountGateRecord) => Promise<string>;
      };
      internal.started = true;
      internal.deploy = async () => deploys();
      internal.open = async () => origin;
      const entry: {
        tunnel: { reset(): void; close(): void; listen(): Promise<string> };
        record: AccountGateRecord;
        recovering?: Promise<void>;
        checkingDrain?: Promise<void>;
        recoveredAt: number;
        nextUpdate: number;
        updateYield?: { state: 'draining' | 'updating'; startedAt: number };
        serverIds: Set<string>;
      } = {
        tunnel: { reset() {}, close() {}, listen: async () => origin },
        record: rec, recoveredAt: 0, nextUpdate: Number.POSITIVE_INFINITY, serverIds: new Set([toolSrv.id]),
      };
      internal.entries.set(acc.id, entry);
      manager.attachTeams({
        hasActiveWork: () => rawSessions[0].state === 'running',
        isCompacting: () => false,
        activeSessions: () => new Map([[toolSrv.id, new Set(['team-s1'])]]),
        onYieldChanged: () => {},
      });

      const fetchMonitor = async () => (await fetch(`${origin}/api/monitor?local=1`)).json() as Promise<{ servers: MonitorServer[] }>;

      // Case 1: Exclude standalone session's directory while it is running alongside team-s1.
      accountDb.setExcludedDirectories(toolSrv.id, ['/secret']);
      let mon = await fetchMonitor();
      let srv = mon.servers.find((s) => s.id === toolSrv.id)!;
      expect(srv.sessions.map((s) => s.id)).toEqual(['team-s1', 'solo-arch']);
      expect(srv.hasFilters).toBe(true);
      expect(srv.hiddenBusy).toBe(true);
      expect(srv.hiddenBusySessions).toEqual(['solo-hidden']);
      expect(accountBusy(mon)).toBe(true);

      deploys.mockResolvedValue({ socket: rec.socket, token: rec.token, instanceId: rec.instanceId, release: rec.release, outdated: true });
      entry.nextUpdate = 0;
      manager.reconcile();
      await waitUntil(() => deploys.mock.calls.length === 1 && !entry.recovering && !entry.checkingDrain);
      expect(entry.updateYield).toBeUndefined();

      // Even after team-s1 finishes, hidden solo-hidden is still running -> accountBusy MUST stay true!
      rawSessions[0].state = 'idle';
      monitorRev++;
      mon = await fetchMonitor();
      expect(mon.servers.find((s) => s.id === toolSrv.id)?.sessions.every((s) => s.state === 'idle')).toBe(true);
      expect(accountBusy(mon)).toBe(true);

      // Case 2: Un-exclude directory, let solo-hidden finish, and archive solo-arch while it is running!
      rawSessions[1].state = 'idle';
      rawSessions[2].state = 'running';
      rawSessions[0].state = 'running';
      accountDb.setExcludedDirectories(toolSrv.id, []);
      accountDb.archiveSession(toolSrv.id, { id: 'solo-arch', name: 'Archived Solo', cwd: '/repo' });
      monitorRev++;
      mon = await fetchMonitor();
      srv = mon.servers.find((s) => s.id === toolSrv.id)!;
      expect(srv.sessions.map((s) => s.id)).toEqual(['team-s1', 'solo-hidden']);
      expect(srv.hasFilters).toBe(true);
      expect(srv.hiddenBusy).toBe(true);
      expect(srv.hiddenBusySessions).toEqual(['solo-arch']);
      expect(accountBusy(mon)).toBe(true);

      entry.nextUpdate = 0;
      manager.reconcile();
      await waitUntil(() => deploys.mock.calls.length === 2 && !entry.recovering && !entry.checkingDrain);
      expect(entry.updateYield).toBeUndefined();

      // Even after team-s1 finishes, archived solo-arch is still running -> accountBusy MUST stay true!
      rawSessions[0].state = 'idle';
      monitorRev++;
      expect(accountBusy(await fetchMonitor())).toBe(true);

      // Once archived solo-arch finishes (still archived -> hasFilters: true, hiddenBusy: false), account is safe!
      rawSessions[2].state = 'idle';
      rawSessions[0].state = 'running';
      monitorRev++;
      mon = await fetchMonitor();
      srv = mon.servers.find((s) => s.id === toolSrv.id)!;
      expect(srv.hasFilters).toBe(true);
      expect(srv.hiddenBusy).toBe(false);
      expect(srv.hiddenBusySessions).toBeUndefined();

      // Now only team-s1 is running -> AccountGates enters draining cleanly!
      entry.nextUpdate = 0;
      manager.reconcile();
      await waitUntil(() => entry.updateYield?.state === 'draining');

      // When team-s1 finishes, monitor confirms hiddenBusy: false and accountBusy returns false!
      rawSessions[0].state = 'idle';
      monitorRev++;
      expect(accountBusy(await fetchMonitor())).toBe(false);
    } finally {
      manager.close();
      parentGateways.close();
      http.close();
      accountDb.close();
      parentDb.close();
    }
  });

  it('falls back to visible sessions when hiddenBusy is absent on an older account Gate, and treats malformed hiddenBusy as busy', async () => {
    // Omitted hiddenBusy (older account Gate): fall back to visible sessions + compacting.
    expect(accountBusy({ servers: [{ hasFilters: true, sessions: [] }] })).toBe(false);
    expect(accountBusy({ servers: [{ hasFilters: true, compacting: true, sessions: [] }] })).toBe(true);
    expect(accountBusy({ servers: [{ hasFilters: true, sessions: [{ state: 'running' }] }] })).toBe(true);
    // Present boolean hiddenBusy: authoritative.
    expect(accountBusy({ servers: [{ hasFilters: true, hiddenBusy: false, sessions: [] }] })).toBe(false);
    expect(accountBusy({ servers: [{ hasFilters: true, hiddenBusy: true, sessions: [] }] })).toBe(true);
    // Present malformed hiddenBusy or hiddenBusySessions: treated as busy.
    expect(accountBusy({ servers: [{ hasFilters: true, hiddenBusy: null, sessions: [] }] })).toBe(true);
    expect(accountBusy({ servers: [{ hasFilters: true, hiddenBusy: 'false', sessions: [] }] })).toBe(true);
    expect(accountBusy({ servers: [{ hasFilters: true, hiddenBusy: 0, sessions: [] }] })).toBe(true);
    expect(accountBusy({ servers: [{ hasFilters: true, hiddenBusy: {}, sessions: [] }] })).toBe(true);
    expect(accountBusy({ servers: [{ hasFilters: true, hiddenBusy: false, hiddenBusySessions: 'bad', sessions: [] }] })).toBe(true);

    const h = createHarness();
    const infoSpy = vi.spyOn(log, 'info');
    try {
      const accId = h.accountIds[0];
      const team = h.db.teams.createTeam('Demo', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Code', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const [, dev1] = h.db.teams.members(team.id);
      h.db.teams.saveSession(dev1.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's1', told: {} });
      h.sessionsByServer.get('srv-a')!.set('s1', { id: 's1', state: 'running', busy: true });

      const toolServer = h.snapshots.get(accId)!.servers.find((s) => s.id === 'srv-a')! as unknown as Record<string, unknown>;
      toolServer.hasFilters = true;
      const entry = h.internal.entries.get(accId)!;

      // 1. Malformed hiddenBusy (non-boolean present) -> refuses to drain.
      toolServer.hiddenBusy = null;
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true,
      });
      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => h.deploys.get(accId)!.mock.calls.length === 1 && !entry.recovering && !entry.checkingDrain);
      expect(entry.updateYield).toBeUndefined();

      // 2. Omitted hiddenBusy (older account Gate) with only team work running -> logs fallback note and enters draining!
      delete toolServer.hiddenBusy;
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true,
      });
      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => entry.updateYield?.state === 'draining');
      expect(infoSpy.mock.calls.some(([msg]) => typeof msg === 'string' && msg.includes('hiddenBusy'))).toBe(true);
    } finally {
      infoSpy.mockRestore();
      h.cleanup();
    }
  });
});

describe('Smart account Gate update yielding (#166)', () => {
  it('skips draining while a long turn is active across shared teams, keeps other work moving, and drains immediately once the long turn finishes', async () => {
    const h = createHarness({ yieldTimeoutMs: 5_000, retryIntervalMs: 10 * 60_000, longTurnAgeMs: 10 * 60_000 });
    const infoSpy = vi.spyOn(log, 'info');
    try {
      const accId = h.accountIds[0];
      const teamA = h.db.teams.createTeam('Core', 'Core work', [
        { handle: 'LeadA', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'PerfDev', role: 'developer', duty: 'Perf', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'ApiDev', role: 'developer', duty: 'Server', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const teamB = h.db.teams.createTeam('Mobile', 'App work', [
        { handle: 'LeadB', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/app' },
        { handle: 'IosDev', role: 'developer', duty: 'iOS', serverId: 'srv-a', cwd: '/app' },
        { handle: 'MacDev', role: 'developer', duty: 'macOS', serverId: 'srv-a', cwd: '/app' },
      ]);
      const [, perfDev, apiDev] = h.db.teams.members(teamA.id);
      const [, iosDev, macDev] = h.db.teams.members(teamB.id);
      const taskA = h.db.teams.createTask(teamA.id, 'Perf', 40);
      const taskB = h.db.teams.createTask(teamB.id, 'App', 40);
      h.db.teams.saveSession(perfDev.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's-perfDev', told: {} });
      h.db.teams.saveSession(apiDev.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's-apiDev', told: {} });
      h.db.teams.saveSession(iosDev.id, { serverId: 'srv-a', cwd: '/app', sessionId: 's-ios', told: {} });
      h.db.teams.saveSession(macDev.id, { serverId: 'srv-a', cwd: '/app', sessionId: 's-mac', told: {} });
      h.sessionsByServer.get('srv-a')!.set('s-apiDev', { id: 's-apiDev', state: 'idle', busy: false });
      h.sessionsByServer.get('srv-a')!.set('s-mac', { id: 's-mac', state: 'idle', busy: false });

      // PerfDev has already been working for 15 minutes; IosDev (another team on the same account) started 1 minute ago.
      const dPerfDev = h.db.teams.addDelivery({ teamId: teamA.id, taskId: taskA.id, memberId: perfDev.id, purpose: 'work', event: 'long-perf' });
      const dIos = h.db.teams.addDelivery({ teamId: teamB.id, taskId: taskB.id, memberId: iosDev.id, purpose: 'work', event: 'short-ios' });
      h.db.teams.updateDelivery(dPerfDev.id, { status: 'running', serverId: 'srv-a', sessionId: 's-perfDev', startedAt: Date.now() - 15 * 60_000 });
      h.db.teams.updateDelivery(dIos.id, { status: 'running', serverId: 'srv-a', sessionId: 's-ios', startedAt: Date.now() - 60_000 });
      h.sessionsByServer.get('srv-a')!.set('s-perfDev', { id: 's-perfDev', state: 'running', busy: true, prompt: `${deliveryTag(dPerfDev.id)}\nlong-perf` });
      h.sessionsByServer.get('srv-a')!.set('s-ios', { id: 's-ios', state: 'running', busy: true, prompt: `${deliveryTag(dIos.id)}\nshort-ios` });

      const entry = h.internal.entries.get(accId)!;
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true, targetRelease: 'newrel1111111111',
      });
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'newrel1111111111', restarted: true,
      });

      // Update check sees outdated + PerfDev running >= 10m -> skips draining (no team stall!).
      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => h.deploys.get(accId)!.mock.calls.length === 1 && !entry.recovering && !entry.checkingDrain);
      expect(entry.updateYield).toBeUndefined();
      expect(entry.nextUpdate).toBeGreaterThan(Date.now() + 9 * 60_000);

      // Other automatic work on both teams runs freely while PerfDev continues.
      const qApiDev = h.db.teams.addDelivery({ teamId: teamA.id, taskId: taskA.id, memberId: apiDev.id, purpose: 'chat', event: 'secret prompt content' });
      await h.engine.tick();
      expect(h.db.teams.delivery(qApiDev.id)?.status).toBe('running');
      h.finishSession('srv-a', 's-apiDev', 'Done apiDev');
      await h.engine.tick();
      expect(h.db.teams.delivery(qApiDev.id)?.status).toBe('done');
      // Still not draining because PerfDev is still active >= 10m.
      expect(entry.updateYield).toBeUndefined();

      // Now PerfDev finishes while IosDev (1m old) is still active and nextUpdate is still ~10m away!
      // Event-driven notifyIdle immediately starts draining without waiting for the 10-minute timer.
      h.finishSession('srv-a', 's-perfDev', 'Done perfDev');
      await h.engine.tick();
      expect(h.db.teams.delivery(dPerfDev.id)?.status).toBe('done');
      await waitUntil(() => entry.updateYield?.state === 'draining');

      // New automatic turn for MacDev is now deferred during draining.
      const qMac = h.db.teams.addDelivery({ teamId: teamB.id, taskId: taskB.id, memberId: macDev.id, purpose: 'chat', event: 'wait-for-update' });
      await h.engine.tick();
      expect(h.db.teams.delivery(qMac.id)?.status).toBe('queued');

      // Once IosDev finishes, account upgrades immediately and MacDev runs once!
      h.finishSession('srv-a', 's-ios', 'Done ios');
      await h.engine.tick();
      await waitUntil(() => !entry.updateYield && h.deploys.get(accId)!.mock.calls.length === 2);
      await waitUntil(() => h.db.teams.delivery(qMac.id)?.status === 'running');
      expect(h.sent.filter((s) => s.sessionId === 's-mac')).toHaveLength(1);

      // Verify structured logs: skipped (long_turn with PerfDev), started, ended (updating + durationMs), finished (updated),
      // and zero leakage of account info, session IDs, or conversation content.
      const yieldLogs = infoSpy.mock.calls.filter(([msg]) => typeof msg === 'string' && msg.startsWith('Account Gate update'));
      expect(yieldLogs.some(([msg, meta]) => msg === 'Account Gate update yield skipped' && (meta as { reason?: string; busy?: string[] }).reason === 'long_turn' && (meta as { busy?: string[] }).busy?.includes('PerfDev'))).toBe(true);
      expect(yieldLogs.some(([msg, meta]) => msg === 'Account Gate update yield started' && (meta as { busy?: string[] }).busy?.includes('IosDev'))).toBe(true);
      expect(yieldLogs.some(([msg, meta]) => msg === 'Account Gate update yield ended' && (meta as { outcome?: string; durationMs?: number }).outcome === 'updating' && typeof (meta as { durationMs?: number }).durationMs === 'number')).toBe(true);
      expect(yieldLogs.some(([msg, meta]) => msg === 'Account Gate update finished' && (meta as { outcome?: string }).outcome === 'updated')).toBe(true);
      const serialized = JSON.stringify(yieldLogs);
      expect(serialized).not.toContain('box-a');
      expect(serialized).not.toContain('s-perfDev');
      expect(serialized).not.toContain('secret prompt content');
      expect(serialized).not.toContain(accId);
    } finally {
      infoSpy.mockRestore();
      h.cleanup();
    }
  });

  it('aborts draining early when a running turn crosses longTurnAgeMs without waiting for full yieldTimeoutMs', async () => {
    const h = createHarness({ yieldTimeoutMs: 5_000, retryIntervalMs: 200, maxRetryIntervalMs: 800, longTurnAgeMs: 120 });
    const infoSpy = vi.spyOn(log, 'info');
    try {
      const accId = h.accountIds[0];
      const team = h.db.teams.createTeam('Demo', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Code1', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev2', role: 'developer', duty: 'Code2', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const [, dev1, dev2] = h.db.teams.members(team.id);
      const task = h.db.teams.createTask(team.id, 'EarlyAbort', 40);
      h.db.teams.saveSession(dev1.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's1', told: {} });
      h.db.teams.saveSession(dev2.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's2', told: {} });
      h.sessionsByServer.get('srv-a')!.set('s2', { id: 's2', state: 'idle', busy: false });

      // dev1 is 50ms old (< 120ms longTurnAgeMs), so draining starts, then dev1 crosses 120ms after ~70ms.
      const d1 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'work', event: 'growing' });
      h.db.teams.updateDelivery(d1.id, { status: 'running', serverId: 'srv-a', sessionId: 's1', startedAt: Date.now() - 50 });
      h.sessionsByServer.get('srv-a')!.set('s1', { id: 's1', state: 'running', busy: true, prompt: `${deliveryTag(d1.id)}\ngrowing` });

      const entry = h.internal.entries.get(accId)!;
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true, targetRelease: 'newrel1111111111',
      });

      const drainStartedAt = Date.now();
      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => entry.updateYield?.state === 'draining');

      const q2 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev2.id, purpose: 'chat', event: 'after-abort' });
      await h.engine.tick();
      expect(h.db.teams.delivery(q2.id)?.status).toBe('queued');

      // Early abort fires well before the 5_000ms yieldTimeoutMs and immediately releases dev2!
      await waitUntil(() => !entry.updateYield, 1_500);
      expect(Date.now() - drainStartedAt).toBeLessThan(1_500);
      await waitUntil(() => h.db.teams.delivery(q2.id)?.status === 'running');
      expect(h.sent.filter((s) => s.sessionId === 's2')).toHaveLength(1);

      const endLog = infoSpy.mock.calls.find(([msg]) => msg === 'Account Gate update yield ended');
      expect(endLog).toBeDefined();
      const meta = endLog![1] as { outcome?: string; durationMs?: number; busy?: string[]; nextRetryMs?: number };
      expect(meta.outcome).toBe('early_abort_long_turn');
      expect(meta.busy).toContain('dev1');
      expect(meta.nextRetryMs).toBe(200);
      expect(meta.durationMs).toBeLessThan(1_500);
    } finally {
      infoSpy.mockRestore();
      h.cleanup();
    }
  });

  it('backs off exponentially across consecutive failed drains up to maxRetryIntervalMs, resets on new targetRelease, and seizes zero-wait idle windows during backoff', async () => {
    const h = createHarness({ yieldTimeoutMs: 35, retryIntervalMs: 100, maxRetryIntervalMs: 350, longTurnAgeMs: 60_000 });
    const infoSpy = vi.spyOn(log, 'info');
    try {
      const accId = h.accountIds[0];
      const team = h.db.teams.createTeam('Demo', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Code1', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const [, dev1] = h.db.teams.members(team.id);
      const task = h.db.teams.createTask(team.id, 'Backoff', 40);
      h.db.teams.saveSession(dev1.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's1', told: {} });
      const d1 = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'work', event: 'busy' });
      h.db.teams.updateDelivery(d1.id, { status: 'running', serverId: 'srv-a', sessionId: 's1', startedAt: Date.now() });
      h.sessionsByServer.get('srv-a')!.set('s1', { id: 's1', state: 'running', busy: true, prompt: `${deliveryTag(d1.id)}\nbusy` });

      const entry = h.internal.entries.get(accId)!;
      const retriesObserved = () => infoSpy.mock.calls
        .filter(([msg]) => msg === 'Account Gate update yield ended')
        .map(([, meta]) => (meta as { nextRetryMs?: number }).nextRetryMs);

      // 4 consecutive failed drains for targetRelease 'rel-v2': 100 -> 200 -> 350 (capped) -> 350.
      for (let i = 1; i <= 4; i++) {
        h.deploys.get(accId)!.mockResolvedValueOnce({
          socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
          release: 'oldrel0000000000', outdated: true, targetRelease: 'rel-v2',
        });
        entry.nextUpdate = 0;
        h.manager.reconcile();
        await waitUntil(() => entry.updateYield?.state === 'draining');
        await waitUntil(() => !entry.updateYield && retriesObserved().length === i);
      }
      expect(retriesObserved()).toEqual([100, 200, 350, 350]);

      // A newer targetRelease ('rel-v3') arrives -> backoff resets back to 100!
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true, targetRelease: 'rel-v3',
      });
      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => entry.updateYield?.state === 'draining');
      await waitUntil(() => !entry.updateYield && retriesObserved().length === 5);
      expect(retriesObserved()[4]).toBe(100);

      // Trigger one more failed drain so backoff is now 200ms, then push nextUpdate far into the future.
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true, targetRelease: 'rel-v3',
      });
      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => entry.updateYield?.state === 'draining');
      await waitUntil(() => !entry.updateYield && retriesObserved().length === 6);
      expect(retriesObserved()[5]).toBe(200);
      entry.nextUpdate = Date.now() + 60_000;

      // While in backoff, the last active turn finishes -> zero-cost idle opportunistic update runs immediately!
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'rel-v3', restarted: true,
      });
      h.finishSession('srv-a', 's1', 'Finally idle');
      await h.engine.tick();
      await waitUntil(() => h.db.accountGates.get(accId)?.release === 'rel-v3' && !entry.updateYield);
      expect(h.deploys.get(accId)!).toHaveBeenCalledTimes(7);
    } finally {
      infoSpy.mockRestore();
      h.cleanup();
    }
  });

  it('logs standalone label (never conversation content or account info) when standalone conversation blocks draining', async () => {
    const h = createHarness({ yieldTimeoutMs: 5_000, retryIntervalMs: 10 * 60_000 });
    const infoSpy = vi.spyOn(log, 'info');
    try {
      const accId = h.accountIds[0];
      const team = h.db.teams.createTeam('Demo', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const [lead] = h.db.teams.members(team.id);
      h.db.teams.saveSession(lead.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's-lead', told: {} });
      h.sessionsByServer.get('srv-a')!.set('s-lead', { id: 's-lead', state: 'idle', busy: false });
      h.sessionsByServer.get('srv-a')!.set('private-user-chat-99', { id: 'private-user-chat-99', state: 'running', busy: true });

      const entry = h.internal.entries.get(accId)!;
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true, targetRelease: 'newrel1111111111',
      });
      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => h.deploys.get(accId)!.mock.calls.length === 1 && !entry.recovering && !entry.checkingDrain);
      expect(entry.updateYield).toBeUndefined();

      const skipLog = infoSpy.mock.calls.find(([msg]) => msg === 'Account Gate update yield skipped');
      expect(skipLog).toBeDefined();
      const meta = skipLog![1] as { reason?: string; busy?: string[] };
      expect(meta.reason).toBe('standalone_busy');
      expect(meta.busy).toEqual(['standalone']);
      const serialized = JSON.stringify(skipLog);
      expect(serialized).not.toContain('private-user-chat-99');
      expect(serialized).not.toContain('box-a');
      expect(serialized).not.toContain(accId);
    } finally {
      infoSpy.mockRestore();
      h.cleanup();
    }
  });

  it('drains immediately when a long turn finishes after a prior failed drain backoff has already elapsed', async () => {
    const h = createHarness({ yieldTimeoutMs: 40, retryIntervalMs: 100, maxRetryIntervalMs: 400, longTurnAgeMs: 10 * 60_000 });
    try {
      const accId = h.accountIds[0];
      const team = h.db.teams.createTeam('Demo', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'longDev', role: 'developer', duty: 'Long', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'shortDev', role: 'developer', duty: 'Short', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'waitDev', role: 'developer', duty: 'Wait', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const [, longDev, shortDev, waitDev] = h.db.teams.members(team.id);
      const task = h.db.teams.createTask(team.id, 'BackoffThenLong', 40);
      h.db.teams.saveSession(longDev.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's-long', told: {} });
      h.db.teams.saveSession(shortDev.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's-short', told: {} });
      h.db.teams.saveSession(waitDev.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's-wait', told: {} });
      h.sessionsByServer.get('srv-a')!.set('s-wait', { id: 's-wait', state: 'idle', busy: false });

      // Phase 1: short turn triggers initial drain that times out -> drainFailures = 1, drainBackoffUntil = now + 100ms.
      const dLong = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: longDev.id, purpose: 'work', event: 'long-work' });
      h.db.teams.updateDelivery(dLong.id, { status: 'running', serverId: 'srv-a', sessionId: 's-long', startedAt: Date.now() });
      h.sessionsByServer.get('srv-a')!.set('s-long', { id: 's-long', state: 'running', busy: true, prompt: `${deliveryTag(dLong.id)}\nlong-work` });

      const entry = h.internal.entries.get(accId)!;
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true, targetRelease: 'newrel1111111111',
      });
      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => entry.updateYield?.state === 'draining');
      await waitUntil(() => !entry.updateYield);

      // Phase 2: Wait for the 100ms failure backoff to expire, while longDev has now been running 15m and shortDev 1m.
      await new Promise((resolve) => setTimeout(resolve, 120));
      h.db.teams.updateDelivery(dLong.id, { startedAt: Date.now() - 15 * 60_000 });
      const dShort = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: shortDev.id, purpose: 'work', event: 'short-work' });
      h.db.teams.updateDelivery(dShort.id, { status: 'running', serverId: 'srv-a', sessionId: 's-short', startedAt: Date.now() - 60_000 });
      h.sessionsByServer.get('srv-a')!.set('s-short', { id: 's-short', state: 'running', busy: true, prompt: `${deliveryTag(dShort.id)}\nshort-work` });

      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true, targetRelease: 'newrel1111111111',
      });
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'newrel1111111111', restarted: true,
      });

      // Backoff has elapsed, reconcile checks and skips draining because longDev >= 10m (routine nextUpdate pushed forward).
      h.manager.reconcile();
      await waitUntil(() => h.deploys.get(accId)!.mock.calls.length === 2 && !entry.recovering && !entry.checkingDrain);
      expect(entry.updateYield).toBeUndefined();
      // Keep routine nextUpdate far in the future to prove wakeup comes from longDev finishing, not nextUpdate!
      entry.nextUpdate = Date.now() + 60_000;

      // Phase 3: longDev finishes while shortDev (1m old) is still active -> MUST immediately enter draining!
      h.finishSession('srv-a', 's-long', 'Long finished');
      await h.engine.tick();
      expect(h.db.teams.delivery(dLong.id)?.status).toBe('done');
      await waitUntil(() => entry.updateYield?.state === 'draining');

      const qWait = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: waitDev.id, purpose: 'chat', event: 'wait-turn' });
      await h.engine.tick();
      expect(h.db.teams.delivery(qWait.id)?.status).toBe('queued');

      // Once shortDev finishes, account upgrades immediately and waitDev runs once!
      h.finishSession('srv-a', 's-short', 'Short finished');
      await h.engine.tick();
      await waitUntil(() => h.db.accountGates.get(accId)?.release === 'newrel1111111111' && !entry.updateYield);
      await waitUntil(() => h.db.teams.delivery(qWait.id)?.status === 'running');
      expect(h.sent.filter((s) => s.sessionId === 's-wait')).toHaveLength(1);
    } finally {
      h.cleanup();
    }
  });

  it('does not refresh another account monitor or repeat standalone_busy logs when polls or completions occur on a different account', async () => {
    const h = createHarness({
      yieldTimeoutMs: 5_000,
      retryIntervalMs: 10 * 60_000,
      accounts: [
        { name: 'BoxA', host: 'box-a', serverId: 'srv-a' },
        { name: 'BoxB', host: 'box-b', serverId: 'srv-b' },
      ],
    });
    const infoSpy = vi.spyOn(log, 'info');
    try {
      const [accA, accB] = h.accountIds;
      const teamA = h.db.teams.createTeam('TeamA', 'CrossAccountA', [
        { handle: 'leadA', role: 'lead', duty: 'LeadA', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const teamB = h.db.teams.createTeam('TeamB', 'CrossAccountB', [
        { handle: 'leadB', role: 'lead', duty: 'LeadB', serverId: 'srv-b', cwd: '/repo' },
        { handle: 'devB', role: 'developer', duty: 'CodeB', serverId: 'srv-b', cwd: '/repo' },
      ]);
      const [leadA] = h.db.teams.members(teamA.id);
      const [, devB] = h.db.teams.members(teamB.id);
      const taskA = h.db.teams.createTask(teamA.id, 'CrossA', 40);
      const taskB = h.db.teams.createTask(teamB.id, 'CrossB', 40);
      h.db.teams.saveSession(leadA.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's-a', told: {} });
      h.db.teams.saveSession(devB.id, { serverId: 'srv-b', cwd: '/repo', sessionId: 's-b', told: {} });
      h.sessionsByServer.get('srv-a')!.set('s-a', { id: 's-a', state: 'idle', busy: false });
      h.sessionsByServer.get('srv-a')!.set('solo-user-a', { id: 'solo-user-a', state: 'running', busy: true });

      const dB = h.db.teams.addDelivery({ teamId: teamB.id, taskId: taskB.id, memberId: devB.id, purpose: 'chat', event: 'long-b' });
      h.db.teams.updateDelivery(dB.id, { status: 'running', serverId: 'srv-b', sessionId: 's-b', startedAt: Date.now() - 15 * 60_000 });
      h.sessionsByServer.get('srv-b')!.set('s-b', { id: 's-b', state: 'running', busy: true, prompt: `${deliveryTag(dB.id)}\nlong-b` });

      const entryA = h.internal.entries.get(accA)!;
      const entryB = h.internal.entries.get(accB)!;
      entryB.nextUpdate = Number.POSITIVE_INFINITY;
      h.deploys.get(accA)!.mockResolvedValueOnce({
        socket: entryA.record.socket, token: entryA.record.token, instanceId: entryA.record.instanceId,
        release: 'oldrel0000000000', outdated: true, targetRelease: 'newrel1111111111',
      });
      entryA.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => h.deploys.get(accA)!.mock.calls.length === 1 && !entryA.recovering && !entryA.checkingDrain);
      expect(entryA.updateYield).toBeUndefined();

      const refreshMock = h.gateways.refreshAccountMonitor as unknown as ReturnType<typeof vi.fn>;
      const countAccARefreshes = () => refreshMock.mock.calls.filter(([id]) => id === accA).length;
      const countStandaloneSkips = () => infoSpy.mock.calls.filter(([msg, meta]) =>
        msg === 'Account Gate update yield skipped' && (meta as { reason?: string }).reason === 'standalone_busy').length;
      const baseRefreshesA = countAccARefreshes();
      const baseSkipsA = countStandaloneSkips();
      expect(baseSkipsA).toBe(1);

      // 6 consecutive polls on BoxB while devB is still running -> ZERO refreshes and ZERO extra logs on BoxA!
      for (let i = 0; i < 6; i++) {
        await h.engine.tick();
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(countAccARefreshes()).toBe(baseRefreshesA);
      expect(countStandaloneSkips()).toBe(baseSkipsA);

      // Even when devB on BoxB finishes (triggering notifyIdle for srv-b), BoxA is NOT refreshed or logged!
      h.finishSession('srv-b', 's-b', 'Done B');
      await h.engine.tick();
      expect(h.db.teams.delivery(dB.id)?.status).toBe('done');
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(countAccARefreshes()).toBe(baseRefreshesA);
      expect(countStandaloneSkips()).toBe(baseSkipsA);

      // Meanwhile, when real work on BoxA itself finishes and BoxA becomes truly idle, BoxA updates immediately!
      h.sessionsByServer.get('srv-a')!.set('solo-user-a', { id: 'solo-user-a', state: 'idle', busy: false });
      const dA = h.db.teams.addDelivery({ teamId: teamA.id, taskId: taskA.id, memberId: leadA.id, purpose: 'lead', event: 'work-a' });
      h.db.teams.updateDelivery(dA.id, { status: 'running', serverId: 'srv-a', sessionId: 's-a', startedAt: Date.now() });
      h.sessionsByServer.get('srv-a')!.set('s-a', { id: 's-a', state: 'running', busy: true, prompt: `${deliveryTag(dA.id)}\nwork-a` });
      h.deploys.get(accA)!.mockResolvedValueOnce({
        socket: entryA.record.socket, token: entryA.record.token, instanceId: entryA.record.instanceId,
        release: 'newrel1111111111', restarted: true,
      });
      h.finishSession('srv-a', 's-a', 'Done A');
      await h.engine.tick();
      await waitUntil(() => h.db.accountGates.get(accA)?.release === 'newrel1111111111' && !entryA.updateYield);
    } finally {
      infoSpy.mockRestore();
      h.cleanup();
    }
  });

  it('scopes task cancellation notifications strictly to the cancelled task account without waking another account', async () => {
    const h = createHarness({
      yieldTimeoutMs: 5_000,
      retryIntervalMs: 10 * 60_000,
      accounts: [
        { name: 'BoxA', host: 'box-a', serverId: 'srv-a' },
        { name: 'BoxB', host: 'box-b', serverId: 'srv-b' },
      ],
    });
    try {
      const [accA, accB] = h.accountIds;
      const teamA = h.db.teams.createTeam('TeamA', 'CancelIsoA', [
        { handle: 'leadA', role: 'lead', duty: 'LeadA', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'devA', role: 'developer', duty: 'DevA', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const teamB = h.db.teams.createTeam('TeamB', 'CancelIsoB', [
        { handle: 'leadB', role: 'lead', duty: 'LeadB', serverId: 'srv-b', cwd: '/repo' },
        { handle: 'devB', role: 'developer', duty: 'DevB', serverId: 'srv-b', cwd: '/repo' },
      ]);
      const [leadA, devA] = h.db.teams.members(teamA.id);
      const [, devB] = h.db.teams.members(teamB.id);
      const taskA = h.db.teams.createTask(teamA.id, 'WorkA', 40);
      const taskB = h.db.teams.createTask(teamB.id, 'WorkB', 40);

      // Account A: adopted lead session busy + standalone user session running; no active team delivery.
      h.db.teams.saveSession(leadA.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's-lead-a', told: { adopted: true, leadSession: true } });
      h.db.teams.saveSession(devA.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's-dev-a', told: {} });
      h.sessionsByServer.get('srv-a')!.set('s-lead-a', { id: 's-lead-a', state: 'running', busy: true });
      h.sessionsByServer.get('srv-a')!.set('s-dev-a', { id: 's-dev-a', state: 'idle', busy: false });
      h.sessionsByServer.get('srv-a')!.set('solo-a', { id: 'solo-a', state: 'running', busy: true });

      // Account B: running team delivery on taskB + pending update.
      h.db.teams.saveSession(devB.id, { serverId: 'srv-b', cwd: '/repo', sessionId: 's-dev-b', told: {} });
      const dB = h.db.teams.addDelivery({ teamId: teamB.id, taskId: taskB.id, memberId: devB.id, purpose: 'chat', event: 'run-b' });
      h.db.teams.updateDelivery(dB.id, { status: 'running', serverId: 'srv-b', sessionId: 's-dev-b', startedAt: Date.now() - 15 * 60_000 });
      h.sessionsByServer.get('srv-b')!.set('s-dev-b', { id: 's-dev-b', state: 'running', busy: true, prompt: `${deliveryTag(dB.id)}\nrun-b` });
      // Make interrupt mark s-dev-b idle so Account B becomes truly idle after cancel().
      (h.transport.interrupt as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (serverId: string, sessionId: string) => {
        const s = h.sessionsByServer.get(serverId)?.get(sessionId);
        if (s) { s.state = 'idle'; s.busy = false; }
      });

      const entryA = h.internal.entries.get(accA)!;
      const entryB = h.internal.entries.get(accB)!;
      h.deploys.get(accA)!.mockResolvedValueOnce({
        socket: entryA.record.socket, token: entryA.record.token, instanceId: entryA.record.instanceId,
        release: 'oldrel0000000000', outdated: true, targetRelease: 'newrel1111111111',
      });
      h.deploys.get(accB)!.mockResolvedValueOnce({
        socket: entryB.record.socket, token: entryB.record.token, instanceId: entryB.record.instanceId,
        release: 'oldrel0000000000', outdated: true, targetRelease: 'newrel1111111111',
      });
      h.deploys.get(accB)!.mockResolvedValueOnce({
        socket: entryB.record.socket, token: entryB.record.token, instanceId: entryB.record.instanceId,
        release: 'newrel1111111111', restarted: true,
      });
      entryA.nextUpdate = 0;
      entryB.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() =>
        h.deploys.get(accA)!.mock.calls.length === 1 && !entryA.recovering && !entryA.checkingDrain &&
        h.deploys.get(accB)!.mock.calls.length === 1 && !entryB.recovering && !entryB.checkingDrain);

      const refreshMock = h.gateways.refreshAccountMonitor as unknown as ReturnType<typeof vi.fn>;
      const countAccARefreshes = () => refreshMock.mock.calls.filter(([id]) => id === accA).length;
      const baseRefreshesA = countAccARefreshes();

      // Standalone session on Account A finishes (adopted lead session still running), then taskB on Account B is cancelled.
      h.sessionsByServer.get('srv-a')!.set('solo-a', { id: 'solo-a', state: 'idle', busy: false });
      await h.engine.cancel(taskB.id);

      // Account B updates immediately after its interrupted turn settles, while Account A is NOT touched or put in draining!
      await waitUntil(() => h.db.accountGates.get(accB)?.release === 'newrel1111111111' && !entryB.updateYield);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(countAccARefreshes()).toBe(baseRefreshesA);
      expect(entryA.updateYield).toBeUndefined();

      // New automatic delivery on Account A still dispatches freely (not blocked by a false drain).
      const qAutoA = h.db.teams.addDelivery({ teamId: teamA.id, taskId: taskA.id, memberId: devA.id, purpose: 'chat', event: 'auto-a' });
      await h.engine.tick();
      expect(h.db.teams.delivery(qAutoA.id)?.status).toBe('running');
    } finally {
      h.cleanup();
    }
  });

  it('does not treat queued->queued rechecks for a busy adopted session as work completion', async () => {
    const h = createHarness({ yieldTimeoutMs: 5_000, retryIntervalMs: 10 * 60_000 });
    const infoSpy = vi.spyOn(log, 'info');
    try {
      const accId = h.accountIds[0];
      const team = h.db.teams.createTeam('Demo', 'AdoptedBusy', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'srv-a', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Dev1', serverId: 'srv-a', cwd: '/repo' },
      ]);
      const [lead, dev1] = h.db.teams.members(team.id);
      const task = h.db.teams.createTask(team.id, 'Adopted', 40);
      h.db.teams.saveSession(lead.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's-lead', told: { adopted: true, leadSession: true } });
      h.db.teams.saveSession(dev1.id, { serverId: 'srv-a', cwd: '/repo', sessionId: 's-dev1', told: {} });
      h.sessionsByServer.get('srv-a')!.set('s-lead', { id: 's-lead', state: 'running', busy: true });
      h.sessionsByServer.get('srv-a')!.set('s-dev1', { id: 's-dev1', state: 'idle', busy: false });
      h.sessionsByServer.get('srv-a')!.set('solo-1', { id: 'solo-1', state: 'running', busy: true });

      const qPrio = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: lead.id, purpose: 'lead', event: 'wait-adopted', priority: 1 });

      const entry = h.internal.entries.get(accId)!;
      h.deploys.get(accId)!.mockResolvedValueOnce({
        socket: entry.record.socket, token: entry.record.token, instanceId: entry.record.instanceId,
        release: 'oldrel0000000000', outdated: true, targetRelease: 'newrel1111111111',
      });
      entry.nextUpdate = 0;
      h.manager.reconcile();
      await waitUntil(() => h.deploys.get(accId)!.mock.calls.length === 1 && !entry.recovering && !entry.checkingDrain);
      expect(entry.updateYield).toBeUndefined();

      const refreshMock = h.gateways.refreshAccountMonitor as unknown as ReturnType<typeof vi.fn>;
      const countRefreshes = () => refreshMock.mock.calls.filter(([id]) => id === accId).length;
      const countStandaloneSkips = () => infoSpy.mock.calls.filter(([msg, meta]) =>
        msg === 'Account Gate update yield skipped' && (meta as { reason?: string }).reason === 'standalone_busy').length;
      const baseRefreshes = countRefreshes();
      const baseSkips = countStandaloneSkips();
      expect(baseSkips).toBe(1);

      // 6 consecutive queued->queued rechecks while adopted lead session stays busy -> ZERO extra refreshes or logs!
      let now = Date.now();
      for (let i = 0; i < 6; i++) {
        now += 3_500;
        await h.engine.tick(now);
        expect(h.db.teams.delivery(qPrio.id)?.status).toBe('queued');
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(countRefreshes()).toBe(baseRefreshes);
      expect(countStandaloneSkips()).toBe(baseSkips);

      // After standalone conversation finishes, another queued->queued recheck must NOT falsely enter draining!
      h.sessionsByServer.get('srv-a')!.set('solo-1', { id: 'solo-1', state: 'idle', busy: false });
      now += 3_500;
      await h.engine.tick(now);
      expect(h.db.teams.delivery(qPrio.id)?.status).toBe('queued');
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(countRefreshes()).toBe(baseRefreshes);
      expect(entry.updateYield).toBeUndefined();

      // Other member's automatic delivery is NOT blocked by a false drain.
      const qAuto = h.db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: dev1.id, purpose: 'chat', event: 'auto-work' });
      now += 3_500;
      await h.engine.tick(now);
      expect(h.db.teams.delivery(qAuto.id)?.status).toBe('running');
    } finally {
      infoSpy.mockRestore();
      h.cleanup();
    }
  });
});
