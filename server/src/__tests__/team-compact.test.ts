import { EventEmitter } from 'node:events';
import type { Server as HttpServer } from 'node:http';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClaudeBackend } from '../agents/claude/index.js';
import { CodexService } from '../agents/codex/backend.js';
import type { CodexRpc } from '../agents/codex/connection.js';
import { SdkBackend, type SdkModule, type SdkQuery } from '../agents/sdk/backend.js';
import { AgentService } from '../agents/service.js';
import type { Database } from '../db.js';
import type { Gateways } from '../gateways.js';
import { HttpError } from '../http-error.js';
import { registerSessionRoutes } from '../routes/sessions.js';
import { openSqlite, type GateSqlite } from '../sqlite.js';
import { COMPACT_NOTE, COMPACT_THRESHOLD_TOKENS, isEligibleForCompaction, resetToldAfterCompact, TeamCompactor } from '../teams/compact.js';
import { TeamEngine } from '../teams/engine.js';
import { createTeamStore } from '../teams/store.js';
import { createTeamTransport, type TeamTransport, type TurnState } from '../teams/transport.js';
import type { Item, MonitorServer, Server, SessionUsage, TeamActivity, TeamMemberInput } from '../types.js';

const monitorServer = (id: string, tool: string): MonitorServer =>
  ({ id, name: 'Linux', host: 'h', port: 22, username: 'u', state: 'connected', sessions: [], hasFilters: false, hasMore: false, tool, toolName: tool });

const localServer = (id: string, tool: string): Server =>
  ({ id, name: 'Local', host: 'localhost', port: 22, username: 'u', authType: 'local', tool, createdAt: 1 });

interface Turn { handle: string; prompt: string; sessionId: string; fresh: boolean }
type Reply = object | string | undefined;

class FakeTransport implements TeamTransport {
  list: MonitorServer[] = [monitorServer('claude', 'claude'), monitorServer('codex', 'codex'), monitorServer('agy', 'antigravity')];
  turns: Turn[] = [];
  compactions: { serverId: string; sessionId: string }[] = [];
  sessions = new Map<string, { cwd: string; serverId: string; items: Item[]; busy: boolean; handle: string; contextTokens?: number; canCompact?: boolean }>();
  compactHandler?: (serverId: string, sessionId: string, signal?: AbortSignal) => Promise<void>;
  constructor(private script: (turn: Turn) => Reply) {}
  async servers() { return this.list; }
  private turn(sessionId: string, prompt: string, fresh: boolean) {
    const session = this.sessions.get(sessionId)!;
    session.handle = /You are @(\S+),/.exec(prompt)?.[1] ?? session.handle;
    const turn: Turn = { handle: session.handle, prompt, sessionId, fresh };
    this.turns.push(turn);
    const reply = this.script(turn);
    session.items.push({ id: `u${session.items.length}`, kind: 'user', text: prompt });
    session.busy = reply === undefined;
    if (reply !== undefined) {
      session.items.push({
        id: `a${session.items.length}`,
        kind: 'assistant',
        text: typeof reply === 'string' ? reply : `Notes.\n\n\`\`\`gate-team\n${JSON.stringify(reply)}\n\`\`\``,
      });
    }
  }
  async start(serverId: string, cwd: string, prompt: string) {
    const sessionId = `s${this.sessions.size + 1}`;
    const canCompact = serverId !== 'agy';
    this.sessions.set(sessionId, { cwd, serverId, items: [], busy: false, handle: '', contextTokens: 10_000, canCompact });
    this.turn(sessionId, prompt, true);
    return { sessionId };
  }
  async send(_serverId: string, sessionId: string, prompt: string) {
    this.turn(sessionId, prompt, false);
  }
  async read(_serverId: string, sessionId: string): Promise<TurnState> {
    const session = this.sessions.get(sessionId)!;
    const usage: SessionUsage | undefined = session.contextTokens !== undefined ? { contextTokens: session.contextTokens } : undefined;
    return { busy: session.busy, asking: false, turnId: session.busy ? 't' : null, items: session.items, cwd: session.cwd, usage, canCompact: session.canCompact };
  }
  async compact(serverId: string, sessionId: string, options?: { signal?: AbortSignal }) {
    this.compactions.push({ serverId, sessionId });
    if (this.compactHandler) {
      await this.compactHandler(serverId, sessionId, options?.signal);
      return;
    }
    const session = this.sessions.get(sessionId);
    if (session) session.contextTokens = 20_000;
  }
  async shell() { return { stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }; }
  async worktrees() { return null; }
  async addWorktree() {}
  async interrupt() {}
  async rename() {}
}

async function settle(engine: TeamEngine, limit = 30) {
  for (let i = 0; i < limit; i++) await engine.tick(Date.now() + 60_000 * i);
}

const dbs: GateSqlite[] = [];
const httpServers: HttpServer[] = [];

afterEach(async () => {
  while (httpServers.length) {
    const s = httpServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (dbs.length) dbs.pop()!.close();
});

function createStore() {
  const db = openSqlite(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  dbs.push(db);
  return createTeamStore(db);
}

const roster: TeamMemberInput[] = [
  { handle: 'lead', role: 'lead', duty: 'Coordinate', serverId: 'claude', cwd: '/repo' },
  { handle: 'dev', role: 'developer', duty: 'Implement', serverId: 'claude', cwd: '/repo' },
  { handle: 'rev', role: 'reviewer', duty: 'Review', serverId: 'codex', cwd: '/repo' },
];

describe('TeamCompactor rules and eligibility', () => {
  it('allows only fresh automatic turns and excludes user messages, nudges, rejections, and continuations', () => {
    expect(isEligibleForCompaction({ purpose: 'work', priority: 0, nudged: false, event: 'Your assignment [a] Build API' })).toBe(true);
    expect(isEligibleForCompaction({ purpose: 'review', priority: 0, nudged: false, event: 'Review [a] Build API by @dev.' })).toBe(true);
    expect(isEligibleForCompaction({ purpose: 'accept', priority: 0, nudged: false, event: 'The team says the task is finished.' })).toBe(true);
    expect(isEligibleForCompaction({ purpose: 'report', priority: 0, nudged: false, event: 'The acceptance check passed. Tell the user.' })).toBe(true);
    expect(isEligibleForCompaction({ purpose: 'report', priority: 0, nudged: false, event: 'All items are finished.' })).toBe(true);

    // Must NOT compact for user turns, nudges, review rejections, conflicts, amendments, or answer continuations.
    expect(isEligibleForCompaction({ purpose: 'work', priority: 1, nudged: false, event: 'Your assignment [a] Build API' })).toBe(false);
    expect(isEligibleForCompaction({ purpose: 'work', priority: 0, nudged: true, event: 'Your assignment [a] Build API' })).toBe(false);
    expect(isEligibleForCompaction({ purpose: 'work', priority: 0, nudged: false, event: '@rev returned [a] Build API:\n- Fix bug' })).toBe(false);
    expect(isEligibleForCompaction({ purpose: 'work', priority: 0, nudged: false, event: 'Integration of [a] conflicted.' })).toBe(false);
    expect(isEligibleForCompaction({ purpose: 'work', priority: 0, nudged: false, event: 'Continue your assignment [a] Build API' })).toBe(false);
    expect(isEligibleForCompaction({ purpose: 'work', priority: 0, nudged: false, event: '@lead answered: use SQLite' })).toBe(false);
    expect(isEligibleForCompaction({ purpose: 'work', priority: 0, nudged: false, event: 'You asked the user: Pick?\nThe user answered: A' })).toBe(false);
    expect(isEligibleForCompaction({ purpose: 'review', priority: 0, nudged: false, event: '@dev answered: yes' })).toBe(false);
    expect(isEligibleForCompaction({ purpose: 'accept', priority: 0, nudged: false, event: '@dev answered: yes' })).toBe(false);
    expect(isEligibleForCompaction({ purpose: 'chat', priority: 0, nudged: false, event: '@lead asks you: Ready?' })).toBe(false);
    expect(isEligibleForCompaction({ purpose: 'lead', priority: 0, nudged: false, event: 'This is a new request.' })).toBe(false);
  });

  it('resets told introduction fields while preserving adopted, settings, message, lastDirectStart, discussion, readAhead, and lastNotice', () => {
    const input = {
      turns: 12,
      team: 'old-team',
      guides: ['work'],
      tasks: ['t1'],
      directory: '/repo',
      settings: '["opus","high"]',
      message: 42,
      lastDirectStart: 39,
      discussion: 41,
      readAhead: [45, 48],
      lastNotice: 40,
      images: ['img1'],
      notedImages: ['img2'],
      adopted: true,
    } as Record<string, unknown>;
    const reset = resetToldAfterCompact(input as any) as Record<string, unknown>;
    expect(reset).toEqual({
      adopted: true,
      settings: '["opus","high"]',
      message: 42,
      lastDirectStart: 39,
      discussion: 41,
      readAhead: [45, 48],
      lastNotice: 40,
    });
    // Preserved readAhead array is cloned rather than aliased.
    expect(reset.readAhead).not.toBe(input.readAhead);
  });

  it('tracks threshold, suppresses immediate retry after failure, and re-enables once tokens drop below threshold', async () => {
    const compactor = new TeamCompactor(COMPACT_THRESHOLD_TOKENS, 50_000);
    const existing = { serverId: 'claude', cwd: '/repo', sessionId: 's1', told: { turns: 5, message: 10 } };
    const delivery = { id: 'd1', teamId: 't', taskId: 'tk', memberId: 'm', purpose: 'work' as const, event: 'Your assignment [a] Build', nudged: false, status: 'queued' as const };

    expect(compactor.shouldCompact(existing, { busy: false, canCompact: true, usage: { contextTokens: 149_999 } }, delivery, false)).toBe(false);
    expect(compactor.shouldCompact(existing, { busy: false, canCompact: false, usage: { contextTokens: 200_000 } }, delivery, false)).toBe(false);
    expect(compactor.shouldCompact(existing, { busy: false, canCompact: true, usage: { contextTokens: 150_000 } }, delivery, true)).toBe(false);
    expect(compactor.shouldCompact(existing, { busy: false, canCompact: true, usage: { contextTokens: 150_000 } }, delivery, false)).toBe(true);

    // Failure leaves told untouched and avoids hammering at the same token level.
    const failed = await compactor.maybeCompact({
      delivery,
      memberId: 'm',
      existing,
      state: { busy: false, canCompact: true, usage: { contextTokens: 155_000 } },
      hasQueuedUserTurn: false,
      compact: async () => { throw new Error('network error'); },
      publish: () => {},
    });
    expect(failed).toEqual({ ran: true, compacted: false, preempted: false, told: existing.told });
    expect(compactor.shouldCompact(existing, { busy: false, canCompact: true, usage: { contextTokens: 160_000 } }, delivery, false)).toBe(false);

    // Dropping below threshold clears the backoff so future growth compacts again.
    expect(compactor.shouldCompact(existing, { busy: false, canCompact: true, usage: { contextTokens: 30_000 } }, delivery, false)).toBe(false);
    expect(compactor.shouldCompact(existing, { busy: false, canCompact: true, usage: { contextTokens: 155_000 } }, delivery, false)).toBe(true);
  });
});

describe('TeamEngine pre-turn compaction', () => {
  it('compacts an idle member session over 150k tokens before a new assignment, shows compacting activity, and re-introduces handbook and task', async () => {
    const store = createStore();
    const team = store.createTeam('Gate', 'Build Gate', roster);
    store.updateTeam(team.id, { handbook: '- Never restart 5177.\n- Keep changes minimal.' });
    const [, dev] = store.members(team.id);

    let phase: 'task1' | 'task2' = 'task1';
    const seenActivity: TeamActivity[][] = [];
    let releaseCompact!: () => void;
    let compactStarted!: () => void;
    const compactStartedP = new Promise<void>((r) => { compactStarted = r; });

    const transport = new FakeTransport((turn) => {
      if (turn.handle === 'lead') {
        if (turn.prompt.includes('First task')) {
          return {
            say: 'Starting task 1.',
            actions: [
              { type: 'plan', title: 'Task 1', understanding: 'Initial work' },
              { type: 'assign', key: 'a', to: 'dev', title: 'Initial work', detail: 'Do part 1', files: false, review: false },
            ],
          };
        }
        if (turn.prompt.includes('Second task')) {
          return {
            say: 'Starting task 2.',
            actions: [
              { type: 'plan', title: 'Task 2', understanding: 'Follow-up feature' },
              { type: 'assign', key: 'b', to: 'dev', title: 'Follow-up', detail: 'Build part 2', files: false, review: false },
            ],
          };
        }
        return { say: 'Done.', actions: [{ type: 'report', text: 'Complete.' }] };
      }
      if (turn.handle === 'dev') {
        return { say: 'Done.', actions: [{ type: 'done', summary: 'Finished', evidence: ['ok'], unverified: [] }] };
      }
      return { say: 'Ok.', actions: [] };
    });

    const engine: TeamEngine = new TeamEngine(store, transport, () => {
      seenActivity.push(engine.activity(team.id));
    }, { pollInterval: 0, settleTime: 0 });

    // Task 1 creates dev's session normally (below threshold -> no compaction).
    engine.say(team, 'First task');
    await settle(engine);
    expect(transport.compactions).toHaveLength(0);

    const devSession = store.session(dev.id)!;
    expect(devSession.told.turns).toBe(1);
    // Simulate dev's context growing past 150k tokens.
    transport.sessions.get(devSession.sessionId)!.contextTokens = 165_000;

    // Hold compaction so we can observe live activity state.
    transport.compactHandler = async (_serverId, sessionId) => {
      compactStarted();
      await new Promise<void>((resolve) => { releaseCompact = resolve; });
      transport.sessions.get(sessionId)!.contextTokens = 22_000;
    };

    phase = 'task2';
    void phase;
    engine.say(team, 'Second task');
    // Lead plans task 2 and assigns dev -> next tick starts compaction for dev.
    await engine.tick();
    await engine.tick();
    const compactTick = engine.tick();
    await compactStartedP;

    const liveDuringCompact = engine.activity(team.id).find((a) => a.memberId === dev.id);
    expect(liveDuringCompact).toMatchObject({
      state: 'running',
      doing: 'compacting',
      note: COMPACT_NOTE,
      sessionId: devSession.sessionId,
    });
    expect(engine.busy).toBe(true);

    releaseCompact();
    await compactTick;
    await settle(engine);

    // Same session kept, compacted once, and first prompt after compaction carries full handbook + current task.
    expect(store.session(dev.id)!.sessionId).toBe(devSession.sessionId);
    expect(transport.compactions).toEqual([{ serverId: 'claude', sessionId: devSession.sessionId }]);
    const devTurns = transport.turns.filter((t) => t.handle === 'dev');
    expect(devTurns).toHaveLength(2);
    expect(devTurns[1].fresh).toBe(false);
    expect(devTurns[1].prompt).toContain('You are @dev, the developer of this team.');
    expect(devTurns[1].prompt).toContain('Team handbook:\n- Never restart 5177.\n- Keep changes minimal.');
    expect(devTurns[1].prompt).toContain('The user asked, in their own words:\n"""\nSecond task\n"""');
    expect(devTurns[1].prompt).toContain('Your assignment [b] Follow-up');
    expect(seenActivity.some((list) => list.some((a) => a.doing === 'compacting'))).toBe(true);
  });

  it('skips compaction on review rejections, answer continuations, user messages, and unsupported tools', async () => {
    const store = createStore();
    const team = store.createTeam('Gate', 'Build Gate', [
      ...roster,
      { handle: 'agy', role: 'developer', duty: 'Design', serverId: 'agy', cwd: '/repo' },
    ]);
    const [, dev, , agy] = store.members(team.id);

    let devCount = 0;
    let revCount = 0;
    const transport = new FakeTransport((turn) => {
      if (turn.handle === 'lead') {
        if (turn.prompt.includes('Build and ask')) {
          return {
            say: 'Assigning dev and agy.',
            actions: [
              { type: 'plan', title: 'Test skips', understanding: 'Verify skip rules' },
              { type: 'assign', key: 'code', to: 'dev', title: 'Code', detail: 'Write code', files: false, review: true },
              { type: 'assign', key: 'ui', to: 'agy', title: 'UI', detail: 'Design UI', files: false, review: false },
            ],
          };
        }
        if (turn.prompt.includes('asks you:')) {
          return { say: 'Use option A.', actions: [] };
        }
        return { say: 'All done.', actions: [{ type: 'report', text: 'Done.' }] };
      }
      if (turn.handle === 'dev') {
        devCount++;
        // Immediately inflate dev's session above 150k tokens on turn 1.
        transport.sessions.get(turn.sessionId)!.contextTokens = 190_000;
        if (devCount === 1) return { say: 'Checking with lead.', actions: [{ type: 'ask', to: ['lead'], text: 'Option A or B?' }] };
        return { say: 'Done.', actions: [{ type: 'done', summary: 'Implemented', evidence: ['ok'], unverified: [] }] };
      }
      if (turn.handle === 'rev') {
        revCount++;
        if (revCount === 1) return { say: 'Please fix.', actions: [{ type: 'reject', reasons: ['Missing edge case'] }] };
        return { say: 'Approved.', actions: [{ type: 'approve', evidence: ['ok'], unverified: [] }] };
      }
      if (turn.handle === 'agy') {
        transport.sessions.get(turn.sessionId)!.contextTokens = 210_000;
        return { say: 'UI done.', actions: [{ type: 'done', summary: 'Designed', evidence: ['ok'], unverified: [] }] };
      }
      return { say: 'Ok.', actions: [] };
    });

    const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 0, settleTime: 0 });
    engine.say(team, 'Build and ask');
    await settle(engine);

    // dev went through: (1) initial work -> ask lead -> (2) continuation after answer -> done -> rev reject -> (3) fix after rejection -> done.
    // Even though dev was at 190k tokens for turns 2 and 3, neither answer continuation nor review rejection compacted!
    expect(devCount).toBe(3);
    expect(transport.compactions).toHaveLength(0);

    // Direct user message to dev at 190k tokens must NOT compact either.
    engine.say(team, 'Quick question for you', { memberIds: [dev.id] });
    await settle(engine);
    expect(transport.compactions).toHaveLength(0);

    // New assignment to agy (unsupported tool, canCompact: false) at 210k tokens must NOT compact.
    const t2 = store.createTask(team.id, 'Second UI task', 20);
    const i2 = store.addItem(t2.id, { key: 'ui2', title: 'UI 2', detail: 'More UI', assigneeId: agy.id, after: [], review: false, files: false });
    store.updateItem(i2.id, { status: 'working' });
    store.addDelivery({ teamId: team.id, taskId: t2.id, itemId: i2.id, memberId: agy.id, purpose: 'work', event: 'Your assignment [ui2] UI 2' });
    await settle(engine);
    expect(transport.compactions).toHaveLength(0);
  });

  it('yields to a user message arriving during compaction so the user is answered first with full post-compact context', async () => {
    const store = createStore();
    const team = store.createTeam('Gate', 'Build Gate', roster);
    store.updateTeam(team.id, { handbook: '- Rule Alpha.' });
    const [, dev] = store.members(team.id);

    const devPrompts: string[] = [];
    const transport = new FakeTransport((turn) => {
      if (turn.handle === 'dev') {
        devPrompts.push(turn.prompt);
        if (turn.prompt.includes('Urgent user question')) return { say: 'Answered user.', actions: [] };
        return { say: 'Done.', actions: [{ type: 'done', summary: 'Finished', evidence: ['ok'], unverified: [] }] };
      }
      return { say: 'Ok.', actions: [] };
    });

    // Seed dev with an existing high-token session.
    const { sessionId } = await transport.start('claude', '/repo', 'You are @dev, the developer.');
    transport.turns.length = 0;
    devPrompts.length = 0;
    transport.sessions.get(sessionId)!.contextTokens = 180_000;
    store.saveSession(dev.id, {
      serverId: 'claude',
      cwd: '/repo',
      sessionId,
      told: { turns: 6, team: 'old', tasks: ['old'], message: 0, discussion: 12, readAhead: [15], lastNotice: 11 } as any,
    });
    const savedToldHistory: Record<string, unknown>[] = [];
    const origSaveSession = store.saveSession.bind(store);
    store.saveSession = (memberId, session) => {
      if (memberId === dev.id) savedToldHistory.push({ ...(session.told as Record<string, unknown>) });
      return origSaveSession(memberId, session);
    };

    let releaseCompact!: () => void;
    let compactStarted!: () => void;
    const compactStartedP = new Promise<void>((r) => { compactStarted = r; });
    transport.compactHandler = async () => {
      compactStarted();
      await new Promise<void>((resolve) => { releaseCompact = resolve; });
      transport.sessions.get(sessionId)!.contextTokens = 18_000;
    };

    const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 0, settleTime: 0 });
    const task = store.createTask(team.id, 'Background task', 20);
    const item = store.addItem(task.id, { key: 'bg', title: 'Background', detail: 'Do bg work', assigneeId: dev.id, after: [], review: false, files: false });
    store.updateItem(item.id, { status: 'working' });
    store.addDelivery({ teamId: team.id, taskId: task.id, itemId: item.id, memberId: dev.id, purpose: 'work', event: 'Your assignment [bg] Background' });

    const tickP = engine.tick();
    await compactStartedP;

    // User sends a direct message to dev while compaction is running.
    engine.say(team, 'Urgent user question', { memberIds: [dev.id] });
    releaseCompact();
    await tickP;
    await settle(engine);

    // User message ran FIRST (ahead of background work) and received full handbook + re-introduction after compaction!
    expect(devPrompts).toHaveLength(2);
    expect(devPrompts[0]).toContain('Urgent user question');
    expect(devPrompts[0]).toContain('Team handbook:\n- Rule Alpha.');
    expect(devPrompts[1]).toContain('Your assignment [bg] Background');
    // Post-compact saved told preserved read-position fields (discussion, readAhead, lastNotice) while resetting turns/team/tasks.
    expect(savedToldHistory[0]).toEqual({ message: 0, discussion: 12, readAhead: [15], lastNotice: 11 });
  });

  it('continues the turn normally when compaction fails without retrying or marking the member stuck', async () => {
    const store = createStore();
    const team = store.createTeam('Gate', 'Build Gate', roster);
    const [, dev] = store.members(team.id);

    const transport = new FakeTransport((turn) => {
      if (turn.handle === 'dev') return { say: 'Done anyway.', actions: [{ type: 'done', summary: 'Worked', evidence: ['ok'], unverified: [] }] };
      return { say: 'Reported.', actions: [{ type: 'report', text: 'Done.' }] };
    });
    const { sessionId } = await transport.start('claude', '/repo', 'You are @dev, the developer.');
    transport.turns.length = 0;
    transport.sessions.get(sessionId)!.contextTokens = 175_000;
    store.saveSession(dev.id, { serverId: 'claude', cwd: '/repo', sessionId, told: { turns: 4, team: 'same', tasks: ['old'], message: 0 } });
    transport.compactHandler = async () => { throw new Error('Compaction unavailable'); };

    const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 0, settleTime: 0 });
    const t1 = store.createTask(team.id, 'Work 1', 20);
    store.updateTask(t1.id, { phase: 'working' });
    const i1 = store.addItem(t1.id, { key: 'w1', title: 'Work 1', detail: 'Do w1', assigneeId: dev.id, after: [], review: false, files: false });
    store.updateItem(i1.id, { status: 'working' });
    store.addDelivery({ teamId: team.id, taskId: t1.id, itemId: i1.id, memberId: dev.id, purpose: 'work', event: 'Your assignment [w1] Work 1' });
    await settle(engine);

    // Compact attempted once, failed silently, work still succeeded, no questions opened.
    expect(transport.compactions).toHaveLength(1);
    expect(store.item(i1.id)?.status).toBe('done');
    expect(store.openQuestions(team.id)).toHaveLength(0);

    // Another fresh turn at the same token level does NOT retry the failed compaction.
    const t2 = store.createTask(team.id, 'Work 2', 20);
    store.updateTask(t2.id, { phase: 'working' });
    const i2 = store.addItem(t2.id, { key: 'w2', title: 'Work 2', detail: 'Do w2', assigneeId: dev.id, after: [], review: false, files: false });
    store.updateItem(i2.id, { status: 'working' });
    store.addDelivery({ teamId: team.id, taskId: t2.id, itemId: i2.id, memberId: dev.id, purpose: 'work', event: 'Your assignment [w2] Work 2' });
    await settle(engine);

    expect(transport.compactions).toHaveLength(1);
    expect(store.item(i2.id)?.status).toBe('done');
  });
});

describe('Claude SDK, Codex, session route, and transport native compact support', () => {
  it('triggers /compact in Claude SdkBackend, updates contextTokens from compact_boundary, and omits compact on non-compact flavors', async () => {
    const pushed: any[] = [];
    let emitBoundary = true;
    let failCompact = false;
    const makeQuery = (prompt: AsyncIterable<any>): SdkQuery => {
      async function* stream() {
        for await (const msg of prompt) {
          pushed.push(msg);
          const text = msg.message?.content?.[0]?.text;
          if (text === '/compact') {
            yield { type: 'system', subtype: 'status', status: 'compacting' };
            if (failCompact) {
              yield { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'Nothing to compact' };
              yield { type: 'result', subtype: 'error', is_error: true, errors: ['Nothing to compact'] };
            } else {
              yield { type: 'system', subtype: 'status', status: null, compact_result: 'success' };
              if (emitBoundary) {
                yield { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 180_000, post_tokens: 24_000 } };
              }
              yield { type: 'result', subtype: 'success', is_error: false, result: '' };
            }
          } else {
            yield { type: 'assistant', uuid: 'a1', message: { id: 'm1', usage: { input_tokens: 100, cache_read_input_tokens: 179_900 }, content: [{ type: 'text', text: 'Hi' }] } };
            yield { type: 'result', subtype: 'success', is_error: false, result: 'Hi' };
          }
        }
      }
      const gen = stream();
      return Object.assign(gen, {
        interrupt: async () => {},
        setModel: async () => {},
        close: () => { void gen.return(undefined); },
      });
    };

    const sdk: SdkModule = {
      query: ({ prompt }) => makeQuery(prompt),
      listSessions: async () => [],
      getSessionMessages: async () => [],
      forkSession: async () => ({ sessionId: 'forked' }),
    };

    const claude = createClaudeBackend(undefined, async () => sdk);
    // Stub executable resolution for unit testing without spawning shell.
    (claude as any).executable = async () => ({ file: '/usr/bin/claude', path: '/usr/bin' });
    claude.sync([localServer('c1', 'claude')]);
    const session = await claude.create('c1', '/tmp');

    await claude.input('c1', session.id, 'Hello');
    for (let i = 0; i < 40 && (await claude.detail('c1', session.id)).turnId !== null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const before = await claude.detail('c1', session.id);
    expect(before.turnId).toBeNull();
    expect(before.capabilities?.compact).toBe(true);
    expect(before.usage?.contextTokens).toBe(180_000);

    await claude.compact('c1', session.id);
    const after = await claude.detail('c1', session.id);
    expect(after.usage?.contextTokens).toBe(24_000);
    // '/compact' must not appear as a fake user message bubble in transcript items.
    expect(after.items.some((item) => item.text === '/compact')).toBe(false);
    expect(pushed.at(-1)?.message?.content?.[0]?.text).toBe('/compact');

    // Failed compaction rejects cleanly, leaves session idle, and does not add an error notice item.
    failCompact = true;
    await expect(claude.compact('c1', session.id)).rejects.toThrow('Nothing to compact');
    const afterFail = await claude.detail('c1', session.id);
    expect(afterFail.session.state).toBe('idle');
    expect(afterFail.items.some((item) => item.kind === 'notice')).toBe(false);

    // Non-compact SDK flavor (like Qoder) does not advertise compact and rejects calls.
    emitBoundary = true;
    failCompact = false;
    const other = new SdkBackend({
      tool: { id: 'qoder', name: 'Qoder CLI', executable: 'qodercli', description: '' },
      load: async () => sdk,
      options: () => ({}),
      permission: () => ({ behavior: 'allow', updatedInput: {} }),
    });
    (other as any).executable = async () => ({ file: '/usr/bin/qodercli', path: '/usr/bin' });
    other.sync([localServer('q1', 'qoder')]);
    const qSession = await other.create('q1', '/tmp');
    expect((await other.detail('q1', qSession.id)).capabilities?.compact).toBeUndefined();
    await expect(other.compact('q1', qSession.id)).rejects.toThrow('does not support native context compaction');
    claude.close();
    other.close();
  });

  it('triggers thread/compact/start in CodexService, exposes POST /compact route, and forwards via TeamTransport', async () => {
    const rpcEvents = new EventEmitter();
    let inProgress = false;
    let compactStatus: 'completed' | 'failed' = 'completed';
    const requests: string[] = [];
    const fakeRpc = Object.assign(rpcEvents, {
      request: async (method: string, params?: any) => {
        requests.push(method);
        if (method === 'thread/read') return { thread: { id: params.threadId, cwd: '/tmp', status: { type: 'idle' } } };
        if (method === 'thread/items/list') return { data: [], nextCursor: null };
        if (method === 'thread/turns/list') return { data: inProgress ? [{ id: 't-active', status: 'inProgress' }] : [] };
        if (method === 'thread/compact/start') {
          queueMicrotask(() => {
            rpcEvents.emit('event', { method: 'turn/started', params: { threadId: params.threadId, turn: { id: 'tc1', status: 'inProgress' } } });
            rpcEvents.emit('event', { method: 'item/started', params: { threadId: params.threadId, item: { id: 'c1', type: 'contextCompaction' } } });
            rpcEvents.emit('event', { method: 'item/completed', params: { threadId: params.threadId, item: { id: 'c1', type: 'contextCompaction' } } });
            rpcEvents.emit('event', { method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'tc1', status: compactStatus, ...(compactStatus === 'failed' && { error: { message: 'compact boom' } }) } } });
          });
          return {};
        }
        return {};
      },
      send: async () => {},
      listDirectory: async () => ({ entries: [], truncated: false }),
      listFolders: async () => ({ path: '/', folders: [], truncated: false }),
      readFile: async () => Buffer.alloc(0),
      shell: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }),
      close: () => {},
    }) as unknown as CodexRpc;

    const codex = new CodexService(async () => fakeRpc);
    const agents = new AgentService([{ tool: { id: 'codex', name: 'Codex', executable: 'codex', description: '' }, createBackend: () => codex }], 'codex');
    agents.sync([localServer('x1', 'codex')]);

    // Register session route and verify HTTP POST /api/servers/:id/sessions/:thread/compact.
    const app = express();
    app.use(express.json());
    registerSessionRoutes(app, {
      db: { sessionDisplayName: () => undefined, setSessionDisplayName: () => {} } as unknown as Database,
      agents,
      hosts: (async () => []) as any,
      discover: (async () => []) as any,
      manager: {} as any,
      sync: () => {},
    });
    app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(error instanceof HttpError ? error.status : 400).json({ error: error.message });
    });
    const http = await new Promise<HttpServer>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    httpServers.push(http);
    const { port } = http.address() as { port: number };

    const detail = await agents.detail('x1', 'th-1');
    expect(detail.capabilities?.compact).toBe(true);

    // Route triggers thread/compact/start and returns 200.
    const okRes = await fetch(`http://127.0.0.1:${port}/servers/x1/sessions/th-1/compact`, { method: 'POST' });
    expect(okRes.status).toBe(200);
    expect(requests).toContain('thread/compact/start');

    // Refuses while a turn is in progress.
    inProgress = true;
    const busyRes = await fetch(`http://127.0.0.1:${port}/servers/x1/sessions/th-1/compact`, { method: 'POST' });
    expect(busyRes.status).toBe(400);
    inProgress = false;

    // Failed compaction returns error.
    compactStatus = 'failed';
    const failRes = await fetch(`http://127.0.0.1:${port}/servers/x1/sessions/th-1/compact`, { method: 'POST' });
    expect(failRes.status).toBe(400);
    compactStatus = 'completed';

    // TeamTransport.read exposes usage & canCompact, and TeamTransport.compact calls gateways.call first.
    rpcEvents.emit('event', { method: 'thread/tokenUsage/updated', params: { threadId: 'th-1', tokenUsage: { last: { totalTokens: 162_000 }, total: { totalTokens: 400_000 } } } });
    const callMock = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce({ value: { compacted: true } });
    const gateways = { call: callMock, monitor: async () => ({ servers: [] }) } as unknown as Gateways;
    const transport = createTeamTransport(agents, gateways);
    const state = await transport.read('x1', 'th-1');
    expect(state.canCompact).toBe(true);
    expect(state.usage?.contextTokens).toBe(162_000);

    await transport.compact!('x1', 'th-1');
    expect(callMock).toHaveBeenLastCalledWith('x1', '/sessions/th-1/compact', {}, undefined);
    agents.close();
  });

  it('preempts active Claude SDK compaction when a user message arrives without waiting for compaction, and never interrupts normal turns', async () => {
    const store = createStore();
    const team = store.createTeam('Gate', 'Build Gate', [
      { handle: 'lead', role: 'lead', duty: 'Coordinate', serverId: 'claude', cwd: '/repo' },
      { handle: 'dev', role: 'developer', duty: 'Implement', serverId: 'claude', cwd: '/repo' },
    ]);
    const [, dev] = store.members(team.id);

    const sent: string[] = [];
    let interrupts = 0;
    let msgSeq = 0;
    let compactStarted!: () => void;
    const compactStartedP = new Promise<void>((r) => { compactStarted = r; });
    let holdFirstCompact = true;
    let holdNormalTurn = false;
    let releaseNormalTurn!: () => void;
    let normalStarted!: () => void;
    const normalStartedP = new Promise<void>((r) => { normalStarted = r; });

    const makeQuery = (prompt: AsyncIterable<any>): SdkQuery => {
      let wakeCompact: (() => void) | undefined;
      async function* stream() {
        for await (const msg of prompt) {
          const text: string = msg.message?.content?.[0]?.text ?? '';
          if (text === '/compact') {
            yield { type: 'system', subtype: 'status', status: 'compacting' };
            if (holdFirstCompact) {
              holdFirstCompact = false;
              compactStarted();
              await new Promise<void>((resolve) => { wakeCompact = resolve; });
              yield { type: 'result', subtype: 'error', is_error: true, errors: ['Interrupted'] };
            } else {
              yield { type: 'system', subtype: 'status', status: null, compact_result: 'success' };
              yield { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 180_000, post_tokens: 20_000 } };
              yield { type: 'result', subtype: 'success', is_error: false, result: '' };
            }
          } else {
            const isLead = text.includes('You are @lead,');
            if (!isLead) sent.push(text);
            if (!isLead && holdNormalTurn) {
              holdNormalTurn = false;
              normalStarted();
              await new Promise<void>((resolve) => { releaseNormalTurn = resolve; });
            }
            const seq = ++msgSeq;
            const reply = isLead
              ? { say: 'Reported.', actions: [{ type: 'report', text: 'Done.' }] }
              : text.includes('Urgent') || text.includes('Follow-up')
                ? { say: 'Answered user.', actions: [] }
                : { say: 'Work done.', actions: [{ type: 'done', summary: 'Finished', evidence: ['ok'], unverified: [] }] };
            yield {
              type: 'assistant',
              uuid: `a-${seq}`,
              message: {
                id: `m-${seq}`,
                usage: { input_tokens: 100, cache_read_input_tokens: 179_900 },
                content: [{ type: 'text', text: `\`\`\`gate-team\n${JSON.stringify(reply)}\n\`\`\`` }],
              },
            };
            yield { type: 'result', subtype: 'success', is_error: false, result: 'ok' };
          }
        }
      }
      const gen = stream();
      return Object.assign(gen, {
        interrupt: async () => {
          interrupts++;
          wakeCompact?.();
          wakeCompact = undefined;
        },
        setModel: async () => {},
        close: () => { void gen.return(undefined); },
      });
    };

    const sdk: SdkModule = {
      query: ({ prompt }) => makeQuery(prompt),
      listSessions: async () => [],
      getSessionMessages: async () => [],
      forkSession: async () => ({ sessionId: 'forked' }),
    };

    const claude = createClaudeBackend(undefined, async () => sdk);
    (claude as any).executable = async () => ({ file: '/usr/bin/claude', path: '/usr/bin' });
    const agents = new AgentService([{
      tool: { id: 'claude', name: 'Claude Code', executable: 'claude', description: '' },
      createBackend: () => claude,
    }], 'claude');
    agents.sync([localServer('claude', 'claude')]);
    const session = await agents.create('claude', '/repo');
    await agents.input('claude', session.id, 'Seed context');
    for (let i = 0; i < 40 && (await agents.detail('claude', session.id)).turnId !== null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    sent.length = 0;
    store.saveSession(dev.id, { serverId: 'claude', cwd: '/repo', sessionId: session.id, told: { turns: 5, team: 'old', tasks: ['old'], message: 0 } });

    const gateways = { call: async () => undefined, monitor: async () => ({ servers: [] }) } as unknown as Gateways;
    const transport = createTeamTransport(agents, gateways);
    const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 5, settleTime: 0 });

    const task = store.createTask(team.id, 'Background work', 20);
    store.updateTask(task.id, { phase: 'working' });
    const item = store.addItem(task.id, { key: 'bg', title: 'Background', detail: 'Do work', assigneeId: dev.id, after: [], review: false, files: false });
    store.updateItem(item.id, { status: 'working' });
    store.addDelivery({ teamId: team.id, taskId: task.id, itemId: item.id, memberId: dev.id, purpose: 'work', event: 'Your assignment [bg] Background' });

    // Start compaction without releasing it externally.
    const compactTick = engine.tick();
    await compactStartedP;
    expect(interrupts).toBe(0);
    expect(sent).toHaveLength(0);

    // User sends Urgent while compaction is stuck open. Ticking must preempt compaction and deliver Urgent first!
    engine.say(team, 'Urgent', { memberIds: [dev.id] });
    for (let i = 0; i < 8; i++) {
      await engine.tick(Date.now() + 20 * i);
      await new Promise((r) => setTimeout(r, 15));
    }
    await compactTick;
    for (let i = 0; i < 8 && store.item(item.id)?.status !== 'done'; i++) {
      await engine.tick(Date.now() + 500 + 20 * i);
      await new Promise((r) => setTimeout(r, 15));
    }

    expect(interrupts).toBe(1);
    expect(sent.length).toBeGreaterThanOrEqual(2);
    expect(sent[0]).toContain('Urgent');
    expect(sent[1]).toContain('Your assignment [bg]');

    // Now verify that a normal (non-compaction) running turn is NEVER interrupted by a new user message.
    holdNormalTurn = true;
    const t2 = store.createTask(team.id, 'Normal work', 20);
    store.updateTask(t2.id, { phase: 'working' });
    const i2 = store.addItem(t2.id, { key: 'norm', title: 'Normal', detail: 'Run normal', assigneeId: dev.id, after: [], review: false, files: false });
    store.updateItem(i2.id, { status: 'working' });
    store.addDelivery({ teamId: team.id, taskId: t2.id, itemId: i2.id, memberId: dev.id, purpose: 'work', event: 'Continue your assignment [norm] Normal' });
    const normalTick = engine.tick(Date.now() + 1000);
    await normalStartedP;

    engine.say(team, 'Follow-up while normal turn runs', { memberIds: [dev.id] });
    for (let i = 0; i < 4; i++) {
      await engine.tick(Date.now() + 1100 + 20 * i);
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(interrupts).toBe(1);
    releaseNormalTurn();
    await normalTick;
    agents.close();
  });

  it('keeps the work delivery queued instead of failing when Claude SDK compaction times out while still stopping', async () => {
    const store = createStore();
    const team = store.createTeam('Gate', 'Build Gate', [
      { handle: 'lead', role: 'lead', duty: 'Coordinate', serverId: 'claude', cwd: '/repo' },
      { handle: 'dev', role: 'developer', duty: 'Implement', serverId: 'claude', cwd: '/repo' },
    ]);
    const [, dev] = store.members(team.id);

    let interrupts = 0;
    let msgSeq = 0;
    let releaseDelayedCompact!: () => void;
    let compactReceived!: () => void;
    const compactReceivedP = new Promise<void>((r) => { compactReceived = r; });
    const sentWork: string[] = [];

    const makeQuery = (prompt: AsyncIterable<any>): SdkQuery => {
      async function* stream() {
        for await (const msg of prompt) {
          const text: string = msg.message?.content?.[0]?.text ?? '';
          if (text === '/compact') {
            yield { type: 'system', subtype: 'status', status: 'compacting' };
            compactReceived();
            // Simulate a slow SDK that does NOT finish immediately when interrupt() is called.
            await new Promise<void>((resolve) => { releaseDelayedCompact = resolve; });
            yield { type: 'result', subtype: 'error', is_error: true, errors: ['Interrupted late'] };
          } else {
            const isLead = text.includes('You are @lead,');
            if (!isLead) sentWork.push(text);
            const seq = ++msgSeq;
            const reply = isLead
              ? { say: 'Reported.', actions: [{ type: 'report', text: 'Done.' }] }
              : { say: 'Done after wait.', actions: [{ type: 'done', summary: 'Finished cleanly', evidence: ['ok'], unverified: [] }] };
            yield {
              type: 'assistant',
              uuid: `a-${seq}`,
              message: {
                id: `m-${seq}`,
                usage: { input_tokens: 100, cache_read_input_tokens: 179_900 },
                content: [{ type: 'text', text: `\`\`\`gate-team\n${JSON.stringify(reply)}\n\`\`\`` }],
              },
            };
            yield { type: 'result', subtype: 'success', is_error: false, result: 'ok' };
          }
        }
      }
      const gen = stream();
      return Object.assign(gen, {
        interrupt: async () => { interrupts++; },
        setModel: async () => {},
        close: () => { void gen.return(undefined); },
      });
    };

    const sdk: SdkModule = {
      query: ({ prompt }) => makeQuery(prompt),
      listSessions: async () => [],
      getSessionMessages: async () => [],
      forkSession: async () => ({ sessionId: 'forked' }),
    };

    const claude = new SdkBackend({
      tool: { id: 'claude', name: 'Claude Code', executable: 'claude', description: '' },
      compact: true,
      load: async () => sdk,
      options: () => ({}),
      permission: () => ({ behavior: 'allow', updatedInput: {} }),
    }, undefined, 30);
    (claude as any).executable = async () => ({ file: '/usr/bin/claude', path: '/usr/bin' });
    const agents = new AgentService([{
      tool: { id: 'claude', name: 'Claude Code', executable: 'claude', description: '' },
      createBackend: () => claude,
    }], 'claude');
    agents.sync([localServer('claude', 'claude')]);
    const session = await agents.create('claude', '/repo');
    await agents.input('claude', session.id, 'Seed context');
    for (let i = 0; i < 40 && (await agents.detail('claude', session.id)).turnId !== null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    sentWork.length = 0;
    store.saveSession(dev.id, { serverId: 'claude', cwd: '/repo', sessionId: session.id, told: { turns: 5, team: 'old', tasks: ['old'], message: 0 } });

    const gateways = { call: async () => undefined, monitor: async () => ({ servers: [] }) } as unknown as Gateways;
    const transport = createTeamTransport(agents, gateways);
    const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 5, settleTime: 0 });

    const task = store.createTask(team.id, 'Timeout recovery task', 20);
    store.updateTask(task.id, { phase: 'working' });
    const item = store.addItem(task.id, { key: 't1', title: 'Recover after timeout', detail: 'Do work', assigneeId: dev.id, after: [], review: false, files: false });
    store.updateItem(item.id, { status: 'working' });
    const delivery = store.addDelivery({ teamId: team.id, taskId: task.id, itemId: item.id, memberId: dev.id, purpose: 'work', event: 'Your assignment [t1] Recover after timeout' });

    const tickP = engine.tick();
    await compactReceivedP;
    await tickP;

    // Compaction timed out at 30ms and called interrupt(), while SDK is still stopping (busy).
    // Delivery must remain queued (NOT failed) and no error/question may be raised.
    expect(interrupts).toBe(1);
    expect(sentWork).toHaveLength(0);
    expect(store.delivery(delivery.id)?.status).toBe('queued');
    expect(store.task(task.id)?.phase).toBe('working');
    expect(store.openQuestions(team.id)).toHaveLength(0);

    // Once the delayed SDK finally finishes stopping /compact, the queued delivery runs and completes!
    releaseDelayedCompact();
    for (let i = 0; i < 40 && (await agents.detail('claude', session.id)).turnId !== null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    for (let i = 0; i < 10 && store.item(item.id)?.status !== 'done'; i++) {
      await engine.tick(Date.now() + 1000 * (i + 1));
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(sentWork).toHaveLength(1);
    expect(sentWork[0]).toContain('Your assignment [t1]');
    expect(store.item(item.id)?.status).toBe('done');
    expect(store.openQuestions(team.id)).toHaveLength(0);
    agents.close();
  });

  it('keeps the work delivery queued when Codex compaction times out while still in progress, and sends once idle', async () => {
    const store = createStore();
    const team = store.createTeam('Gate', 'Build Gate', [
      { handle: 'lead', role: 'lead', duty: 'Coordinate', serverId: 'codex', cwd: '/repo' },
      { handle: 'dev', role: 'developer', duty: 'Implement', serverId: 'codex', cwd: '/repo' },
    ]);
    const [, dev] = store.members(team.id);

    const rpcEvents = new EventEmitter();
    let compactRunning = false;
    const interruptedTurns: string[] = [];
    const sentInputs: string[] = [];
    const historyItems: any[] = [];

    const fakeRpc = Object.assign(rpcEvents, {
      request: async (method: string, params?: any) => {
        if (method === 'thread/read') return { thread: { id: params.threadId, cwd: '/repo', status: { type: compactRunning ? 'active' : 'idle' } } };
        if (method === 'thread/items/list') return { data: historyItems, nextCursor: null };
        if (method === 'thread/turns/list') {
          return { data: compactRunning ? [{ id: 'tc-slow', status: 'inProgress' }] : [{ id: 't-prev', status: 'completed' }] };
        }
        if (method === 'thread/compact/start') {
          compactRunning = true;
          queueMicrotask(() => {
            rpcEvents.emit('event', { method: 'turn/started', params: { threadId: params.threadId, turn: { id: 'tc-slow', status: 'inProgress' } } });
            rpcEvents.emit('event', { method: 'item/started', params: { threadId: params.threadId, turnId: 'tc-slow', item: { id: 'cc-slow', type: 'contextCompaction' } } });
          });
          return {};
        }
        if (method === 'turn/interrupt') {
          interruptedTurns.push(params.turnId);
          return {};
        }
        if (method === 'turn/start') {
          if (compactRunning) throw new Error('Codex cannot start turn while compacting');
          const text = params.input?.[0]?.text ?? '';
          const isLead = text.includes('You are @lead,');
          if (!isLead) sentInputs.push(text);
          const reply = isLead
            ? { say: 'Reported.', actions: [{ type: 'report', text: 'Done.' }] }
            : { say: 'Codex work done.', actions: [{ type: 'done', summary: 'Codex done', evidence: ['ok'], unverified: [] }] };
          historyItems.unshift(
            { item: { id: `a-${sentInputs.length}-${isLead ? 'l' : 'd'}`, type: 'agentMessage', text: `\`\`\`gate-team\n${JSON.stringify(reply)}\n\`\`\`` } },
            { item: { id: `u-${sentInputs.length}-${isLead ? 'l' : 'd'}`, type: 'userMessage', content: [{ type: 'text', text }] } },
          );
          return { turn: { id: `tw-${sentInputs.length}` } };
        }
        return {};
      },
      send: async () => {},
      projectPaths: async (dirs: string[]) => dirs,
      listDirectory: async () => ({ entries: [], truncated: false }),
      listFolders: async () => ({ path: '/', folders: [], truncated: false }),
      readFile: async () => Buffer.alloc(0),
      shell: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }),
      close: () => {},
    }) as unknown as CodexRpc;

    const codex = new CodexService(async () => fakeRpc, 30);
    const agents = new AgentService([{
      tool: { id: 'codex', name: 'Codex', executable: 'codex', description: '' },
      createBackend: () => codex,
    }], 'codex');
    agents.sync([localServer('codex', 'codex')]);
    await agents.detail('codex', 'th-timeout');
    rpcEvents.emit('event', { method: 'thread/tokenUsage/updated', params: { threadId: 'th-timeout', tokenUsage: { last: { totalTokens: 170_000 }, total: { totalTokens: 500_000 } } } });
    store.saveSession(dev.id, { serverId: 'codex', cwd: '/repo', sessionId: 'th-timeout', told: { turns: 4, team: 'old', tasks: ['old'], message: 0 } });

    const gateways = { call: async () => undefined, monitor: async () => ({ servers: [] }) } as unknown as Gateways;
    const transport = createTeamTransport(agents, gateways);
    const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 5, settleTime: 0 });

    const task = store.createTask(team.id, 'Codex timeout task', 20);
    store.updateTask(task.id, { phase: 'working' });
    const item = store.addItem(task.id, { key: 'cx1', title: 'Codex work', detail: 'Do work', assigneeId: dev.id, after: [], review: false, files: false });
    store.updateItem(item.id, { status: 'working' });
    const delivery = store.addDelivery({ teamId: team.id, taskId: task.id, itemId: item.id, memberId: dev.id, purpose: 'work', event: 'Your assignment [cx1] Codex work' });

    await engine.tick();

    // Timed out while compaction turn is still inProgress -> interrupted, NOT sent, delivery stays queued.
    expect(interruptedTurns).toContain('tc-slow');
    expect(sentInputs).toHaveLength(0);
    expect(store.delivery(delivery.id)?.status).toBe('queued');
    expect(store.task(task.id)?.phase).toBe('working');

    // Once Codex finishes stopping compaction, the work turn proceeds cleanly.
    compactRunning = false;
    rpcEvents.emit('event', { method: 'turn/completed', params: { threadId: 'th-timeout', turn: { id: 'tc-slow', status: 'interrupted' } } });
    for (let i = 0; i < 8 && store.item(item.id)?.status !== 'done'; i++) {
      await engine.tick(Date.now() + 1000 * (i + 1));
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(sentInputs).toHaveLength(1);
    expect(sentInputs[0]).toContain('Your assignment [cx1]');
    expect(store.item(item.id)?.status).toBe('done');
    agents.close();
  });

  it('ignores stale Codex turn/completed events from prior turns and requires real compaction evidence', async () => {
    const rpcEvents = new EventEmitter();
    let scenario: 'stale-then-fail' | 'no-evidence' | 'stale-then-success' = 'stale-then-fail';
    const fakeRpc = Object.assign(rpcEvents, {
      request: async (method: string, params?: any) => {
        if (method === 'thread/turns/list') return { data: [{ id: 't-prev', status: 'completed' }] };
        if (method === 'thread/compact/start') {
          queueMicrotask(() => {
            if (scenario === 'stale-then-fail') {
              // Late completion of previous normal turn arrives BEFORE compaction turn/started.
              rpcEvents.emit('event', { method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 't-prev', status: 'completed' } } });
              // Even an unrelated older turn completed before turn/started must be ignored.
              rpcEvents.emit('event', { method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 't-older', status: 'completed' } } });
              // Real compaction turn starts and fails.
              rpcEvents.emit('event', { method: 'turn/started', params: { threadId: params.threadId, turn: { id: 'tc-real', status: 'inProgress' } } });
              rpcEvents.emit('event', { method: 'item/started', params: { threadId: params.threadId, turnId: 'tc-real', item: { id: 'c1', type: 'contextCompaction' } } });
              rpcEvents.emit('event', { method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'tc-real', status: 'failed', error: { message: 'real compact failed' } } } });
            } else if (scenario === 'no-evidence') {
              rpcEvents.emit('event', { method: 'turn/started', params: { threadId: params.threadId, turn: { id: 'tc-empty', status: 'inProgress' } } });
              rpcEvents.emit('event', { method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'tc-empty', status: 'completed' } } });
            } else {
              // Late previous turn completion, then real compaction turn with contextCompaction item succeeds.
              rpcEvents.emit('event', { method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 't-prev', status: 'completed' } } });
              rpcEvents.emit('event', { method: 'turn/started', params: { threadId: params.threadId, turn: { id: 'tc-ok', status: 'inProgress' } } });
              rpcEvents.emit('event', { method: 'item/completed', params: { threadId: params.threadId, turnId: 'tc-ok', item: { id: 'c2', type: 'contextCompaction', status: 'completed' } } });
              rpcEvents.emit('event', { method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'tc-ok', status: 'completed' } } });
            }
          });
          return {};
        }
        return {};
      },
      send: async () => {},
      listDirectory: async () => ({ entries: [], truncated: false }),
      listFolders: async () => ({ path: '/', folders: [], truncated: false }),
      readFile: async () => Buffer.alloc(0),
      shell: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }),
      close: () => {},
    }) as unknown as CodexRpc;

    const codex = new CodexService(async () => fakeRpc, 200);
    codex.sync([localServer('x2', 'codex')]);

    scenario = 'stale-then-fail';
    await expect(codex.compact('x2', 'th-stale')).rejects.toThrow('real compact failed');

    scenario = 'no-evidence';
    await expect(codex.compact('x2', 'th-stale')).rejects.toThrow('did not report a compaction summary');

    scenario = 'stale-then-success';
    await expect(codex.compact('x2', 'th-stale')).resolves.toBeUndefined();
    codex.close();
  });

  it('never interrupts a concurrent normal Codex turn when compaction is canceled before confirmation', async () => {
    const rpcEvents = new EventEmitter();
    const interruptedTurns: string[] = [];
    let resolveCompactStart: ((value: any) => void) | undefined;
    let rejectCompactStart: ((error: Error) => void) | undefined;
    let activeTurns: any[] = [{ id: 't-prev', status: 'completed' }];

    const fakeRpc = Object.assign(rpcEvents, {
      request: async (method: string, params?: any) => {
        if (method === 'thread/turns/list') return { data: activeTurns };
        if (method === 'thread/compact/start') {
          return await new Promise((resolve, reject) => {
            resolveCompactStart = resolve;
            rejectCompactStart = reject;
          });
        }
        if (method === 'turn/interrupt') {
          interruptedTurns.push(params.turnId);
          return {};
        }
        return {};
      },
      send: async () => {},
      projectPaths: async (dirs: string[]) => dirs,
      listDirectory: async () => ({ entries: [], truncated: false }),
      listFolders: async () => ({ path: '/', folders: [], truncated: false }),
      readFile: async () => Buffer.alloc(0),
      shell: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }),
      close: () => {},
    }) as unknown as CodexRpc;

    const codex = new CodexService(async () => fakeRpc, 80);
    const agents = new AgentService([{
      tool: { id: 'codex', name: 'Codex', executable: 'codex', description: '' },
      createBackend: () => codex,
    }], 'codex');
    agents.sync([localServer('x3', 'codex')]);

    // Case 1: compact/start is still unconfirmed while a normal user turn starts and compaction is canceled, then rejected.
    const ac1 = new AbortController();
    const p1 = agents.compact('x3', 'th-race', ac1.signal);
    for (let i = 0; i < 20 && !rejectCompactStart; i++) await new Promise((r) => setTimeout(r, 5));
    activeTurns = [{ id: 'u-normal', status: 'inProgress', items: [{ id: 'um-1', type: 'userMessage' }] }];
    rpcEvents.emit('event', { method: 'turn/started', params: { threadId: 'th-race', turn: { id: 'u-normal', status: 'inProgress' } } });
    ac1.abort();
    await new Promise((r) => setTimeout(r, 20));
    rejectCompactStart!(new Error('Thread is busy with another turn'));
    await expect(p1).rejects.toThrow();
    expect(interruptedTurns).toEqual([]);

    // Case 2: compact/start resolves with {}, but only a normal turn (without contextCompaction) is running when canceled.
    resolveCompactStart = undefined;
    rejectCompactStart = undefined;
    activeTurns = [{ id: 't-prev', status: 'completed' }];
    const ac2 = new AbortController();
    const p2 = agents.compact('x3', 'th-race', ac2.signal);
    for (let i = 0; i < 20 && !resolveCompactStart; i++) await new Promise((r) => setTimeout(r, 5));
    resolveCompactStart!({});
    await new Promise((r) => setTimeout(r, 5));
    activeTurns = [{ id: 'u-normal-2', status: 'inProgress', items: [{ id: 'um-2', type: 'userMessage' }] }];
    rpcEvents.emit('event', { method: 'turn/started', params: { threadId: 'th-race', turn: { id: 'u-normal-2', status: 'inProgress' } } });
    ac2.abort();
    await expect(p2).rejects.toThrow('interrupted');
    expect(interruptedTurns).toEqual([]);

    // Case 3: once a turn is confirmed as contextCompaction, aborting interrupts ONLY that compaction turn.
    resolveCompactStart = undefined;
    rejectCompactStart = undefined;
    activeTurns = [{ id: 't-prev', status: 'completed' }];
    const ac3 = new AbortController();
    const p3 = agents.compact('x3', 'th-race', ac3.signal);
    for (let i = 0; i < 20 && !resolveCompactStart; i++) await new Promise((r) => setTimeout(r, 5));
    resolveCompactStart!({});
    await new Promise((r) => setTimeout(r, 5));
    rpcEvents.emit('event', { method: 'turn/started', params: { threadId: 'th-race', turn: { id: 'tc-confirmed', status: 'inProgress' } } });
    rpcEvents.emit('event', { method: 'item/started', params: { threadId: 'th-race', turnId: 'tc-confirmed', item: { id: 'cc-1', type: 'contextCompaction' } } });
    ac3.abort();
    rpcEvents.emit('event', { method: 'turn/completed', params: { threadId: 'th-race', turn: { id: 'tc-confirmed', status: 'interrupted' } } });
    await expect(p3).rejects.toThrow();
    expect(interruptedTurns).toEqual(['tc-confirmed']);
    agents.close();
  });

  it('locks onto the explicit Codex compaction turn ID and ignores older contextCompaction completions before real-compact fails', async () => {
    const rpcEvents = new EventEmitter();
    let mode: 'after-ack' | 'before-ack' = 'after-ack';
    let resolveStart: ((value: any) => void) | undefined;

    const fakeRpc = Object.assign(rpcEvents, {
      request: async (method: string, params?: any) => {
        if (method === 'thread/turns/list') return { data: [{ id: 't-prev', status: 'completed' }] };
        if (method === 'thread/compact/start') {
          if (mode === 'after-ack') {
            queueMicrotask(() => {
              // Older compaction turn finishes AFTER real-compact was explicitly returned.
              rpcEvents.emit('event', { method: 'item/completed', params: { threadId: params.threadId, turnId: 'older-compact', item: { id: 'c-old', type: 'contextCompaction', status: 'completed' } } });
              rpcEvents.emit('event', { method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'older-compact', status: 'completed', items: [{ id: 'c-old', type: 'contextCompaction', status: 'completed' }] } } });
              // Then real-compact actually fails!
              rpcEvents.emit('event', { method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'real-compact', status: 'failed', error: { message: 'real-compact failed' } } } });
            });
            return { turn: { id: 'real-compact' } };
          }
          return await new Promise((resolve) => { resolveStart = resolve; });
        }
        return {};
      },
      send: async () => {},
      projectPaths: async (dirs: string[]) => dirs,
      listDirectory: async () => ({ entries: [], truncated: false }),
      listFolders: async () => ({ path: '/', folders: [], truncated: false }),
      readFile: async () => Buffer.alloc(0),
      shell: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }),
      close: () => {},
    }) as unknown as CodexRpc;

    const codex = new CodexService(async () => fakeRpc, 200);
    codex.sync([localServer('x4', 'codex')]);

    mode = 'after-ack';
    await expect(codex.compact('x4', 'th-lock')).rejects.toThrow('real-compact failed');

    // Even when older-compact completion arrives while thread/compact/start is still in flight:
    mode = 'before-ack';
    const p = codex.compact('x4', 'th-lock');
    for (let i = 0; i < 20 && !resolveStart; i++) await new Promise((r) => setTimeout(r, 5));
    rpcEvents.emit('event', { method: 'item/completed', params: { threadId: 'th-lock', turnId: 'older-compact', item: { id: 'c-old-2', type: 'contextCompaction', status: 'completed' } } });
    rpcEvents.emit('event', { method: 'turn/completed', params: { threadId: 'th-lock', turn: { id: 'older-compact', status: 'completed', items: [{ id: 'c-old-2', type: 'contextCompaction', status: 'completed' }] } } });
    resolveStart!({ turnId: 'real-compact-2' });
    await new Promise((r) => setTimeout(r, 5));
    // An unattributed contextCompaction without turnId also cannot satisfy a locked compaction turn.
    rpcEvents.emit('event', { method: 'item/completed', params: { threadId: 'th-lock', item: { id: 'c-anon', type: 'contextCompaction', status: 'completed' } } });
    rpcEvents.emit('event', { method: 'turn/completed', params: { threadId: 'th-lock', turn: { id: 'real-compact-2', status: 'completed' } } });
    await expect(p).rejects.toThrow('did not report a compaction summary');
    codex.close();
  });
});
