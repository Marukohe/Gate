import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deployAccountGate, type AccountGate } from '../account/deploy.js';
import { AccountGates, type AccountGatesOptions } from '../account/manager.js';
import type { AccountGateRecord } from '../account/store.js';
import { createDb } from '../db.js';
import { Gateways } from '../gateways.js';
import { connectLocal } from '../local.js';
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
    yieldTimeoutMs: options.yieldTimeoutMs ?? 500,
    retryIntervalMs: options.retryIntervalMs ?? 10 * 60_000,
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
      h.db.teams.updateDelivery(d1.id, { status: 'running', serverId: 'srv-a', sessionId: 's1', startedAt: 1 });
      h.db.teams.updateDelivery(d2.id, { status: 'running', serverId: 'srv-a', sessionId: 's2', startedAt: 2 });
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
      h.db.teams.updateDelivery(d1.id, { status: 'running', serverId: 'srv-a', sessionId: 's1', startedAt: 1 });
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
      h.db.teams.updateDelivery(d1.id, { status: 'running', serverId: 'srv-a', sessionId: 's1', startedAt: 1 });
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
      h.db.teams.updateDelivery(d1.id, { status: 'running', serverId: 'srv-a', sessionId: 's1', startedAt: 1 });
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
      h.db.teams.updateDelivery(dA.id, { status: 'running', serverId: 'srv-a', sessionId: 's-a', startedAt: 1 });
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
      db1.teams.updateDelivery(dRun.id, { status: 'running', serverId: 'srv-a', sessionId: 's0', startedAt: 1 });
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
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      servers: [
        { id: 'local-ssh', name: 'Iso', host: '127.0.0.1', port: 22, username: 'me', tool: 'ssh', state: 'connected', sessions: [] },
        {
          id: 'tool-1', name: 'Iso', host: '127.0.0.1', port: 22, username: 'me', tool: 'codex', state: 'connected',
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
  if (url.pathname === '/api/servers/tool-1/visibility') {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ excludedDirectories: [], archivedSessions: [] }));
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
        deploy: (accountId: string, known?: AccountGateRecord) => Promise<AccountGate>;
      };
      internal.deploy = async (_accountId, known) => {
        const ssh = connectLocal();
        try { return await deployAccountGate(ssh, { cacheDir, known, installDir: join(base, 'no-local-install'), startupTimeoutMs: 10_000, stopTimeoutMs: 5_000 }); }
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
      db.teams.updateDelivery(d1.id, { status: 'running', serverId: 'tool-1', sessionId: 'team-s1', startedAt: 1 });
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
      await waitUntil(() => existsSync(join(accountData, 'sent.log')), 5_000);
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
});
