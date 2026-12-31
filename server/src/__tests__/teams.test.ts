import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentService } from '../agents/service.js';
import { itemFromCodex } from '../agents/codex/backend.js';
import { Transcript } from '../agents/sdk/transcript.js';
import { createDb, type Database } from '../db.js';
import type { RouteContext } from '../routes/helpers.js';
import { registerMonitorRoutes } from '../routes/monitor.js';
import { Gateways } from '../gateways.js';
import { HttpError } from '../http-error.js';
import { decodeImageInputs, INPUT_BODY_LIMIT } from '../images.js';
import { connectLocal } from '../local.js';
import { teamRoutes } from '../routes/teams.js';
import { openSqlite, type GateSqlite } from '../sqlite.js';
import { restoreWorkspace, TeamCleanup } from '../teams/cleanup.js';
import { TeamEngine, Unavailable } from '../teams/engine.js';
import { deliveryTag, parseReply } from '../teams/protocol.js';
import { proposeTeam } from '../teams/propose.js';
import { createTeamStore, type TeamStore } from '../teams/store.js';
import { isDirectTeamMessage } from '../team-visibility.js';
import { createTeamTransport, endpointOf, type TeamTransport } from '../teams/transport.js';
import { SessionGit } from '../session-git.js';
import { projectPathsCommand, quote, runShell, shellCommand } from '../ssh.js';
import { IntegrationGit } from '../teams/integration.js';
import { withWorktreeContainerLock } from '../worktree-container.js';
import type { GitWorktree, GitWorktrees, Item, MonitorServer, Session, Team, TeamMemberInput, TeamSummary, TeamTask } from '../types.js';

const server = (id: string, tool: string, extra: Partial<MonitorServer> = {}): MonitorServer =>
  ({ id, name: 'Linux', host: 'h', port: 22, username: 'u', state: 'connected', sessions: [], hasFilters: false, hasMore: false, tool, toolName: tool, ...extra });

const png = (label = 'a') => `data:image/png;base64,${Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(`png-${label}`)]).toString('base64')}`;
const jpeg = (label = 'b') => `data:image/jpeg;base64,${Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`jpeg-${label}`)]).toString('base64')}`;
const decoded = (...urls: string[]) => decodeImageInputs(urls);

interface Turn { handle: string; prompt: string; sessionId: string; cwd: string; fresh: boolean; images?: string[] }
type Reply = object | string | undefined;

class FakeTransport implements TeamTransport {
  list: MonitorServer[] = [server('claude', 'claude'), server('codex', 'codex')];
  turns: Turn[] = [];
  sessions = new Map<string, { cwd: string; serverId: string; items: Item[]; busy: boolean; handle: string; supportsImages?: boolean }>();
  worktreeCalls: string[] = [];
  private readonly trees = new Map<string, GitWorktree[]>();
  git = true;
  head = 'a'.repeat(40);
  dirty = false;
  checkout = () => 'same';
  failStart = '';
  failSend = '';
  hold = false;
  constructor(private script: (turn: Turn) => Reply) {}
  async servers() { return this.list; }
  private turn(sessionId: string, prompt: string, fresh: boolean, images?: string[]) {
    const session = this.sessions.get(sessionId)!;
    session.handle = /You are @(\S+),/.exec(prompt)?.[1] ?? session.handle;
    const turn: Turn = { handle: session.handle, prompt, sessionId, cwd: session.cwd, fresh, ...(images?.length ? { images } : {}) };
    this.turns.push(turn);
    const reply = this.script(turn);
    session.items.push({ id: `u${session.items.length}`, kind: 'user', text: prompt });
    session.busy = this.hold || reply === undefined;
    if (reply !== undefined) {
      session.items.push({ id: `a${session.items.length}`, kind: 'assistant',
        text: typeof reply === 'string' ? reply : `Working notes.\n\n\`\`\`gate-team\n${JSON.stringify(reply)}\n\`\`\`` });
    }
  }
  async start(serverId: string, cwd: string, prompt: string, options: { model?: string; effort?: string; images?: string[] } = {}) {
    if (this.failStart) throw new Error(this.failStart);
    const sessionId = `s${this.sessions.size + 1}`;
    const entry = this.list.find((s) => s.id === serverId);
    this.sessions.set(sessionId, { cwd, serverId, items: [], busy: false, handle: '', supportsImages: entry?.supportsImages });
    this.turn(sessionId, prompt, true, options.images);
    return { sessionId };
  }
  async send(_serverId: string, sessionId: string, prompt: string, options: { model?: string; effort?: string; images?: string[] } = {}): Promise<{ turnId?: string } | void> {
    if (this.failSend) throw new Error(this.failSend);
    this.turn(sessionId, prompt, false, options.images);
  }
  async read(_serverId: string, sessionId: string) {
    const session = this.sessions.get(sessionId)!;
    return { busy: session.busy, asking: false, turnId: session.busy ? 't' : null, items: session.items, cwd: session.cwd, supportsImages: session.supportsImages };
  }
  private accountTrees(serverId: string) {
    const host = this.list.find(({ id }) => id === serverId)?.host ?? serverId;
    if (!this.trees.has(host)) this.trees.set(host, []);
    return this.trees.get(host)!;
  }
  async shell(serverId: string, _sessionId: string, command: string) {
    if (command.includes('--no-pager')) return { stdout: 'THE PATCH', stderr: '', exitCode: 0, timedOut: false, truncated: false };
    if (command.includes('cksum')) return { stdout: this.checkout(), stderr: '', exitCode: 0, timedOut: false, truncated: false };
    const wrapper = "exec /bin/sh -c '";
    if (command.startsWith(wrapper)) command = command.slice(wrapper.length, -1).replaceAll("'\\''", "'");
    const path = /git -C '([^']+)'/.exec(command)?.[1];
    const worktree = this.accountTrees(serverId).find((entry) => entry.path === path);
    if (worktree && command.includes('git_here')) {
      const response = (stdout = '', exitCode = 0) => ({ stdout, stderr: '', exitCode, timedOut: false, truncated: false });
      const commit = /git_here commit-tree .* -p '([a-f0-9]+)' -p '([a-f0-9]+)'/.exec(command);
      if (commit) return response(commit[2]);
      if (command.includes('git_here merge-tree')) return response('f'.repeat(40));
      if (command.includes('git_here merge-base --is-ancestor')) return response('', 1);
      const publish = /git_here merge --ff-only .* '([a-f0-9]+)'/.exec(command);
      if (publish) { worktree.head = publish[1]; return response(); }
      const checkout = /git_here checkout --no-overwrite-ignore -b '([^']+)' '([a-f0-9]+)'/.exec(command);
      if (checkout) { worktree.branch = checkout[1]; worktree.head = checkout[2]; return response(); }
      if (command.includes('base=$(git_here merge-base')) return response(`${this.head}\n${worktree.head}\n${this.dirty ? ' M file' : ''}`);
      return response(worktree.head ?? '');
    }
    return { stdout: `${this.head}\n${this.dirty ? ' M file\n' : ''}`, stderr: '', exitCode: 0, timedOut: false, truncated: false };
  }
  async worktrees(serverId: string, cwd: string): Promise<GitWorktrees | null> {
    if (!this.git) return null;
    const trees = this.accountTrees(serverId);
    const root = trees.find(({ path }) => cwd === path || cwd.startsWith(path + '/'))?.path ?? '/repo';
    return { root, truncated: false, worktrees: [{ path: '/repo', branch: 'main', head: this.head, bare: false, locked: false, prunable: false },
      ...trees.map((tree) => ({ ...tree }))] };
  }
  async addWorktree(serverId: string, _cwd: string, branch: string, directory: string, base?: { head: string; branch: string | null }) {
    this.worktreeCalls.push(`${branch} ${directory}`);
    this.accountTrees(serverId).push({ path: directory, branch, head: base?.head ?? this.head, bare: false, locked: false, prunable: false });
  }
  interrupted: string[] = [];
  async interrupt(_serverId: string, sessionId: string) {
    this.interrupted.push(sessionId);
    const session = this.sessions.get(sessionId);
    if (session) session.busy = false;
  }
  renamed: string[] = [];
  async rename(_serverId: string, sessionId: string) { this.renamed.push(sessionId); }
}

const members: TeamMemberInput[] = [
  { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'claude', cwd: '/repo' },
  { handle: 'dev', role: 'developer', duty: 'Build', serverId: 'claude', cwd: '/repo/server' },
  { handle: 'reviewer', role: 'reviewer', duty: 'Review', serverId: 'codex', cwd: '/repo' },
  { handle: 'tester', role: 'tester', duty: 'Test', serverId: 'claude', cwd: '/repo' },
];
const plan = (...assign: object[]) => ({ say: 'Starting.', actions: [{ type: 'plan', title: 'Export', understanding: 'Add export' }, ...assign.map((entry) => ({ type: 'assign', ...entry }))] });
const isAccept = (turn: Turn) => turn.prompt.includes('You did not build this');
const isReport = (turn: Turn) => turn.prompt.includes('The acceptance check passed');

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const gitShells = { sh: [], bash: ['--noprofile', '--norc'], zsh: ['-f'] };
const shellMissing = (shell: string, flags: string[]) => {
  const { error } = spawnSync(shell, [...flags, '-c', ':'], { env: { ...process.env, BASH_ENV: '' } });
  return !!error && 'code' in error && error.code === 'ENOENT';
};

describe('team engine', () => {
  let db: GateSqlite, store: TeamStore, team: Team;
  beforeEach(() => {
    db = openSqlite(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    store = createTeamStore(db);
    team = store.createTeam('Gate', 'Build Gate', members);
  });
  afterEach(() => { db.close(); });
  const engine = (transport: TeamTransport) => new TeamEngine(store, transport, () => {}, { pollInterval: 0, settleTime: 0 });
  const settle = async (subject: TeamEngine, limit = 60) => {
    for (let i = 0; i < limit; i++) {
      await subject.tick(Date.now() + 60_000 * i);
      if (!store.deliveries('queued', 'sending', 'running', 'recheck').length && !store.merges().some(({ merge }) => !merge?.paused)) return;
    }
    throw new Error('The team did not settle.');
  };
  const kinds = () => store.messages(team.id, 500).map(({ kind }) => kind);
  const task = () => store.tasks(team.id)[0];

  // Match all three missing columns in 0b632ce. No handoff pointers survive this upgrade.
  const upgradeLegacy = () => {
    db.exec(`ALTER TABLE team_items DROP COLUMN autoReview;
      ALTER TABLE team_deliveries DROP COLUMN checkMessage;
      ALTER TABLE team_deliveries DROP COLUMN checkEndpoint`);
    store = createTeamStore(db);
  };

  describe('checker selection', () => {

    const setup = (files = false) => {
      const transport: FakeTransport = new FakeTransport(turn => {
        if (isAccept(turn)) return undefined;
        if (turn.prompt.includes('Review [a]')) return { actions: [{ type: 'approve' }] };
        if (turn.handle === 'lead') return plan({ key: 'a', title: 'A', to: 'dev', files, review: true });
        if (turn.handle === 'dev') {
          if (files) transport.head = 'b'.repeat(40);
          return { actions: [{ type: 'done', summary: 'Ready' }] };
        }
        return undefined;
      });
      const subject = engine(transport);
      const busy = (id: string) => subject.say(team, 'Keep busy', { memberIds: [id] });
      const build = async () => {
        const { taskId } = subject.say(team, 'Build');
        for (let i = 0; i < 10; i++) await subject.tick();
        return taskId;
      };
      return { transport, subject, busy, build };
    };

    it('prefers an idle outsider over a busy tester for the final check', async () => {
      const tester = store.members(team.id)[3];
      const spare = store.addMember(team.id, { ...members[1], handle: 'spare' });
      const { transport, busy, build } = setup();
      busy(tester.id);
      const id = await build();
      expect(store.taskMessages(id).find(m => m.payload.acceptance)?.to).toBe(spare.id);
      expect(transport.turns.filter(isAccept).map(t => t.handle)).toEqual(['spare']);
    });

    it('queues behind the shortest backlog when all outsiders are busy', async () => {
      const tester = store.members(team.id)[3];
      const spare = store.addMember(team.id, { ...members[1], handle: 'spare' });
      const { busy, build } = setup();
      busy(tester.id);
      busy(tester.id);
      busy(spare.id);
      const id = await build();
      expect(store.deliveries('queued').find(d => d.taskId === id)).toMatchObject({ memberId: spare.id, purpose: 'accept' });
    });

    it('waits for the only uninvolved member even when the reviewer is idle', async () => {
      const tester = store.members(team.id)[3];
      const { busy, build } = setup();
      busy(tester.id);
      const id = await build();
      expect(store.deliveries('queued').find(d => d.taskId === id)).toMatchObject({ memberId: tester.id, purpose: 'accept' });
    });

    it('skips paused, removed, offline and externally busy testers', async () => {
      const tester = store.members(team.id)[3];
      const { transport, build } = setup();
      store.updateMember(tester.id, { paused: true });
      const gone = store.addMember(team.id, { ...members[3], handle: 'gone' });
      store.updateMember(gone.id, { removed: true });
      store.addMember(team.id, { ...members[3], handle: 'offline', serverId: 'offline' });
      transport.list.push(server('offline', 'pi', { state: 'error' }));
      const external = store.addMember(team.id, { ...members[3], handle: 'external' });
      store.saveSession(external.id, { serverId: external.serverId, cwd: external.cwd, sessionId: 'external', told: {} });
      transport.list[0].sessions.push({ id: 'external', name: 'Busy', cwd: '/repo', preview: '', updatedAt: 0, state: 'running', canInput: false });
      const spare = store.addMember(team.id, { ...members[1], handle: 'spare' });
      const id = await build();
      expect(store.taskMessages(id).find(m => m.payload.acceptance)?.to).toBe(spare.id);
    });

    it('moves a queued check once, retargets its original handoff and survives restart', async () => {
      const tester = store.members(team.id)[3];
      const spare = store.addMember(team.id, { ...members[1], handle: 'spare' });
      const { transport, busy, build } = setup();
      busy(tester.id);
      busy(spare.id);
      const id = await build();
      const [queued] = store.deliveries('queued');
      expect(queued.memberId).toBe(tester.id);
      const release = (memberId: string) => {
        const job = store.deliveries('running').find(d => d.memberId === memberId)!;
        store.updateDelivery(job.id, { status: 'done' });
        transport.sessions.get(job.sessionId!)!.busy = false;
      };
      release(spare.id);
      // Leave the transferred delivery queued for a second restart.
      store.updateTask(id, { turnLimit: store.task(id)!.turns });
      await engine(transport).tick();
      expect(store.delivery(queued.id)).toMatchObject({ memberId: spare.id, status: 'queued' });
      release(tester.id);
      busy(spare.id);
      const restarted = engine(transport);
      await restarted.tick();
      expect(store.delivery(queued.id)?.memberId).toBe(spare.id);
      release(spare.id);
      store.updateTask(id, { turnLimit: 40 });
      await restarted.tick();
      expect(store.taskMessages(id).filter(m => m.payload.acceptance)).toMatchObject([{ id: queued.replyTo, to: spare.id }]);
      expect(store.taskMessages(id).filter(m => m.text.includes('take over'))).toHaveLength(1);
      expect(transport.turns.filter(isAccept).map(t => t.handle)).toEqual(['spare']);
    });

    it('does not move a queued check while its start is awaiting the session read', async () => {
      const tester = store.members(team.id)[3];
      const { transport, busy, build, subject } = setup();
      busy(tester.id);
      await build();
      const [chat] = store.deliveries('running');
      store.updateDelivery(chat.id, { status: 'done' });
      const session = transport.sessions.get(chat.sessionId!)!;
      session.busy = false;
      let entered!: () => void, release!: () => void;
      const reading = new Promise<void>(resolve => { entered = resolve; });
      const wait = new Promise<void>(resolve => { release = resolve; });
      const read = transport.read.bind(transport);
      transport.read = async (...args) => { entered(); await wait; return read(...args); };
      const first = subject.tick();
      await reading;
      store.addMember(team.id, { ...members[1], handle: 'spare' });
      busy(tester.id);
      await subject.tick();
      release();
      await first;
      expect(transport.turns.filter(isAccept).map(t => t.handle)).toEqual(['tester']);
      expect(store.deliveries('running')).toMatchObject([{ memberId: tester.id, purpose: 'accept' }]);
    });

    it('keeps an uncertain final send with its original checker even when an outsider becomes free', async () => {
      const tester = store.members(team.id)[3];
      const { transport, build } = setup();
      const start = transport.start.bind(transport);
      transport.start = async (...args) => {
        if (args[2].includes('You did not build this')) throw new Error('Lost acknowledgement');
        return start(...args);
      };
      const id = await build();
      const [question] = store.openQuestions(team.id);
      expect(question.payload.checkOutcome).toBe('uncertain');
      store.addMember(team.id, { ...members[1], handle: 'spare' });
      await engine(transport).tick();
      expect(store.openQuestions(team.id)).toEqual([question]);
      expect(store.deliveries('failed')).toMatchObject([{ memberId: tester.id, purpose: 'accept' }]);
      expect(store.taskMessages(id).filter(m => m.payload.acceptance)).toMatchObject([{ to: tester.id }]);
      expect(store.task(id)?.phase).toBe('accepting');
      expect(transport.turns.filter(isAccept)).toHaveLength(0);
    });

    it('moves a pre-upgrade queued handoff without creating a second check', async () => {
      const tester = store.members(team.id)[3];
      const { transport, busy, build } = setup();
      busy(tester.id);
      const id = await build();
      const [job] = store.deliveries('queued');
      upgradeLegacy();
      const spare = store.addMember(team.id, { ...members[1], handle: 'spare' });
      await engine(transport).tick();
      expect(store.taskMessages(id).filter(m => m.payload.acceptance)).toMatchObject([{ id: job.replyTo, to: spare.id }]);
      expect(store.delivery(job.id)).toMatchObject({ memberId: spare.id, status: 'running' });
    });

    it.each(['move', 'no spare', 'unrecognizable scope'])('keeps a legacy final check on the original machine: %s', async mode => {
      const tester = store.members(team.id)[3];
      const { transport, busy, build } = setup(true);
      busy(tester.id);
      const id = await build();
      const [job] = store.deliveries('queued');
      expect(job).toMatchObject({ purpose: 'accept', memberId: tester.id });
      const [workspace] = store.task(id)!.workspaces;
      if (mode === 'unrecognizable scope') store.updateDelivery(job.id, { event: 'Old unknown check' });
      upgradeLegacy();
      transport.list.push(server('mac', 'claude', { host: 'mac' }));
      store.updateMember(tester.id, { serverId: 'mac' });
      store.addMember(team.id, { ...members[1], handle: 'macSpare', serverId: 'mac' });
      if (mode !== 'no spare') store.addMember(team.id, { ...members[1], handle: 'linuxSpare' });
      // Let the old checker become available on the wrong machine.
      const [active] = store.deliveries('running');
      store.updateDelivery(active.id, { status: 'done' });
      const restarted = engine(transport);
      await restarted.tick();
      expect(transport.turns.filter(isAccept).map(t => t.handle)).toEqual(mode === 'move' ? ['linuxSpare'] : []);
      expect(store.delivery(job.id)?.checkEndpoint).toBe(mode === 'unrecognizable scope' ? undefined : workspace.endpoint);
      expect(store.task(id)?.phase).not.toBe('done');
    });

    it.each([false, true])('updates the original done recipient and reviewer when an automatic review moves (upgrade: %s)', async upgrade => {
      const [lead, , reviewer, tester] = store.members(team.id);
      const { transport, busy, subject } = setup();
      busy(reviewer.id);
      busy(tester.id);
      const { taskId } = subject.say(team, 'Build');
      for (let i = 0; i < 5 && !store.items(taskId).length; i++) await subject.tick();
      store.updateMember(lead.id, { paused: true });
      for (let i = 0; i < 5; i++) await subject.tick();
      const [job] = store.deliveries('queued');
      expect(job).toMatchObject({ memberId: reviewer.id, purpose: 'review' });
      if (upgrade) upgradeLegacy();
      const spare = store.addMember(team.id, { ...members[1], handle: 'spare' });
      await engine(transport).tick();
      expect(store.items(taskId)[0].reviewerId).toBe(spare.id);
      expect(store.autoReview(job.itemId!)).toBe(true);
      expect(store.delivery(job.id)).toMatchObject({ memberId: spare.id, status: 'running' });
      expect(store.taskMessages(taskId).filter(m => m.kind === 'done')).toMatchObject([{ to: spare.id }]);
    });

    it.each(['paused', 'offline', 'busy', 'named', 'hired', 'intermediate'])('reconsiders an automatic reviewer after rejection: %s', async mode => {
      const [, , reviewer, tester] = store.members(team.id);
      const reviews: string[] = [];
      const transport = new FakeTransport(turn => {
        if (isAccept(turn)) return undefined;
        if (turn.prompt.includes('Review [a]')) {
          reviews.push(turn.handle);
          return reviews.length === 1 ? { actions: [{ type: 'reject', reasons: ['Fix tests'] }] } : undefined;
        }
        if (turn.handle === 'lead') return plan({ key: 'a', title: 'A', to: 'dev', files: false, review: true });
        if (turn.handle === 'dev') return { actions: [{ type: 'done', summary: 'Ready' }] };
        return undefined;
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Build');
      const item = () => store.items(taskId)[0];
      for (let i = 0; i < 6 && !item(); i++) await subject.tick();
      if (mode === 'named') store.updateItem(item().id, { reviewerId: reviewer.id });
      for (let i = 0; i < 10 && !item().rounds; i++) await subject.tick();
      expect(reviews).toEqual(['reviewer']);
      const pinned = mode === 'named' || mode === 'hired';
      if (mode === 'named' || mode === 'intermediate') {
        db.exec('ALTER TABLE team_items DROP COLUMN autoReview');
        store = createTeamStore(db);
      } else {
        // Hiring a reviewer after completion left the original done message unaddressed.
        if (mode === 'hired') db.exec("UPDATE team_messages SET recipient = NULL WHERE kind = 'done'");
        upgradeLegacy();
      }
      expect(store.autoReview(item().id)).toBe(!pinned);
      expect(item()).not.toHaveProperty('autoReview');
      if (mode === 'offline') transport.list[1].state = 'error';
      else if (mode === 'busy') subject.say(team, 'Stay busy', { memberIds: [reviewer.id] });
      else store.updateMember(reviewer.id, { paused: true });
      const restarted = engine(transport);
      for (let i = 0; i < 12; i++) await restarted.tick();
      if (pinned) {
        expect(reviews).toEqual(['reviewer']);
        expect(store.deliveries('queued')).toMatchObject([{ memberId: reviewer.id, purpose: 'review' }]);
      } else {
        expect(reviews).toEqual(['reviewer', 'tester']);
        expect(item().reviewerId).toBe(tester.id);
        expect(store.deliveries('running').find(d => d.itemId === item().id)?.checkMessage).toBeDefined();
      }
    });

    it('reports the reason when the user waives a final check with no local checker', async () => {
      const dev = store.members(team.id)[1];
      store.updateMember(dev.id, { serverId: 'solo' });
      let planned = false;
      const transport: FakeTransport = new FakeTransport(turn => {
        if (turn.handle === 'lead') {
          if (planned) return { actions: [{ type: 'report', text: 'Ready' }] };
          planned = true;
          return plan({ key: 'a', title: 'A', to: 'dev', review: false });
        }
        transport.head = 'b'.repeat(40);
        return { actions: [{ type: 'done', summary: 'Built' }] };
      });
      transport.list.push(server('solo', 'claude', { host: 'solo' }));
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Build');
      await settle(subject);
      const [question] = store.openQuestions(team.id);
      expect(question.text).toContain('Nobody else is available to check');
      expect(question.text).toContain(store.task(taskId)!.workspaces[0].directory);
      expect(transport.turns.some(isAccept)).toBe(false);
      subject.answer(question.id, 'Accept the result');
      await settle(engine(transport));
      expect(store.task(taskId)?.phase).toBe('done');
      expect(store.taskMessages(taskId).at(-1)).toMatchObject({ kind: 'report', payload: {
        evidence: [], unverified: expect.arrayContaining([expect.stringContaining(question.text)]),
      } });
    });

    it('picks an idle reviewer for an automatic review and keeps a named reviewer', async () => {
      const reviewer = store.members(team.id)[2];
      const spare = store.addMember(team.id, { ...members[2], handle: 'other' });
      const { busy, build, subject, transport } = setup();
      busy(reviewer.id);
      const id = await build();
      expect(store.items(id)[0].reviewerId).toBe(spare.id);
      const { taskId } = subject.say(team, 'Pinned');
      for (let i = 0; i < 6 && !store.items(taskId).length; i++) await subject.tick();
      const item = store.items(taskId)[0];
      store.updateItem(item.id, { reviewerId: reviewer.id });
      for (let i = 0; i < 5; i++) await subject.tick();
      expect(store.deliveries('queued').find(d => d.itemId === item.id)).toMatchObject({ memberId: reviewer.id, purpose: 'review' });
      expect(transport.turns.filter(t => t.prompt.includes('Review [a]'))).toHaveLength(1);
    });
  });

  it('rolls back tasks, question answers, messages and image data if queuing a delivery fails', () => {
    const publish = vi.fn();
    const subject = new TeamEngine(store, new FakeTransport(() => undefined), publish);
    const old = store.createTask(team.id, 'Existing task', 40);
    const lead = store.members(team.id)[0];
    const question = store.addMessage({ teamId: team.id, taskId: old.id, from: lead.id, to: 'user',
      kind: 'question', text: 'Which layout?', payload: { open: true } });
    db.exec(`CREATE TRIGGER reject_delivery BEFORE INSERT ON team_deliveries
      BEGIN SELECT RAISE(ABORT, 'could not queue delivery'); END;`);
    const images = decoded(png('atomic'));
    expect(() => subject.say(team, 'New task', { images })).toThrow('could not queue delivery');
    expect(() => subject.say(team, 'See screenshot', { taskId: old.id, images })).toThrow('could not queue delivery');
    expect(store.tasks(team.id)).toEqual([old]);
    expect(store.taskMessages(old.id)).toEqual([question]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM team_images').get()).toMatchObject({ n: 0 });
    expect(store.deliveries('queued')).toEqual([]);
    expect(publish).not.toHaveBeenCalled();

    db.exec('DROP TRIGGER reject_delivery');
    const { message } = subject.say(team, 'See screenshot', { taskId: old.id, images });
    expect(store.message(question.id)?.payload).toMatchObject({ open: false });
    expect(store.image(team.id, message.payload.images![0].id)?.data).toEqual(images[0].data);
    expect(store.deliveries('queued')).toHaveLength(1);
    expect(publish).toHaveBeenCalledOnce();
  });

  for (const [shell, flags] of Object.entries(gitShells)) describe.skipIf(shellMissing(shell, flags))(`Git integration (${shell})`, () => {
    const run = (cwd: string, command: string) => {
      const result = spawnSync(testShell, ['-c', shellCommand(cwd, command)], { encoding: 'utf8', env: { ...process.env, SHELL: testShell } });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status, timedOut: false, truncated: false,
        ...(result.error && { error: result.error.message }) };
    };

    class GitTransport extends FakeTransport {
      override async shell(_serverId: string, sessionId: string, command: string) {
        const cwd = this.sessions.get(sessionId)!.cwd;
        const result = run(cwd, command);
        return { ...result, exitCode: result.exitCode ?? 128 };
      }
      override async worktrees(_serverId: string, cwd: string) { return new SessionGit(async (command) => run(cwd, command)).worktrees(); }
      override async addWorktree(_serverId: string, cwd: string, branch: string, directory: string, base?: { branch: string | null; head: string }) {
        await new SessionGit(async (command) => run(cwd, command)).addWorktree(branch, directory, base);
      }
      finish(handle: string, reply: object) {
        const turn = this.turns.findLast((entry) => entry.handle === handle)!;
        const session = this.sessions.get(turn.sessionId)!;
        session.items.push({ id: `a${session.items.length}`, kind: 'assistant', text: '```gate-team\n' + JSON.stringify(reply) + '\n```' });
        session.busy = false;
      }
    }

    let scratch: string, repo: string, testShell: string;
    const file = (directory: string, name: string, content: string) => {
      writeFileSync(join(directory, name), content);
      git(directory, 'add', '--', name);
      return git(directory, 'commit', '-m', 'Update ' + name);
    };
    const assignment = (key: string, to: string, after: string[] = [], review = false) => ({ key, to, after, title: key, review });
    const done = { actions: [{ type: 'done', summary: 'Built.' }] };
    const approve = { actions: [{ type: 'approve' }] };
    const report = { actions: [{ type: 'report', text: 'Ready.' }] };
    const oldMergeTreeError = { stdout: '', stderr: 'fatal: unknown rev --write-tree\n', exitCode: 128, timedOut: false, truncated: false };
    const until = async (subject: TeamEngine, condition: () => unknown) => {
      for (let i = 0; i < 35 && !condition(); i++) await subject.tick(Date.now() + i * 60_000);
      expect(condition()).toBeTruthy();
    };
    const work = (key: string) => store.itemWork(store.items(task().id).find((entry) => entry.key === key)!.id)!;
    const summary = () => task().workspaces[0];
    beforeEach(() => {
      scratch = mkdtempSync(join(tmpdir(), 'gate-team-git-'));
      // Keep both the outer -c and Gate's "$SHELL" -lc on the real shell, without loading runner profiles.
      testShell = join(scratch, 'login-shell');
      writeFileSync(testShell, `#!/bin/sh
unset BASH_ENV ENV
export HOME=${quote(scratch)}
exec ${[shell, ...flags].join(' ')} "$@"
`, { mode: 0o755 });
      repo = join(scratch, 'repo');
      mkdirSync(repo);
      git(repo, 'init', '-b', 'main');
      git(repo, 'config', 'user.email', 'gate@example.invalid');
      git(repo, 'config', 'user.name', 'Gate Test');
      file(repo, 'common', 'base\n');
      for (const member of store.members(team.id)) store.updateMember(member.id, { cwd: repo });
    });
    // Give the worker a chance to process Vitest's task updates between synchronous Git scenarios.
    afterEach(() => rm(scratch, { recursive: true, force: true }));

    it.each([
      ['no change', false],
      ['fast-forward', false],
      ['two fast-forwards', false],
      ['fast-forward in a linked worktree', false],
      ['fast-forward with existing local edits', false],
      ['fast-forward and new edits', true],
      ['local edits', true],
      ['commit', true],
      ['reset', true],
      ['switch at the same commit', true],
      ['fast-forward of another branch with a message', true],
      ['merge commit of another branch', true],
      ['commit, reset and fast-forward', true],
      ['missing reflog', true],
      ['failed reflog read', true],
    ] as const)('checks the original checkout during work: %s', async (change, warn) => {
      git(repo, 'checkout', '-b', 'other');
      file(repo, 'first', 'one');
      git(repo, 'branch', 'first');
      file(repo, 'second', 'two');
      git(repo, 'checkout', 'main');
      if (change === 'fast-forward in a linked worktree') {
        const linked = join(scratch, "owner's checkout");
        git(repo, 'worktree', 'add', '-b', 'linked', linked);
        repo = linked;
        for (const member of store.members(team.id)) store.updateMember(member.id, { cwd: repo });
      }
      const edit = () => writeFileSync(join(repo, 'common'), 'local edits');
      if (change === 'fast-forward with existing local edits') edit();
      const transport = new GitTransport(turn => isAccept(turn) ? approve : turn.handle === 'lead'
        ? isReport(turn) ? report : plan(assignment('a', 'dev')) : undefined);
      const subject = engine(transport);
      subject.say(team, 'Edit');
      await until(subject, () => transport.turns.some(turn => turn.handle === 'dev'));
      file(work('a').directory, 'work', 'done');
      switch (change) {
        case 'no change': break;
        case 'local edits': edit(); break;
        case 'commit': file(repo, 'extra', 'unexpected'); break;
        case 'reset': git(repo, 'reset', '--hard', 'other'); break;
        case 'switch at the same commit': git(repo, 'checkout', '-b', 'different'); break;
        case 'fast-forward of another branch with a message': git(repo, 'merge', '-m', 'Merge other', 'other'); break;
        case 'merge commit of another branch': git(repo, 'merge', '--no-ff', '-m', 'Merge other', 'other'); break;
        default:
          if (change === 'commit, reset and fast-forward') {
            file(repo, 'extra', 'unexpected');
            git(repo, 'reset', '--hard', 'HEAD^');
          }
          if (change === 'two fast-forwards') git(repo, 'merge', '--ff-only', 'first');
          git(repo, 'merge', '--ff-only', 'other');
          if (change === 'fast-forward and new edits') edit();
          if (change === 'missing reflog') git(repo, 'reflog', 'expire', '--expire=all', 'HEAD');
          if (change === 'failed reflog read') {
            const run = transport.shell.bind(transport);
            transport.shell = async (...args) => {
              if (args[2].includes('tail -c +')) throw new Error('Could not read reflog');
              return run(...args);
            };
          }
      }
      transport.finish('dev', done);
      await settle(subject);
      expect(task().phase).toBe('done');
      expect(store.taskMessages(task().id).filter(m => m.text.startsWith('Your own checkout '))).toHaveLength(warn ? 1 : 0);
    });

    // Gate runs its script through /bin/sh. The login shell only matters for the quoting.
    it.each(([
      ['a finished task', false],
      ['a task being reported', false],
      ['several finished tasks and a fast-forward', false],
      ['a resolved conflict', false],
      ['a custom message', false],
      ['a finished task into a linked worktree', false],
      ['a fast-forward with a message', false],
      ['a fast-forward with a message before the final check', true],
      ['a finished task beside unchanged drafts', false],
      ['a finished task and a changed draft', true],
      ['a plain fast-forward and a changed staged draft', true],
      ['a finished task and a changed new file', true],
      ['a plain fast-forward and a changed draft', true],
      ['a task branch moved to an unrelated commit', true],
      ['an earlier commit of the task branch', false],
      ['a commit between two merges', true],
      ['an amended merge', true],
      ['a merge and a reset', true],
      ['a merge and a rebase', true],
      ['a merge and new edits', true],
      ['a squashed task', true],
      ['a task before its final check', true],
      ['a stopped task', true],
      ['a stopped task that an older version marked done', true],
      ['another branch under the name of a finished task', true],
      ['a branch named like a task', true],
      ['a finished task and another branch', true],
      ['a finished task and another branch in one merge', true],
      ['a branch that a finished task started from', true],
      ['a task of another team', true],
      ['a task of another repository', true],
      ['a task on another machine', true],
      ['a deleted task branch', true],
      ['a failed check of the merge', true],
    ] as const).filter(([change]) => shell === 'sh' || change === 'a finished task into a linked worktree'))('checks merges into the original checkout during work: %s', async (change, warn) => {
      const main = repo;
      const dev = store.members(team.id)[1];
      const endpoint = JSON.stringify(['', 'h', 22, 'u']);
      const finished = (name: string, phase: TeamTask['phase'] = 'done', { teamId = team.id, root = main, on = endpoint, serverId = dev.serverId, from = 'main', path = name } = {}) => {
        const { id, number } = store.createTask(teamId, name, 40);
        const branch = `team/${number}-${id.slice(0, 4)}`;
        git(repo, 'checkout', '-b', branch, from);
        const base = git(repo, 'rev-parse', 'HEAD');
        file(repo, path, name);
        file(repo, `${name}-more`, name);
        git(repo, 'checkout', 'main');
        store.updateTask(id, { phase, finishedAt: Date.now(), workspaces: [{ serverId, endpoint: on, root, directory: `${main}-${name}`, branch, base }] });
        if (phase === 'done') store.addMessage({ teamId, taskId: id, from: 'gate', kind: 'report', text: 'Ready.' });
        return { id, branch };
      };
      git(repo, 'checkout', '-b', 'before');
      file(repo, 'before', 'before');
      git(repo, 'checkout', 'main');
      file(repo, 'later', 'later');
      git(repo, 'branch', 'start');
      git(repo, 'checkout', '-b', 'other');
      file(repo, 'other', 'other');
      git(repo, 'checkout', 'main');
      const one = finished('one', change === 'a task being reported' ? 'reporting' : change.endsWith('before its final check') || change.endsWith('before the final check') ? 'accepting'
        : change === 'a stopped task' ? 'cancelled' : 'done', {
        ...(change === 'a task of another team' && { teamId: store.createTeam('Others', '',
          [{ handle: 'solo', role: 'lead', duty: '', serverId: dev.serverId, cwd: main }]).id }),
        ...(change === 'a task of another repository' && { root: scratch }),
        ...(change === 'a task on another machine' && { serverId: 'elsewhere', on: JSON.stringify(['', 'elsewhere', 22, 'u']) }),
        ...(change === 'a branch that a finished task started from' && { from: 'other' }),
        ...(change === 'a resolved conflict' && { path: 'common' }),
      });
      const two = finished('two');
      if (change === 'a stopped task that an older version marked done') {
        store.addMessage({ teamId: team.id, taskId: one.id, from: 'gate', kind: 'system', text: 'The task was stopped.', payload: { workspaces: store.task(one.id)!.workspaces } });
      }
      // Tasks normally end after the user's branch moved on, which is what makes Git create a merge commit.
      if (!change.includes('fast-forward with') && !change.startsWith('a plain')) file(repo, change === 'a resolved conflict' ? 'common' : 'moved', 'moved on');
      if (change === 'a task branch moved to an unrelated commit') git(repo, 'branch', '-f', one.branch, 'before');
      if (change.includes('draft') || change.includes('new file')) {
        writeFileSync(join(repo, 'common'), 'user draft');
        writeFileSync(join(repo, "owner's notes"), 'user draft');
        if (change.includes('staged')) git(repo, 'add', 'common');
      }
      if (change === 'a finished task into a linked worktree') {
        repo = join(scratch, "owner's checkout");
        git(main, 'worktree', 'add', '-b', 'linked', repo);
      }
      for (const member of store.members(team.id)) store.updateMember(member.id, { cwd: repo });
      const transport = new GitTransport(turn => isAccept(turn) ? approve : turn.handle === 'lead'
        ? isReport(turn) ? report : plan(assignment('a', 'dev')) : undefined);
      const subject = engine(transport);
      const current = subject.say(team, 'Edit').taskId!;
      await until(subject, () => transport.turns.some(turn => turn.handle === 'dev'));
      file(store.itemWork(store.items(current)[0].id)!.directory, 'work', 'done');
      const merge = (...args: string[]) => git(repo, 'merge', '--no-edit', ...args);
      switch (change) {
        case 'several finished tasks and a fast-forward':
          merge(one.branch);
          merge(two.branch);
          git(repo, 'worktree', 'add', '-b', 'ahead', join(scratch, 'ahead'));
          file(join(scratch, 'ahead'), 'ahead', 'ahead');
          merge('ahead');
          break;
        case 'a resolved conflict':
          expect(run(repo, `git merge ${one.branch}`).exitCode).toBe(1);
          writeFileSync(join(repo, 'common'), 'both, with a change');
          git(repo, 'commit', '-am', 'Merge by hand');
          break;
        case 'a fast-forward with a message':
        case 'a fast-forward with a message before the final check':
          merge('-m', 'Merge it', one.branch);
          expect(git(repo, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', one.branch));
          break;
        case 'a custom message': merge('--no-ff', '-m', 'Anything: else', one.branch); break;
        case 'an earlier commit of the task branch': merge(`${one.branch}^`); break;
        case 'a commit between two merges': merge(one.branch); file(repo, 'extra', 'unexpected'); merge(two.branch); break;
        case 'a squashed task': merge('--squash', one.branch); git(repo, 'commit', '-m', `Merge ${one.branch}`); break;
        case 'another branch under the name of a finished task': merge('-m', `Merge branch '${one.branch}'`, 'other'); break;
        case 'a branch named like a task': git(repo, 'branch', 'team/99-abcd', 'other'); merge('team/99-abcd'); break;
        case 'a finished task and another branch': merge(one.branch); merge('other'); break;
        case 'a finished task and another branch in one merge': merge(one.branch, 'other'); break;
        case 'a branch that a finished task started from': merge('other'); break;
        default: merge(one.branch);
      }
      if (change === 'an amended merge') git(repo, 'commit', '--amend', '-m', 'Changed');
      if (change === 'a merge and a reset') git(repo, 'reset', '--hard', 'start');
      if (change === 'a merge and a rebase') git(repo, 'rebase', 'other');
      if (change.endsWith('changed draft') || change.endsWith('staged draft')) writeFileSync(join(repo, 'common'), 'user DRAFT');
      if (change.endsWith('staged draft')) git(repo, 'add', 'common');
      if (change.endsWith('changed new file')) writeFileSync(join(repo, "owner's notes"), 'user DRAFT');
      if (change === 'a merge and new edits') writeFileSync(join(repo, 'common'), 'local edits');
      if (change === 'a deleted task branch') git(repo, 'branch', '-D', one.branch);
      if (change === 'a failed check of the merge') {
        const shell = transport.shell.bind(transport);
        transport.shell = async (...args) => {
          if (args[2].includes('rev-list --first-parent')) throw new Error('Could not check the merge');
          return shell(...args);
        };
      }
      transport.finish('dev', done);
      await settle(subject);
      expect(store.task(current)!.phase).toBe('done');
      expect(store.taskMessages(current).filter(m => m.text.startsWith('Your own checkout '))).toHaveLength(warn ? 1 : 0);
    });

    describe('automatic worktree cleanup', () => {
      const hour = 3_600_000;
      const removed = () => store.taskMessages(task().id).filter(m => m.kind === 'system' && m.text.includes('Branches and commits'));
      function completed() {
        const transport = new GitTransport(() => undefined);
        const dev = store.members(team.id)[1];
        const { id, number } = store.createTask(team.id, 'Old task', 40);
        const suffix = `${number}-${id.slice(0, 4)}`;
        const directory = `${repo}-team-${suffix}`;
        const branch = 'team/' + suffix;
        const workspace = { directory, branch, serverId: dev.serverId, endpoint: JSON.stringify(['', 'h', 22, 'u']),
          root: repo, base: git(repo, 'rev-parse', 'HEAD') };
        git(repo, 'worktree', 'add', '-b', branch, directory);
        const finishedAt = Date.now();
        store.updateTask(id, { workspaces: [workspace], phase: 'done', finishedAt });
        transport.sessions.set('native', { serverId: dev.serverId, cwd: repo, items: [], busy: false, handle: dev.handle });
        store.saveSession(dev.id, { serverId: dev.serverId, cwd: repo, sessionId: 'native', told: {} });
        return { transport, dev, id, directory, branch, due: finishedAt + hour };
      }

      it('waits for a local merge, removes members first, then restores retained branches for more work', async () => {
        let key = 'first';
        const transport = new GitTransport(turn => {
          if (isAccept(turn)) return approve;
          if (turn.handle === 'lead') return isReport(turn) ? report : plan(assignment(key, 'dev'));
          file(work(key).directory, key, key);
          return done;
        });
        const subject = engine(transport);
        subject.say(team, 'Edit');
        await settle(subject);
        expect(task().phase).toBe('done');
        const first = work(key), workspace = summary();
        const container = join(scratch, '.gate-worktrees');
        expect(workspace.directory).toBe(join(container, `repo-team-1-${task().id.slice(0, 4)}`));
        expect(first.directory.startsWith(`${workspace.directory}-`)).toBe(true);
        expect(statSync(container).mode & 0o777).toBe(0o700);
        const createdNotice = store.taskMessages(task().id).find(m => m.kind === 'system' && m.text.startsWith('Created branch '));
        expect(createdNotice?.text).toContain(workspace.directory);
        expect(createdNotice?.payload.routine).toBe(true);
        const oldHead = git(repo, 'rev-parse', workspace.branch!);
        const due = task().finishedAt! + hour;
        git(repo, 'update-ref', 'refs/remotes/origin/main', oldHead);
        const order: string[] = [];
        const execute = transport.shell.bind(transport);
        transport.shell = async (server, session, command) => {
          if (command.includes('worktree remove')) {
            expect(command).not.toContain('--force');
            order.push(command.includes(first.directory) ? 'member' : 'task');
          }
          return execute(server, session, command);
        };
        await subject.tick(due);
        expect(removed()).toHaveLength(0);
        expect(existsSync(first.directory)).toBe(true);
        expect(existsSync(workspace.directory)).toBe(true);
        git(repo, 'merge', '--ff-only', workspace.branch!);
        writeFileSync(join(first.directory, 'cache.tmp'), 'ignored');
        writeFileSync(join(repo, '.git/info/exclude'), 'cache.tmp\n');
        await subject.tick(due + hour);
        expect(order).toEqual(['member', 'task', 'member', 'task']);
        expect(removed().map(m => m.text)).toEqual(['Task #1: removed 2 worktrees. Branches and commits are preserved.']);
        expect(existsSync(first.directory)).toBe(false);
        expect(existsSync(workspace.directory)).toBe(false);
        // Empty .gate-worktrees folder is removed via rmdir once its last worktree is cleaned up.
        expect(existsSync(container)).toBe(false);
        expect(git(repo, 'rev-parse', workspace.branch!)).toBe(oldHead);
        expect(git(repo, 'show', first.branch + ':first')).toBe('first');
        store = createTeamStore(db);
        const restarted = engine(transport);
        await restarted.tick(due + 2 * hour);
        expect(order).toHaveLength(4);
        file(repo, 'later', 'unrelated');
        key = 'second';
        // Restore also works under POSIXLY_CORRECT=1 (BSD/macOS chmod compatibility).
        vi.stubEnv('POSIXLY_CORRECT', '1');
        try {
          restarted.say(team, 'One more', { taskId: task().id });
          await settle(restarted);
        } finally {
          vi.unstubAllEnvs();
        }
        expect(task().phase).toBe('done');
        expect(task().workspaces).toEqual([workspace]);
        expect(statSync(container).mode & 0o777).toBe(0o700);
        expect(work(key)).toMatchObject({ directory: first.directory, base: oldHead });
        expect(work(key).branch).not.toBe(first.branch);
        expect(git(workspace.directory, 'ls-files')).toBe('common\nfirst\nsecond');
        expect(git(repo, 'ls-files')).toBe('common\nfirst\nlater');
        git(repo, 'merge', '--no-edit', workspace.branch!);
        await restarted.tick(due + 3 * hour);
        expect(removed()).toHaveLength(2);
        expect(existsSync(container)).toBe(false);
      });

      it('keeps legacy task directories and places newly added members alongside the legacy task', async () => {
        const { transport, directory, branch, id, due } = completed();
        const newcomer = store.addMember(team.id, { handle: 'dev2', role: 'developer', duty: 'Code', serverId: 'claude', cwd: repo });
        const native = new GitTransport(turn => {
          if (isAccept(turn)) return approve;
          if (turn.handle === 'lead') return isReport(turn) ? report : plan(assignment('legacy-extra', 'dev2'));
          file(work('legacy-extra').directory, 'legacy-extra', 'ok');
          return done;
        });
        native.sessions = transport.sessions;
        const subject = engine(native);
        subject.say(team, 'Add follow-up on legacy task', { taskId: id });
        await settle(subject);
        expect(task().phase).toBe('done');
        const extra = work('legacy-extra');
        // New member on an old task follows the legacy task directory, NOT .gate-worktrees.
        expect(extra.directory).toBe(`${directory}-${newcomer.id.slice(0, 8)}`);
        expect(existsSync(join(scratch, '.gate-worktrees'))).toBe(false);
        expect(git(directory, 'branch', '--show-current')).toBe(branch);
        // Cleanup removes both legacy member & task directories while leaving the parent folder intact.
        git(repo, 'merge', '--ff-only', branch);
        await subject.tick(task().finishedAt! + hour);
        expect(existsSync(extra.directory)).toBe(false);
        expect(existsSync(directory)).toBe(false);
        expect(existsSync(scratch)).toBe(true);
        expect(due).toBeGreaterThan(0);
      });

      it('keeps non-empty .gate-worktrees during cleanup and rejects symlinked .gate-worktrees on create, restore, and cleanup', async () => {
        const container = join(scratch, '.gate-worktrees');
        // 1. Stray file inside .gate-worktrees prevents rmdir (non-recursive) while still removing the task worktrees.
        let key = 'a';
        const transport = new GitTransport(turn => {
          if (isAccept(turn)) return approve;
          if (turn.handle === 'lead') return isReport(turn) ? report : plan(assignment(key, 'dev'));
          file(work(key).directory, key, key);
          return done;
        });
        const subject = engine(transport);
        subject.say(team, 'Keep stray file');
        await settle(subject);
        const workspace = summary();
        const stray = join(container, 'keep.txt');
        writeFileSync(stray, 'do not delete');
        git(repo, 'merge', '--ff-only', workspace.branch!);
        await subject.tick(task().finishedAt! + hour);
        expect(existsSync(workspace.directory)).toBe(false);
        expect(existsSync(container)).toBe(true);
        expect(readFileSync(stray, 'utf8')).toBe('do not delete');

        // 2. Replacing .gate-worktrees with a symlink blocks restore cleanly without writing outside.
        rmSync(stray);
        rmSync(container, { recursive: true });
        const outside = join(scratch, 'outside-target');
        mkdirSync(outside);
        symlinkSync(outside, container);
        key = 'b';
        subject.say(team, 'Try restore into symlink', { taskId: task().id });
        for (let i = 0; i < 15 && !store.openMessages(task().id, 'question').length && !store.taskMessages(task().id).some(m => m.text.includes('symbolic link')); i++) {
          await subject.tick(Date.now() + i * 60_000);
        }
        expect(existsSync(join(outside, `repo-team-1-${task().id.slice(0, 4)}`))).toBe(false);
        expect(lstatSync(container).isSymbolicLink()).toBe(true);

        // 3. Regular file at .gate-worktrees blocks a brand-new task cleanly without modifying the file.
        rmSync(container);
        writeFileSync(container, 'occupied');
        const { taskId: fileTaskId } = subject.say(team, 'Blocked by regular file');
        for (let i = 0; i < 15 && !store.taskMessages(fileTaskId).some(m => /occupied by a file/i.test(m.text)); i++) {
          await subject.tick(Date.now() + i * 60_000);
        }
        expect(store.taskMessages(fileTaskId).some(m => /occupied by a file/i.test(m.text))).toBe(true);
        expect(readFileSync(container, 'utf8')).toBe('occupied');
      });

      it('isolates two same-named repos, supports spaces and Chinese paths, and runs two parallel members in .gate-worktrees', async () => {
        const dirA = join(scratch, '空间 A', 'app');
        const dirB = join(scratch, '空间 B', 'app');
        for (const r of [dirA, dirB]) {
          mkdirSync(r, { recursive: true });
          git(r, 'init', '-b', 'main');
          git(r, 'config', 'user.email', 'gate@example.invalid');
          git(r, 'config', 'user.name', 'Gate Test');
          file(r, 'base.txt', 'base\n');
        }
        const dev2 = store.addMember(team.id, { handle: 'dev2', role: 'developer', duty: 'Code 2', serverId: 'claude', cwd: dirA });
        const devB = store.addMember(team.id, { handle: 'devb', role: 'developer', duty: 'Code B', serverId: 'claude', cwd: dirB });
        store.updateMember(store.members(team.id)[0].id, { cwd: dirA });
        store.updateMember(store.members(team.id)[1].id, { cwd: dirA });
        store.updateMember(store.members(team.id)[2].id, { cwd: dirA });
        store.updateMember(store.members(team.id)[3].id, { cwd: dirA });

        const transport = new GitTransport(turn => {
          if (isAccept(turn)) return approve;
          if (turn.handle === 'lead') {
            return isReport(turn) ? report : plan(
              assignment('one', 'dev'),
              assignment('two', 'dev2'),
              assignment('other', 'devb'),
            );
          }
          const k = turn.handle === 'dev' ? 'one' : turn.handle === 'dev2' ? 'two' : 'other';
          file(work(k).directory, `${k}.txt`, `${k}\n`);
          return done;
        });
        const subject = engine(transport);
        subject.say(team, 'Parallel work across two same-named repos');
        await settle(subject);
        expect(task().phase).toBe('done');

        const wA = task().workspaces.find(w => w.root === dirA)!;
        const wB = task().workspaces.find(w => w.root === dirB)!;
        const containerA = join(scratch, '空间 A', '.gate-worktrees');
        const containerB = join(scratch, '空间 B', '.gate-worktrees');
        expect(wA.directory).toBe(join(containerA, `app-team-1-${task().id.slice(0, 4)}`));
        expect(wB.directory).toBe(join(containerB, `app-team-1-${task().id.slice(0, 4)}`));
        expect(work('one').directory.startsWith(`${wA.directory}-`)).toBe(true);
        expect(work('two').directory).toBe(`${wA.directory}-${dev2.id.slice(0, 8)}`);
        expect(work('other').directory).toBe(`${wB.directory}-${devB.id.slice(0, 8)}`);
        expect(statSync(containerA).mode & 0o777).toBe(0o700);
        expect(statSync(containerB).mode & 0o777).toBe(0o700);
        expect(git(wA.directory, 'ls-files')).toBe('base.txt\none.txt\ntwo.txt');
        expect(git(wB.directory, 'ls-files')).toBe('base.txt\nother.txt');

        // Sidebar repository grouping resolves hidden worktrees back to their own distinct main checkouts.
        const probe = spawnSync('/bin/sh', ['-c', projectPathsCommand([work('one').directory, work('other').directory])], { encoding: 'utf8' });
        expect(probe.status).toBe(0);
        expect(probe.stdout.split('\0').slice(0, 2)).toEqual([dirA, dirB]);

        // Cleanup removes all worktrees and both empty .gate-worktrees folders.
        git(dirA, 'merge', '--ff-only', wA.branch!);
        git(dirB, 'merge', '--ff-only', wB.branch!);
        await subject.tick(task().finishedAt! + hour);
        expect(existsSync(containerA)).toBe(false);
        expect(existsSync(containerB)).toBe(false);
      });

      it('restores a manually removed legacy task checkout without creating a duplicate branch', async () => {
        const { transport, directory, branch, id } = completed();
        git(repo, 'worktree', 'remove', directory);
        const native = new GitTransport(turn => {
          if (isAccept(turn)) return approve;
          if (turn.handle === 'lead') return isReport(turn) ? report : plan(assignment('again', 'dev'));
          file(work('again').directory, 'again', 'ok');
          return done;
        });
        native.sessions = transport.sessions;
        const subject = engine(native);
        subject.say(team, 'Resume', { taskId: id });
        await settle(subject);
        expect(task().phase).toBe('done');
        expect(git(directory, 'branch', '--show-current')).toBe(branch);
        expect(git(repo, 'show', branch + ':again')).toBe('ok');
        expect(removed()).toHaveLength(0);
      });

      if (shell === 'sh') {
        it.each(['archived', 'excluded'])('protects a running session %s by an account Gate', async mode => {
          const { transport, directory, due } = completed();
          const account = createDb(':memory:');
          const tool = account.createServer({ name: 'Other tool', host: 'h', port: 22, username: 'u', authType: 'password' });
          const session: Session = { id: 'other', cwd: join(directory, 'nested'), projectPath: repo,
            state: 'running', name: 'Other', updatedAt: 0, canInput: true, preview: '' };
          const snapshot = { servers: [transport.list[0], server(tool.id, 'codex', { sessions: [session] })] };
          const app = express();
          registerMonitorRoutes(app, { db: account, agents: { monitor: () => snapshot }, manager: {} } as unknown as RouteContext);
          const http = app.listen(0, '127.0.0.1');
          await new Promise<void>(resolve => http.once('listening', resolve));
          try {
            const address = http.address();
            const get = async (path: string) => {
              const response = await fetch(`http://127.0.0.1:${typeof address === 'object' && address?.port}${path}`);
              expect(response.ok).toBe(true);
              return response.json();
            };
            const remote = createTeamTransport({ monitor: () => ({ servers: [] }) } as unknown as AgentService, {
              monitor: () => get('/monitor?local=1'),
              call: async (id: string, path: string) => ({ value: await get('/servers/' + id + path) }),
            } as unknown as Gateways);
            remote.shell = transport.shell.bind(transport);
            const subject = engine(remote);
            await subject.tick(due);
            expect(existsSync(directory)).toBe(true);
            // Both the saved archive path and the excluded project root can differ from the active cwd.
            if (mode === 'archived') account.archiveSession(tool.id, { id: session.id, name: session.name, cwd: repo });
            else account.setExcludedDirectories(tool.id, [repo]);
            expect((await remote.servers()).find(s => s.id === tool.id)).toMatchObject({ hasFilters: true, sessions: [] });
            await subject.tick(due + hour);
            expect(existsSync(directory)).toBe(true);
            expect(removed()).toHaveLength(0);
            session.cwd = join(repo, 'unrelated');
            await subject.tick(due + 2 * hour);
            expect(existsSync(directory)).toBe(false);
            expect(removed()).toHaveLength(1);
          } finally {
            await new Promise<void>(resolve => http.close(() => resolve()));
            account.close();
          }
        });

        it('ignores a peer SSH account row but protects hidden sessions on its tools', async () => {
          const { transport, dev, id, directory, due } = completed();
          const local = createDb(':memory:');
          const peer = createDb(':memory:');
          const account = createDb(':memory:');
          const links = new Gateways(peer, () => {});
          const servers: HttpServer[] = [];
          const agents = (rows: MonitorServer[]) => ({ monitor: () => ({ servers: rows }) }) as unknown as AgentService;
          const listen = async (db: Database, rows: MonitorServer[], gateways?: Gateways) => {
            const app = express();
            const router = express.Router();
            if (gateways) router.use(gateways.router());
            registerMonitorRoutes(router, { db, agents: agents(rows), gateways, manager: { catalog: () => [] } } as unknown as RouteContext);
            app.use('/api', router);
            const http = app.listen(0, '127.0.0.1');
            servers.push(http);
            await new Promise<void>(resolve => http.once('listening', resolve));
            const address = http.address();
            return `http://127.0.0.1:${typeof address === 'object' && address?.port}`;
          };
          let gateways: Gateways | undefined;
          try {
            const ssh = peer.createServer({ name: 'Host', host: 'h', port: 22, username: 'u', authType: 'password', tool: 'ssh' });
            const tool = account.createServer({ name: 'Other', host: 'localhost', port: 0, username: 'u', authType: 'local', tool: 'codex' });
            const session: Session = { id: 'hidden', name: 'Other', cwd: directory, state: 'running', updatedAt: 0, canInput: true, preview: '' };
            account.archiveSession(tool.id, { id: session.id, name: session.name, cwd: repo });
            const url = await listen(account, [transport.list[0], server(tool.id, 'codex', { sessions: [session] })]);
            links.attachAccount({ id: ssh.id, name: ssh.name, url, token: 't', instanceId: account.instanceId }, () => ssh);
            local.saveGateway({ id: 'peer', name: 'Peer', url: await listen(peer, [], links), token: 't', instanceId: peer.instanceId });
            gateways = new Gateways(local, () => {});
            const remote = createTeamTransport(agents([]), gateways);
            remote.shell = transport.shell.bind(transport);
            const serverId = 'peer~' + dev.serverId;
            store.updateMember(dev.id, { serverId });
            store.saveSession(dev.id, { serverId, cwd: repo, sessionId: 'native', told: {} });
            store.updateTask(id, { workspaces: [{ ...summary(), serverId, endpoint: JSON.stringify(['peer', 'h', 22, 'u']) }] });
            const snapshot = await remote.servers();
            const header = snapshot.find(s => s.id === 'peer~' + ssh.id);
            expect(header?.tool).toBe('ssh');
            expect(header?.hasFilters).toBeUndefined();
            expect(snapshot.find(s => s.id === 'peer~' + tool.id)).toMatchObject({ hasFilters: true, sessions: [] });
            const inventory = vi.spyOn(remote, 'unfilteredDirectories');
            const subject = engine(remote);
            await subject.tick(due);
            expect(inventory).toHaveBeenCalledExactlyOnceWith('peer~' + tool.id);
            expect(existsSync(directory)).toBe(true);
            session.cwd = join(repo, 'unrelated');
            await subject.tick(due + hour);
            expect(existsSync(directory)).toBe(false);
            expect(removed()).toHaveLength(1);
          } finally {
            gateways?.close();
            links.close();
            await Promise.all(servers.map(http => new Promise<void>(resolve => http.close(() => resolve()))));
            local.close();
            peer.close();
            account.close();
          }
        });

        it('keeps the worktree when a filtered connection cannot confirm its session directories', async () => {
          const { transport, due, directory } = completed();
          transport.list[1].hasFilters = true;
          await engine(transport).tick(due);
          expect(existsSync(directory)).toBe(true);
          expect(removed()).toHaveLength(0);
        });

        it.each(['answer', 'direct', 'lead', 'legacy'])('preserves stopped work until a new completion: %s', async mode => {
          const { transport, directory, id, dev, branch } = completed();
          const item = store.addItem(id, { key: 'old', title: 'Old', detail: '', assigneeId: dev.id, files: true, review: false, after: [] });
          store.updateTask(id, { phase: 'working', finishedAt: undefined });
          const native = new GitTransport(turn => {
            if (turn.handle === 'lead') return isReport(turn) ? report : plan(assignment('again', 'dev'));
            if (isAccept(turn) || turn.handle === 'reviewer') return approve;
            if (turn.prompt.includes('Your assignment')) {
              file(store.taskWork(id).at(-1)!.directory, 'again', 'resumed');
              return done;
            }
            return mode === 'direct' ? { actions: [startWork] } : { say: 'Only answering.' };
          });
          native.sessions = transport.sessions;
          const subject = engine(native);
          await subject.cancel(id);
          expect(store.item(item.id)?.status).toBe('dropped');
          const stopped = Date.now() - 2 * hour;
          store.updateTask(id, { finishedAt: stopped });
          if (mode === 'legacy') {
            // Older engines recorded an answer as done with the time the user stopped the task.
            store.updateTask(id, { phase: 'done' });
          } else {
            subject.say(team, mode === 'answer' ? 'What happened?' : 'Resume', { taskId: id, memberIds: mode === 'lead' ? [] : [dev.id] });
            await settle(subject);
          }
          if (mode === 'answer' || mode === 'legacy') {
            if (mode === 'answer') expect(store.taskMessages(id).some(m => m.text === 'Only answering.')).toBe(true);
            await engine(native).tick(Date.now());
            expect(existsSync(directory)).toBe(true);
            expect(removed()).toHaveLength(0);
            if (mode === 'answer') expect(task().phase).toBe('cancelled');
          } else {
            expect(task().phase).toBe('done');
            expect(task().finishedAt!).toBeGreaterThan(stopped + hour);
            git(repo, 'merge', '--ff-only', branch);
            expect(git(repo, 'show', 'HEAD:again')).toBe('resumed');
            await engine(native).tick(task().finishedAt! + hour - 1);
            expect(existsSync(directory)).toBe(true);
            await engine(native).tick(task().finishedAt! + hour);
            expect(existsSync(directory)).toBe(false);
            expect(removed()).toHaveLength(1);
          }
        });

        it('restores the task branch for read-only follow-up work without creating a member branch', async () => {
          const { transport, directory, id, due } = completed();
          await engine(transport).tick(due);
          expect(existsSync(directory)).toBe(false);
          let present = false;
          const native = new GitTransport(turn => {
            if (turn.handle === 'lead') return turn.prompt.includes('No files were changed') ? report : plan({ ...assignment('inspect', 'dev'), files: false });
            present = existsSync(directory) && turn.prompt.includes(directory);
            return done;
          });
          native.sessions = transport.sessions;
          const subject = engine(native);
          subject.say(team, 'Inspect the previous change', { taskId: id });
          await settle(subject);
          expect(present).toBe(true);
          expect(task().phase).toBe('done');
          expect(store.taskWork(id)).toEqual([]);
          expect(git(directory, 'branch', '--show-current')).toBe(summary().branch);
        });

        it.each(['under one hour', 'cancelled', 'working', 'queued', 'running', 'sending', 'question', 'ask', 'doubt', 'merging',
          'untracked', 'unstaged', 'staged', 'merge', 'rebase-merge', 'rebase-apply', 'locked', 'wrong branch', 'detached',
          'wrong directory', 'wrong endpoint', 'running session', 'waiting session', 'non-Git', 'configured checkout',
          'assume-unchanged', 'skip-worktree', 'session via symlink'])('keeps the checkout for %s', async reason => {
          const { transport, dev, id, directory, due } = completed();
          const subject = engine(transport);
          const workspace = summary();
          if (reason === 'working' || reason === 'cancelled') store.updateTask(id, { phase: reason });
          if (reason === 'queued' || reason === 'sending' || reason === 'running') {
            store.updateMember(dev.id, { paused: true });
            const d = store.addDelivery({ taskId: id, teamId: team.id, memberId: dev.id, purpose: 'work', event: 'More' });
            store.updateDelivery(d.id, { status: reason, serverId: dev.serverId, sessionId: 'native' });
            transport.sessions.get('native')!.busy = true;
          }
          if (reason === 'question' || reason === 'ask' || reason === 'doubt') {
            store.addMessage({ teamId: team.id, taskId: id, kind: reason, from: 'gate', text: 'Wait', payload: { open: true } });
          }
          if (reason === 'merging') {
            const item = store.addItem(id, { key: 'a', title: 'A', assigneeId: dev.id, detail: '', files: true, after: [], review: false });
            store.updateItem(item.id, { status: 'merging' });
          }
          if (reason === 'untracked') writeFileSync(join(directory, 'extra'), 'mine');
          if (reason === 'unstaged' || reason === 'staged') writeFileSync(join(directory, 'common'), 'mine');
          if (reason === 'assume-unchanged' || reason === 'skip-worktree') {
            git(directory, 'update-index', '--' + reason, 'common');
            writeFileSync(join(directory, 'common'), 'hidden edit');
          }
          if (reason === 'staged') git(directory, 'add', 'common');
          const gitdir = git(directory, 'rev-parse', '--absolute-git-dir');
          if (reason === 'merge') writeFileSync(join(gitdir, 'MERGE_HEAD'), workspace.base! + '\n');
          if (reason.startsWith('rebase-')) mkdirSync(join(gitdir, reason));
          if (reason === 'locked') git(repo, 'worktree', 'lock', directory);
          if (reason === 'wrong branch') git(directory, 'checkout', '-b', 'team/elsewhere');
          if (reason === 'detached') git(directory, 'checkout', '--detach');
          if (reason === 'wrong directory') store.updateTask(id, { workspaces: [{ ...workspace, directory: repo }] });
          if (reason === 'non-Git') store.updateTask(id, { workspaces: [{ ...workspace, branch: null, directory: repo }] });
          if (reason === 'wrong endpoint') transport.list[0].host = 'different';
          if (reason === 'configured checkout') store.updateMember(store.members(team.id)[2].id, { cwd: directory });
          if (reason === 'running session' || reason === 'waiting session' || reason === 'session via symlink') {
            const cwd = reason === 'session via symlink' ? join(scratch, 'alias') : join(directory, 'nested');
            if (reason === 'session via symlink') symlinkSync(directory, cwd);
            transport.list[1].sessions.push({ id: 'outside', name: 'Chat', cwd, preview: '', updatedAt: 0,
              state: reason === 'waiting session' ? 'waiting' : 'running', canInput: false });
          }
          await subject.tick(reason === 'under one hour' ? due - 1 : due);
          expect(removed()).toHaveLength(0);
          expect(existsSync(join(directory, 'common'))).toBe(true);
          expect(existsSync(join(repo, 'common'))).toBe(true);
        });

        it('cleans each checkout independently and retries the unmerged one after a restart', async () => {
          const { transport, id, dev, directory, due } = completed();
          const item = store.addItem(id, { key: 'a', title: 'A', assigneeId: dev.id, detail: '', files: true, after: [], review: false });
          const memberPath = directory + '-' + dev.id.slice(0, 8);
          const branch = 'team-work/assignment';
          git(repo, 'worktree', 'add', '-b', branch, memberPath);
          file(memberPath, 'pending', 'unmerged');
          const member = store.addWork({ id: 'w1', taskId: id, itemId: item.id, memberId: dev.id, workspace: summary(),
            serverId: dev.serverId, checkoutRoot: repo, directory: memberPath, branch, base: summary().base! });
          store.updateWork(member.id, { ready: true, merge: { paused: true, commit: git(memberPath, 'rev-parse', 'HEAD') } });
          await engine(transport).tick(due);
          expect(existsSync(directory)).toBe(true);
          store.updateWork(member.id, { merge: undefined });
          await engine(transport).tick(due);
          expect(existsSync(directory)).toBe(false);
          expect(existsSync(memberPath)).toBe(true);
          expect(removed()).toHaveLength(1);
          git(repo, 'merge', '--ff-only', branch);
          await engine(transport).tick(due + hour);
          expect(existsSync(memberPath)).toBe(false);
          expect(removed()).toHaveLength(2);
        });

        it('holds follow-up deliveries while removal is in flight', async () => {
          const { transport, id, directory, due } = completed();
          const subject = engine(transport);
          const execute = transport.shell.bind(transport);
          transport.shell = async (...args) => {
            subject.say(team, 'More', { taskId: id });
            await subject.tick(due + 1000);
            expect(transport.turns).toHaveLength(0);
            expect(subject.busy).toBe(true);
            return execute(...args);
          };
          await subject.tick(due);
          expect(existsSync(directory)).toBe(false);
          expect(subject.busy).toBe(false);
          await subject.tick(due + 2000);
          expect(transport.turns).toHaveLength(1);
          expect(transport.turns[0].prompt).not.toContain('Directory for this task: ' + directory);
        });

        it('rechecks after a slow server lookup when the user has added work', async () => {
          const { transport, id, directory, due } = completed();
          const subject = engine(transport);
          transport.servers = async () => {
            subject.say(team, 'More', { taskId: id });
            return transport.list;
          };
          await subject.tick(due);
          expect(existsSync(directory)).toBe(true);
          expect(removed()).toHaveLength(0);
        });

        it('retries offline machines and failed commands without messages or monitor polling', async () => {
          const { transport, directory, due } = completed();
          // Measure cleanup retries independently of the engine's native question checks.
          const subject = new TeamCleanup(store, transport, () => {}, () => false);
          const lookup = vi.spyOn(transport, 'servers');
          transport.list[0].state = 'error';
          await subject.tick(due);
          await subject.tick(due + 1000);
          expect(lookup).toHaveBeenCalledOnce();
          transport.list[0].state = 'connected';
          vi.spyOn(transport, 'shell').mockRejectedValueOnce(new Error('Disconnected'));
          await subject.tick(due + hour);
          expect(removed()).toHaveLength(0);
          expect(existsSync(directory)).toBe(true);
          await engine(transport).tick(due + 2 * hour);
          expect(existsSync(directory)).toBe(false);
          expect(removed()).toHaveLength(1);
          expect(task().phase).toBe('done');
        });
      }
    });

    describe('small changes', () => {
      const request = 'Round the mention corners';
      const change = { ...assignment('corners', 'dev'), small: true };
      const checked = { type: 'approve', evidence: ['Checked corners'], unverified: ['No tablet'] };
      const pack = { ...assignment('package', 'tester', ['corners']), files: false };
      const check = () => store.taskMessages(task().id).filter(m => m.kind === 'approve');
      const result = () => store.taskMessages(task().id).findLast(m => m.kind === 'report')?.payload;
      const setup = (options: { direct?: boolean; packaging?: boolean; small?: boolean; second?: boolean } = {}) => {
        const transport = new GitTransport(turn => {
          if (isAccept(turn)) return { actions: [{ type: 'approve', evidence: ['Independent check'] }] };
          if (isReport(turn)) return report;
          if (turn.prompt.includes('The user wrote to you directly')) {
            return { actions: [{ type: 'start', title: 'Corners', detail: 'Round corners', files: true, small: true }] };
          }
          if (turn.handle === 'lead') {
            if (turn.prompt.includes('have not agreed')) return { actions: [{ type: 'accept', key: 'corners', text: 'Reviewed dispute' }] };
            const doubt = store.openMessages(task().id, 'doubt')[0];
            if (doubt) return { actions: [{ type: 'resolve', doubt: doubt.id, text: 'Settled.' }] };
            if (turn.prompt.includes('The user added')) return options.second
              ? plan(assignment('other', 'tester', ['corners'])) : { say: 'Noted.' };
            const extra = options.packaging ? [pack] : [];
            return plan({ ...change, small: options.small ?? true, review: options.small === false }, ...extra);
          }
          if (turn.handle === 'reviewer') return undefined;
          if (turn.handle === 'tester') {
            if (options.second) file(work('other').directory, 'other', 'unreviewed');
            return done;
          }
          const item = store.items(task().id)[0];
          file(work(item.key).directory, 'corners', 'round ' + item.rounds);
          return done;
        });
        const subject = engine(transport);
        subject.say(team, request, options.direct ? { memberIds: [store.members(team.id)[1].id] } : {});
        return { transport, subject };
      };

      it('uses one independent review after packaging and restart, even with review:false', async () => {
        const { subject, transport } = setup({ packaging: true });
        await until(subject, () => transport.turns.some(t => t.handle === 'reviewer'));
        expect(transport.turns.at(-1)?.prompt).toContain(request);
        expect(transport.turns.at(-1)?.prompt).toContain('finalCheck');
        expect(transport.turns.some(t => t.handle === 'tester')).toBe(false);
        transport.finish('reviewer', { actions: [checked] });
        await until(subject, () => transport.turns.some(t => t.handle === 'tester'));
        expect(task().phase).toBe('working');
        await until(subject, () => store.deliveries('recheck').length);
        expect(check()[0].payload.acceptance).toBeUndefined();
        store = createTeamStore(db);
        const restarted = engine(transport);
        await until(restarted, () => task().phase === 'reporting');
        await settle(engine(transport));
        expect(task().phase).toBe('done');
        expect(transport.turns.map(t => t.handle)).toEqual(['lead', 'dev', 'reviewer', 'tester', 'lead']);
        expect(check()).toMatchObject([{ payload: { acceptance: true, checks: 1 } }]);
        expect(result()).toMatchObject({ evidence: checked.evidence, unverified: checked.unverified });
      });

      it('reviews a direct start again after rejection with the original words and additions', async () => {
        const earlier = store.addMessage({ teamId: team.id, from: 'user', kind: 'message', text: 'Keep the font size' });
        const { subject, transport } = setup({ direct: true });
        const reviews = () => transport.turns.filter(t => t.handle === 'reviewer');
        await until(subject, () => reviews().length === 1);
        // merge_into can move an older message into this task while review is running.
        store.updateMessage(earlier.id, { taskId: task().id });
        subject.say(team, 'Also in dark mode', { taskId: task().id });
        transport.finish('reviewer', { actions: [{ type: 'reject', reasons: ['Fix dark mode'] }] });
        await until(subject, () => reviews().length === 2);
        expect(reviews()[1].prompt).toContain(request);
        expect(reviews()[1].prompt).toContain('Also in dark mode');
        expect(reviews()[1].prompt).toContain('Keep the font size');
        transport.finish('reviewer', { actions: [checked] });
        await settle(engine(transport));
        expect(transport.turns.filter(isAccept)).toHaveLength(0);
        expect(check()).toMatchObject([{ payload: { acceptance: true, commit: store.items(task().id)[0].commit } }]);
        expect(result()?.evidence).toEqual(checked.evidence);
      });

      it('requires a separate check when the original author becomes the reviewer after reassignment', async () => {
        const { subject, transport } = setup();
        await until(subject, () => transport.turns.some(t => t.handle === 'reviewer'));
        // A previously active worktree remains in the task history after an assignment changes hands.
        const prior = work('corners');
        store.updateWork(prior.id, { active: false });
        const reviewer = store.members(team.id)[2];
        store.addWork({ ...prior, id: 'old-author', memberId: reviewer.id });
        store.updateWork('old-author', { active: false });
        store.updateWork(prior.id, { active: true });
        transport.finish('reviewer', { actions: [checked] });
        await settle(subject);
        expect(transport.turns.filter(isAccept)).toHaveLength(1);
        expect(result()?.evidence).toEqual(['Independent check']);
      });

      it.each(['ordinary', 'requested', 'changed tree', 'dirty after packaging', 'follow-up', 'late request', 'doubt', 'second item', 'overruled'])(
        'keeps the independent check for %s', async reason => {
          const { subject, transport } = setup({ small: reason !== 'ordinary', second: reason === 'second item', packaging: reason === 'dirty after packaging' });
          await until(subject, () => transport.turns.some(t => t.handle === 'reviewer'));
          const taskId = task().id;
          if (reason === 'changed tree') file(summary().directory, 'extra', 'not reviewed');
          if (reason === 'follow-up') subject.say(team, 'Also in dark mode', { taskId });
          if (reason === 'overruled') {
            for (let round = 1; round <= 3; round++) {
              transport.finish('reviewer', { actions: [{ type: 'reject', reasons: ['Not approved'] }] });
              if (round < 3) await until(subject, () => transport.turns.filter(t => t.handle === 'reviewer').length > round);
            }
          } else {
            transport.finish('reviewer', { actions: [{ ...checked, ...(reason === 'requested' && { finalCheck: 'Touches login' }) },
              ...(reason === 'doubt' ? [{ type: 'doubt', text: 'One more concern' }] : [])] });
          }
          if (reason === 'dirty after packaging') {
            await until(subject, () => store.deliveries('recheck').length);
            writeFileSync(join(summary().directory, 'unexpected'), 'dirty');
          }
          if (reason === 'late request' || reason === 'second item') {
            await until(subject, () => transport.turns.some(isReport));
            subject.say(team, 'Also in dark mode', { taskId });
          }
          await settle(subject);
          expect(check().filter(m => m.payload.acceptance)).toHaveLength(1);
          expect(transport.turns.filter(isAccept)).toHaveLength(1);
          expect(result()?.evidence).toEqual(['Independent check']);
          if (reason === 'requested') expect(check()[0].text).toContain('Touches login');
          if (reason === 'second item') expect(store.items(taskId)).toHaveLength(2);
          if (reason === 'overruled') expect(result()?.unverified?.join(' ')).toContain('Reviewed dispute');
        });
    });

    it('runs separate Git worktrees concurrently and starts dependents on the integrated commits', async () => {
      const linked = join(scratch, 'linked');
      git(repo, 'worktree', 'add', '-b', 'linked', linked);
      store.updateMember(store.members(team.id)[3].id, { cwd: linked });
      const transport = new GitTransport((turn) => {
        const { handle, prompt } = turn;
        if (isAccept(turn)) return approve;
        if (handle === 'lead') return isReport(turn) ? report : plan(assignment('a', 'dev'), assignment('b', 'tester'),
          assignment('after', 'dev', ['a', 'b']));
        if (prompt.includes('assignment [after]')) {
          expect(work('after').directory).toBe(work('a').directory);
          expect(work('after').branch).not.toBe(work('a').branch);
          expect(readFileSync(join(work('after').directory, 'a'), 'utf8')).toBe('a');
          expect(readFileSync(join(work('after').directory, 'b'), 'utf8')).toBe('b');
          return done;
        }
        return undefined;
      });
      const subject = engine(transport);
      subject.say(team, 'Parallel edits');
      await until(subject, () => store.deliveries('running').filter(({ purpose }) => purpose === 'work').length === 2);
      expect(work('a').directory).not.toBe(work('b').directory);
      expect(work('a').branch).not.toBe(work('b').branch);
      file(work('a').directory, 'a', 'a');
      file(work('b').directory, 'b', 'b');
      transport.finish('dev', done);
      transport.finish('tester', done);
      await settle(subject);
      expect(task().phase).toBe('done');
      expect(task().workspaces).toHaveLength(1);
      expect(git(summary().directory, 'ls-files')).toBe('a\nb\ncommon');
      expect(git(repo, 'ls-files')).toBe('common');
    });

    it.each([false, true])('returns a real conflict and reviews only the author’s diff, legacy Git: %s', async (legacyGit) => {
      let reviews = 0;
      const originalImage = png('initial');
      const updatedImage = png('conflict-update');
      const transport = new GitTransport((turn) => {
        if (isAccept(turn)) return approve;
        if (turn.handle === 'lead') {
          if (isReport(turn)) return report;
          if (turn.prompt.includes('Updated screenshot')) return { say: 'Noted.' };
          return plan(assignment('a', 'dev'), assignment('b', 'tester', [], true));
        }
        if (turn.handle === 'reviewer') {
          reviews++;
          expect(turn.prompt).toContain("The author's worktree is");
          expect(turn.prompt).not.toContain('Keep edits in the assignment checkout');
          if (reviews === 2) {
            const item = store.item(work('b').itemId)!;
            const diff = git(work('b').directory, 'diff', '--name-only', item.base!, item.commit!);
            expect(diff).toBe('common');
          }
          return approve;
        }
        if (turn.prompt.includes('conflicted')) {
          expect(turn.images).toEqual([updatedImage]);
          const directory = work('b').directory;
          const merge = run(directory, `git merge --no-edit ${summary().branch}`);
          expect(merge.exitCode).toBe(1);
          file(directory, 'common', 'resolved\n');
          return done;
        }
        return undefined;
      });
      if (legacyGit) {
        const shell = transport.shell.bind(transport);
        transport.shell = async (serverId, sessionId, command) => command.includes('git_here merge-tree --write-tree')
          ? oldMergeTreeError
          : shell(serverId, sessionId, command);
      }
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Overlapping edits', { images: decoded(originalImage) });
      await until(subject, () => store.deliveries('running').filter(({ purpose }) => purpose === 'work').length === 2);
      expect(transport.turns.find(({ handle }) => handle === 'tester')?.images).toEqual([originalImage]);
      file(work('a').directory, 'common', 'first\n');
      file(work('a').directory, 'only-a', 'other member');
      file(work('b').directory, 'common', 'second\n');
      transport.finish('dev', done);
      await until(subject, () => store.item(work('a').itemId)?.status === 'done');
      subject.say(team, 'Updated screenshot', { taskId, images: decoded(updatedImage) });
      transport.finish('tester', done);
      await settle(subject);
      expect(reviews).toBe(2);
      expect(store.item(work('b').itemId)?.rounds).toBe(0);
      expect(git(summary().directory, 'status', '--porcelain')).toBe('');
      expect(readFileSync(join(summary().directory, 'common'), 'utf8')).toBe('resolved\n');
      expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain('gate-team-merge.');
    });

    it('delivers an amendment image on the next turn in the original member worktree', async () => {
      const screenshot = png('amendment');
      const details = 'Follow the screenshot';
      const transport = new GitTransport((turn) => {
        if (isAccept(turn)) return approve;
        if (turn.handle !== 'lead') return undefined;
        if (isReport(turn)) return report;
        return plan({ ...assignment('a', 'dev'), detail: turn.images?.includes(screenshot) ? details : 'Initial export' });
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Build an export');
      const devTurns = () => transport.turns.filter(({ handle }) => handle === 'dev');
      await until(subject, () => devTurns().length === 1);
      const original = work('a');
      file(original.directory, 'partial', 'original work');
      subject.say(team, details, { taskId, images: decoded(screenshot) });
      await until(subject, () => store.item(original.itemId)?.detail === details);
      expect(store.deliveries('running').some(({ itemId }) => itemId === original.itemId)).toBe(true);
      expect(devTurns().map(({ images }) => images)).toEqual([undefined]);
      transport.finish('dev', { ...done, say: 'The first part is done.' });
      await until(subject, () => devTurns().length === 2);
      expect(store.taskMessages(taskId)).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'message', text: 'The first part is done.' }),
      ]));
      expect(devTurns()[1]).toMatchObject({ sessionId: devTurns()[0].sessionId, images: [screenshot] });
      expect(devTurns()[1].prompt).toContain(details);
      expect(work('a')).toMatchObject({ id: original.id, directory: original.directory, branch: original.branch, base: original.base });
      expect(readFileSync(join(original.directory, 'partial'), 'utf8')).toBe('original work');
      file(original.directory, 'partial', 'updated export');
      transport.finish('dev', done);
      await settle(subject);
      expect(readFileSync(join(summary().directory, 'partial'), 'utf8')).toBe('updated export');
    });

    it('sends task images to the new assignee starting in a separate worktree', async () => {
      const screenshot = png('handoff');
      const transport = new GitTransport((turn) => {
        if (isAccept(turn)) return approve;
        if (turn.handle !== 'lead') return undefined;
        if (isReport(turn)) return report;
        return plan(assignment('a', turn.prompt.includes('Change the owner') ? 'tester' : 'dev'));
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Build an export', { images: decoded(screenshot) });
      await until(subject, () => transport.turns.some(({ handle }) => handle === 'dev'));
      const original = work('a');
      file(original.directory, 'old', 'original assignee');
      const oldHead = git(original.directory, 'rev-parse', 'HEAD');
      expect(transport.turns.find(({ handle }) => handle === 'dev')?.images).toEqual([screenshot]);
      subject.say(team, 'Change the owner', { taskId });
      await until(subject, () => transport.turns.some(({ handle }) => handle === 'tester'));
      const handoff = transport.turns.find(({ handle }) => handle === 'tester')!;
      const replacement = work('a');
      expect(handoff.images).toEqual([screenshot]);
      expect(handoff.prompt).toContain(original.branch);
      expect(handoff.prompt).toContain(replacement.directory);
      expect(replacement.directory).not.toBe(original.directory);
      expect(replacement.branch).not.toBe(original.branch);
      expect(replacement.base).toBe(git(summary().directory, 'rev-parse', 'HEAD'));
      expect(existsSync(join(replacement.directory, 'old'))).toBe(false);
      file(replacement.directory, 'new', 'new assignee');
      transport.finish('dev', done);
      transport.finish('tester', done);
      await settle(subject);
      expect(git(repo, 'rev-parse', original.branch)).toBe(oldHead);
      expect(git(summary().directory, 'ls-files')).toBe('common\nnew');
    });

    it.each([
      { stage: 'workspace', supportsImages: false },
      { stage: 'acknowledgement', supportsImages: false },
      { stage: 'acknowledgement', supportsImages: true },
    ])('keeps images unrecorded when cancelled during $stage (supports images: $supportsImages)', async ({ stage, supportsImages }) => {
      const transport = new GitTransport((turn) => turn.handle === 'lead' ? plan(assignment('a', 'dev')) : undefined);
      transport.list[1].supportsImages = supportsImages;
      const dev = store.members(team.id).find(({ handle }) => handle === 'dev')!;
      store.updateMember(dev.id, { serverId: transport.list[1].id });
      let entered!: () => void, release!: () => void;
      const enteredStage = new Promise<void>((resolve) => { entered = resolve; });
      const hold = new Promise<void>((resolve) => { release = resolve; });
      const addWorktree = transport.addWorktree.bind(transport);
      transport.addWorktree = async (...args) => {
        if (stage === 'workspace' && args[2].startsWith('team-work/')) { entered(); await hold; }
        return addWorktree(...args);
      };
      const start = transport.start.bind(transport);
      transport.start = async (...args) => {
        const result = await start(...args);
        if (stage === 'acknowledgement' && args[2].includes('You are @dev,')) { entered(); await hold; }
        return result;
      };
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Build an export', { images: decoded(png('before-cancel')) });
      await until(subject, () => store.deliveries('queued').some(({ purpose }) => purpose === 'work'));
      const starting = subject.tick();
      const notices = () => store.taskMessages(taskId).filter(({ text }) => text.includes('@dev cannot view images'));
      try {
        await enteredStage;
        expect(transport.turns.filter(({ handle }) => handle === 'dev')).toHaveLength(stage === 'workspace' ? 0 : 1);
        expect(notices()).toEqual([]);
        await subject.cancel(taskId);
      } finally {
        release();
        await starting;
      }
      expect(store.task(taskId)?.phase).toBe('cancelled');
      expect(store.session(dev.id)?.told.images).toBeUndefined();
      expect(store.session(dev.id)?.told.notedImages).toBeUndefined();
      expect(notices()).toEqual([]);
    });

    it.each([false, true])('recovers a merge journal after restart, already published: %s', async (published) => {
      const transport = new GitTransport((turn) => turn.handle === 'lead' ? (isReport(turn) ? report : plan(assignment('a', 'dev'))) : undefined);
      const subject = engine(transport);
      subject.say(team, 'Recover the merge');
      await until(subject, () => store.deliveries('running').some(({ purpose }) => purpose === 'work'));
      file(work('a').directory, 'a', 'a');
      transport.finish('dev', done);
      await until(subject, () => store.item(work('a').itemId)?.status === 'merging');
      const entry = work('a');
      const gitWork = new IntegrationGit(transport, entry);
      const before = await gitWork.head();
      const source = entry.merge!.commit;
      const { target } = await gitWork.prepare(before, source, 'Prepared integration');
      store.updateWork(entry.id, { merge: { commit: source, before, target } });
      if (published) await gitWork.publish(before, target!);
      const saved = join(scratch, 'gate.sqlite');
      db.prepare('VACUUM INTO ?').run(saved);
      db.close();
      db = openSqlite(saved);
      store = createTeamStore(db);
      const restarted = engine(transport);
      await until(restarted, () => store.item(entry.itemId)?.status === 'done');
      expect(git(summary().directory, 'rev-parse', 'HEAD')).toBe(target);
      expect(git(summary().directory, 'rev-list', '--count', '--first-parent', 'HEAD')).toBe('2');
    });

    it('asks before changing branches in a dirty member worktree', async () => {
      const transport = new GitTransport(turn => {
        if (turn.handle !== 'lead') return;
        if (turn.prompt.includes('The user answered:')) return plan(assignment('b', 'dev', ['a']));
        if (turn.prompt.includes('has uncommitted changes')) return { actions: [{ type: 'ask_user', text: 'Please move the uncommitted changes.' }] };
        return plan(assignment('a', 'dev'), assignment('b', 'dev', ['a']));
      });
      const subject = engine(transport);
      subject.say(team, 'Reuse a worktree');
      await until(subject, () => store.deliveries('running').some(({ purpose }) => purpose === 'work'));
      const first = work('a');
      file(first.directory, 'a', 'a');
      transport.finish('dev', done);
      await until(subject, () => store.item(first.itemId)?.status === 'done');
      const untracked = join(first.directory, 'local');
      writeFileSync(untracked, 'keep');
      await until(subject, () => store.openMessages(task().id, 'question').length);
      expect(store.openMessages(task().id, 'question')[0].text).toContain('uncommitted changes');
      expect(readFileSync(untracked, 'utf8')).toBe('keep');
      expect(git(first.directory, 'branch', '--show-current')).toBe(first.branch);
      renameSync(untracked, join(scratch, 'saved-local'));
      subject.answer(store.openMessages(task().id, 'question')[0].id, 'Try again');
      await until(subject, () => transport.turns.some(({ prompt }) => prompt.includes('assignment [b]')));
      expect(work('b').directory).toBe(first.directory);
      expect(work('b').branch).not.toBe(first.branch);
      expect(readFileSync(join(first.directory, 'a'), 'utf8')).toBe('a');
    });

    it.each(['committed', 'uncommitted'] as const)('keeps %s progress when the lead amends a running assignment', async (state) => {
      const details = 'Include the CSV header';
      const doubt = 'Does the export require UTF-8?';
      const notice = 'The fixture uses a tab separator.';
      const transport = new GitTransport((turn) => {
        if (isAccept(turn)) return approve;
        if (turn.handle === 'lead') {
          if (isReport(turn)) return report;
          const open = /- (\d+): @dev: Does the export require UTF-8\?/.exec(turn.prompt)?.[1];
          if (open) {
            expect(turn.prompt).toContain(notice);
            return { actions: [{ type: 'resolve', doubt: Number(open), text: 'UTF-8 confirmed.' }] };
          }
          return plan({ ...assignment('a', 'dev'), detail: turn.prompt.includes(details) ? details : 'Build export' });
        }
        return undefined;
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Build export');
      await until(subject, () => transport.turns.some(({ handle }) => handle === 'dev'));
      const original = work('a');
      if (state === 'committed') file(original.directory, 'partial', 'keep this');
      else writeFileSync(join(original.directory, 'partial'), 'keep this');
      subject.say(team, details, { taskId });
      await until(subject, () => store.item(original.itemId)?.detail === details);
      expect(store.deliveries('running').some(({ itemId }) => itemId === original.itemId)).toBe(true);
      transport.finish('dev', { say: 'The first part is ready.', actions: [
        { type: 'done', summary: 'Export skeleton' }, { type: 'doubt', text: doubt },
        { type: 'notify', to: 'lead', text: notice }, { type: 'ask_user', text: 'Use the old format?' },
      ] });
      await until(subject, () => transport.turns.filter(({ handle }) => handle === 'dev').length === 2);
      const messages = store.taskMessages(taskId);
      expect(messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'message', text: 'The first part is ready.', payload: { summary: 'Export skeleton' } }),
        expect.objectContaining({ kind: 'doubt', text: doubt, payload: { open: true }, itemId: original.itemId }),
        expect.objectContaining({ kind: 'notify', text: notice, to: store.members(team.id)[0].id, itemId: original.itemId }),
      ]));
      expect(messages.some(({ kind }) => kind === 'done')).toBe(false);
      expect(transport.turns.filter(({ handle }) => handle === 'dev')[1].prompt).toContain(details);
      expect(work('a')).toMatchObject({ id: original.id, directory: original.directory, branch: original.branch, base: original.base });
      expect(readFileSync(join(original.directory, 'partial'), 'utf8')).toBe('keep this');
      expect(store.openMessages(taskId, 'question')).toEqual([]);
      file(original.directory, 'partial', 'keep this and add headers');
      transport.finish('dev', done);
      await settle(subject);
      expect(task().phase).toBe('done');
      expect(readFileSync(join(summary().directory, 'partial'), 'utf8')).toBe('keep this and add headers');
    });

    it.each(['running', 'sending'] as const)('cancels a superseded %s review and reviews the amended work on the same branch', async (state) => {
      const details = 'Add a blank header';
      const transport = new GitTransport((turn) => {
        if (isAccept(turn)) return approve;
        if (turn.handle !== 'lead') return undefined;
        if (isReport(turn)) return report;
        return plan({ ...assignment('a', 'dev', [], true), detail: turn.prompt.includes(details) ? details : 'Build export' });
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Build export');
      await until(subject, () => transport.turns.some(({ handle }) => handle === 'dev'));
      const original = work('a');
      file(original.directory, 'export', 'original');
      transport.finish('dev', done);
      let release = () => {}, sending: Promise<void> | undefined;
      if (state === 'sending') {
        await until(subject, () => store.deliveries('queued').some(({ purpose }) => purpose === 'review'));
        let sent!: () => void;
        const started = new Promise<void>((resolve) => { sent = resolve; });
        const hold = new Promise<void>((resolve) => { release = resolve; });
        const start = transport.start.bind(transport);
        transport.start = async (...args) => {
          const result = await start(...args);
          if (args[2].includes('You are @reviewer,')) { sent(); await hold; }
          return result;
        };
        sending = subject.tick();
        await started;
      } else await until(subject, () => store.deliveries('running').some(({ purpose }) => purpose === 'review'));
      const oldReview = store.deliveries(state).find(({ purpose }) => purpose === 'review')!;
      const originalReviewSession = transport.turns.find(({ handle }) => handle === 'reviewer')!.sessionId;
      try {
        subject.say(team, details, { taskId });
        await until(subject, () => transport.turns.filter(({ handle }) => handle === 'dev').length === 2);
        expect(store.delivery(oldReview.id)?.status).toBe('dropped');
        expect(work('a')).toMatchObject({ id: original.id, directory: original.directory, branch: original.branch, base: original.base });
        expect(readFileSync(join(original.directory, 'export'), 'utf8')).toBe('original');
        file(original.directory, 'export', 'amended');
        transport.finish('dev', done);
        await until(subject, () => store.deliveries('queued').some(({ purpose }) => purpose === 'review'));
        if (state === 'sending') {
          await subject.tick();
          expect(transport.turns.filter(({ handle }) => handle === 'reviewer')).toHaveLength(1);
        }
      } finally {
        release();
        await sending;
      }
      expect(transport.interrupted).toEqual([originalReviewSession]);
      await until(subject, () => transport.turns.filter(({ handle }) => handle === 'reviewer').length === 2);
      transport.finish('reviewer', approve);
      await settle(subject);
      expect(readFileSync(join(summary().directory, 'export'), 'utf8')).toBe('amended');
      expect(store.item(original.itemId)?.rounds).toBe(0);
    });

    it('integrates with an older merge-tree and cleans up the detached worktree', async () => {
      const transport = new GitTransport((turn) => {
        if (isAccept(turn)) return approve;
        if (turn.handle === 'lead') return isReport(turn) ? report : plan(assignment('a', 'dev'));
        return undefined;
      });
      const shell = transport.shell.bind(transport);
      transport.shell = async (serverId, sessionId, command) => {
        if (command.includes('git_here merge-tree --write-tree')) {
          return oldMergeTreeError;
        }
        return shell(serverId, sessionId, command);
      };
      const subject = engine(transport);
      subject.say(team, 'Integrate with older Git');
      await until(subject, () => transport.turns.some(({ handle }) => handle === 'dev'));
      file(work('a').directory, 'older', 'merged');
      transport.finish('dev', done);
      await settle(subject);
      expect(task().phase).toBe('done');
      expect(readFileSync(join(summary().directory, 'older'), 'utf8')).toBe('merged');
      expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain('gate-team-merge.');
    });

    it.each(['lock', 'detached worktree'])('clears the integration %s after a local shell timeout', async (resource) => {
      const transport = new GitTransport((turn) => turn.handle === 'lead' ? plan(assignment('a', 'dev')) : undefined);
      const subject = engine(transport);
      subject.say(team, 'Build it');
      await until(subject, () => store.deliveries('running').some(({ purpose }) => purpose === 'work'));
      const entry = work('a');
      const delivery = store.deliveries('running').find(({ purpose }) => purpose === 'work')!;
      const workspace = summary().directory;
      const head = git(workspace, 'rev-parse', 'HEAD');
      const privateGitDir = git(workspace, 'rev-parse', '--absolute-git-dir');
      const lock = join(privateGitDir, 'gate-integration.lock');
      const source = join(entry.directory, 'new');
      file(entry.directory, 'new', 'new work');
      const temp = join(scratch, 'integration-tmp');
      const bin = join(scratch, 'integration-bin');
      const ready = join(scratch, 'git-started');
      mkdirSync(temp);
      mkdirSync(bin);
      const nativeGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
      const slowCommand = resource === 'lock' ? ' status --porcelain ' : ' merge --no-commit ';
      writeFileSync(join(bin, 'git'), `#!/bin/sh
case " $* " in
  *${quote(slowCommand)}*)
    : > ${quote(ready)}
    exec sleep 4
    ;;
esac
exec ${quote(nativeGit)} "$@"
`, { mode: 0o755 });

      vi.stubEnv('SHELL', testShell);
      const local = connectLocal();
      let timedOut = false;
      transport.shell = async (_serverId, _sessionId, command) => {
        if (command.includes('git_here merge-tree --write-tree')) return oldMergeTreeError;
        const result = await runShell(local, repo, `export PATH=${quote(bin)}:"$PATH" TMPDIR=${quote(temp)}\n${command}`, 800);
        timedOut ||= result.timedOut;
        return { ...result, exitCode: result.exitCode ?? 128 };
      };
      try {
        const integration = new IntegrationGit(transport, { ...entry, sessionId: delivery.sessionId });
        const command = resource === 'lock' ? integration.head() : integration.prepare(head, git(entry.directory, 'rev-parse', 'HEAD'), 'Integrate');
        await expect(command).rejects.toThrow();
        expect(timedOut).toBe(true);
        expect(existsSync(ready)).toBe(true);
        await expect.poll(() => [existsSync(lock), readdirSync(temp)], { timeout: 1200 }).toEqual([false, []]);
        expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(temp);
        expect(git(workspace, 'rev-parse', 'HEAD')).toBe(head);
        expect(readFileSync(source, 'utf8')).toBe('new work');
      } finally {
        local.end();
        vi.unstubAllEnvs();
      }
    });

    it('creates and reuses a member worktree using only Gate 1.10.8 routes', async () => {
      const native = new GitTransport((turn) => {
        if (isAccept(turn)) return approve;
        if (turn.handle === 'lead') return isReport(turn) ? report : plan(assignment('a', 'dev'), assignment('b', 'dev', ['a']));
        const key = turn.prompt.includes('assignment [b]') ? 'b' : 'a';
        file(work(key).directory, key, key);
        return done;
      });
      const modes: string[] = [];
      const checkout: string[] = [];
      const gateways = {
        async monitor() { return { servers: native.list }; },
        async call(serverId: string, route: string, body?: { cwd: string; mode: string; branch: string; directory: string; head: string;
          fromBranch: string | null; command: string; text: string; prompt: string }) {
          const path = new URL(route, 'http://127.0.0.1');
          if (path.pathname === '/git/worktrees') return { value: await native.worktrees(serverId, path.searchParams.get('cwd')!) };
          if (path.pathname === '/git/branches') {
            modes.push(body!.mode);
            if (body!.mode !== 'worktree') throw new Error('Choose a new branch or worktree.');
            // Simulate an older Gate 1.10.8 / 0b632ce account Gate whose SessionGit runs git worktree add
            // under umask 022 without any `.gate-worktrees` guard.
            const legacyAdd = spawnSync('/bin/sh', ['-c', `umask 022 && git -C ${quote(body!.cwd)} worktree add -b ${quote(body!.branch)} -- ${quote(body!.directory)} HEAD`], { encoding: 'utf8' });
            if (legacyAdd.status !== 0) throw new Error(legacyAdd.stderr.trim() || 'legacy worktree add failed');
            return { value: null };
          }
          if (path.pathname === '/sessions') {
            const { sessionId } = await native.start(serverId, body!.cwd, body!.prompt);
            return { value: { session: { id: sessionId } } };
          }
          const [, , sessionId, action] = path.pathname.split('/');
          if (action === 'input') { await native.send(serverId, sessionId, body!.text); return { value: {} }; }
          if (action === 'rename') return { value: null };
          if (action === 'shell') {
            if (body!.command.includes('git_here checkout')) checkout.push(sessionId);
            return { value: await native.shell(serverId, sessionId, body!.command) };
          }
          if (!action && sessionId) {
            const details = await native.read(serverId, sessionId);
            return { value: { ...details, requests: [], session: { cwd: details.cwd, state: details.busy ? 'running' : 'idle' } } };
          }
          throw new Error(`Unexpected route: ${route}`);
        },
      };
      const transport = createTeamTransport({ monitor: () => ({ servers: [] }) } as unknown as AgentService, gateways as unknown as Gateways);
      const subject = engine(transport);
      subject.say(team, 'Use the old owner Gate');
      await settle(subject);
      expect(task().phase).toBe('done');
      expect(modes).toEqual(['worktree', 'worktree']);
      expect(checkout).toEqual([native.turns.find(({ handle }) => handle === 'dev')!.sessionId]);
      expect(work('b').directory).toBe(work('a').directory);
      expect(work('a').directory).toBe(`${summary().directory}-${work('a').memberId.slice(0, 8)}`);
      expect(work('b').branch).toBe(`team-work/${task().number}-${task().id.slice(0, 4)}-${work('b').itemId.slice(0, 8)}`);
      expect(statSync(join(scratch, '.gate-worktrees')).mode & 0o777).toBe(0o700);
    });

    it('enforces .gate-worktrees guards against older remote account Gates and blocks when unverifiable', async () => {
      const head = git(repo, 'rev-parse', 'HEAD');
      const container = join(scratch, '.gate-worktrees');
      const worktreeDir = join(container, 'repo-team-9-abcd');
      let branchCalls = 0;
      let sessions: Session[] = [{ id: 'existing-sess', name: 's', cwd: repo, preview: '', updatedAt: 1, state: 'idle', canInput: true }];

      const oldGateways = {
        async monitor() { return { servers: [server('remote', 'claude', { sessions })] }; },
        async call(_serverId: string, route: string, body?: { cwd?: string; mode?: string; branch?: string; directory?: string; command?: string }) {
          const path = new URL(route, 'http://127.0.0.1');
          if (path.pathname === '/git/branches') {
            if (body!.mode !== 'worktree') throw new Error('Choose a new branch or worktree.');
            branchCalls++;
            // Authentic old SessionGit (0b632ce): umask 022, NO container guard.
            const res = spawnSync('/bin/sh', ['-c', `umask 022 && git -C ${quote(body!.cwd!)} worktree add -b ${quote(body!.branch!)} -- ${quote(body!.directory!)} HEAD`], { encoding: 'utf8' });
            if (res.status !== 0) throw new Error(res.stderr.trim() || 'legacy worktree add failed');
            return { value: null };
          }
          if (path.pathname === '/sessions/existing-sess/shell') {
            const res = spawnSync('/bin/sh', ['-c', `umask 022 && ${body!.command!}`], { cwd: repo, encoding: 'utf8', env: { ...process.env, POSIXLY_CORRECT: '1' } });
            return { value: { stdout: res.stdout, stderr: res.stderr, exitCode: res.status, timedOut: false, truncated: false } };
          }
          throw new Error(`Unexpected route: ${route}`);
        },
      };
      const transport = createTeamTransport({ monitor: () => ({ servers: [] }) } as unknown as AgentService, oldGateways as unknown as Gateways);

      // 1. Old remote Gate with a symlink at .gate-worktrees: rejected via session shell, /git/branches never called.
      const outside = join(scratch, 'outside-old');
      mkdirSync(outside);
      symlinkSync(outside, container);
      await expect(transport.addWorktree('remote', repo, 'team/9-abcd', worktreeDir, { head, branch: 'main' })).rejects.toThrow(/symbolic link/i);
      expect(branchCalls).toBe(0);
      expect(existsSync(join(outside, 'repo-team-9-abcd'))).toBe(false);

      // 2. Old remote Gate with NO sessions at all: explicitly blocked rather than falling back to unguarded `worktree`.
      sessions = [];
      await expect(transport.addWorktree('remote', repo, 'team/9-abcd', worktreeDir, { head, branch: 'main' })).rejects.toThrow(/older remote Gate|verify/i);
      expect(branchCalls).toBe(0);
      expect(existsSync(join(outside, 'repo-team-9-abcd'))).toBe(false);

      // 3. Old remote Gate with an existing session and clean parent under umask 022: container gets 0700 and worktree succeeds.
      rmSync(container);
      sessions = [{ id: 'existing-sess', name: 's', cwd: repo, preview: '', updatedAt: 1, state: 'idle', canInput: true }];
      await transport.addWorktree('remote', repo, 'team/9-abcd', worktreeDir, { head, branch: 'main' });
      expect(branchCalls).toBe(1);
      expect(statSync(container).mode & 0o777).toBe(0o700);
      expect(existsSync(join(worktreeDir, '.git'))).toBe(true);

      // 4. Updated remote Gate with 0 sessions accepts `guarded-worktree` and enforces 0700 via its own SessionGit.
      const newGateways = {
        async monitor() { return { servers: [server('remote-new', 'claude', { sessions: [] })] }; },
        async call(_serverId: string, route: string, body?: { cwd?: string; mode?: string; branch?: string; directory?: string; head?: string; fromBranch?: string | null }) {
          const path = new URL(route, 'http://127.0.0.1');
          if (path.pathname === '/git/branches' && body!.mode === 'guarded-worktree') {
            await new SessionGit(async (command) => {
              const res = spawnSync('/bin/sh', ['-c', `umask 022 && ${command}`], { cwd: body!.cwd!, encoding: 'utf8', env: { ...process.env, POSIXLY_CORRECT: '1' } });
              return { stdout: res.stdout, stderr: res.stderr, exitCode: res.status, timedOut: false, truncated: false };
            }).addWorktree(body!.branch!, body!.directory!, { head: body!.head!, branch: body!.fromBranch! });
            return { value: null };
          }
          throw new Error(`Unexpected route: ${route} (${body?.mode})`);
        },
      };
      const newTransport = createTeamTransport({ monitor: () => ({ servers: [] }) } as unknown as AgentService, newGateways as unknown as Gateways);
      const secondWorktree = join(container, 'repo-team-10-efgh');
      await newTransport.addWorktree('remote-new', repo, 'team/10-efgh', secondWorktree, { head, branch: 'main' });
      expect(statSync(container).mode & 0o777).toBe(0o700);
      expect(existsSync(join(secondWorktree, '.git'))).toBe(true);
    });

    it('serializes container cleanup against older remote Gate creation and workspace restoration', async () => {
      const head = git(repo, 'rev-parse', 'HEAD');
      const container = join(scratch, '.gate-worktrees');
      mkdirSync(container, { mode: 0o700 });
      const remoteServer = server('remote', 'claude', {
        sessions: [{ id: 'existing-sess', name: 's', cwd: repo, preview: '', updatedAt: 1, state: 'idle', canInput: true }],
      });
      const endpoint = endpointOf(remoteServer);
      const remoteTeam = store.createTeam('Remote', 'Goal', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'remote', cwd: repo },
        { handle: 'dev', role: 'developer', duty: 'Code', serverId: 'remote', cwd: repo },
      ]);
      const [lead] = store.members(remoteTeam.id);
      store.saveSession(lead.id, { serverId: 'remote', cwd: repo, sessionId: 'existing-sess', told: { team: '', turns: 0, images: [] } });

      const oldTask = store.createTask(remoteTeam.id, 'Expired hidden task', 10);
      const oldSuffix = `${oldTask.number}-${oldTask.id.slice(0, 4)}`;
      const oldBranch = `team/${oldSuffix}`;
      const oldDir = join(container, `repo-team-${oldSuffix}`);
      git(repo, 'worktree', 'add', '-b', oldBranch, '--', oldDir, 'HEAD');
      const oldWorkspace = { serverId: 'remote', endpoint, root: repo, directory: oldDir, branch: oldBranch, base: head };
      const now = Date.now();
      store.updateTask(oldTask.id, { phase: 'done', finishedAt: now - 2 * 60 * 60_000, workspaces: [oldWorkspace] });
      store.addMessage({ teamId: remoteTeam.id, taskId: oldTask.id, from: lead.id, kind: 'report', text: 'Done', payload: { workspaces: [oldWorkspace] } });

      const newTask = store.createTask(remoteTeam.id, 'New hidden task', 10);
      const newSuffix = `${newTask.number}-${newTask.id.slice(0, 4)}`;
      const newBranch = `team/${newSuffix}`;
      const newDir = join(container, `repo-team-${newSuffix}`);

      const events: string[] = [];
      let cleanupPromise: Promise<void> | undefined;
      let releaseCleanup: (() => void) | undefined;
      let holdCleanup = false;
      let cleanupEntered: (() => void) | undefined;
      const cleanupEnteredPromise = new Promise<void>((resolve) => { cleanupEntered = resolve; });

      const oldGateways = {
        async monitor() { return { servers: [remoteServer] }; },
        async call(_serverId: string, route: string, body?: { cwd?: string; mode?: string; branch?: string; directory?: string; command?: string }) {
          const path = new URL(route, 'http://127.0.0.1');
          if (path.pathname === '/git/branches') {
            if (body!.mode !== 'worktree') throw new Error('Choose a new branch or worktree.');
            events.push('branches');
            // Authentic old SessionGit (0b632ce): umask 022, NO container guard.
            const res = spawnSync('/bin/sh', ['-c', `umask 022 && git -C ${quote(body!.cwd!)} worktree add -b ${quote(body!.branch!)} -- ${quote(body!.directory!)} HEAD`], { encoding: 'utf8' });
            if (res.status !== 0) throw new Error(res.stderr.trim() || 'legacy worktree add failed');
            return { value: null };
          }
          if (path.pathname === '/sessions/existing-sess/shell') {
            const cmd = body!.command!;
            if (cmd.includes('repo worktree remove')) {
              if (holdCleanup) {
                events.push('cleanup-start');
                cleanupEntered!();
                await new Promise<void>((resolve) => { releaseCleanup = resolve; });
                const res = spawnSync('/bin/sh', ['-c', `umask 022 && ${cmd}`], { cwd: repo, encoding: 'utf8', env: { ...process.env, POSIXLY_CORRECT: '1' } });
                events.push('cleanup-end');
                return { value: { stdout: res.stdout, stderr: res.stderr, exitCode: res.status, timedOut: false, truncated: false } };
              }
              events.push('cleanup-remove');
              const res = spawnSync('/bin/sh', ['-c', `umask 022 && ${cmd}`], { cwd: repo, encoding: 'utf8', env: { ...process.env, POSIXLY_CORRECT: '1' } });
              return { value: { stdout: res.stdout, stderr: res.stderr, exitCode: res.status, timedOut: false, truncated: false } };
            }
            if (cmd.includes('repo worktree add')) {
              events.push('restore');
              const res = spawnSync('/bin/sh', ['-c', `umask 022 && ${cmd}`], { cwd: repo, encoding: 'utf8', env: { ...process.env, POSIXLY_CORRECT: '1' } });
              return { value: { stdout: res.stdout, stderr: res.stderr, exitCode: res.status, timedOut: false, truncated: false } };
            }
            const res = spawnSync('/bin/sh', ['-c', `umask 022 && ${cmd}`], { cwd: repo, encoding: 'utf8', env: { ...process.env, POSIXLY_CORRECT: '1' } });
            events.push('prepare');
            // Trigger cleanup for the expired task in the exact window between container verification and /git/branches.
            cleanupPromise = cleanup.tick(now);
            await new Promise((resolve) => setTimeout(resolve, 30));
            // Cleanup must wait for the container lock instead of deleting oldDir and the container mid-create.
            expect(events).toEqual(['prepare']);
            expect(existsSync(oldDir)).toBe(true);
            return { value: { stdout: res.stdout, stderr: res.stderr, exitCode: res.status, timedOut: false, truncated: false } };
          }
          throw new Error(`Unexpected route: ${route}`);
        },
      };

      const transport = createTeamTransport({ monitor: () => ({ servers: [] }) } as unknown as AgentService, oldGateways as unknown as Gateways);
      const cleanup = new TeamCleanup(store, transport, () => {}, () => false);

      await transport.addWorktree('remote', repo, newBranch, newDir, { head, branch: 'main' });
      await cleanupPromise;

      expect(events).toEqual(['prepare', 'branches', 'cleanup-remove']);
      expect(existsSync(join(newDir, '.git'))).toBe(true);
      expect(existsSync(oldDir)).toBe(false);
      expect(statSync(container).mode & 0o777).toBe(0o700);

      // Reverse interleaving: cleanup removes the last worktree and empty container while restore starts concurrently.
      const newWorkspace = { serverId: 'remote', endpoint, root: repo, directory: newDir, branch: newBranch, base: head };
      store.updateTask(newTask.id, { phase: 'done', finishedAt: now - 2 * 60 * 60_000, workspaces: [newWorkspace] });
      store.addMessage({ teamId: remoteTeam.id, taskId: newTask.id, from: lead.id, kind: 'report', text: 'Done', payload: { workspaces: [newWorkspace] } });

      events.length = 0;
      holdCleanup = true;
      const secondCleanup = new TeamCleanup(store, transport, () => {}, () => false);
      const secondCleanupPromise = secondCleanup.tick(now);
      await cleanupEnteredPromise;

      const restorePromise = restoreWorkspace(store, transport, store.task(oldTask.id)!, oldWorkspace, 'remote');
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(events).toEqual(['cleanup-start']);

      releaseCleanup!();
      await Promise.all([secondCleanupPromise, restorePromise]);

      expect(events).toEqual(['cleanup-start', 'cleanup-end', 'restore']);
      expect(existsSync(newDir)).toBe(false);
      expect(existsSync(join(oldDir, '.git'))).toBe(true);
      expect(statSync(container).mode & 0o777).toBe(0o700);
    });

    it('rechecks live sessions, member directories, and task state inside the container lock and bounds in-lock queries', async () => {
      const head = git(repo, 'rev-parse', 'HEAD');
      const container = join(scratch, '.gate-worktrees');
      mkdirSync(container, { mode: 0o700 });
      const now = Date.now();
      const endpoint = endpointOf(server('remote', 'claude'));

      const setupExpired = (label: string) => {
        const t = store.createTeam(`Team ${label}`, 'Goal', [
          { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'remote', cwd: repo },
          { handle: 'dev', role: 'developer', duty: 'Code', serverId: 'remote', cwd: repo },
        ]);
        const [lead] = store.members(t.id);
        store.saveSession(lead.id, { serverId: 'remote', cwd: repo, sessionId: `sess-${label}`, told: { team: '', turns: 0, images: [] } });
        const taskRow = store.createTask(t.id, `Task ${label}`, 10);
        const suffix = `${taskRow.number}-${taskRow.id.slice(0, 4)}`;
        const branch = `team/${suffix}`;
        const dir = join(container, `repo-team-${suffix}`);
        git(repo, 'worktree', 'add', '-b', branch, '--', dir, 'HEAD');
        const workspace = { serverId: 'remote', endpoint, root: repo, directory: dir, branch, base: head };
        store.updateTask(taskRow.id, { phase: 'done', finishedAt: now - 2 * 60 * 60_000, workspaces: [workspace] });
        store.addMessage({ teamId: t.id, taskId: taskRow.id, from: lead.id, kind: 'report', text: 'Done', payload: { workspaces: [workspace] } });
        return { team: t, lead, task: store.task(taskRow.id)!, workspace, dir };
      };

      const runShellCmd = (command: string) => {
        const res = spawnSync('/bin/sh', ['-c', `umask 022 && ${command}`], { cwd: repo, encoding: 'utf8', env: { ...process.env, POSIXLY_CORRECT: '1' } });
        return { stdout: res.stdout, stderr: res.stderr, exitCode: res.status, timedOut: false, truncated: false };
      };

      // Helper: hold the container lock while cleanup.tick() starts, mutate state during the wait, then release.
      const runWhileLocked = async (cleanup: TeamCleanup, mutate: () => void) => {
        let release!: () => void;
        let entered!: () => void;
        const enteredPromise = new Promise<void>((resolve) => { entered = resolve; });
        const hold = withWorktreeContainerLock(endpoint, container, async () => {
          entered();
          await new Promise<void>((resolve) => { release = resolve; });
        });
        await enteredPromise;
        const cleaning = cleanup.tick(now);
        await new Promise((resolve) => setTimeout(resolve, 25));
        mutate();
        release();
        await Promise.all([hold, cleaning]);
      };

      // 1. Another session starts running in the old directory (visible or hidden under filters) while cleanup waits for the container lock.
      {
        const { dir, task: expired } = setupExpired('busy-session');
        let sessions: Session[] = [{ id: 'sess-busy-session', name: 's', cwd: repo, preview: '', updatedAt: 1, state: 'idle', canInput: true }];
        const transport = {
          servers: async () => [server('remote', 'claude', { sessions })],
          shell: async (_id: string, _sid: string, command: string) => runShellCmd(command),
        } as unknown as TeamTransport;
        const cleanup = new TeamCleanup(store, transport, () => {}, () => false);
        await runWhileLocked(cleanup, () => {
          sessions = [...sessions, { id: 'user-opened', name: 'u', cwd: dir, preview: '', updatedAt: 2, state: 'running', canInput: true }];
        });
        expect(existsSync(join(dir, '.git'))).toBe(true);
        expect(store.cleanupCandidates(now - 60 * 60_000).some((entry) => entry.id === expired.id)).toBe(true);
        git(repo, 'worktree', 'remove', '--', dir);
        store.cleanupComplete(expired.id, expired.finishedAt!);
      }
      {
        const { dir, task: expired } = setupExpired('hidden-session');
        let unfiltered = [repo];
        const transport = {
          servers: async () => [server('remote', 'claude', { sessions: [], hasFilters: true })],
          unfilteredDirectories: async () => unfiltered,
          shell: async (_id: string, _sid: string, command: string) => runShellCmd(command),
        } as unknown as TeamTransport;
        const cleanup = new TeamCleanup(store, transport, () => {}, () => false);
        await runWhileLocked(cleanup, () => { unfiltered = [repo, dir]; });
        expect(existsSync(join(dir, '.git'))).toBe(true);
        expect(store.cleanupCandidates(now - 60 * 60_000).some((entry) => entry.id === expired.id)).toBe(true);
        git(repo, 'worktree', 'remove', '--', dir);
        store.cleanupComplete(expired.id, expired.finishedAt!);
      }

      // 2. A new member using the old directory as its cwd is added while cleanup waits for the container lock.
      {
        const { dir, task: expired, team: expiredTeam } = setupExpired('new-member');
        const transport = {
          servers: async () => [server('remote', 'claude', { sessions: [] })],
          shell: async (_id: string, _sid: string, command: string) => runShellCmd(command),
        } as unknown as TeamTransport;
        const cleanup = new TeamCleanup(store, transport, () => {}, () => false);
        let addedId = '';
        await runWhileLocked(cleanup, () => {
          addedId = store.addMember(expiredTeam.id, { handle: 'helper', role: 'developer', duty: 'Reuse dir', serverId: 'remote', cwd: dir }).id;
        });
        expect(existsSync(join(dir, '.git'))).toBe(true);
        expect(store.cleanupCandidates(now - 60 * 60_000).some((entry) => entry.id === expired.id)).toBe(true);
        store.updateMember(addedId, { removed: true });
        git(repo, 'worktree', 'remove', '--', dir);
        store.cleanupComplete(expired.id, expired.finishedAt!);
      }

      // 3. Follow-up work is queued for the task while cleanup waits for the container lock.
      {
        const { dir, task: expired, lead } = setupExpired('followup');
        let shellCalls = 0;
        const transport = {
          servers: async () => [server('remote', 'claude', { sessions: [] })],
          shell: async (_id: string, _sid: string, command: string) => { shellCalls++; return runShellCmd(command); },
        } as unknown as TeamTransport;
        const cleanup = new TeamCleanup(store, transport, () => {}, () => false);
        let queuedId = '';
        await runWhileLocked(cleanup, () => {
          store.updateTask(expired.id, { phase: 'working', finishedAt: undefined });
          queuedId = store.addDelivery({ teamId: expired.teamId, taskId: expired.id, memberId: lead.id, purpose: 'lead', event: 'Follow-up work' }).id;
        });
        expect(shellCalls).toBe(0);
        expect(existsSync(join(dir, '.git'))).toBe(true);
        store.updateDelivery(queuedId, { status: 'dropped' });
        git(repo, 'worktree', 'remove', '--', dir);
        store.updateTask(expired.id, { phase: 'cancelled' });
      }

      // 4. In-lock session/directory read fails (rejects or loses connection): must not delete and must defer.
      {
        const { dir, task: expired } = setupExpired('read-fail');
        let failReads = false;
        const transport = {
          servers: async () => {
            if (failReads) throw new Error('Connection lost');
            return [server('remote', 'claude', { sessions: [], hasFilters: true })];
          },
          unfilteredDirectories: async () => [repo],
          shell: async (_id: string, _sid: string, command: string) => runShellCmd(command),
        } as unknown as TeamTransport;
        const cleanup = new TeamCleanup(store, transport, () => {}, () => false);
        await runWhileLocked(cleanup, () => { failReads = true; });
        expect(existsSync(join(dir, '.git'))).toBe(true);
        expect(store.cleanupCandidates(now - 60 * 60_000).some((entry) => entry.id === expired.id)).toBe(true);
        git(repo, 'worktree', 'remove', '--', dir);
        store.cleanupComplete(expired.id, expired.finishedAt!);
      }

      // 5. In-lock query timeout aborts cleanup and releases the container lock so a new task can proceed.
      {
        const { dir, task: expired } = setupExpired('query-timeout');
        let enteredServers!: () => void;
        const enteredServersPromise = new Promise<void>((resolve) => { enteredServers = resolve; });
        const transport = {
          servers: async () => {
            enteredServers();
            return await new Promise<MonitorServer[]>(() => {});
          },
          shell: async (_id: string, _sid: string, command: string) => runShellCmd(command),
        } as unknown as TeamTransport;
        const cleanup = new TeamCleanup(store, transport, () => {}, () => false, 40);
        const cleaning = cleanup.tick(now);
        await enteredServersPromise;
        const newTaskResult = await Promise.race([
          withWorktreeContainerLock(endpoint, container, async () => 'proceeded'),
          new Promise<string>((resolve) => setTimeout(() => resolve('timed-out'), 500)),
        ]);
        await cleaning;
        expect(newTaskResult).toBe('proceeded');
        expect(existsSync(join(dir, '.git'))).toBe(true);
        expect(store.cleanupCandidates(now - 60 * 60_000).some((entry) => entry.id === expired.id)).toBe(true);
        git(repo, 'worktree', 'remove', '--', dir);
        store.cleanupComplete(expired.id, expired.finishedAt!);
      }

      // 6. Rule 5: while cleanup holds removing inside the lock, TeamEngine defers follow-up work until removal completes and then restores cleanly.
      {
        const native = new GitTransport((turn) => {
          if (turn.handle === 'lead') return isReport(turn) ? report : plan(assignment('followup', 'dev'));
          if (isAccept(turn) || turn.handle === 'reviewer') return approve;
          file(store.taskWork(expiredId).at(-1)!.directory, 'followup.txt', 'after-cleanup');
          return done;
        });
        const [lead] = store.members(team.id);
        native.sessions.set('lead-sess', { cwd: repo, serverId: lead.serverId, items: [], busy: false, handle: 'lead' });
        store.saveSession(lead.id, { serverId: lead.serverId, cwd: repo, sessionId: 'lead-sess', told: { team: '', turns: 0, images: [] } });
        const expired = store.createTask(team.id, 'Initial work', 10);
        const expiredId = expired.id;
        const suffix = `${expired.number}-${expired.id.slice(0, 4)}`;
        const branch = `team/${suffix}`;
        const dir = join(container, `repo-team-${suffix}`);
        git(repo, 'worktree', 'add', '-b', branch, '--', dir, 'HEAD');
        const ws = { serverId: lead.serverId, endpoint: endpointOf(native.list[0]), root: repo, directory: dir, branch, base: head };
        store.updateTask(expired.id, { phase: 'done', finishedAt: now - 2 * 60 * 60_000, workspaces: [ws] });
        store.addMessage({ teamId: team.id, taskId: expired.id, from: lead.id, kind: 'report', text: 'Done', payload: { workspaces: [ws] } });

        let enteredRemove!: () => void;
        let releaseRemove!: () => void;
        const enteredRemovePromise = new Promise<void>((resolve) => { enteredRemove = resolve; });
        const origShell = native.shell.bind(native);
        let held = false;
        native.shell = async (serverId, sessionId, command) => {
          if (!held && command.includes('worktree remove')) {
            held = true;
            enteredRemove();
            await new Promise<void>((resolve) => { releaseRemove = resolve; });
          }
          return origShell(serverId, sessionId, command);
        };

        const subject = engine(native);
        const cleanupTick = subject.tick(now);
        await enteredRemovePromise;

        // Enqueue follow-up work while cleanup holds `removing` inside the lock.
        subject.say(team, 'Add follow-up change', { taskId: expired.id });
        await subject.tick(now + 100);
        expect(subject.busy).toBe(true);
        expect(native.turns).toHaveLength(0);
        expect(subject.activity(team.id)).toContainEqual(expect.objectContaining({
          taskId: expired.id, state: 'queued', note: 'is waiting for workspace cleanup to finish',
        }));

        releaseRemove();
        await cleanupTick;
        expect(existsSync(dir)).toBe(false);

        await settle(subject);
        expect(store.task(expired.id)?.phase).toBe('done');
        expect(existsSync(join(dir, '.git'))).toBe(true);
        expect(readFileSync(join(dir, 'followup.txt'), 'utf8')).toBe('after-cleanup');
        expect(statSync(container).mode & 0o777).toBe(0o700);
      }
    });

    it('uses a suffix when an unchecked-out branch already owns the short name', async () => {
      const transport = new GitTransport((turn) => turn.handle === 'lead' ? plan(assignment('a', 'dev')) : undefined);
      const add = transport.addWorktree.bind(transport);
      let occupied: string | undefined;
      transport.addWorktree = async (serverId, cwd, branch, directory, base) => {
        if (!occupied && branch.startsWith('team-work/')) {
          occupied = branch;
          git(repo, 'branch', occupied);
        }
        return add(serverId, cwd, branch, directory, base);
      };
      const subject = engine(transport);
      subject.say(team, 'Avoid an existing local branch');
      await until(subject, () => transport.turns.some(({ handle }) => handle === 'dev'));
      expect(work('a').branch).toBe(`${occupied}-2`);
      expect(git(repo, 'rev-parse', occupied!)).toBe(git(repo, 'rev-parse', 'main'));
      expect(store.openMessages(task().id, 'question')).toEqual([]);
    });

    it('holds an independent assignment for the member until review and integration finish', async () => {
      const transport = new GitTransport((turn) => turn.handle === 'lead'
        ? plan(assignment('a', 'dev', [], true), assignment('b', 'dev')) : undefined);
      const subject = engine(transport);
      subject.say(team, 'Do two assignments');
      await until(subject, () => transport.turns.some(({ handle }) => handle === 'dev'));
      file(work('a').directory, 'a', 'review this');
      transport.finish('dev', done);
      await until(subject, () => transport.turns.some(({ handle }) => handle === 'reviewer'));
      await subject.tick();
      expect(transport.turns.filter(({ handle }) => handle === 'dev')).toHaveLength(1);
      transport.finish('reviewer', approve);
      await until(subject, () => transport.turns.some(({ prompt }) => prompt.includes('assignment [b]')));
      expect(store.item(work('a').itemId)?.status).toBe('done');
      expect(readFileSync(join(work('b').directory, 'a'), 'utf8')).toBe('review this');
    });

    it('integrates a disputed branch after one lead decision across pauses and restart', async () => {
      let reviews = 0;
      const transport = new GitTransport(turn => {
        if (isAccept(turn)) return approve;
        if (isReport(turn)) return report;
        if (turn.handle === 'lead') return reviews === 3
          ? { actions: [{ type: 'accept', key: 'a', text: 'Covered by the integration test' }] }
          : plan(assignment('a', 'dev', [], true));
        if (turn.handle === 'reviewer') return { actions: [{ type: 'reject', reasons: ['Issue ' + ++reviews, 'Check ' + reviews] }] };
        return reviews ? { say: 'My explanation', actions: [{ type: 'done', summary: 'Already covered' }] } : undefined;
      });
      const subject = engine(transport);
      const [lead, dev] = store.members(team.id);
      subject.say(team, 'Check disputed work');
      await until(subject, () => transport.turns.some(({ handle }) => handle === 'dev'));
      file(work('a').directory, 'a', 'reviewed');
      transport.finish('dev', done);
      await until(subject, () => reviews === 3);
      store.updateMember(lead.id, { paused: true });
      store.updateMember(dev.id, { paused: true });
      await subject.tick();
      expect(store.openMessages(task().id, 'question')).toEqual([]);
      expect(store.deliveries('queued')).toMatchObject([{ purpose: 'lead' }]);
      store.updateTeam(team.id, { paused: true });
      store.updateMember(lead.id, { paused: false });
      const restarted = engine(transport);
      await restarted.tick();
      expect(store.deliveries('queued')).toHaveLength(1);
      store.updateTeam(team.id, { paused: false });
      store.updateMember(dev.id, { paused: false });
      await settle(restarted);
      const leaders = transport.turns.filter(t => t.handle === 'lead');
      expect(leaders).toHaveLength(3);
      expect(leaders[1].prompt).toMatch(/Already covered[\s\S]*Issue 1[\s\S]*Check 2[\s\S]*Issue 3/);
      expect(readFileSync(join(summary().directory, 'a'), 'utf8')).toBe('reviewed');
      expect(task().phase).toBe('done');
      expect(store.taskMessages(task().id).at(-1)?.payload.unverified?.join(' ')).toContain('Covered by the integration test');
    });

    it('leaves unexpected integration changes in place and defers to the lead before asking for a retry', async () => {
      const transport = new GitTransport((turn) => turn.handle === 'lead'
        ? (turn.prompt.includes('Integration of [a] paused') || turn.prompt.includes('Nobody is working')
          ? { say: 'I cannot fix that.' } : plan(assignment('a', 'dev'))) : undefined);
      const subject = engine(transport);
      subject.say(team, 'Build it');
      await until(subject, () => transport.turns.some(({ handle }) => handle === 'dev'));
      const entry = work('a');
      file(entry.directory, 'a', 'commit');
      transport.finish('dev', done);
      await until(subject, () => store.item(entry.itemId)?.status === 'merging');
      const unexpected = join(summary().directory, 'local');
      writeFileSync(unexpected, 'preserve');
      await until(subject, () => store.openMessages(task().id, 'question').length);
      const [question] = store.openMessages(task().id, 'question');
      expect(question.text).toContain('unexpected changes');
      expect(transport.turns.some(t => t.handle === 'lead' && t.prompt.includes('Integration of [a] paused'))).toBe(true);
      expect(readFileSync(unexpected, 'utf8')).toBe('preserve');
      expect(existsSync(join(summary().directory, 'a'))).toBe(false);
      renameSync(unexpected, join(scratch, 'saved-integration-local'));
      subject.answer(question.id, 'Try again');
      await until(subject, () => store.item(entry.itemId)?.status === 'done');
      expect(readFileSync(join(summary().directory, 'a'), 'utf8')).toBe('commit');
    });

    it.each(['stop', 'reassign', 'amend'])('preserves the original branch when a merge is changed by %s', async (action) => {
      const details = 'Add a blank header';
      const transport = new GitTransport((turn) => {
        if (isAccept(turn)) return approve;
        if (turn.handle === 'lead') {
          if (isReport(turn)) return report;
          return plan({ ...assignment('a', turn.prompt.includes('Change the owner') ? 'tester' : 'dev'),
            detail: turn.prompt.includes(details) ? details : 'Build export' });
        }
        if (turn.handle === 'tester') {
          expect(turn.prompt).toContain(original.branch);
          expect(existsSync(join(work('a').directory, 'old'))).toBe(false);
          file(work('a').directory, 'new', 'new owner');
          return done;
        }
        return undefined;
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Build it');
      await until(subject, () => store.deliveries('running').some(({ purpose }) => purpose === 'work'));
      const original = work('a');
      file(original.directory, 'old', 'old owner');
      const originalHead = git(original.directory, 'rev-parse', 'HEAD');
      transport.finish('dev', done);
      await until(subject, () => store.item(original.itemId)?.status === 'merging');
      let applied!: () => void, release!: () => void;
      const published = new Promise<void>((resolve) => { applied = resolve; });
      const hold = new Promise<void>((resolve) => { release = resolve; });
      const shell = transport.shell.bind(transport);
      let firstPublish = true;
      transport.shell = async (...args) => {
        const result = await shell(...args);
        if (firstPublish && args[2].includes('git_here merge --ff-only')) {
          firstPublish = false;
          applied();
          await hold;
        }
        return result;
      };
      const merging = subject.tick();
      try {
        await published;
        expect(existsSync(join(summary().directory, 'old'))).toBe(true);
        if (action === 'stop') await subject.cancel(taskId);
        else if (action === 'reassign') {
          subject.say(team, 'Change the owner', { taskId });
          await until(subject, () => store.item(original.itemId)?.assigneeId !== original.memberId);
        } else {
          subject.say(team, details, { taskId });
          await until(subject, () => store.item(original.itemId)?.detail === details);
          expect(store.item(original.itemId)?.status).toBe('waiting');
        }
      } finally {
        release();
        await merging;
      }
      if (action === 'amend') {
        await until(subject, () => transport.turns.filter(({ handle }) => handle === 'dev').length === 2);
        expect(existsSync(join(summary().directory, 'old'))).toBe(false);
        expect(work('a')).toMatchObject({ id: original.id, directory: original.directory, branch: original.branch, base: original.base });
        expect(git(repo, 'rev-parse', original.branch)).toBe(originalHead);
        file(original.directory, 'new', 'extra requirements');
        transport.finish('dev', done);
        await settle(subject);
        expect(task().phase).toBe('done');
        expect(readFileSync(join(summary().directory, 'old'), 'utf8')).toBe('old owner');
        expect(readFileSync(join(summary().directory, 'new'), 'utf8')).toBe('extra requirements');
      } else {
        await settle(subject);
        expect(git(repo, 'rev-parse', original.branch)).toBe(originalHead);
        expect(existsSync(join(summary().directory, 'old'))).toBe(false);
      }
      if (action === 'stop') expect(task().phase).toBe('cancelled');
      if (action === 'reassign') {
        expect(task().phase).toBe('done');
        expect(readFileSync(join(summary().directory, 'new'), 'utf8')).toBe('new owner');
      }
    });

    it('finishes legacy work in its shared checkout and waits for its review before integrating', async () => {
      const transport = new GitTransport((turn) => isAccept(turn) ? approve : turn.handle === 'lead' ? report : undefined);
      transport.list[1].host = 'review-host';
      const subject = engine(transport);
      const saved = store.createTask(team.id, 'Upgrade in place', 40);
      const [, dev, reviewer, tester] = store.members(team.id);
      const directory = join(scratch, 'repo-team-legacy');
      git(repo, 'worktree', 'add', '-b', 'team/legacy', directory);
      const base = git(repo, 'rev-parse', 'HEAD');
      file(directory, 'legacy', 'existing work');
      store.updateTask(saved.id, { phase: 'working', workspaces: [{
        serverId: dev.serverId, endpoint: JSON.stringify(['', 'h', 22, 'u']), root: repo, directory, branch: 'team/legacy', base,
      }] });
      const legacy = store.addItem(saved.id, { ...assignment('legacy', 'dev'), detail: '', assigneeId: dev.id, files: true });
      store.updateItem(legacy.id, { status: 'working', base, review: true });
      const next = store.addItem(saved.id, { ...assignment('next', 'tester'), detail: '', assigneeId: tester.id, files: true });
      store.updateItem(next.id, { status: 'working' });
      for (const item of [legacy, next]) store.addDelivery({ teamId: team.id, taskId: saved.id, itemId: item.id, memberId: item.assigneeId,
        purpose: 'work', event: 'Continue existing assignment' });
      await until(subject, () => transport.turns.some(({ handle }) => handle === dev.handle));
      expect(transport.turns.find(({ handle }) => handle === dev.handle)?.prompt).toContain(directory + ' (Git worktree on branch team/legacy');
      expect(store.itemWork(legacy.id)).toBeUndefined();
      writeFileSync(join(repo, 'outside-worktree'), 'local change');
      transport.finish(dev.handle, done);
      await until(subject, () => [reviewer.handle, tester.handle].every((handle) => transport.turns.some((turn) => turn.handle === handle)));
      expect(transport.turns.find(({ handle }) => handle === reviewer.handle)?.prompt).toContain('Patch:\ndiff --git a/legacy b/legacy');
      expect(store.taskMessages(saved.id).some(({ text }) => text.includes(`Your own checkout in ${repo} changed`))).toBe(true);
      file(work('next').directory, 'next', 'new work');
      transport.finish(tester.handle, done);
      await until(subject, () => store.item(next.id)?.status === 'merging');
      await subject.tick();
      expect(existsSync(join(directory, 'next'))).toBe(false);
      transport.finish(reviewer.handle, approve);
      await settle(subject);
      expect(task().phase).toBe('done');
      expect(git(directory, 'ls-files')).toBe('common\nlegacy\nnext');
    });

    it('takes turns in a real directory without Git metadata', async () => {
      const directory = join(scratch, 'plain');
      mkdirSync(directory);
      for (const member of store.members(team.id)) store.updateMember(member.id, { cwd: directory });
      const transport = new GitTransport((turn) => turn.handle === 'lead'
        ? (isReport(turn) || turn.prompt.includes('No files were changed') ? report : plan(assignment('a', 'dev'), assignment('b', 'tester')))
        : isAccept(turn) ? approve : undefined);
      const subject = engine(transport);
      subject.say(team, 'Work in a plain directory');
      await until(subject, () => transport.turns.some(({ handle }) => handle === 'dev'));
      await subject.tick();
      expect(transport.turns.some(({ handle }) => handle === 'tester')).toBe(false);
      expect(store.taskWork(task().id)).toEqual([]);
      expect(summary()).toMatchObject({ directory, branch: null });
      transport.finish('dev', done);
      await until(subject, () => transport.turns.some(({ handle, prompt }) => handle === 'tester' && prompt.includes('assignment [b]')));
      transport.finish('tester', done);
      await settle(subject);
      expect(task().phase).toBe('done');
    });
  });

  it.each(['delayed echo', 'older prompt'])('correlates session history: %s', async (scenario) => {
    let reply = 'Old reply';
    const transport = new FakeTransport(() => ({ say: reply }));
    const subject = new TeamEngine(store, transport, () => {}, { pollInterval: 0 });
    const [, dev] = store.members(team.id);
    const target = { memberIds: [dev.id] };
    subject.say(team, 'Old request', target);
    await settle(subject);
    reply = 'New reply';
    const { taskId } = subject.say(team, 'New request', target);
    await subject.tick();
    const read = transport.read.bind(transport);
    transport.read = async (serverId, sessionId, cursor?: string) => {
      const state = await read(serverId, sessionId);
      const [old, prompt, answer] = state.items.slice(-3);
      if (scenario === 'delayed echo') return { ...state, items: [old] };
      const later: Item = { id: 'later', kind: 'user', text: 'Unrelated follow-up' };
      return cursor ? { ...state, items: [prompt], nextCursor: null }
        : { ...state, items: [answer, later], nextCursor: 'older' };
    };
    await subject.tick();
    if (scenario === 'delayed echo') {
      expect(store.deliveries('running')).toHaveLength(1);
      expect(store.taskMessages(taskId).filter(({ kind }) => kind === 'answer')).toEqual([]);
      transport.read = read;
      await settle(subject);
    }
    expect(store.task(taskId)?.phase).toBe('done');
    expect(store.taskMessages(taskId).filter(({ kind }) => kind === 'answer').map(({ text }) => text)).toEqual(['New reply']);
  });

  it('shows progress and avoids a quiet notice after the prompt leaves the latest page', async () => {
    const transport = new FakeTransport(() => undefined);
    const subject = engine(transport);
    const { taskId } = subject.say(team, 'Run the checks');
    await subject.tick();
    const session = transport.sessions.values().next().value!;
    const now = vi.spyOn(Date, 'now');
    const startedAt = Date.now();
    const notes: (string | undefined)[] = [];
    const read = transport.read.bind(transport);
    const cursors: string[] = [];
    transport.read = async (serverId, sessionId, cursor?: string) => {
      if (cursor) cursors.push(cursor);
      return { ...await read(serverId, sessionId), nextCursor: 'older' };
    };
    const quietNotices = () => store.taskMessages(taskId).filter(({ text }) => text.includes('shown no progress'));
    try {
      now.mockReturnValue(startedAt);
      session.items = [
        { id: 'old-prompt', kind: 'user', text: '[team message older] Team "Gate", task #0' },
        { id: 'old-tool', kind: 'tool', text: '', title: 'Old work' },
      ];
      await subject.tick();
      expect(subject.activity(team.id)[0]?.note).toBeUndefined();
      for (let minutes = 0; minutes <= 80; minutes += 20) {
        now.mockReturnValue(startedAt + minutes * 60_000);
        session.items = [{ id: `tool-${minutes}`, kind: 'tool', text: '', title: `Test batch ${minutes}` }];
        await subject.tick();
        notes.push(subject.activity(team.id)[0]?.note);
      }
      expect(notes).toEqual([0, 20, 40, 60, 80].map((minutes) => `Test batch ${minutes}`));
      expect(quietNotices()).toEqual([]);
      now.mockReturnValue(startedAt + 126 * 60_000);
      await subject.tick();
      expect(quietNotices()).toHaveLength(1);
    } finally {
      now.mockRestore();
    }
    expect(cursors).toEqual([]);
  });

  it('tracks stabilized activity doing on running deliveries, omits doing on queued deliveries, and preserves quiet notices', async () => {
    const transport = new FakeTransport(() => ({ say: 'Done.', actions: [{ type: 'finish' }] }));
    let reads = 0;
    const baseRead = transport.read.bind(transport);
    transport.read = async (serverId, sessionId) => { reads++; return baseRead(serverId, sessionId); };
    const published: string[] = [];
    const subject = new TeamEngine(store, transport, (teamId) => published.push(teamId), { pollInterval: 3_000, settleTime: 0 });
    const startedAt = 1_700_000_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    try {
      const { taskId } = subject.say(team, 'Inspect and test');
      // Queued delivery before tick must not include doing.
      const beforeStart = subject.activity(team.id);
      expect(beforeStart).toHaveLength(1);
      expect(beforeStart[0].state).toBe('queued');
      expect('doing' in beforeStart[0]).toBe(false);

      await subject.tick(startedAt);
      const session = transport.sessions.get(transport.turns[0].sessionId)!;
      session.busy = true;
      // Queue a second user message for the same busy member; queued entry omits doing while running entry has doing.
      subject.say(team, 'Follow-up question', { taskId, memberIds: [store.members(team.id)[0].id] });
      const activities = subject.activity(team.id);
      const running = activities.find(({ state }) => state === 'running')!;
      const queued = activities.find(({ state }) => state === 'queued')!;
      expect(running.doing).toBe('thinking');
      expect('doing' in queued).toBe(false);
      expect(queued.note).toMatch(/is finishing #1/);

      // First poll observes a reading tool -> immediately adopts reading.
      const readCount0 = reads;
      session.items = [{ id: 't1', kind: 'tool', title: 'Read server/src/types.ts', activity: 'reading', status: 'in_progress', text: '' }];
      now.mockReturnValue(startedAt + 3_000);
      await subject.tick(startedAt + 3_000);
      expect(reads - readCount0).toBe(1);
      expect(subject.activity(team.id).find(({ state }) => state === 'running')).toMatchObject({
        doing: 'reading',
        note: 'Read server/src/types.ts',
      });

      // Transient 1-poll searching blip does not flicker doing away from reading.
      session.items = [
        { id: 't1', kind: 'tool', title: 'Read server/src/types.ts', activity: 'reading', status: 'completed', text: 'ok' },
        { id: 't2', kind: 'tool', title: 'Grep TeamActivity', activity: 'searching', status: 'in_progress', text: '' },
      ];
      now.mockReturnValue(startedAt + 6_000);
      await subject.tick(startedAt + 6_000);
      expect(subject.activity(team.id).find(({ state }) => state === 'running')?.doing).toBe('reading');

      // Switching straight to testing starts a fresh pending window, then promotes after 3s without extra reads.
      session.items = [
        { id: 't1', kind: 'tool', title: 'Read server/src/types.ts', activity: 'reading', status: 'completed', text: 'ok' },
        { id: 't2', kind: 'tool', title: 'Grep TeamActivity', activity: 'searching', status: 'completed', text: 'ok' },
        { id: 't3', kind: 'tool', title: 'Bash cd /repo && npm test', activity: 'testing', status: 'in_progress', text: '' },
      ];
      now.mockReturnValue(startedAt + 9_000);
      await subject.tick(startedAt + 9_000);
      expect(subject.activity(team.id).find(({ state }) => state === 'running')?.doing).toBe('reading');

      const publishedBeforePromote = published.length;
      now.mockReturnValue(startedAt + 12_000);
      await subject.tick(startedAt + 12_000);
      expect(subject.activity(team.id).find(({ state }) => state === 'running')).toMatchObject({
        doing: 'testing',
        note: 'Bash cd /repo && npm test',
      });
      expect(published.length).toBe(publishedBeforePromote + 1);

      // Next unchanged poll with same doing and note does not publish spurious updates.
      const publishedAfterPromote = published.length;
      now.mockReturnValue(startedAt + 15_000);
      await subject.tick(startedAt + 15_000);
      expect(published.length).toBe(publishedAfterPromote);

      // Completed tool settles back to thinking after unchanged polls, without resetting the 45-minute quiet notice timer.
      session.items = [
        ...session.items.slice(0, -1),
        { id: 't3', kind: 'tool', title: 'Bash cd /repo && npm test', activity: 'testing', status: 'completed', text: 'ok' },
      ];
      now.mockReturnValue(startedAt + 18_000);
      await subject.tick(startedAt + 18_000);
      expect(subject.activity(team.id).find(({ state }) => state === 'running')?.doing).toBe('testing');
      now.mockReturnValue(startedAt + 21_000);
      await subject.tick(startedAt + 21_000);
      now.mockReturnValue(startedAt + 24_000);
      await subject.tick(startedAt + 24_000);
      expect(subject.activity(team.id).find(({ state }) => state === 'running')?.doing).toBe('thinking');

      // 46 minutes after last stamp change (startedAt + 18_000) still fires the quiet notice!
      now.mockReturnValue(startedAt + 18_000 + 46 * 60_000);
      await subject.tick(startedAt + 18_000 + 46 * 60_000);
      expect(store.taskMessages(taskId).filter(({ text }) => text.includes('shown no progress'))).toHaveLength(1);
    } finally {
      now.mockRestore();
    }
  });

  it('tracks parallel tools finishing out of order via real Transcript and preserves Codex webSearch note', async () => {
    const startedAt = 2_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    try {
      const transport = new FakeTransport(() => ({ say: 'Done.', actions: [{ type: 'finish' }] }));
      const subject = new TeamEngine(store, transport, () => {}, { pollInterval: 3_000, settleTime: 0, doingHoldMs: 3_000 });
      subject.say(team, 'Run tests and read docs');
      await subject.tick(startedAt);
      const session = transport.sessions.get(transport.turns[0].sessionId)!;
      session.busy = true;

      const transcript = new Transcript();
      transcript.apply({
        type: 'assistant',
        uuid: 'a1',
        message: {
          content: [
            { type: 'tool_use', id: 'bash-1', name: 'Bash', input: { command: 'npm test' } },
            { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'README.md' } },
          ],
        },
      });
      session.items = [...transcript.items];
      now.mockReturnValue(startedAt + 3_000);
      await subject.tick(startedAt + 3_000);
      expect(subject.activity(team.id)[0]?.doing).toBe('reading');

      // Read finishes while Bash npm test remains in_progress.
      transcript.apply({
        type: 'user',
        uuid: 'u1',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'read-1', content: '# README', is_error: false }],
        },
      });
      session.items = [...transcript.items];
      now.mockReturnValue(startedAt + 6_000);
      await subject.tick(startedAt + 6_000);
      // Debounce holds reading for one poll cycle before switching to testing.
      expect(subject.activity(team.id)[0]?.doing).toBe('reading');

      for (const offset of [9_000, 12_000, 15_000]) {
        now.mockReturnValue(startedAt + offset);
        await subject.tick(startedAt + offset);
        expect(subject.activity(team.id)[0]?.doing).toBe('testing');
      }

      // Once Bash finishes too, doing settles to thinking without flickering back to reading.
      transcript.apply({
        type: 'user',
        uuid: 'u2',
        message: {
          content: [{ type: 'tool_result', tool_use_id: 'bash-1', content: 'all passed', is_error: false }],
        },
      });
      session.items = [...transcript.items];
      now.mockReturnValue(startedAt + 18_000);
      await subject.tick(startedAt + 18_000);
      expect(subject.activity(team.id)[0]?.doing).toBe('testing');
      now.mockReturnValue(startedAt + 21_000);
      await subject.tick(startedAt + 21_000);
      expect(subject.activity(team.id)[0]?.doing).toBe('thinking');

      // Codex webSearch preserves its original title/note (`webSearch`) while reporting doing: 'browsing'.
      const webSearch = itemFromCodex({ id: 'ws-1', type: 'webSearch', query: 'Codex docs', status: 'inProgress' })!;
      session.items = [...session.items, webSearch];
      now.mockReturnValue(startedAt + 24_000);
      await subject.tick(startedAt + 24_000);
      now.mockReturnValue(startedAt + 27_000);
      await subject.tick(startedAt + 27_000);
      expect(subject.activity(team.id)[0]).toMatchObject({ doing: 'browsing', note: 'webSearch' });
    } finally {
      now.mockRestore();
    }
  });

  it.each([25, 45])('handles a reply with the prompt %s pages back', async (promptPage) => {
    const transport = new FakeTransport(() => ({ say: 'Checks done.', actions: [{ type: 'finish' }] }));
    const subject = engine(transport);
    const { taskId } = subject.say(team, 'Run a long check');
    await subject.tick();
    const read = transport.read.bind(transport);
    const pages: number[] = [];
    transport.read = async (serverId, sessionId, cursor?: string) => {
      const state = await read(serverId, sessionId);
      const number = Number(cursor ?? '1');
      pages.push(number);
      const [prompt, answer] = state.items;
      if (number === 1) return { ...state, items: [answer], nextCursor: '2' };
      if (number === promptPage) return { ...state, items: [prompt], nextCursor: null };
      const item: Item = { id: `tool-${number}`, kind: 'tool', text: 'Working' };
      return { ...state, items: [item], nextCursor: String(number + 1) };
    };
    await subject.tick();
    const messages = store.taskMessages(taskId);
    if (promptPage === 25) {
      expect(store.task(taskId)?.phase).toBe('done');
      expect(messages.some(({ text }) => text === 'Checks done.')).toBe(true);
      expect(pages.at(-1)).toBe(25);
    } else {
      const [question] = store.openMessages(taskId, 'question');
      expect(question.text).toMatch(/may already have finished.*open (its|the) session/i);
      expect(question.sessionId).toBe(transport.turns[0].sessionId);
      expect(question.payload.options).toEqual(['Let the lead decide']);
      expect(messages.some(({ text }) => text === 'Checks done.')).toBe(false);
      expect(pages).toHaveLength(40);
    }
  });

  it('finishes a directly addressed chat after the user answers', async () => {
    const transport = new FakeTransport(({ prompt }) => prompt.includes('The user answered:')
      ? { say: 'Thanks for clarifying.' } : { actions: [{ type: 'ask_user', text: 'Which format?' }] });
    const subject = engine(transport);
    const [, dev] = store.members(team.id);
    const { taskId } = subject.say(team, 'Check the format', { memberIds: [dev.id] });
    await settle(subject);
    subject.answer(store.openMessages(taskId, 'question')[0].id, 'CSV');
    await settle(subject);
    expect(store.taskMessages(taskId).find(({ text }) => text === 'Thanks for clarifying.')?.to).toBe('user');
    expect(store.task(taskId)?.phase).toBe('done');
    expect(transport.turns.map(({ handle }) => handle)).toEqual(['dev', 'dev']);
  });

  it.each(['empty reply', 'user clarification'])('resumes a teammate question after %s', async (scenario) => {
    let starts = 0;
    const transport = new FakeTransport(({ handle, prompt }) => {
      if (handle === 'lead') return prompt.includes('@dev answered: CSV.')
        ? { say: 'Got it.', actions: [{ type: 'finish' }] }
        : { actions: [{ type: 'ask', to: 'dev', text: 'Which format?' }] };
      if (starts++ > 0) return { say: 'CSV.' };
      return scenario === 'empty reply' ? { actions: [{ type: 'notify', to: 'tester', text: 'I am checking.' }] }
        : { actions: [{ type: 'ask_user', text: 'Which format should I recommend?' }] };
    });
    const subject = engine(transport);
    subject.say(team, 'Ask dev');
    if (scenario === 'user clarification') {
      await settle(subject);
      subject.answer(store.openMessages(task().id, 'question')[0].id, 'CSV');
    }
    for (let i = 0; i < 10; i++) await subject.tick();
    expect(store.openMessages(task().id, 'ask')).toEqual([]);
    expect(store.task(task().id)?.phase).toBe('done');
    expect(transport.turns.map(({ handle }) => handle)).toEqual(['lead', 'dev', 'dev', 'lead']);
  });

  it('includes a directed notice in the next lead prompt without starting a turn for it', async () => {
    const transport = new FakeTransport(({ handle }) => handle === 'lead' ? { actions: [{ type: 'finish' }] }
      : { say: 'Ready.', actions: [{ type: 'notify', to: 'lead', text: 'Review note.' }] });
    const subject = engine(transport);
    const [, dev] = store.members(team.id);
    subject.say(team, 'Hi', { memberIds: [dev.id] });
    await settle(subject);
    expect(transport.turns.map(({ handle }) => handle)).toEqual(['dev']);
    subject.say(team, 'Status?');
    await settle(subject);
    expect(transport.turns[1].prompt.match(/Review note\./g)).toHaveLength(1);
  });

  it.each(['queued work', 'dependent work'])('gives the lead %s left by a removed member', async (scenario) => {
    const [, dev] = store.members(team.id);
    let planned = false, sawOrphan = false;
    const transport = new FakeTransport(({ handle, prompt }) => {
      if (handle === 'lead' && !planned) {
        planned = true;
        const next = { key: 'next', to: 'dev', title: 'Next', review: false, files: false };
        return scenario === 'queued work' ? plan(next)
          : plan({ key: 'first', to: 'tester', title: 'First', review: false, files: false }, { ...next, after: ['first'] });
      }
      if (handle === 'lead' && !prompt.includes('No files were changed')) {
        sawOrphan = prompt.includes('@dev') && prompt.includes('removed');
        return { actions: [{ type: 'assign', key: 'next', to: 'tester', title: 'Next', review: false, files: false }] };
      }
      if (handle === 'lead') return { actions: [{ type: 'report', text: 'Done.' }] };
      if (prompt.includes('assignment [first]')) store.updateMember(dev.id, { removed: true });
      return { actions: [{ type: 'done', summary: 'Finished.' }] };
    });
    const subject = engine(transport);
    subject.say(team, 'Do the work');
    if (scenario === 'queued work') {
      await subject.tick();
      // Finish planning without selecting the next turn, then remove its assignee.
      store.updateTeam(team.id, { paused: true });
      await subject.tick();
      store.updateMember(dev.id, { removed: true });
      store.updateTeam(team.id, { paused: false });
    }
    await settle(subject);
    expect(transport.turns.some(({ handle }) => handle === 'dev')).toBe(false);
    expect(sawOrphan).toBe(true);
    expect(store.items(task().id).find(({ key }) => key === 'next')?.status).toBe('done');
  });

  it('does not send a work turn if the member is removed during setup', async () => {
    const [, dev] = store.members(team.id);
    const transport = new FakeTransport(({ handle }) => handle === 'lead'
      ? plan({ key: 'api', to: 'dev', title: 'API' }) : undefined);
    const worktrees = transport.worktrees.bind(transport);
    transport.worktrees = async (serverId, cwd) => {
      store.updateMember(dev.id, { removed: true });
      return worktrees(serverId, cwd);
    };
    const subject = engine(transport);
    subject.say(team, 'Build API');
    for (let i = 0; i < 5; i++) await subject.tick();
    expect(transport.turns.some(({ handle }) => handle === 'dev')).toBe(false);
    expect(store.deliveries('queued', 'running').some(({ memberId }) => memberId === dev.id)).toBe(false);
  });

  it('asks the lead how to proceed when a final checker was removed', async () => {
    const [, , reviewer] = store.members(team.id);
    const transport = new FakeTransport(() => ({ actions: [{ type: 'ask_user', text: 'Who can verify the result?' }] }));
    const subject = engine(transport);
    const { id: taskId } = store.createTask(team.id, 'Check the result', 40);
    const item = store.addItem(taskId, { key: 'api', title: 'API', detail: '', after: [], review: false, files: true,
      assigneeId: store.members(team.id)[1].id });
    store.updateItem(item.id, { status: 'done' });
    store.updateTask(taskId, { phase: 'accepting' });
    const handoff = store.addMessage({ teamId: team.id, taskId, from: 'gate', to: reviewer.id, kind: 'handoff',
      text: 'Final check', payload: { acceptance: true, check: 1 } });
    store.addDelivery({ teamId: team.id, taskId, memberId: reviewer.id, purpose: 'accept', event: 'Final check', replyTo: handoff.id });
    store.updateMember(reviewer.id, { removed: true });
    await subject.tick();
    expect(store.openMessages(taskId, 'question')).toEqual([]);
    await settle(subject);
    expect(transport.turns).toMatchObject([{ handle: 'lead', prompt: expect.stringContaining('removed from the team') }]);
    expect(store.openMessages(taskId, 'question')).toMatchObject([{ from: store.members(team.id)[0].id, text: 'Who can verify the result?' }]);
    expect(store.task(taskId)?.phase).toBe('working');
  });

  it('polls running turns while endpoint discovery is still pending', async () => {
    const transport = new FakeTransport(() => undefined);
    const subject = engine(transport);
    subject.say(team, 'Start running');
    await subject.tick();
    let reads = 0;
    const read = transport.read.bind(transport);
    transport.read = (...args) => { reads++; return read(...args); };
    const missing = store.addMember(team.id, { handle: 'away', role: 'developer', duty: '', serverId: 'missing', cwd: '/repo' });
    subject.say(team, 'Queue another turn', { memberIds: [missing.id] });
    let discover!: () => void, release!: () => void;
    const discovering = new Promise<void>((resolve) => { discover = resolve; });
    const pending = new Promise<void>((resolve) => { release = resolve; });
    transport.servers = async () => { discover(); await pending; return transport.list; };
    const tick = subject.tick();
    try {
      await discovering;
      expect(reads).toBe(1);
    } finally {
      release();
      await tick;
    }
  });

  it('backs off endpoint discovery for a missing connection', async () => {
    const transport = new FakeTransport(() => undefined);
    const subject = engine(transport);
    store.addMember(team.id, { handle: 'away', role: 'tester', duty: '', serverId: 'missing', cwd: '/repo' });
    let lookups = 0;
    transport.servers = async () => { lookups++; return transport.list; };
    subject.say(team, 'Hold the lead turn');
    const now = Date.now();
    await subject.tick(now);
    const initial = lookups;
    for (let i = 1; i <= 5; i++) await subject.tick(now + 1000 * i);
    expect(lookups).toBe(initial);
    await subject.tick(now + 31_000);
    expect(lookups).toBe(initial + 1);
  });

  // Commits once per developer turn.
  const happy = (transport: () => FakeTransport) => (turn: Turn): Reply => {
    if (turn.handle === 'lead') return isReport(turn) ? { say: '', actions: [{ type: 'report', text: 'Export works.' }] }
      : plan({ key: 'api', to: 'dev', title: 'API' }, { key: 'docs', to: 'dev', title: 'Docs', after: ['api'], review: false });
    if (turn.handle === 'dev') {
      transport().head = String(transport().turns.length % 10).repeat(40);
      return { say: 'Built.', actions: [{ type: 'done', summary: 'Built it', evidence: ['npm test: 3 passed'], unverified: ['Windows'] }] };
    }
    if (isAccept(turn)) return { say: 'It works.', actions: [{ type: 'approve', evidence: ['ran export'], unverified: ['large files'] }] };
    return { say: 'Looks right.', actions: [{ type: 'approve', evidence: ['read the diff'] }] };
  };

  it.each(['Git error', 'offline author'])('handles a cross-machine patch: %s', async (scenario) => {
    const transport: FakeTransport = new FakeTransport(happy(() => transport));
    transport.list[1].host = 'mac';
    let recovered = false;
    const shell = transport.shell.bind(transport);
    transport.shell = async (serverId, sessionId, command) => {
      if (!command.includes('--no-pager') || recovered) return shell(serverId, sessionId, command);
      if (scenario === 'offline author') {
        transport.list[0].state = 'error';
        throw new Error('Author offline');
      }
      const result = spawnSync('sh', ['-c', `git() { return 128; }\n${command}`], { encoding: 'utf8' });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status ?? 1, timedOut: false, truncated: false };
    };
    const subject = engine(transport);
    subject.say(team, 'Review on another machine');
    for (let i = 0; i < 8; i++) await subject.tick();
    expect(transport.turns.some(({ handle }) => handle === 'reviewer')).toBe(false);
    if (scenario === 'Git error') {
      expect(store.deliveries('failed').some(({ purpose }) => purpose === 'review')).toBe(true);
    } else {
      expect(store.deliveries('queued').some(({ purpose }) => purpose === 'review')).toBe(true);
      expect(store.openMessages(task().id, 'question')).toEqual([]);
      transport.list[0].state = 'connected';
      recovered = true;
      await settle(subject);
      expect(transport.turns.filter(({ handle }) => handle === 'reviewer')).toHaveLength(1);
      expect(transport.turns.find(({ handle }) => handle === 'reviewer')?.prompt).toContain('THE PATCH');
    }
  });

  it('takes one sentence through planning, review, acceptance and a report', async () => {
    const transport: FakeTransport = new FakeTransport(happy(() => transport));
    const subject = engine(transport);
    subject.say(team, 'Add an export button');
    await settle(subject);
    expect(task()).toMatchObject({ phase: 'done', title: 'Export', understanding: 'Add export' });
    expect(transport.turns.map(({ handle }) => handle)).toEqual(['lead', 'dev', 'reviewer', 'dev', 'tester', 'lead']);
    expect(kinds()).toEqual(['message', 'plan', 'system', 'done', 'approve', 'handoff', 'done', 'handoff', 'approve', 'report']);
    const report = store.messages(team.id, 500).at(-1)!;
    expect(report.payload).toMatchObject({ unverified: ['large files'], earlier: ['Windows'] });
    expect(report.payload.workspaces?.[0].branch).toMatch(/^team\/1-/);
    // The integration and member worktrees stay separate from the session's configured directory.
    expect(transport.worktreeCalls).toHaveLength(2);
    expect(transport.turns[1].cwd).toBe('/repo/server');
    expect(transport.turns[1].prompt).toMatch(/Directory for this task: \/\.gate-worktrees\/repo-team-1-\w+-\w+\/server/);
    expect(transport.turns[3]).toMatchObject({ fresh: false, sessionId: transport.turns[1].sessionId });
    // The acceptance check judges the user's words, not the lead's interpretation.
    expect(transport.turns[4].prompt).toContain('Add an export button');
    expect(transport.turns[4].prompt).not.toContain("lead's understanding");
    expect(transport.turns[2].prompt).toContain('git diff');
  });

  describe('team handbook', () => {
    it('counts the final Unicode text, retries an oversized batch without consuming suggestions and never truncates', async () => {
      const [, dev] = store.members(team.id);
      const original = '- ' + '字'.repeat(3998);
      store.updateTeam(team.id, { handbook: original });
      const transport = new FakeTransport(({ handle, fresh }) => handle === 'dev'
        ? { say: 'OK', actions: [{ type: 'suggest', text: 'Replace it' }] }
        : { actions: [
          { type: 'remember', suggestion: 1, text: '😀'.repeat(fresh ? 3999 : 3998) },
          { type: 'forget', entry: 1, text: 'obsolete' }, { type: 'finish' },
        ] });
      const subject = engine(transport);
      subject.say(team, 'Hello', { memberIds: [dev.id] });
      await settle(subject);
      subject.say(team, 'Update');
      await settle(subject);
      expect(transport.turns).toHaveLength(3);
      expect(transport.turns[2].prompt).toContain('4001 characters exceed 4000');
      expect(transport.turns[2].prompt).toContain('Suggestion #1 from @dev');
      expect(store.team(team.id)?.handbook).toBe('- ' + '😀'.repeat(3998));
      const notes = store.messages(team.id, 100).filter(m => m.kind === 'system');
      expect(notes).toHaveLength(2);
      expect(notes[1].text).toContain(original.slice(2));
    });

    it('keeps oversized existing text and lets the lead shorten it in stages', async () => {
      const long = 'a'.repeat(9000);
      store.updateTeam(team.id, { handbook: '- ' + long + '\n- unchanged' });
      const transport = new FakeTransport(({ handle }) => handle === 'dev' ? { say: 'ok' } : { actions: [
        { type: 'remember', entry: 1, text: long.slice(1) }, { type: 'finish' },
      ] });
      const subject = engine(transport);
      subject.say(team, 'Hello', { memberIds: [store.members(team.id)[1].id] });
      await settle(subject);
      subject.say(team, 'Shorten');
      await settle(subject);
      for (const turn of transport.turns) expect(turn.prompt).toContain(long);
      expect(transport.turns[0].prompt).not.toContain('Shorten it first');
      expect(transport.turns[1].prompt).toContain('Shorten it first');
      expect(store.team(team.id)?.handbook).toBe('- ' + long.slice(1) + '\n- unchanged');
    });

    it('repeats the entire handbook after 20 turns and on a new session, including nested bullets as one entry', async () => {
      const transport = new FakeTransport(({ fresh, handle }) => handle === 'lead' && fresh ? { actions: [
        { type: 'remember', text: 'Rule\n- detail\n- another' }, { type: 'remember', text: 'Next' }, { type: 'finish' },
      ] } : { say: 'OK' });
      const subject = engine(transport);
      const [, dev] = store.members(team.id);
      subject.say(team, 'Hello');
      await settle(subject);
      const turn = async () => {
        subject.say(team, 'Hello', { memberIds: [dev.id] });
        await settle(subject);
        return transport.turns.at(-1)!.prompt;
      };
      const full = '[entry 1] Rule\n  |   - detail\n  |   - another\n[entry 2] Next';
      expect(await turn()).toContain(full);
      expect(await turn()).not.toContain('  - detail');
      const saved = store.session(dev.id)!;
      store.saveSession(dev.id, { ...saved, told: { ...saved.told, turns: 20 } });
      expect(await turn()).toContain(full);
      subject.renew(dev.id);
      expect(await turn()).toContain(full);
    });

    it('checks the current role again before allowing a running lead turn to write', async () => {
      const [lead, dev] = store.members(team.id);
      const transport = new FakeTransport(({ fresh }) => {
        if (!fresh) return { actions: [{ type: 'finish' }] };
        store.updateMember(lead.id, { role: 'developer' });
        store.updateMember(dev.id, { role: 'lead' });
        return { actions: [{ type: 'remember', text: 'Unapproved' }, { type: 'finish' }] };
      });
      const subject = engine(transport);
      subject.say(team, 'Hello');
      await settle(subject);
      expect(store.team(team.id)?.handbook).toBe('');
      expect(kinds()).not.toContain('system');
    });

    it('reopens a legacy DB mid-turn, keeps the existing session, and persists decisions across real restarts', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'gate-handbook-'));
      try {
        const restart = () => {
          db.close();
          db = openSqlite(join(directory, 'teams.db'));
          db.exec('PRAGMA foreign_keys = ON');
          store = createTeamStore(db);
        };
        restart();
        team = store.createTeam('Legacy', 'Goal', members);
        const [lead, dev] = store.members(team.id);
        const transport = new FakeTransport(({ handle, fresh }) => {
          if (handle === 'dev') return fresh ? { say: 'OK', actions: [{ type: 'suggest', text: 'Use staging' }] } : { say: 'OK' };
          return { actions: [fresh ? { type: 'remember', text: 'Legacy note' } :
            { type: 'decline', suggestion: 1, text: 'Not available' }, { type: 'finish' }] };
        });
        const subject = engine(transport);
        subject.say(team, 'Existing turn');
        await subject.tick();
        expect(store.deliveries('running')).toHaveLength(1);
        const saved = store.session(lead.id)!;
        delete saved.told.handbook;
        delete saved.told.suggestions;
        saved.told.team = JSON.stringify([team.name, team.goal, '', lead.duty, []]);
        store.saveSession(lead.id, saved);
        db.exec('DROP TABLE team_handbook_suggestions');
        restart();
        await settle(engine(transport));
        expect(store.team(team.id)?.handbook).toBe('- Legacy note');
        for (const memberIds of [[dev.id], undefined, [dev.id]]) {
          restart();
          const next = engine(transport);
          next.say(team, 'Hello', { memberIds });
          await settle(next);
        }
        expect(transport.turns).toHaveLength(4);
        expect(transport.turns[2].sessionId).toBe(saved.sessionId);
        expect(transport.turns[2].prompt).toContain('[entry 1] Legacy note');
        expect(transport.turns[2].prompt).toContain('Suggestion #1 from @dev (task #2)');
        expect(transport.turns[3].prompt).toContain('Suggestion #1 declined: Not available');
      } finally {
        db.close();
        db = openSqlite(':memory:');
        rmSync(directory, { recursive: true, force: true });
      }
    });

    it('keeps suggestions across restarts until decided and delivers the result once, without extra turns', async () => {
      const [, dev] = store.members(team.id);
      const transport = new FakeTransport(({ handle }) => {
        if (handle === 'dev' && transport.turns.length === 1) return { say: 'OK', actions: [
          { type: 'suggest', text: 'use staging' }, { type: 'suggest', text: 'publish immediately' },
        ] };
        if (handle === 'dev') return { say: 'OK' };
        if (transport.turns.length === 3) return { actions: [
          { type: 'remember', suggestion: 1, text: 'Use staging for demos.' },
          { type: 'decline', suggestion: 2, text: 'Publishing needs approval.' }, { type: 'finish' },
        ] };
        return { actions: [{ type: 'finish' }] };
      });
      const turn = async (memberIds?: string[]) => {
        const subject = engine(transport);
        subject.say(team, 'Hello', { memberIds });
        await settle(subject);
        return transport.turns.at(-1)!.prompt;
      };
      await turn([dev.id]);
      expect(transport.turns).toHaveLength(1);
      expect(store.team(team.id)?.handbook).toBe('');
      store = createTeamStore(db);
      for (let i = 0; i < 2; i++) {
        const prompt = await turn();
        expect(prompt).toContain('Suggestion #1 from @dev (task #1): use staging');
        expect(prompt).toContain('Suggestion #2 from @dev (task #1): publish immediately');
      }
      expect(transport.turns).toHaveLength(3);
      expect(store.team(team.id)?.handbook).toBe('- Use staging for demos.');
      expect(await turn()).not.toContain('Suggestion #');
      expect(transport.turns).toHaveLength(4);
      // Even a full window of later group messages must not lose the decision.
      for (let i = 0; i < 65; i++) store.addMessage({ teamId: team.id, from: 'gate', kind: 'system', text: String(i) });
      store = createTeamStore(db);
      const receipt = await turn([dev.id]);
      expect(receipt).toContain('Suggestion #1 accepted: Use staging for demos.');
      expect(receipt).toContain('Suggestion #2 declined: Publishing needs approval.');
      expect(await turn([dev.id])).not.toContain('Suggestion #');
    });

    it('shows a read-only worker’s suggestion on the automatic report turn', async () => {
      const transport = new FakeTransport(({ handle, fresh }) => handle === 'lead'
        ? fresh ? plan({ key: 'read', title: 'Read', to: 'dev', files: false, review: false })
          : { actions: [{ type: 'remember', text: 'Run tests first.', suggestion: 1 }, { type: 'report', text: 'Done' }] }
        : { actions: [{ type: 'done', summary: 'Read it' }, { type: 'suggest', text: 'test first' }] });
      const subject = engine(transport);
      subject.say(team, 'Read this');
      await settle(subject);
      expect(transport.turns.map(t => t.handle)).toEqual(['lead', 'dev', 'lead']);
      expect(transport.turns[1].prompt).toContain('"type":"suggest"');
      expect(transport.turns[2].prompt).toContain('Suggestion #1 from @dev (task #1): test first');
      expect(store.team(team.id)?.handbook).toBe('- Run tests first.');
      expect(task().phase).toBe('done');
    });

    it.each([
      ['unknown question recipient', [{ type: 'ask', to: 'missing', text: 'Ready?' }]],
      ['unknown assignee', [{ type: 'assign', to: 'missing', key: 'x', title: 'Review this' }]],
      ['invalid approval', [{ type: 'accept', key: 'missing', text: 'OK' }]],
      ['invalid merge', [{ type: 'merge_into', task: 99 }]],
      ['missing assignment or finish', []],
    ] as const)('does not forget a second entry on correction after %s', async (_, invalid) => {
      const retained = '- 正式版发布须经用户授权\n- Third';
      const original = '- Temporary\n' + retained;
      store.updateTeam(team.id, { handbook: original });
      const seen: string[] = [];
      const transport = new FakeTransport(({ fresh }) => {
        seen.push(store.team(team.id)!.handbook);
        return { actions: [{ type: 'forget', entry: 1, text: 'over' }, ...fresh ? invalid : [{ type: 'finish' }]] };
      });
      const subject = engine(transport);
      subject.say(team, 'Remove the temporary rule');
      await settle(subject);
      expect(store.team(team.id)?.handbook).toBe(retained);
      expect(seen).toEqual([original, original]);
      expect(transport.turns[1].prompt).toContain('No handbook changes or decisions were saved');
      expect(kinds().filter(kind => kind === 'system')).toHaveLength(1);
      expect(task().phase).toBe('done');
    });

    it('keeps suggestions pending until the corrected reply and delivers each decision once', async () => {
      const [, dev] = store.members(team.id);
      const transport = new FakeTransport(({ handle, fresh }) => {
        if (handle === 'dev') return fresh ? { say: 'OK', actions: [
          { type: 'suggest', text: 'test first' }, { type: 'suggest', text: 'ship now' },
        ] } : { say: 'OK' };
        return { actions: [
          { type: 'remember', text: 'Run tests.', suggestion: 1 },
          { type: 'decline', suggestion: 2, text: 'Needs approval.' },
          fresh ? { type: 'ask', to: 'missing', text: 'Ready?' } : { type: 'finish' },
        ] };
      });
      const subject = engine(transport);
      subject.say(team, 'Ideas?', { memberIds: [dev.id] });
      await settle(subject);
      const { taskId } = subject.say(team, 'Consider the proposals');
      await settle(subject);
      expect(store.openQuestions(team.id)).toEqual([]);
      expect(store.task(taskId)?.phase).toBe('done');
      expect(transport.turns[2].prompt).toContain('Suggestion #1 from @dev');
      expect(transport.turns[2].prompt).toContain('Suggestion #2 from @dev');
      expect(store.team(team.id)?.handbook).toBe('- Run tests.');
      expect(kinds().filter(kind => kind === 'system')).toHaveLength(1);
      for (let i = 0; i < 2; i++) {
        subject.say(team, 'Hello', { memberIds: [dev.id] });
        await settle(subject);
      }
      expect(transport.turns[3].prompt).toContain('Suggestion #1 accepted: Run tests.');
      expect(transport.turns[3].prompt).toContain('Suggestion #2 declined: Needs approval.');
      expect(transport.turns[4].prompt).not.toContain('Suggestion #');
    });

    it('appends an agreement without a suggestion only once when a report needs correction', async () => {
      let reports = 0;
      const transport = new FakeTransport(({ handle, fresh }) => {
        if (handle === 'dev') return { actions: [{ type: 'done', summary: 'Done' }] };
        if (fresh) return plan({ key: 'read', title: 'Read', to: 'dev', files: false, review: false });
        return { actions: [{ type: 'remember', text: 'Keep it simple.' },
          ++reports === 1 ? { type: 'ask', to: 'missing', text: 'Ready?' } : { type: 'report', text: 'Done' }] };
      });
      const subject = engine(transport);
      subject.say(team, 'Read this');
      await settle(subject);
      expect(reports).toBe(2);
      expect(store.team(team.id)?.handbook).toBe('- Keep it simple.');
      expect(kinds().at(-1)).toBe('report');
    });

    it('targets the numbered list inside the displayed agreement without deleting the release restriction', async () => {
      const restriction = '- 正式版发布须经用户授权';
      store.updateTeam(team.id, { handbook: '- 测试约定\n1. 先编译\n2. 检查页面\n' + restriction });
      const transport = new FakeTransport(({ prompt, fresh }) => {
        const label = fresh ? '测试约定' : '临时测试约定';
        const entry = Number(prompt.match(new RegExp('\\[entry (\\d+)\\] ' + label))?.[1]);
        expect(entry).toBe(1);
        return { actions: [
          fresh ? { type: 'remember', entry, text: '临时测试约定\n1. 先编译' } : { type: 'forget', entry, text: '测试结束' },
          { type: 'finish' },
        ] };
      });
      const subject = engine(transport);
      subject.say(team, '删去测试约定中的第二步');
      await settle(subject);
      expect(store.team(team.id)?.handbook).toBe('- 临时测试约定\n1. 先编译\n' + restriction);
      subject.say(team, '删去临时测试约定');
      await settle(subject);
      expect(store.team(team.id)?.handbook).toBe(restriction);
    });

    it('refuses stale numbers and retries with the current handbook before applying any action', async () => {
      store.updateTeam(team.id, { handbook: '- Authorization\n- Old' });
      const transport = new FakeTransport(({ fresh }) => {
        if (!fresh) return { actions: [{ type: 'finish' }] };
        store.updateTeam(team.id, { handbook: '- New user authorization\n- Old' });
        return { actions: [{ type: 'remember', text: 'extra' }, { type: 'forget', entry: 1, text: 'obsolete' }, { type: 'finish' }] };
      });
      const subject = engine(transport);
      subject.say(team, 'Update');
      await settle(subject);
      expect(transport.turns).toHaveLength(2);
      expect(transport.turns[1].prompt).toContain('[entry 1] New user authorization');
      expect(store.team(team.id)?.handbook).toBe('- New user authorization\n- Old');
      expect(kinds()).not.toContain('system');
    });

    it('uses one numbering snapshot for a batch, logs each change and sends only changed entries to both roles', async () => {
      const [, dev] = store.members(team.id);
      store.updateTeam(team.id, { handbook: '- Remove\n- Original authorization\n  more\n- Unchanged line' });
      const transport = new FakeTransport(({ handle, fresh }) => handle !== 'lead' ? { say: 'OK' } : { actions: [
        ...fresh ? [{ type: 'forget', entry: 1, text: 'retired' }, { type: 'remember', entry: 2, text: 'Ask before releasing\nincluding updates' },
          { type: 'remember', text: 'New rule' }] : [], { type: 'finish' },
      ] });
      const subject = engine(transport);
      for (const memberIds of [[dev.id], undefined, [dev.id], undefined]) {
        subject.say(team, 'Hello', { memberIds });
        await settle(subject);
      }
      expect(transport.turns[1].prompt).toContain('[entry 2] Original authorization\n  |   more\n[entry 3] Unchanged line');
      expect(store.team(team.id)?.handbook).toBe('- Ask before releasing\nincluding updates\n- Unchanged line\n- New rule');
      const records = store.messages(team.id, 100).filter(m => m.kind === 'system');
      expect(records).toHaveLength(3);
      expect(records.every(m => m.payload.routine)).toBe(true);
      expect(records[0].text).toContain('retired');
      expect(records[1].text).toContain('Original authorization\n  more');
      expect(records[1].text).toContain('Ask before releasing\nincluding updates');
      expect(transport.turns[3].prompt).toContain('old #3 → #2');
      for (const { prompt } of transport.turns.slice(2)) {
        expect(prompt).toContain('Removed #1');
        expect(prompt).toContain('[entry 1] Ask before releasing');
        expect(prompt).toContain('[entry 3] New rule');
        expect(prompt).not.toContain('Unchanged line');
        expect(prompt).not.toContain('Team goal:');
      }
    });
  });

  describe('lean turns', () => {
    it('keeps separate discussions across tasks, including addressed updates past unrelated traffic', async () => {
      const [lead, dev, reviewer] = store.members(team.id);
      const transport = new FakeTransport(({ handle }) => handle === 'lead' ? { actions: [{ type: 'finish' }] } : { say: 'OK' });
      const subject = engine(transport);
      const chat = async (taskId?: string) => {
        const turn = subject.say(team, 'Update', { memberIds: [dev.id], taskId });
        await settle(subject);
        return { taskId: turn.taskId, prompt: transport.turns.at(-1)!.prompt };
      };
      const a = await chat();
      const b = await chat();
      const post = (taskId: string, text: string) =>
        store.addMessage({ from: reviewer.id, teamId: team.id, taskId, text, kind: 'message' });
      post(b.taskId, 'Only relevant in B');
      post(b.taskId, 'Please @DEV看一下');
      post(b.taskId, 'Wrong @developer');
      post(b.taskId, 'Unrelated @dev/package');
      post(a.taskId, 'Only relevant in A');
      store.addMessage({ from: reviewer.id, teamId: team.id, taskId: b.taskId, kind: 'message', to: dev.id, text: 'Addressed directly' });
      store.addMessage({ from: lead.id, teamId: team.id, taskId: b.taskId, kind: 'message',
        text: 'Both recipients', payload: { asked: [{ id: dev.id }, { id: reviewer.id }] } });
      const long = 'A'.repeat(600);
      store.addMessage({ from: reviewer.id, teamId: team.id, taskId: a.taskId, kind: 'notify', to: dev.id, text: long });
      for (let i = 0; i < 70; i++) post(b.taskId, 'Background @reviewer');
      const current = (await chat(a.taskId)).prompt;
      for (const expected of ['Only relevant in A', 'Please @DEV', 'Addressed directly', 'Both recipients', long]) expect(current).toContain(expected);
      expect(current).not.toMatch(/Only relevant in B|Wrong|Unrelated|Background/);
      post(b.taskId, 'Next in B');
      expect((await chat(a.taskId)).prompt).not.toMatch(/Only relevant|Next in B|Please @DEV|Addressed directly|Both recipients|AAAA/);
      const back = (await chat(b.taskId)).prompt;
      expect(back).toContain('Next in B');
      expect(back).not.toContain('Only relevant in A');
      post(b.taskId, 'Lead still sees B');
      subject.say(team, 'Lead question');
      await settle(subject);
      expect(transport.turns.at(-1)!.prompt).toContain('Lead still sees B');
    });

    it('keeps late mentions and user instructions through 8000 characters with a reference beyond that', async () => {
      const [, dev, reviewer] = store.members(team.id);
      const transport = new FakeTransport(() => ({ say: 'OK' }));
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Export', { memberIds: [dev.id] });
      await settle(subject);
      const other = store.createTask(team.id, 'Other', 40);
      store.updateTask(other.id, { phase: 'done' });
      const post = (id: string, text: string, from = reviewer.id) =>
        store.addMessage({ teamId: team.id, taskId: id, from, kind: 'message', text });
      const late = 'x'.repeat(600) + '\n@dev Use CSV only';
      post(other.id, late);
      post(taskId, 'y'.repeat(400) + 'ordinary tail');
      const exact = '📦'.repeat(7999) + '好';
      post(taskId, exact, 'user');
      const cut = post(other.id, '@dev ' + 'z'.repeat(7994) + '界hidden tail');
      const update = post(taskId, 'u'.repeat(8000) + 'user tail', 'user');
      subject.say(team, 'Status?', { taskId, memberIds: [dev.id] });
      await settle(subject);
      const prompt = transport.turns.at(-1)!.prompt;
      expect(prompt).toContain(late);
      expect(prompt).toContain('y'.repeat(400));
      expect(prompt).toContain(exact);
      expect(prompt).toContain(`界… (Full message in group chat, task #${other.number}, message #${cut.id})`);
      expect(prompt).toContain(`u… (Full message in group chat, task #${store.task(taskId)!.number}, message #${update.id})`);
      expect(prompt).not.toMatch(/ordinary tail|hidden tail|user tail/);
    });

    it('matches accented mentions in JavaScript across tasks without matching shorter handles', async () => {
      const [, , reviewer] = store.members(team.id);
      const eva = store.addMember(team.id, { ...members[1], handle: 'éva' });
      const ev = store.addMember(team.id, { ...members[1], handle: 'ev' });
      const other = store.createTask(team.id, 'Other', 40);
      store.updateTask(other.id, { phase: 'done' });
      const post = (text: string) => store.addMessage({ teamId: team.id, taskId: other.id, from: reviewer.id, kind: 'message', text });
      for (let i = 0; i < 65; i++) post('Unrelated @dev');
      post('@Éva Check the plan');
      post('＠éva请核对');
      post('@eva Longer handle');
      post('@EV Exact match');
      const transport = new FakeTransport(() => ({ say: 'OK' }));
      const subject = engine(transport);
      const chat = async (id: string) => {
        subject.say(team, 'Status?', { memberIds: [id] });
        await settle(subject);
        return transport.turns.at(-1)!.prompt;
      };
      const accented = await chat(eva.id);
      expect(accented).toContain('@Éva Check the plan');
      expect(accented).toContain('＠éva请核对');
      expect(accented).not.toMatch(/Longer handle|Exact match|Unrelated/);
      const short = await chat(ev.id);
      expect(short).toContain('@EV Exact match');
      expect(short).not.toMatch(/Longer handle|Check the plan|请核对|Unrelated/);
    });

    it('delivers user updates before a full batch of mentions and keeps overflow across turns', async () => {
      const [, dev, reviewer] = store.members(team.id);
      const transport = new FakeTransport(turn => turn.handle === 'lead' ? { actions: [{ type: 'finish' }] } : { say: 'OK' });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Export', { memberIds: [dev.id] });
      await settle(subject);
      const other = store.createTask(team.id, 'Another project', 40);
      store.updateTask(other.id, { phase: 'done' });
      const post = (id: string, text: string) => store.addMessage({ teamId: team.id, taskId: id, from: reviewer.id, kind: 'message', text });
      for (let i = 0; i < 15; i++) post(other.id, `@dev pending-${i}.`);
      for (let i = 0; i < 16; i++) post(taskId, `local-${i}.`);
      const request = 'Only export public fields';
      subject.say(team, request, { taskId });
      await settle(subject);
      const prompts: string[] = [];
      for (let i = 0; i < 4; i++) {
        const restarted = engine(transport);
        restarted.say(team, 'Status?', { taskId, memberIds: [dev.id] });
        await settle(restarted);
        prompts.push(transport.turns.at(-1)!.prompt);
      }
      expect(prompts[0]).toContain(request);
      expect(prompts.slice(1).join('')).not.toContain(request);
      for (let i = 0; i < 15; i++) expect(prompts.join('').split(`@dev pending-${i}.`)).toHaveLength(2);
      expect(prompts[0].match(/local-\d+\./g)).toEqual(['local-11.', 'local-12.', 'local-13.', 'local-14.', 'local-15.']);
      expect(prompts.slice(1).join('')).not.toContain('local-');
    });

    it('does not repeat an update already included in the full request alongside recent discussion', async () => {
      const [, dev, reviewer] = store.members(team.id);
      const transport = new FakeTransport(() => ({ say: 'OK' }));
      const subject = engine(transport);
      const other = store.createTask(team.id, 'Another project', 40);
      store.updateTask(other.id, { phase: 'done' });
      for (let i = 0; i < 15; i++) store.addMessage({ teamId: team.id, taskId: other.id, from: reviewer.id, kind: 'message', text: `@dev wait-${i}` });
      const { taskId } = subject.say(team, 'Export', { memberIds: [dev.id] });
      store.addMessage({ teamId: team.id, taskId, from: reviewer.id, kind: 'message', text: 'Use the fixture' });
      store.addMessage({ teamId: team.id, taskId, from: 'user', kind: 'message', text: 'Please include totals' });
      await settle(subject);
      expect(transport.turns.at(-1)!.prompt).toContain('Please include totals');
      expect(transport.turns.at(-1)!.prompt).toContain('Use the fixture');
      subject.say(team, 'Status?', { taskId, memberIds: [dev.id] });
      await settle(subject);
      expect(transport.turns.at(-1)!.prompt).not.toMatch(/Please include totals|Use the fixture/);
    });

    it('restores the assignment without replaying 45 read messages on reintroduction or compaction', async () => {
      const [, dev, reviewer] = store.members(team.id);
      store.updateTeam(team.id, { handbook: '- Ask before release' });
      const transport = new FakeTransport(turn => turn.handle === 'lead'
        ? plan({ key: 'ios', title: 'Layout', to: 'dev', detail: 'Check spacing and rotation', files: false })
        : { actions: [{ type: 'ask_user', text: 'Next size?' }] });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Fix the layout');
      await settle(subject);
      const resume = async () => {
        subject.answer(store.openMessages(taskId, 'question')[0].id, 'Small');
        await settle(subject);
        return transport.turns.at(-1)!.prompt;
      };
      for (let batch = 0; batch < 9; batch++) {
        for (let i = 0; i < 5; i++) store.addMessage({ teamId: team.id, taskId, from: reviewer.id,
          kind: 'message', text: `old discussion ${batch}-${i}` });
        expect((await resume()).match(/old discussion/g)).toHaveLength(5);
      }
      for (const mode of ['periodic', 'compact']) {
        const session = store.session(dev.id)!;
        if (mode === 'periodic') store.saveSession(dev.id, { ...session, told: { ...session.told, turns: 20 } });
        else transport.sessions.get(session.sessionId)!.items.push({ id: 'boundary', kind: 'user',
          text: 'This session is being continued from a previous conversation that ran out of context.' });
        const prompt = await resume();
        for (const text of ['Members:', 'Ask before release', 'Fix the layout', 'Check spacing and rotation']) expect(prompt).toContain(text);
        expect(prompt).not.toContain('old discussion');
        expect(await resume()).not.toContain('old discussion');
      }
    });

    it('leaves discussion unread during review and remembers the user request it showed', async () => {
      const [, dev, reviewer] = store.members(team.id);
      const transport: FakeTransport = new FakeTransport(turn => turn.handle === 'reviewer' && turn.prompt.includes('Catch up')
        ? { say: 'Noted' } : happy(() => transport)(turn));
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Review this export');
      store.addMessage({ teamId: team.id, taskId, from: dev.id, kind: 'message', text: 'A note for later' });
      await settle(subject);
      const review = transport.turns.find(t => t.handle === 'reviewer')!.prompt;
      expect(review).toContain('Review this export');
      expect(review).not.toContain('A note for later');
      subject.say(team, 'Catch up', { memberIds: [reviewer.id], taskId });
      await settle(subject);
      expect(transport.turns.at(-1)!.prompt).toContain('A note for later');
      expect(transport.turns.at(-1)!.prompt).not.toContain('Review this export');
    });

    it('does not mark cross-task mentions read during a final check', async () => {
      const [, , reviewer, tester] = store.members(team.id);
      const other = store.createTask(team.id, 'API', 40);
      store.updateTask(other.id, { phase: 'done' });
      const note = '@tester Please wait for API approval';
      store.addMessage({ teamId: team.id, taskId: other.id, from: reviewer.id, kind: 'message', text: note });
      const transport: FakeTransport = new FakeTransport(turn => turn.handle === 'tester' && !isAccept(turn)
        ? { say: 'Understood' } : happy(() => transport)(turn));
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Add export');
      const local = '@tester Check CSV';
      store.addMessage({ teamId: team.id, taskId, from: reviewer.id, kind: 'message', text: local });
      await settle(subject);
      const check = transport.turns.find(isAccept)!;
      expect(check.handle).toBe('tester');
      expect(check.prompt).toContain(local);
      expect(check.prompt).not.toContain(note);
      const saved = store.session(tester.id)!;
      store.saveSession(tester.id, { ...saved, told: { ...saved.told, turns: 20 } });
      subject.say(team, 'Update', { memberIds: [tester.id] });
      await settle(subject);
      expect(transport.turns.at(-1)!.prompt).toContain(note);
      expect(transport.turns.at(-1)!.prompt).not.toContain(local);
      subject.say(team, 'Back to API', { memberIds: [tester.id], taskId: other.id });
      await settle(subject);
      expect(transport.turns.at(-1)!.prompt).not.toContain(note);
    });

    it('delivers a backlog of mentions in order without hiding a notice during the check', async () => {
      const [, , reviewer, tester] = store.members(team.id);
      const other = store.createTask(team.id, 'API', 40);
      store.updateTask(other.id, { phase: 'done' });
      const notes = Array.from({ length: 61 }, (_, i) => `@tester note-${i}.`);
      for (const text of notes) store.addMessage({ teamId: team.id, taskId: other.id, from: reviewer.id, kind: 'message', text });
      store.addMessage({ teamId: team.id, taskId: other.id, from: reviewer.id, kind: 'notify', to: tester.id, text: 'Check the API' });
      const transport: FakeTransport = new FakeTransport(turn => turn.handle === 'tester' && !isAccept(turn)
        ? { say: 'Understood' } : happy(() => transport)(turn));
      const subject = engine(transport);
      const { taskId: current } = subject.say(team, 'Add export');
      await settle(subject);
      expect(transport.turns.find(isAccept)!.prompt).toContain('Check the API');
      store.addMessage({ teamId: team.id, taskId: current, from: 'user', kind: 'message', text: '@tester New requirement' });
      const seen: string[] = [];
      for (let i = 0; i < 5; i++) {
        if (i === 2) {
          const saved = store.session(tester.id)!;
          transport.sessions.get(saved.sessionId)!.items.push({ id: 'boundary', kind: 'user',
            text: 'This session is being continued from a previous conversation that ran out of context.' });
        }
        subject.say(team, 'Update', { memberIds: [tester.id], taskId: i === 0 ? current : i === 1 ? other.id : undefined });
        await settle(subject);
        const prompt = transport.turns.at(-1)!.prompt;
        expect(prompt.includes('@tester New requirement')).toBe(i === 0);
        expect(prompt).not.toContain('Check the API');
        seen.push(...prompt.match(/@tester note-\d+\./g) ?? []);
      }
      expect(seen).toEqual(notes);
    });

    it.each(['follow-up', 'lead answer', 'missing lead answer'])('keeps waiting for all peer answers when a %s adds requirements', async scenario => {
      const transport = new FakeTransport(turn => {
        if (turn.handle === 'lead') {
          if (turn.fresh) return plan({ key: 'api', title: 'Export', to: 'dev', files: false });
          if (turn.prompt.includes('All items are finished')) return { actions: [{ type: 'report', text: 'Ready' }] };
          if (turn.prompt.includes('Answer the teammate')) return { say: 'Include a header' };
          return { say: scenario === 'missing lead answer' ? '' : 'Include a header',
            actions: [{ type: 'assign', key: 'api', add: 'Check small screens' }] };
        }
        if (turn.handle === 'dev') return turn.fresh
          ? { actions: [{ type: 'ask', to: ['tester', scenario === 'follow-up' ? 'reviewer' : 'lead'], text: 'Format and header?' }] }
          : { actions: [{ type: 'done', summary: 'Built' }] };
        if (turn.handle === 'reviewer') return { say: 'Include a header' };
        return turn.fresh ? { actions: [{ type: 'ask_user', text: 'Which format?' }] } : { say: 'Use CSV only' };
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Add export');
      await settle(subject);
      const question = store.openMessages(taskId, 'question')[0];
      if (scenario === 'follow-up') {
        subject.say(team, 'Also check mobile', { taskId });
        await settle(subject);
      }
      const work = () => transport.turns.filter(t => t.handle === 'dev');
      expect(store.items(taskId)[0].detail).toContain('Check small screens');
      expect(work()).toHaveLength(1);
      expect(store.openMessages(taskId, 'ask')).toHaveLength(1);
      const restarted = engine(transport);
      restarted.answer(question.id, 'CSV');
      await settle(restarted);
      expect(store.openMessages(taskId, 'ask')).toHaveLength(0);
      expect(work()).toHaveLength(2);
      expect(work()[1].prompt).toContain('@tester answered: Use CSV only');
      expect(work()[1].prompt).toContain('answered: Include a header');
      expect(work()[1].prompt).toContain('Check small screens');
      expect(store.task(taskId)?.phase).toBe('done');
    });

    it.each(['answer', 'rejection'])('adds requirements to a queued %s without replacing it', async scenario => {
      const [, dev] = store.members(team.id);
      const reason = scenario === 'answer' ? 'CSV only, no JSON' : 'Wrong JSON encoding';
      const transport = new FakeTransport(turn => {
        if (isAccept(turn)) return { actions: [{ type: 'approve' }] };
        if (turn.handle === 'lead') {
          if (isReport(turn)) return { actions: [{ type: 'report', text: 'Ready' }] };
          if (turn.fresh) return plan({ key: 'api', title: 'Export', to: 'dev', files: false, review: true });
          return { actions: [{ type: 'assign', key: 'api', add: 'Check small screens' }] };
        }
        if (turn.handle === 'dev') return turn.fresh && scenario === 'answer'
          ? { actions: [{ type: 'ask_user', text: 'CSV or JSON?' }] }
          : { actions: [{ type: 'done', summary: 'Built' }] };
        return turn.fresh && scenario === 'rejection'
          ? { say: 'Please fix', actions: [{ type: 'reject', reasons: [reason] }] }
          : { actions: [{ type: 'approve' }] };
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Add export');
      for (let i = 0; i < 10 && !store.session(dev.id); i++) await subject.tick();
      const session = transport.sessions.get(store.session(dev.id)!.sessionId)!;
      if (scenario === 'answer') await settle(subject);
      else for (let i = 0; i < 10 && !store.deliveries('running').some(d => d.purpose === 'review'); i++) await subject.tick();
      session.busy = true;
      if (scenario === 'answer') subject.answer(store.openMessages(taskId, 'question')[0].id, reason);
      else for (let i = 0; i < 5; i++) await subject.tick();
      const queued = store.deliveries('queued').find(d => d.memberId === dev.id)!;
      expect(queued.event).toContain(reason);
      subject.say(team, 'One more requirement', { taskId });
      for (let i = 0; i < 5; i++) await subject.tick();
      expect(store.items(taskId)[0].detail).toContain('Check small screens');
      expect(store.delivery(queued.id)?.status).toBe('queued');
      session.busy = false;
      await settle(engine(transport));
      const work = transport.turns.filter(t => t.handle === 'dev');
      expect(work).toHaveLength(2);
      expect(work[1].prompt).toContain(reason);
      expect(work[1].prompt).toContain('Check small screens');
      expect(store.task(taskId)?.phase).toBe('done');
    });

    it('sends just additions, changes and removals, including changes to the recipient', async () => {
      const [, dev, reviewer, tester] = store.members(team.id);
      const transport = new FakeTransport(() => ({ say: 'OK' }));
      const subject = engine(transport);
      const turn = async () => {
        subject.say(team, 'Ping', { memberIds: [dev.id] });
        await settle(subject);
        return transport.turns.at(-1)!.prompt;
      };
      expect(await turn()).toContain('Members:');
      store.updateMember(reviewer.id, { paused: true });
      store.updateMember(tester.id, { removed: true });
      store.addMember(team.id, { ...members[2], handle: 'inspector' });
      store.updateMember(dev.id, { duty: 'Own the UI' });
      const changed = await turn();
      expect(changed).toContain('Added @inspector');
      expect(changed).toContain('No longer available: @tester');
      expect(changed).toContain('No longer available: @reviewer');
      expect(changed).toContain('You are @dev, the developer of this team. Role duty: Implement features, fix bugs, and write automated tests. Duty (takes precedence if they conflict): Own the UI.');
      expect(changed).not.toMatch(/@lead|Team goal:|Rules:/);
      expect(await turn()).not.toMatch(/Member changes:|Own the UI/);
      store.updateMember(reviewer.id, { paused: false });
      expect(await turn()).toContain('Added @reviewer');
    });

    it('reports renames separately from replacements, including self-renames, swaps, reused handles, and upgrades', async () => {
      const [lead, dev, reviewer, tester] = store.members(team.id);
      const transport = new FakeTransport((turn) => turn.handle === 'lead'
        ? { say: 'OK', actions: [{ type: 'finish' }] }
        : { say: 'OK' });
      const subject = engine(transport);
      const turnFor = async (memberId: string) => {
        subject.say(team, 'Ping', { memberIds: [memberId] });
        await settle(subject);
        return transport.turns.at(-1)!.prompt;
      };

      // Introduce dev first so lead's snapshot records dev's real native session ID.
      expect(await turnFor(dev.id)).toContain('Members:');
      expect(await turnFor(lead.id)).toContain('Members:');

      // Verify downgrade compatibility: persisted told.team keeps the legacy 4-element / 5-column shape.
      const savedLead = store.session(lead.id)!;
      const persisted = JSON.parse(savedLead.told.team!);
      expect(Array.isArray(persisted) && persisted.length === 4).toBe(true);
      expect(persisted[3].every((row: unknown) => Array.isArray(row) && row.length === 5)).toBe(true);
      expect(savedLead.told.rosterIds).toEqual([lead.id, dev.id, reviewer.id, tester.id]);

      // 1. Rename only: other members and the renamed member itself learn old -> new is the same session.
      store.updateMember(dev.id, { handle: 'anti' });
      const leadAfterRename = await turnFor(lead.id);
      expect(leadAfterRename).toContain('Member changes:\n- Renamed @dev to @anti (same member, same session)');
      expect(leadAfterRename).not.toMatch(/No longer available:|Added |@reviewer|@tester/);
      const selfAfterRename = await turnFor(dev.id);
      expect(selfAfterRename).toContain('You are now @anti (renamed from @dev, same session).');
      expect(selfAfterRename).toContain('- Renamed @dev to @anti (same member, same session)');
      expect(selfAfterRename).not.toMatch(/No longer available:|Added /);
      // No changes -> nothing repeated.
      expect(await turnFor(lead.id)).not.toMatch(/Member changes:|Renamed|You are/);
      expect(await turnFor(dev.id)).not.toMatch(/Member changes:|Renamed|You are/);

      // 2. Rename + duty/title (same session) and rename + tool/cwd change (new session).
      store.updateMember(dev.id, { handle: 'atlas', title: 'Backend developer', duty: 'Own server' });
      store.updateMember(reviewer.id, { handle: 'rex', serverId: 'other-tool', cwd: '/other-repo' });
      const leadAfterCombo = await turnFor(lead.id);
      expect(leadAfterCombo).toContain('- Renamed @anti to @atlas (same member, same session; Backend developer, developer, Linux:/repo/server): Own server');
      expect(leadAfterCombo).toContain('- Renamed @reviewer to @rex (same member, new session; reviewer, another machine:/other-repo): Review');
      expect(leadAfterCombo).not.toMatch(/No longer available:|Added /);
      const selfAfterCombo = await turnFor(dev.id);
      expect(selfAfterCombo).toContain('You are now @atlas (renamed from @anti, same session), the Backend developer (developer) of this team. Role duty: Design APIs, data storage, server logic, and automated tests. Duty (takes precedence if they conflict): Own server.');
      // Restore reviewer back to the original connection so we can include it in swaps.
      store.updateMember(reviewer.id, { serverId: members[2].serverId, cwd: members[2].cwd });
      await turnFor(lead.id);
      await turnFor(dev.id);

      // 3. Two members swap handles.
      store.updateMember(dev.id, { handle: 'rex' });
      store.updateMember(reviewer.id, { handle: 'atlas' });
      const leadAfterSwap = await turnFor(lead.id);
      expect(leadAfterSwap).toContain('- Renamed @atlas to @rex (same member, same session)');
      expect(leadAfterSwap).toContain('- Renamed @rex to @atlas (same member, same session)');
      expect(leadAfterSwap).not.toMatch(/No longer available:|Added /);
      expect(await turnFor(dev.id)).toContain('You are now @rex (renamed from @atlas, same session).');

      // 4. Renamed to a handle just vacated by a member who left.
      store.updateMember(tester.id, { removed: true });
      store.updateMember(dev.id, { handle: 'tester' });
      const leadAfterReuse = await turnFor(lead.id);
      expect(leadAfterReuse).toContain('- No longer available: @tester');
      expect(leadAfterReuse).toContain('- Renamed @rex to @tester (same member, same session)');
      expect(leadAfterReuse).not.toContain('Added @tester');

      // 5. Real replacements: different handle AND exact same handle/details with a new member ID.
      const replacement1 = store.addMember(team.id, { ...members[3], handle: 'qa' });
      store.updateMember(reviewer.id, { removed: true });
      const leadAfterReplace = await turnFor(lead.id);
      expect(leadAfterReplace).toContain('- No longer available: @atlas');
      expect(leadAfterReplace).toContain('- Added @qa (tester, Linux:/repo): Test');
      expect(leadAfterReplace).not.toContain('Renamed');

      // Same handle, role, duty, serverId, cwd, but a brand-new member ID.
      store.updateMember(replacement1.id, { removed: true });
      store.addMember(team.id, { ...members[3], handle: 'qa' });
      const leadAfterSameHandleReplace = await turnFor(lead.id);
      expect(leadAfterSameHandleReplace).toContain('- No longer available: @qa');
      expect(leadAfterSameHandleReplace).toContain('- Added @qa (tester, Linux:/repo): Test');
      expect(leadAfterSameHandleReplace).not.toContain('Renamed');
    });

    it('upgrades legacy told.team snapshots without rosterIds cleanly without false replacements or missed changes', async () => {
      const [lead, dev, reviewer, tester] = store.members(team.id);
      const transport = new FakeTransport((turn) => turn.handle === 'lead'
        ? { say: 'OK', actions: [{ type: 'finish' }] }
        : { say: 'OK' });
      const subject = engine(transport);
      const turnForLead = async () => {
        subject.say(team, 'Ping', { memberIds: [lead.id] });
        await settle(subject);
        return transport.turns.at(-1)!.prompt;
      };

      expect(await turnForLead()).toContain('Members:');

      // Strip rosterIds to simulate a session persisted before this upgrade.
      const stripIds = () => {
        const saved = store.session(lead.id)!;
        const { rosterIds: _dropped, ...legacyTold } = saved.told;
        store.saveSession(lead.id, { ...saved, told: legacyTold });
      };

      // Case A: No real changes on first upgraded turn -> no Member changes, and rosterIds is backfilled.
      stripIds();
      expect(await turnForLead()).not.toMatch(/Member changes:|No longer available:|Added |Updated /);
      expect(store.session(lead.id)!.told.rosterIds).toEqual([lead.id, dev.id, reviewer.id, tester.id]);
      // Subsequent rename now works via the backfilled IDs.
      store.updateMember(dev.id, { handle: 'anti' });
      expect(await turnForLead()).toContain('- Renamed @dev to @anti (same member, same session)');

      // Case B: Legacy snapshot + real changes on the very first upgraded turn -> reports only real changes.
      stripIds();
      store.updateMember(dev.id, { duty: 'Own API' });
      store.updateMember(tester.id, { removed: true });
      store.addMember(team.id, { ...members[3], handle: 'verifier' });
      const firstChanged = await turnForLead();
      expect(firstChanged).toContain('Member changes:');
      expect(firstChanged).toContain('- No longer available: @tester');
      expect(firstChanged).toContain('- Updated @anti (developer, Linux:/repo/server): Own API');
      expect(firstChanged).toContain('- Added @verifier (tester, Linux:/repo): Test');
      expect(firstChanged).not.toMatch(/@lead|@reviewer/);
      // Next turn with no changes stays quiet.
      expect(await turnForLead()).not.toMatch(/Member changes:|No longer available:|Added |Updated /);

      // Case C: Downgrade check — old parser still recognizes told.team with exact 4-element / 5-column shape.
      const downgraded = JSON.parse(store.session(lead.id)!.told.team!);
      expect(Array.isArray(downgraded) && downgraded.length === 4).toBe(true);
      expect(downgraded[3].every((row: unknown) => Array.isArray(row) && row.length === 5)).toBe(true);
      expect(downgraded[3].map((row: string[]) => row[0])).toEqual(['lead', 'anti', 'reviewer', 'verifier']);

      // Case D: Rename immediately after upgrade (before any turn!) — both startup backfill and pre-update backfill.
      const stripAll = (ids: string[]) => {
        for (const id of ids) {
          const saved = store.session(id);
          if (!saved) continue;
          const { rosterIds: _ids, rosterSessions: _sessions, ...legacyTold } = saved.told;
          store.saveSession(id, { ...saved, told: legacyTold });
        }
      };
      // Ensure dev (now @anti) also has a session, plus a second identical-duty developer for swap-on-upgrade.
      const dev2 = store.addMember(team.id, { ...members[1], handle: 'twin', duty: 'Own API' });
      const turnFor = async (memberId: string) => {
        subject.say(team, 'Ping', { memberIds: [memberId] });
        await settle(subject);
        return transport.turns.at(-1)!.prompt;
      };
      await turnFor(lead.id);
      await turnFor(dev.id);
      await turnFor(dev2.id);

      // Re-open store on the same DB after stripping IDs (simulating real Gate upgrade startup) then rename before any turn.
      stripAll([lead.id, dev.id, dev2.id]);
      const reopened = createTeamStore(db);
      reopened.updateMember(dev.id, { handle: 'anti2' });
      const leadPrompt = await turnFor(lead.id);
      expect(leadPrompt).toContain('- Renamed @anti to @anti2 (same member, same session)');
      expect(leadPrompt).not.toMatch(/No longer available: @anti|Added @anti2/);
      const selfPrompt = await turnFor(dev.id);
      expect(selfPrompt).toContain('You are now @anti2 (renamed from @anti, same session).');
      expect(selfPrompt).not.toMatch(/No longer available: @anti|Added @anti2/);

      // Two identical-duty members swap handles right after legacy snapshot without even restarting store.
      await turnFor(dev2.id);
      stripAll([lead.id, dev.id, dev2.id]);
      store.updateMember(dev.id, { handle: 'twin' });
      store.updateMember(dev2.id, { handle: 'anti2' });
      const leadAfterSwap = await turnFor(lead.id);
      expect(leadAfterSwap).toContain('- Renamed @anti2 to @twin (same member, same session)');
      expect(leadAfterSwap).toContain('- Renamed @twin to @anti2 (same member, same session)');
      expect(leadAfterSwap).not.toMatch(/No longer available:|Added /);
      expect(await turnFor(dev.id)).toContain('You are now @twin (renamed from @anti2, same session).');
      expect(await turnFor(dev2.id)).toContain('You are now @anti2 (renamed from @twin, same session).');
    });

    it('preserves rename notice on periodic reintroduction and reports new session after adopt or renew', async () => {
      const [lead, dev] = store.members(team.id);
      const transport = new FakeTransport((turn) => turn.handle === 'lead'
        ? { say: 'OK', actions: [{ type: 'finish' }] }
        : { say: 'OK' });
      const subject = engine(transport);
      const turnFor = async (memberId: string) => {
        subject.say(team, 'Ping', { memberIds: [memberId] });
        await settle(subject);
        return transport.turns.at(-1)!.prompt;
      };

      // Start dev first so lead records dev's real native session ID.
      await turnFor(dev.id);
      await turnFor(lead.id);

      // 1. Periodic reintroduction (turn 20) still announces renames for both lead and the renamed member.
      for (const id of [lead.id, dev.id]) {
        const saved = store.session(id)!;
        store.saveSession(id, { ...saved, told: { ...saved.told, turns: 20 } });
      }
      store.updateMember(dev.id, { handle: 'anti' });
      const leadReintro = await turnFor(lead.id);
      expect(leadReintro).toContain('Members:');
      expect(leadReintro).toContain('- @anti (renamed from @dev, same member, same session; developer, Linux:/repo/server): Build');
      const devReintro = await turnFor(dev.id);
      expect(devReintro).toContain('You are now @anti (renamed from @dev, same session), the developer of this team. Role duty: Implement features, fix bugs, and write automated tests. Duty (takes precedence if they conflict): Build.');
      expect(devReintro).toContain('- @anti (renamed from @dev, same member, same session; developer, Linux:/repo/server): Build');

      // 2. Adopting a different native session in the same serverId + cwd before renaming reports "new session".
      const adoptedId = 'adopted-session-b';
      transport.sessions.set(adoptedId, {
        serverId: dev.serverId, cwd: dev.cwd, items: [], busy: false, handle: '',
      });
      await subject.adopt(dev.id, adoptedId);
      store.updateMember(dev.id, { handle: 'atlas' });
      const leadAfterAdopt = await turnFor(lead.id);
      expect(leadAfterAdopt).toContain('- Renamed @anti to @atlas (same member, new session)');
      expect(leadAfterAdopt).not.toContain('same session');

      // 3. Renewing the session before renaming also reports "new session".
      subject.renew(dev.id);
      store.updateMember(dev.id, { handle: 'nova' });
      const leadAfterRenew = await turnFor(lead.id);
      expect(leadAfterRenew).toContain('- Renamed @atlas to @nova (same member, new session)');
      expect(leadAfterRenew).not.toContain('same session');
    });

    it('preserves resolvable member IDs when a legacy roster has a stale pre-upgrade handle', async () => {
      const [lead, dev] = store.members(team.id);
      const qa = store.addMember(team.id, { ...members[1], handle: 'qa' });
      const ops = store.addMember(team.id, { ...members[3], handle: 'ops' });
      const transport = new FakeTransport((turn) => turn.handle === 'lead'
        ? { say: 'OK', actions: [{ type: 'finish' }] }
        : { say: 'OK' });
      const subject = engine(transport);
      const turnFor = async (memberId: string) => {
        subject.say(team, 'Ping', { memberIds: [memberId] });
        await settle(subject);
        return transport.turns.at(-1)!.prompt;
      };

      await turnFor(dev.id);
      await turnFor(qa.id);
      await turnFor(lead.id);

      const simulateStaleUpgrade = (fromHandle: string, toHandle: string) => {
        // Persist legacy told (without rosterIds/rosterSessions), then rename ops in DB as older Gate would before upgrade.
        for (const id of [lead.id, dev.id, qa.id]) {
          const saved = store.session(id)!;
          const { rosterIds: _ids, rosterSessions: _sessions, ...legacyTold } = saved.told;
          db.prepare('UPDATE team_sessions SET told = ? WHERE memberId = ?').run(JSON.stringify(legacyTold), id);
        }
        db.prepare('UPDATE team_members SET handle = ? WHERE id = ? AND handle = ?').run(toHandle, ops.id, fromHandle);
        return createTeamStore(db);
      };

      // Case A: Pre-upgrade ops -> support, then identical-duty dev & qa swap handles after upgrade.
      const upgradedA = simulateStaleUpgrade('ops', 'support');
      upgradedA.updateMember(dev.id, { handle: 'qa' });
      upgradedA.updateMember(qa.id, { handle: 'dev' });

      const leadAfterSwap = await turnFor(lead.id);
      expect(leadAfterSwap).toContain('- No longer available: @ops');
      expect(leadAfterSwap).toContain('- Added @support');
      expect(leadAfterSwap).toContain('- Renamed @dev to @qa (same member, same session)');
      expect(leadAfterSwap).toContain('- Renamed @qa to @dev (same member, same session)');
      expect(await turnFor(dev.id)).toContain('You are now @qa (renamed from @dev, same session).');
      expect(await turnFor(qa.id)).toContain('You are now @dev (renamed from @qa, same session).');

      // Case B: Pre-upgrade support -> infra, then single rename dev (currently @qa) -> anti after upgrade.
      const upgradedB = simulateStaleUpgrade('support', 'infra');
      upgradedB.updateMember(dev.id, { handle: 'anti' });

      const leadAfterRename = await turnFor(lead.id);
      expect(leadAfterRename).toContain('- No longer available: @support');
      expect(leadAfterRename).toContain('- Added @infra');
      expect(leadAfterRename).toContain('- Renamed @qa to @anti (same member, same session)');
      expect(leadAfterRename).not.toMatch(/No longer available: @qa|Added @anti/);
      expect(await turnFor(dev.id)).toContain('You are now @anti (renamed from @qa, same session).');
    });

    it.each(['periodic', 'renewal', 'compact', 'ordinary'])('resends prerequisites for %s context and combines unsent additions', async mode => {
      const [, dev] = store.members(team.id);
      store.updateTeam(team.id, { handbook: '- Ask before release' });
      const transport = new FakeTransport(turn => {
        if (turn.handle === 'lead') return turn.fresh
          ? plan({ key: 'ios', title: 'Layout', to: 'dev', detail: 'Initial goal', files: false })
          : { actions: ['First addition', 'Second addition'].map(add => ({ type: 'assign', key: 'ios', add })) };
        return { actions: [{ type: 'ask_user', text: 'Which size?' }] };
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Initial request');
      await settle(subject);
      expect(transport.turns[0].prompt).toContain('without repeating the handbook');
      const saved = store.session(dev.id)!;
      if (mode === 'periodic') store.saveSession(dev.id, { ...saved, told: { ...saved.told, turns: 20 } });
      if (mode === 'renewal') subject.renew(dev.id);
      if (mode === 'compact') transport.sessions.get(saved.sessionId)!.items.push({ id: 'boundary', kind: 'user',
        text: 'This session is being continued from a previous conversation that ran out of context.' });
      const question = store.openMessages(taskId, 'question')[0];
      subject.say(team, 'More requirements', { taskId });
      await settle(subject);
      expect(store.openMessages(taskId, 'question')).toEqual([question]);
      expect(transport.turns.filter(t => t.handle === 'dev')).toHaveLength(1);
      subject.answer(question.id, 'Small');
      await settle(subject);
      const work = transport.turns.filter(t => t.handle === 'dev');
      expect(work).toHaveLength(2);
      expect(work[1].prompt).toContain('The user answered: Small');
      expect(work[1].prompt).toContain('First addition\n\nSecond addition');
      for (const part of ['Initial goal', 'Initial request', 'Ask before release', 'Team goal:', 'Members:', 'Rules:']) {
        expect(work[1].prompt.includes(part)).toBe(mode !== 'ordinary');
      }
      expect(work[1].fresh).toBe(mode === 'renewal');
      expect(store.items(taskId)[0].detail).toBe('Initial goal\n\nFirst addition\n\nSecond addition');
    });

    it('queues an addition behind running work without repeating prerequisites or losing the review', async () => {
      const [, dev] = store.members(team.id);
      const transport = new FakeTransport(turn => {
        if (isAccept(turn) || turn.prompt.includes('Review [ios]')) return { actions: [{ type: 'approve' }] };
        if (turn.handle === 'lead') {
          if (isReport(turn)) return { actions: [{ type: 'report', text: 'Ready' }] };
          if (!turn.fresh) return { actions: [{ type: 'assign', key: 'ios', add: 'Also check rotation' }] };
          return plan({ key: 'prep', title: 'Prepare', to: 'reviewer', files: false },
            { key: 'ios', title: 'Layout', detail: 'Check spacing', to: 'dev', after: ['prep'], files: false, review: true });
        }
        if (turn.handle === 'reviewer') return { actions: [{ type: 'done', summary: 'Fixture ready' }] };
        if (turn.handle === 'dev' && turn.fresh) return undefined;
        return { actions: [{ type: 'done', summary: 'Checked' }] };
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Mobile UI');
      for (let i = 0; i < 10 && !store.session(dev.id); i++) await subject.tick();
      const session = transport.sessions.get(store.session(dev.id)!.sessionId)!;
      subject.say(team, 'Check landscape too', { taskId });
      for (let i = 0; i < 5; i++) await subject.tick();
      expect(store.items(taskId)[1]).toMatchObject({ detail: 'Check spacing\n\nAlso check rotation', after: ['prep'], status: 'waiting' });
      expect(transport.turns.filter(t => t.handle === 'dev')).toHaveLength(1);
      session.items.push({ kind: 'assistant', id: 'reply', text: '```gate-team\n{"actions":[{"type":"done","summary":"Before update"}]}\n```' });
      session.busy = false;
      await settle(subject);
      const work = transport.turns.filter(t => t.handle === 'dev');
      expect(work).toHaveLength(2);
      expect(work[0].prompt).toContain('Finished before you:');
      expect(work[1].prompt).toContain('Also check rotation');
      expect(work[1].prompt).not.toMatch(/Check spacing|Finished before you:|Fixture ready/);
      expect(transport.turns.find(t => t.prompt.includes('Review [ios]'))?.prompt).toContain('Check spacing\n\nAlso check rotation');
      expect(store.task(taskId)?.phase).toBe('done');
    });

    it('rejects invalid add actions instead of treating them as replacements', () => {
      for (const fields of [{ add: ' ' }, { add: true }, { add: 'X', detail: 'Y' }, { add: 'X', files: false }, { add: 'X', after: [] }]) {
        const action = { type: 'assign', key: 'ios', title: 'Layout', to: 'dev', ...fields };
        expect(parseReply('```gate-team\n' + JSON.stringify({ actions: [action] }) + '\n```', 'lead')).toHaveProperty('problem');
      }
    });

    it('keeps a supplement short and sends the full requirements to review and final check', async () => {
      const original = 'Verify the iOS layout. ' + '原始要求'.repeat(244);
      const extra = 'Use the test phone first.';
      const [lead, dev, reviewer] = store.members(team.id);
      for (const member of store.members(team.id)) store.updateMember(member.id, { duty: member.duty.padEnd(150, '职') });
      for (const handle of ['writer', 'design']) store.addMember(team.id, { ...members[1], handle, duty: handle.padEnd(150, '职') });
      store.updateTeam(team.id, { handbook: '- ' + '约'.repeat(3842) });
      const transport = new FakeTransport(turn => {
        if (isAccept(turn) || turn.prompt.includes('Review [ios]')) return { actions: [{ type: 'approve' }] };
        if (turn.handle === 'lead') {
          if (isReport(turn)) return { actions: [{ type: 'report', text: 'Completed' }] };
          if (turn.fresh) return plan({ key: 'ios', title: 'Layout', to: 'dev', detail: original, files: false, review: true });
          return { actions: [{ type: 'assign', key: 'ios', add: extra }] };
        }
        return turn.fresh ? { actions: [{ type: 'ask_user', text: 'Which device?' }] }
          : { actions: [{ type: 'done', summary: 'Verified.' }] };
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Check the mobile layout');
      await settle(subject);
      const other = store.createTask(team.id, 'Unrelated project', 40);
      store.updateTask(other.id, { phase: 'done' });
      store.updateMember(reviewer.id, { duty: 'Inspect accessibility' });
      for (let i = 0; i < 8; i++) store.addMessage({ teamId: team.id, taskId: other.id, from: lead.id, kind: 'message',
        text: 'Unrelated progress'.padEnd(361, '群') });
      const notice = store.addMessage({ teamId: team.id, taskId: other.id, from: reviewer.id, kind: 'notify', to: dev.id,
        text: 'N'.repeat(299) + '😀' + '尾'.repeat(708) });
      const next = engine(transport);
      next.say(team, 'Prioritize the phone', { taskId });
      await settle(next);
      next.answer(store.openMessages(taskId, 'question')[0].id, 'Phone');
      await settle(next);
      const work = transport.turns.filter(t => t.handle === 'dev');
      const prompt = work[1].prompt;
      expect(Array.from(prompt).length).toBeLessThan(1200);
      expect(prompt).toContain(extra);
      expect(prompt).not.toContain(original);
      expect(prompt).not.toContain('Unrelated progress');
      expect(prompt).not.toContain('约'.repeat(20));
      expect(prompt).toContain('Inspect accessibility');
      expect(prompt).not.toContain('职'.repeat(20));
      expect(prompt).toContain('N'.repeat(299) + '😀');
      expect(prompt).not.toContain('尾');
      expect(prompt).toContain('task #' + other.number);
      expect(prompt).toContain('message #' + notice.id);
      const full = original + '\n\n' + extra;
      expect(store.items(taskId)[0]).toMatchObject({ detail: full, files: false, review: true, status: 'done' });
      expect(transport.turns.find(t => t.prompt.includes('Review [ios]'))?.prompt).toContain(full);
      expect(transport.turns.find(isAccept)?.prompt).toContain(full);
    });
  });

  it('keeps one session per member across conversations and tasks', async () => {
    const transport: FakeTransport = new FakeTransport((turn) => turn.prompt.includes('Hello') || turn.prompt.includes('Bye')
      ? { say: `Hi from ${turn.handle}.`, actions: turn.handle === 'lead' ? [{ type: 'finish' }] : [] } : happy(() => transport)(turn));
    const subject = engine(transport);
    const everyone = store.members(team.id).map(({ id }) => id);
    subject.say(team, 'Hello', { memberIds: everyone });
    await settle(subject);
    subject.say(team, 'Add export');
    await settle(subject);
    const before = transport.turns.length;
    subject.say(team, 'Bye', { memberIds: everyone });
    await settle(subject);
    expect(store.tasks(team.id).map(({ phase }) => phase)).toEqual(['done', 'done', 'done']);
    expect(transport.sessions.size).toBe(4);
    // Later turns bring only what is new.
    for (const turn of transport.turns.slice(before)) {
      expect(turn.prompt).not.toContain('Team goal:');
      expect(turn.prompt).not.toContain('Rules:');
      expect(turn.prompt.length).toBeLessThan(turn.handle === 'lead' ? 2200 : 1400);
    }
    // Handbook edits do not resend the introduction.
    store.updateTeam(team.id, { handbook: 'Use tabs.' });
    const dev = store.members(team.id).find(({ handle }) => handle === 'dev')!;
    subject.say(team, 'Hello', { memberIds: [dev.id] });
    await settle(subject);
    expect(transport.turns.at(-1)!.prompt).toContain('Use tabs.');
    expect(transport.turns.at(-1)!.prompt).not.toContain('Rules:');
    expect(transport.sessions.size).toBe(4);
    subject.renew(dev.id);
    subject.say(team, 'Hello', { memberIds: [dev.id] });
    await settle(subject);
    expect(transport.turns.at(-1)).toMatchObject({ fresh: true, prompt: expect.stringContaining('You are @dev') });
    expect(transport.turns.at(-1)!.prompt).not.toContain('Hi from lead.');
  });

  it("lets the user's own session take a member's place without renaming it", async () => {
    const transport: FakeTransport = new FakeTransport(({ handle }) => ({ say: 'Hi.', actions: handle === 'lead' ? [{ type: 'finish' }] : [] }));
    const subject = engine(transport);
    const [lead, dev] = store.members(team.id);
    transport.sessions.set('mine', { cwd: '/repo', serverId: 'claude', items: [], busy: false, handle: '' });
    await expect(subject.adopt(dev.id, 'mine')).rejects.toThrow('This session works in /repo');
    await subject.adopt(lead.id, 'mine');
    await expect(subject.adopt(store.members(team.id)[3].id, 'mine')).rejects.toThrow('already belongs');
    for (const text of ['Hello', 'Again']) {
      subject.say(team, text, { memberIds: [lead.id, dev.id] });
      await settle(subject);
    }
    const own = transport.turns.filter(({ handle }) => handle === 'lead');
    expect(own.map(({ sessionId, fresh }) => [sessionId, fresh])).toEqual([['mine', false], ['mine', false]]);
    expect(own[0].prompt).toContain('You are @lead');
    expect(own[1].prompt).not.toContain('You are @lead');
    expect(new Set(transport.renamed)).toEqual(new Set([store.session(dev.id)!.sessionId]));
  });

  it('reads a reply that follows a compressed history and warns about a changed checkout', async () => {
    const transport: FakeTransport = new FakeTransport(happy(() => transport));
    let state = 0;
    transport.checkout = () => String(state++);
    const read = transport.read.bind(transport);
    transport.read = async (serverId, sessionId) => {
      const result = await read(serverId, sessionId);
      return { ...result, items: result.items.flatMap((item) => item.kind === 'assistant'
        ? [{ id: `c${item.id}`, kind: 'user' as const, text: 'This session is being continued from a previous conversation that ran out of context.' }, item] : [item]) };
    };
    const subject = engine(transport);
    subject.say(team, 'Add export');
    await settle(subject);
    expect(task().phase).toBe('done');
    expect(store.messages(team.id, 500).filter(({ text }) => text.includes('Your own checkout in /repo changed'))).toHaveLength(2);
  });

  it('returns rejected work to the author and asks the user only after three lead decisions', async () => {
    let plans = 0;
    const transport: FakeTransport = new FakeTransport((turn) => turn.handle === 'lead' ? plan({ key: 'api', to: 'dev', title: 'Revision ' + plans++ })
      : turn.handle === 'dev' ? { say: 'Done.', actions: [{ type: 'done', summary: 'Mine is right' }] }
        : { say: 'No.', actions: [{ type: 'reject', reasons: ['Missing check'] }] });
    const subject = engine(transport);
    subject.say(team, 'Add export');
    await settle(subject);
    expect(kinds().filter((kind) => kind === 'reject')).toHaveLength(6);
    const question = store.openMessages(task().id, 'question')[0];
    expect(question.text).toContain('Mine is right');
    expect(question.text).toContain('Missing check');
    expect(question.text).toMatch(/Revision 1[\s\S]*Revision 2[\s\S]*Revision 3/);
    expect(transport.turns.filter(({ handle }) => handle === 'dev')).toHaveLength(6);
    // The reviewer keeps its context across rounds.
    expect(new Set(transport.turns.filter(({ handle }) => handle === 'reviewer').map(({ sessionId }) => sessionId)).size).toBe(1);
    subject.answer(question.id, 'Try again');
    await subject.tick();
    expect(transport.turns.filter(({ handle }) => handle === 'dev')).toHaveLength(7);
  });

  it('lets the lead recruit a reviewer without repeating the completed work', async () => {
    const [lead, , ...others] = store.members(team.id);
    for (const member of others) store.updateMember(member.id, { removed: true });
    const transport: FakeTransport = new FakeTransport(turn => {
      if (turn.handle === 'lead') return isReport(turn) ? report : turn.prompt.includes('available to review')
        ? { actions: [{ type: 'hire', role: 'reviewer', duty: 'Inspect' }] }
        : plan({ key: 'api', to: 'dev', title: 'API' });
      return happy(() => transport)(turn);
    });
    const subject = engine(transport);
    subject.say(team, 'Check API');
    await subject.tick();
    await subject.tick();
    store.updateMember(lead.id, { paused: true });
    for (let i = 0; i < 5; i++) await subject.tick();
    expect(store.openMessages(task().id, 'question')).toEqual([]);
    expect(store.deliveries('queued')).toMatchObject([{ purpose: 'lead' }]);
    store.updateMember(lead.id, { paused: false });
    await settle(engine(transport));
    expect(task().phase).toBe('done');
    expect(transport.turns.filter(t => t.handle === 'dev')).toHaveLength(1);
    expect(transport.turns.some(t => t.handle.startsWith('reviewer') && t.prompt.includes('Review [api]'))).toBe(true);
  });

  it.each(['bad reply', 'quota', 'empty'])('routes a confirmed member failure to the lead: %s', async mode => {
    const transport = new FakeTransport(turn => {
      if (turn.handle === 'lead') return turn.prompt.includes('could not finish')
        ? { actions: [{ type: 'assign', key: 'a', to: 'tester', title: 'Recover', files: false }] }
        : turn.prompt.includes('No files were changed') ? report : plan({ key: 'a', to: 'dev', title: 'Read', files: false });
      if (turn.handle === 'tester') return { actions: [{ type: 'done', summary: 'Recovered' }] };
      return mode === 'bad reply' ? 'malformed' : '';
    });
    const subject = engine(transport);
    subject.say(team, 'Read');
    for (let i = 0; i < 6 && !transport.turns.some(t => t.handle === 'dev'); i++) await subject.tick();
    if (mode === 'quota') transport.sessions.get(transport.turns.at(-1)!.sessionId)!.items.push({ id: 'n', kind: 'notice', text: 'Out of quota' });
    await settle(subject);
    expect(store.openMessages(task().id, 'question')).toEqual([]);
    expect(task().phase).toBe('done');
    expect(transport.turns.filter(t => t.handle === 'dev')).toHaveLength(mode === 'bad reply' ? 2 : 1);
    expect(transport.turns[mode === 'bad reply' ? 3 : 2].prompt).toContain(mode === 'quota' ? 'Out of quota' : 'could not finish');
  });

  it('asks the user directly for a member send with unknown outcome', async () => {
    const transport = new FakeTransport(() => plan({ key: 'a', to: 'dev', title: 'Check', files: false }));
    const subject = engine(transport);
    subject.say(team, 'Check');
    await subject.tick();
    transport.failStart = 'Disconnected during send';
    await settle(subject);
    expect(store.openMessages(task().id, 'question')[0].text).toContain('Disconnected during send');
    expect(transport.turns).toHaveLength(1);
  });

  it('routes the lead’s own disputed work to the user', async () => {
    const transport = new FakeTransport(turn => {
      if (turn.handle === 'reviewer') return { actions: [{ type: 'reject', reasons: ['Missing'] }] };
      if (turn.fresh) return plan({ key: 'a', to: 'lead', title: 'Analysis', files: false, review: true });
      return { actions: [{ type: 'done', summary: 'Ready' }] };
    });
    const subject = engine(transport);
    subject.say(team, 'Check');
    await settle(subject);
    expect(store.openMessages(task().id, 'question')[0].payload.options).toContain('Accept the change');
    expect(store.items(task().id)[0].rounds).toBe(3);
  });

  it('refuses accept for ordinary work and never allows the lead to overrule a failed final check', async () => {
    let started = false;
    const transport = new FakeTransport(turn => {
      if (isAccept(turn)) return { actions: [{ type: 'reject', reasons: ['Incomplete'] }] };
      if (turn.handle === 'lead') {
        if (started) return { actions: [{ type: 'accept', key: 'a', text: 'Skip the final check' }, { type: 'report', text: 'Passed' }] };
        started = true;
        return plan({ key: 'a', title: 'A', to: 'dev', review: true, files: false });
      }
      if (turn.handle === 'reviewer') return { actions: [{ type: 'approve' }] };
      return { actions: [{ type: 'done', summary: 'Ready' }] };
    });
    const subject = engine(transport);
    subject.say(team, 'Test');
    await settle(subject);
    expect(task().acceptRounds).toBe(1);
    expect(kinds()).not.toContain('report');
    expect(store.openMessages(task().id, 'question')).toHaveLength(1);
  });

  it.each(['missing reason', 'not disputed', 'own work', 'reassigned', 'dropped', 'finished'])('does not accept an invalid dispute: %s', async mode => {
    const [lead, dev] = store.members(team.id);
    const { id: taskId } = store.createTask(team.id, 'Test', 40);
    const item = store.addItem(taskId, { key: 'a', title: 'A', detail: '', after: [], review: true, files: false,
      assigneeId: mode === 'own work' ? lead.id : dev.id });
    store.updateTask(taskId, { phase: 'working' });
    store.updateItem(item.id, { status: mode === 'finished' ? 'done' : mode === 'dropped' ? 'dropped' : 'working', rounds: 3 });
    if (mode !== 'not disputed') store.addMessage({ teamId: team.id, taskId, itemId: item.id, from: 'gate', to: lead.id,
      kind: 'message', text: 'Disputed review', payload: { open: mode !== 'reassigned', round: 3 } });
    store.addDelivery({ teamId: team.id, taskId, memberId: lead.id, purpose: 'lead', event: 'Decide' });
    const transport = new FakeTransport(() => ({ actions: [{ type: 'accept', key: 'a', text: mode === 'missing reason' ? '' : 'Skip' }] }));
    await settle(engine(transport));
    expect(store.item(item.id)?.unverified).toEqual([]);
    expect(transport.turns).toHaveLength(2);
    expect(store.openMessages(taskId, 'question')[0].text).toContain('accept requires');
  });

  it('queues the revised item for a paused author and resumes once', async () => {
    const [, dev] = store.members(team.id);
    let reviews = 0;
    const transport = new FakeTransport(turn => {
      if (isAccept(turn)) return { actions: [{ type: 'approve' }] };
      if (isReport(turn)) return report;
      if (turn.handle === 'lead') return plan({ key: 'x', to: 'dev', title: 'Read', files: false, review: true });
      if (turn.handle === 'dev') return { actions: [{ type: 'done', summary: 'Reviewed' }] };
      if (++reviews === 3) store.updateMember(dev.id, { paused: true });
      return { actions: [reviews > 3 ? { type: 'approve' } : { type: 'reject', reasons: ['Fix'] }] };
    });
    const subject = engine(transport);
    subject.say(team, 'Read');
    for (let i = 0; i < 22; i++) await subject.tick();
    expect(store.deliveries('queued')).toMatchObject([{ memberId: dev.id, purpose: 'work' }]);
    store.updateMember(dev.id, { paused: false });
    await settle(engine(transport));
    expect(reviews).toBe(4);
    expect(transport.turns.filter(t => t.handle === 'lead')).toHaveLength(3);
    expect(task().phase).toBe('done');
  });

  it('keeps the lead’s own doubt with the user', async () => {
    const transport = new FakeTransport(turn => turn.handle === 'lead'
      ? { actions: [{ type: 'doubt', text: 'Unclear scope' }, { type: 'assign', key: 'a', to: 'dev', title: 'Read', files: false }] }
      : { actions: [{ type: 'done', summary: 'Ready' }] });
    const subject = engine(transport);
    subject.say(team, 'Read');
    await settle(subject);
    expect(store.openMessages(task().id, 'question')[0].text).toContain('Unclear scope');
    expect(transport.turns.filter(t => t.handle === 'lead')).toHaveLength(1);
  });

  it('escalates an idle lead after a reminder without silently waiving final checks', async () => {
    let planning = true;
    const transport = new FakeTransport(turn => {
      if (turn.handle === 'lead') {
        if (!planning) return { actions: [{ type: 'report', text: 'Skip' }] };
        planning = false;
        return plan({ key: 'x', to: 'dev', title: 'API', files: false, review: true });
      }
      if (isAccept(turn)) return 'Bad check reply';
      return { actions: [{ type: turn.handle === 'dev' ? 'done' : 'approve' }] };
    });
    const subject = engine(transport);
    subject.say(team, 'Read');
    await settle(subject);
    expect(transport.turns.filter(t => t.handle === 'lead').map(t => t.prompt)).toMatchObject([
      expect.any(String), expect.stringContaining('could not finish'), expect.stringContaining('Nobody is working')]);
    expect(kinds()).not.toContain('report');
    const [question] = store.openMessages(task().id, 'question');
    expect(question.text).toMatch(/stopped moving[\s\S]*Bad check reply/);
    expect(question.payload.options).toContain('Accept the result');
    subject.answer(question.id, 'Accept the result');
    await settle(subject);
    expect(task().phase).toBe('done');
    expect(store.taskMessages(task().id).at(-1)?.payload.unverified).toContain('The final check did not pass.');
  });

  it('passes a question to a teammate and continues with the answer', async () => {
    let asked = false;
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (turn.handle === 'dev' && !asked) { asked = true; return { say: 'Checking.', actions: [{ type: 'ask', to: 'tester', text: 'Which format?' }] }; }
      if (turn.handle === 'tester' && !isAccept(turn)) return { say: 'CSV.', actions: [] };
      return happy(() => transport)(turn);
    });
    const subject = engine(transport);
    subject.say(team, 'Add export');
    await settle(subject);
    expect(task().phase).toBe('done');
    expect(transport.turns.find(({ prompt }) => prompt.includes('@tester answered: CSV.'))?.handle).toBe('dev');
    const answer = store.messages(team.id, 500).find(({ kind }) => kind === 'answer')!;
    expect(store.member(answer.to!)?.handle).toBe('dev');
    expect(answer.payload).not.toHaveProperty('forUser');
  });

  it('asks several members at once and continues when all have answered', async () => {
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (turn.handle !== 'lead') return { say: `I am ${turn.handle}.`, actions: [] };
      return turn.prompt.includes('@dev answered') ? { say: 'That is everyone.', actions: [{ type: 'finish' }] }
        : { say: 'Please introduce yourselves.', actions: ['dev', 'reviewer', 'tester'].map((to) => ({ type: 'ask', to, text: 'Who are you?' })) };
    });
    const subject = engine(transport);
    subject.say(team, 'Introduce yourselves');
    await settle(subject);
    expect(transport.turns.map(({ handle }) => handle).sort()).toEqual(['dev', 'lead', 'lead', 'reviewer', 'tester']);
    expect(task().turns).toBe(5);
    // One message addresses everybody.
    expect(kinds()).toEqual(['message', 'message', 'ask', 'answer', 'answer', 'answer', 'message']);
    const messages = store.messages(team.id, 99);
    expect(messages[2].payload).toMatchObject({ forUser: true, open: false, asked: [{}, {}, {}] });
    for (const reply of messages.slice(3, 6)) expect(reply.payload).toMatchObject({ forUser: true, replyTo: messages[2].id });
    expect(transport.turns.at(-1)!.prompt).toMatch(/@dev answered[\s\S]*@reviewer answered[\s\S]*@tester answered/);
    expect(task().phase).toBe('done');
    expect(transport.worktreeCalls).toEqual([]);
  });

  it('keeps questions internal when the lead assigns work and asks in the same turn', async () => {
    const transport = new FakeTransport(turn => {
      if (turn.handle === 'tester') return { say: 'I checked.', actions: [] };
      if (turn.handle !== 'lead' || !turn.fresh) return undefined;
      const reply = plan({ key: 'look', to: 'dev', title: 'Look', files: false, review: false });
      return { ...reply, actions: [...reply.actions, { type: 'ask', to: 'tester', text: 'Can you check?' }] };
    });
    const subject = engine(transport);
    subject.say(team, 'Check the page');
    for (let i = 0; i < 10 && !kinds().includes('answer'); i++) await subject.tick(Date.now() + i * 1000);
    const chat = store.taskMessages(task().id).filter(m => m.kind === 'ask' || m.kind === 'answer');
    expect(chat.map(m => m.kind)).toEqual(['ask', 'answer']);
    for (const entry of chat) expect(entry.payload).not.toHaveProperty('forUser');
  });

  it('backfills only replies to a lead on tasks without assignments, once, without new notices', () => {
    const [lead, dev, reviewer] = store.members(team.id);
    const teamId = team.id;
    const chat = store.createTask(teamId, 'Hello', 10), work = store.createTask(teamId, 'Build', 10);
    store.addItem(work.id, { key: 'build', title: 'Build', detail: '', assigneeId: dev.id, after: [], review: false, files: false });
    const ask = (taskId: string, from: string) => store.addMessage({ taskId, teamId, from, kind: 'ask', text: 'Ready?',
      payload: { open: false, asked: [{ id: dev.id }, { id: reviewer.id }] } });
    const answer = (question: ReturnType<typeof ask>, from: string) => store.addMessage({ taskId: question.taskId, teamId, from,
      to: question.from, kind: 'answer', text: 'Yes', payload: { replyTo: question.id } });
    const question = ask(chat.id, lead.id);
    const turn = store.addDelivery({ teamId, taskId: chat.id, memberId: lead.id, purpose: 'lead', event: 'Hello' });
    store.updateDelivery(turn.id, { status: 'done' });
    question.payload.turn = turn.id;
    store.updateMessage(question.id, { payload: question.payload });
    store.updateMember(lead.id, { role: 'developer' });
    store.updateMember(dev.id, { role: 'lead' });
    const first = answer(question, dev.id), second = answer(question, reviewer.id);
    const internal = ask(chat.id, reviewer.id), assigned = ask(work.id, dev.id);
    const other = [internal, assigned, answer(internal, dev.id), answer(assigned, reviewer.id)];
    db.exec("DELETE FROM team_migrations WHERE name = 'chat-answers-v1'");
    store = createTeamStore(db);
    for (const entry of [question, first, second]) {
      expect(store.message(entry.id)).toEqual({ ...entry, payload: { ...entry.payload, forUser: true } });
    }
    for (const entry of other) expect(store.message(entry.id)).toEqual(entry);
    expect(store.lastDirectMessage(teamId)?.id).toBe(second.id);
    expect(store.latestForUser(teamId)).toBeUndefined();
    const notify = vi.fn();
    store.onTaskNotice(notify);
    const next = store.addMessage({ teamId, taskId: chat.id, from: dev.id, to: lead.id, kind: 'answer', text: 'Hello',
      payload: { forUser: true, replyTo: question.id } });
    expect(store.lastDirectMessage(teamId)?.id).toBe(next.id);
    expect(notify).not.toHaveBeenCalled();
    const late = ask(chat.id, dev.id);
    store = createTeamStore(db);
    expect(store.message(late.id)).toEqual(late);
    expect(store.message(second.id)?.payload.forUser).toBe(true);
  });

  it('skips Gate session-wait notices in lastDirectMessage without changing chat history, latestForUser, or other senders', () => {
    let store = createTeamStore(db);
    const { id: teamId } = store.createTeam('Waits', 'Goal', [
      { handle: 'lead', role: 'lead', duty: '', serverId: 's1', cwd: '/repo' },
      { handle: 'kit', role: 'developer', duty: '', serverId: 's1', cwd: '/repo' },
      { handle: 'rex', role: 'reviewer', duty: '', serverId: 's1', cwd: '/repo' },
    ]);
    const [lead, kit, rex] = store.members(teamId);
    store.saveSession(kit.id, { serverId: 's1', cwd: '/repo', sessionId: 'kit-1', told: {} });
    store.saveSession(rex.id, { serverId: 's1', cwd: '/repo', sessionId: 'rex-1', told: {} });

    // No messages yet -> undefined even after a wait notice.
    expect(store.lastDirectMessage(teamId)).toBeUndefined();
    expect(store.observeSessionQuestion(kit.id, 's1', 'kit-1', true)).toBe(teamId);
    const waitNotice = store.messages(teamId, 10).at(-1)!;
    expect(waitNotice.from).toBe('gate');
    expect(waitNotice.kind).toBe('system');
    expect(isDirectTeamMessage(waitNotice)).toBe(true);
    expect(store.lastDirectMessage(teamId)).toBeUndefined();

    // User message stays last while members start and finish waiting.
    const check = store.addMessage({ teamId, from: 'user', kind: 'message', text: 'Check the build', payload: {} });
    expect(store.lastDirectMessage(teamId)?.id).toBe(check.id);
    expect(store.observeSessionQuestion(rex.id, 's1', 'rex-1', true)).toBe(teamId);
    expect(store.lastDirectMessage(teamId)?.id).toBe(check.id);
    expect(store.observeSessionQuestion(rex.id, 's1', 'rex-1', false)).toBe(teamId);
    expect(store.observeSessionQuestion(kit.id, 's1', 'kit-1', false)).toBe(teamId);
    expect(store.lastDirectMessage(teamId)?.id).toBe(check.id);

    // Open group question followed by a member wait keeps the group question in last and latest.
    const task = store.createTask(teamId, 'Ship', 40);
    const q = store.addMessage({ teamId, taskId: task.id, from: lead.id, to: 'user', kind: 'question', text: 'Use CSV?', payload: { open: true } });
    expect(store.observeSessionQuestion(kit.id, 's1', 'kit-1', true)).toBe(teamId);
    expect(store.lastDirectMessage(teamId)?.id).toBe(q.id);
    expect(store.latestForUser(teamId)?.id).toBe(q.id);

    // Other Gate system alerts and user/member messages with identical text are NOT skipped.
    const otherSystem = store.addMessage({ teamId, from: 'gate', to: 'user', kind: 'system', text: 'Could not reach @kit.', payload: {} });
    expect(store.lastDirectMessage(teamId)?.id).toBe(otherSystem.id);
    const sameText = '@kit is waiting for an answer inside its session. Open the session to reply.';
    const fromUser = store.addMessage({ teamId, from: 'user', kind: 'message', text: sameText, payload: {} });
    expect(store.lastDirectMessage(teamId)?.id).toBe(fromUser.id);
    const fromMember = store.addMessage({ teamId, from: kit.id, to: 'user', kind: 'message', text: sameText, payload: {} });
    expect(store.lastDirectMessage(teamId)?.id).toBe(fromMember.id);

    // Existing DB rows and >32 consecutive Gate session-wait notices are paginated past cleanly.
    const beforeFlood = store.addMessage({ teamId, from: 'user', kind: 'message', text: 'Before flood', payload: {} });
    for (let i = 0; i < 35; i++) {
      store.addMessage({ teamId, from: 'gate', to: 'user', kind: 'system',
        text: `@member${i} is waiting for an answer inside its session. Open the session to reply.`, payload: {} });
    }
    store = createTeamStore(db);
    expect(store.lastDirectMessage(teamId)?.id).toBe(beforeFlood.id);

    // Team containing only >32 wait notices returns undefined.
    const { id: onlyWaits } = store.createTeam('OnlyWaits', 'Goal', [
      { handle: 'lead', role: 'lead', duty: '', serverId: 's1', cwd: '/repo' },
    ]);
    for (let i = 0; i < 35; i++) {
      store.addMessage({ teamId: onlyWaits, from: 'gate', to: 'user', kind: 'system',
        text: `@m${i} is waiting for an answer inside its session. Open the session to reply.`, payload: {} });
    }
    expect(store.lastDirectMessage(onlyWaits)).toBeUndefined();
  });

  it('reports work that changes no files without a branch or a final check', async () => {
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (turn.handle === 'lead') return isReport(turn) || turn.prompt.includes('No files were changed') ? { say: '', actions: [{ type: 'report', text: 'Here it is.' }] }
        : plan({ key: 'look', to: 'dev', title: 'Look', files: false, review: false });
      return { say: 'Found it.', actions: [{ type: 'done', summary: 'The long finding' }] };
    });
    const subject = engine(transport);
    subject.say(team, 'Find out why');
    await settle(subject);
    expect(transport.turns.map(({ handle }) => handle)).toEqual(['lead', 'dev', 'lead']);
    expect(transport.turns[1]).toMatchObject({ cwd: '/repo/server', prompt: expect.stringContaining('do not change files') });
    expect(transport.turns[2].prompt).toContain('The long finding');
    expect(transport.worktreeCalls).toEqual([]);
    // The group shows the result itself, not only the short remark.
    expect(store.messages(team.id, 99).find(({ kind }) => kind === 'done')!.payload.summary).toBe('The long finding');
  });

  it('shows the final check what members said and lets the user accept a disputed result', async () => {
    let round = 0;
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (isAccept(turn)) return { say: 'No.', actions: [{ type: 'reject', reasons: ['Not enough'] }] };
      if (turn.handle === 'lead') return isReport(turn) || turn.prompt.includes('The user accepted') ? { say: '', actions: [{ type: 'report', text: 'Accepted.' }] }
        : plan({ key: `look-${round++}`, to: 'dev', title: 'Look', files: false, review: true });
      return turn.handle === 'dev' ? { say: 'Found it.', actions: [{ type: 'done', summary: 'The long finding' }] } : { say: 'Ok.', actions: [{ type: 'approve' }] };
    });
    const subject = engine(transport);
    subject.say(team, 'Find out why');
    await settle(subject);
    const check = transport.turns.find(isAccept)!;
    expect(check.prompt).toContain('The long finding');
    expect(check.prompt).toMatch(/@reviewer to @dev: Ok\./);
    const [question] = store.openMessages(task().id, 'question');
    expect(task().acceptRounds).toBe(6);
    expect(question.text).toMatch(/look-1[\s\S]*look-5/);
    subject.answer(question.id, 'Accept the result');
    await settle(subject);
    expect(task().phase).toBe('done');
  });

  const startWork = { type: 'start', title: 'Add export', detail: 'Implement and verify CSV export', files: true };
  const report = { actions: [{ type: 'report', text: 'Export ready.' }] };

  describe.each(['accept', 'report'] as const)('failed %s turn', (purpose) => {
    async function failFinalTurn() {
      const [, dev] = store.members(team.id);
      const transport: FakeTransport = new FakeTransport((turn) => {
        if (turn.prompt.includes('The user wrote to you directly')) {
          return turn.prompt.includes('Status?') ? { say: 'Ready.' } : { actions: [startWork] };
        }
        if (isReport(turn)) return { say: 'Reporting now.', ...report };
        return happy(() => transport)(turn);
      });
      const subject = engine(transport);
      const memberIds = [dev.id];
      const { taskId } = subject.say(team, 'Add CSV', { memberIds });
      for (let i = 0; i < 20 && !store.deliveries('queued').some((d) => d.purpose === purpose); i++) await subject.tick();
      const [old] = store.deliveries('queued');
      expect(old.purpose).toBe(purpose);
      transport.failStart = 'Temporary failure';
      await subject.tick();
      transport.failStart = '';
      const [question] = store.openMessages(taskId, 'question');
      expect(question.payload.deliveryId).toBe(old.id);
      expect(question.payload.options).toContain('Try again');
      return { transport, subject, taskId, memberIds, question, old };
    }

    it.each(['ignore', 'retry', 'legacy retry'])('never replays a stale turn when a direct assignment is added: %s', async (action) => {
      const { transport, subject, taskId, memberIds, question, old } = await failFinalTurn();
      if (purpose === 'accept') {
        expect(question.payload.checkOutcome).toBe('uncertain');
        if (action === 'legacy retry') store.updateMessage(question.id, { payload: { ...question.payload, checkOutcome: undefined } });
      }
      subject.say(team, 'Also add JSON', { taskId, memberIds });
      await subject.tick();
      await subject.tick();
      expect(store.items(taskId).at(-1)?.status).toBe('working');
      const restarted = engine(transport);
      if (purpose === 'accept') {
        expect(store.message(question.id)?.payload.open).toBe(true);
        if (action === 'ignore') {
          await settle(restarted);
          expect(store.message(question.id)?.payload.open).toBe(true);
          expect(transport.turns.filter(isAccept)).toHaveLength(0);
          expect(kinds()).not.toContain('report');
        }
        restarted.answer(question.id, 'Try again');
        expect(store.deliveries('queued').some(d => d.purpose === 'accept')).toBe(false);
      } else if (action === 'legacy retry') {
        // A database from before the fix can still link an open question to an obsolete failure.
        store.updateDelivery(old.id, { status: 'failed' });
        store.updateMessage(question.id, { payload: question.payload });
      }
      if (purpose === 'report' && action !== 'ignore') expect(() => restarted.answer(question.id, 'Try again')).toThrow('already settled');
      expect(store.message(question.id)?.payload.open).toBe(false);
      if (purpose === 'report' || action !== 'ignore') expect(store.deliveries('queued').map(({ purpose }) => purpose)).toEqual(['work']);
      await settle(restarted);
      expect(store.delivery(old.id)?.status).toBe('dropped');
      expect(store.items(taskId).map(({ status }) => status)).toEqual(['done', 'done']);
      expect(transport.turns.filter(isAccept)).toHaveLength(purpose === 'accept' ? 1 : 2);
      expect(transport.turns.filter(isReport)).toHaveLength(1);
      expect(store.taskMessages(taskId).some(({ text }) => text === 'Reporting now.')).toBe(false);
      expect(kinds().at(-1)).toBe('report');
      expect(task().phase).toBe('done');
    });

    it('keeps the retry available after a direct question without new work', async () => {
      const { transport, subject, taskId, question } = await failFinalTurn();
      const [, , reviewer] = store.members(team.id);
      subject.say(team, 'Status?', { taskId, memberIds: [reviewer.id] });
      await settle(subject);
      expect(store.message(question.id)?.payload.open).toBe(true);
      subject.answer(question.id, 'Try again');
      await settle(subject);
      expect(transport.turns.filter(isAccept)).toHaveLength(1);
      expect(transport.turns.filter(isReport)).toHaveLength(1);
      expect(task().phase).toBe('done');
    });
  });

  it.each(['checking', 'queued', 'running', 'question'])('coordinates direct follow-ups with a %s final report', async (stage) => {
    const [, dev] = store.members(team.id);
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (turn.prompt.includes('The user wrote to you directly')) {
        if (stage === 'question' && turn.prompt.includes('Status?')) return { say: 'Ready.' };
        return { actions: [startWork] };
      }
      if (isReport(turn)) return { say: 'Reporting now.', ...report };
      return happy(() => transport)(turn);
    });
    const subject = engine(transport);
    const memberIds = [dev.id];
    const { taskId } = subject.say(team, 'Add CSV', { memberIds });
    const beforeReport = stage === 'checking' || stage === 'question';
    const destination = beforeReport ? 'accept' : 'report';
    const state = stage === 'queued' ? 'queued' : 'running';
    for (let i = 0; i < 20 && !store.deliveries(state).some((d) => d.purpose === destination); i++) await subject.tick();
    const [old] = store.deliveries(state);
    expect(old.purpose).toBe(destination);
    subject.say(team, stage === 'question' ? 'Status?' : 'Also add JSON', { taskId, memberIds });
    const restarted = engine(transport);
    await restarted.tick();
    const followup = transport.turns.filter(({ handle }) => handle === 'dev').at(-1)!;
    expect(followup.prompt).toContain('The user wrote to you directly');
    transport.sessions.get(followup.sessionId)!.busy = true;
    await restarted.tick();
    expect(transport.turns.filter(isReport)).toHaveLength(stage === 'running' ? 1 : 0);
    expect(kinds()).not.toContain('report');
    transport.sessions.get(followup.sessionId)!.busy = false;
    await restarted.tick();
    if (!beforeReport) expect(store.delivery(old.id)?.status).toBe('dropped');
    await settle(restarted);
    expect(store.items(taskId)).toHaveLength(stage === 'question' ? 1 : 2);
    expect(transport.turns.filter(isAccept)).toHaveLength(stage === 'question' ? 1 : 2);
    expect(store.taskMessages(taskId).filter(({ text }) => text === 'Reporting now.')).toEqual([]);
    expect(kinds().filter((kind) => kind === 'report')).toHaveLength(1);
    expect(kinds().at(-1)).toBe('report');
    expect(task().phase).toBe('done');
  });

  it.each([
    ['invalid action', JSON.stringify({ actions: [startWork, { type: 'finish' }] })],
    ['broken JSON', '{"actions":[{"type":"start",}]}'],
    ['missing closing fence', '{"actions":[{"type":"start"'],
  ])('corrects a direct request with %s once, then asks the lead before the user', async (scenario, block) => {
    const [, dev] = store.members(team.id);
    const raw = 'Starting.\n```gate-team\n' + block + (scenario === 'missing closing fence' ? '' : '\n```');
    const transport = new FakeTransport(() => raw);
    const subject = engine(transport);
    const { taskId } = subject.say(team, 'Add CSV', { memberIds: [dev.id] });
    await settle(subject);
    expect(transport.turns.map(t => t.handle)).toEqual(['dev', 'dev', 'lead', 'lead']);
    expect(transport.turns[1].prompt).toContain('reply again');
    expect(transport.turns[2].prompt).toContain('could not finish');
    expect(kinds()).toEqual(['message', 'message', 'question']);
    expect(store.openMessages(taskId, 'question')[0].payload.options).toContain('Try again');
    expect(task().phase).toBe('planning');
    expect(store.items(taskId)).toEqual([]);
  });

  it('starts once after correcting a malformed direct reply, then retires its read-only report on clarification', async () => {
    const [, dev] = store.members(team.id);
    let chats = 0;
    const transport = new FakeTransport(({ handle, prompt }) => {
      if (handle === 'lead') return report;
      if (prompt.includes('Your assignment')) return { actions: [{ type: 'done', summary: 'Checked.' }] };
      if (++chats === 1) return { actions: [startWork, { type: 'finish' }] };
      if (chats === 3) return { actions: [{ type: 'ask_user', text: 'Which format?' }] };
      return { actions: [{ ...startWork, files: false }] };
    });
    const subject = engine(transport);
    const memberIds = [dev.id];
    const { taskId } = subject.say(team, 'Check CSV', { memberIds });
    for (let i = 0; i < 12 && !store.deliveries('queued').some((d) => d.purpose === 'report'); i++) await subject.tick();
    const [old] = store.deliveries('queued');
    expect(old.purpose).toBe('report');
    expect(store.items(taskId)).toMatchObject([{ status: 'done' }]);
    subject.say(team, 'Check another format', { taskId, memberIds });
    await subject.tick();
    await subject.tick();
    await subject.tick();
    expect(transport.turns.every(({ handle }) => handle === 'dev')).toBe(true);
    subject.answer(store.openMessages(taskId, 'question')[0].id, 'JSON');
    await settle(subject);
    expect(store.delivery(old.id)?.status).toBe('dropped');
    expect(store.items(taskId)).toMatchObject([{ status: 'done' }, { status: 'done' }]);
    expect(transport.turns.filter(({ handle }) => handle === 'lead')).toHaveLength(1);
    expect(kinds().filter((kind) => kind === 'report')).toHaveLength(1);
  });

  it('accepts a plain text answer to a direct question', async () => {
    const [, dev] = store.members(team.id);
    const transport = new FakeTransport(() => 'No files changed.');
    const subject = engine(transport);
    subject.say(team, 'Status?', { memberIds: [dev.id] });
    await settle(subject);
    expect(transport.turns).toHaveLength(1);
    expect(store.taskMessages(task().id).at(-1)).toMatchObject({ kind: 'answer', text: 'No files changed.' });
    expect(task().phase).toBe('done');
  });

  it('starts direct work once across restarts, reattaches the request image and reserves review and reporting for others', async () => {
    const [, dev] = store.members(team.id);
    const img = png('export');
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (turn.prompt.includes('The user wrote to you directly')) {
        return { say: 'On it.', actions: [{ ...startWork, key: 'bad', to: 'tester', after: ['missing'], review: false }] };
      }
      return happy(() => transport)(turn);
    });
    const subject = engine(transport);
    const { taskId, message } = subject.say(team, 'Please implement export', { memberIds: [dev.id], images: decoded(img) });
    await subject.tick();
    expect(transport.turns[0].prompt).toContain('"type":"start"');
    const restarted = engine(transport);
    await restarted.tick();
    expect(store.deliveries('queued')).toMatchObject([{ purpose: 'work', memberId: dev.id }]);
    const [item] = store.items(taskId);
    expect(item).toMatchObject({ key: `direct-${message.id}`, assigneeId: dev.id, after: [], review: true, files: true });
    expect(store.taskMessages(taskId).find(({ kind }) => kind === 'plan')).toMatchObject({
      from: dev.id, text: 'On it.', payload: { items: [item.id], replyTo: message.id },
    });
    // The next lead turn can be later than the normal 60-message history window.
    for (let i = 0; i < 65; i++) store.addMessage({ teamId: team.id, taskId, from: dev.id, kind: 'message', text: 'Update' });
    await settle(engine(transport));
    expect(transport.turns.map(({ handle }) => handle)).toEqual(['dev', 'dev', 'reviewer', 'tester', 'lead']);
    expect(transport.turns[1].prompt).toContain('Branch for this assignment: team-work/');
    expect(transport.turns[1].prompt).toContain(startWork.detail);
    expect(transport.turns.slice(0, 2).map(({ images }) => images)).toEqual([[img], [img]]);
    expect(transport.turns.at(-1)?.prompt).toContain(`@dev started [${item.key}] Add export`);
    expect(store.items(taskId)).toMatchObject([{ status: 'done', commit: expect.any(String) }]);
    expect(task().phase).toBe('done');
    expect(kinds().at(-1)).toBe('report');
  });

  it('tells a two-person team lead about a direct start only once without consuming chat during review', async () => {
    const [lead, dev, ...others] = store.members(team.id);
    for (const member of others) store.updateMember(member.id, { removed: true });
    const transport: FakeTransport = new FakeTransport(turn => {
      if (turn.prompt.includes('The user wrote to you directly')) return { actions: [startWork] };
      if (turn.handle === 'lead') return isReport(turn) ? report : { actions: [{ type: 'approve' }] };
      return happy(() => transport)(turn);
    });
    const subject = engine(transport);
    const { taskId, message } = subject.say(team, 'Add export', { memberIds: [dev.id] });
    const chat = store.addMessage({ teamId: team.id, taskId, from: dev.id, kind: 'message', text: 'Discuss the sample later.' });
    for (let i = 0; i < 10 && !store.session(lead.id); i++) await subject.tick();
    expect(store.deliveries('running')).toMatchObject([{ purpose: 'review', memberId: lead.id }]);
    expect(store.session(lead.id)?.told.message).toBeLessThan(chat.id);
    await settle(engine(transport));
    expect(task().phase).toBe('done');
    const turns = transport.turns.filter(turn => turn.handle === 'lead');
    expect(turns).toHaveLength(3);
    const [review, check, summary] = turns;
    expect(isAccept(check)).toBe(true);
    expect(isReport(summary)).toBe(true);
    expect(review.prompt).not.toContain(chat.text);
    expect(check.prompt).toContain(chat.text);
    const notice = `@dev started [direct-${message.id}] Add export`;
    expect(turns.map(turn => turn.prompt.includes(notice))).toEqual([true, false, false]);
  });

  it('reports a direct start once and ignores subsequent revisions by the lead', async () => {
    const [lead, dev] = store.members(team.id);
    const transport = new FakeTransport(({ handle, prompt }) => {
      if (handle === 'lead') return prompt.includes('is blocked on')
        ? plan({ key: store.items(task().id)[0].key, to: 'dev', title: 'Check CSV only', files: false })
        : report;
      if (prompt.includes('The user wrote to you directly')) return { actions: [{ ...startWork, files: false }] };
      if (prompt.includes('Check CSV only')) return { actions: [{ type: 'done', summary: 'Checked.' }] };
      return { actions: [{ type: 'blocked', text: 'Which format?' }] };
    });
    const subject = engine(transport);
    const { taskId, message } = subject.say(team, 'Check export', { memberIds: [dev.id] });
    await settle(subject);
    const [item] = store.items(taskId);
    expect(task().phase).toBe('done');
    expect(store.taskMessages(taskId).filter(m => m.kind === 'plan')).toMatchObject([
      { from: dev.id, itemId: item.id, payload: { replyTo: message.id } },
      { from: lead.id, itemId: item.id },
    ]);
    const prompts = transport.turns.filter(turn => turn.handle === 'lead').map(turn => turn.prompt);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain(`@dev started [${item.key}] Add export`);
    expect(prompts[1]).not.toContain('Members started these assignments directly');
  });

  it('requires both a non-lead sender and a request link when reading stored direct plans', () => {
    const [lead, dev] = store.members(team.id);
    const current = store.createTask(team.id, 'Check export', 40);
    const request = store.addMessage({ teamId: team.id, taskId: current.id, from: 'user', to: dev.id, kind: 'message', text: 'Check export' });
    for (const member of [dev, lead]) {
      const item = store.addItem(current.id, { key: member.handle, title: 'Check export', detail: '', assigneeId: member.id,
        after: [], files: false, review: false });
      store.addMessage({ teamId: team.id, taskId: current.id, from: member.id, itemId: item.id, kind: 'plan',
        text: 'Revised plan', payload: { items: [item.id], ...(member === lead && { replyTo: request.id }) } });
    }
    const reopened = createTeamStore(db);
    expect(reopened.directStarts(team.id, 0)).toEqual([]);
    for (const item of reopened.items(current.id)) expect(reopened.directPlan(current, item)).toBeUndefined();
  });

  it('rolls back a failed direct assignment and ignores a duplicate start for the same message', async () => {
    const [, dev] = store.members(team.id);
    const transport = new FakeTransport(({ handle, prompt }) => handle === 'lead' ? report :
      prompt.includes('Your assignment') ? { actions: [{ type: 'done', summary: 'Read.' }] } : { actions: [{ ...startWork, files: false }] });
    const subject = engine(transport);
    const { taskId, message } = subject.say(team, 'Please investigate', { memberIds: [dev.id] });
    await subject.tick();
    db.exec(`CREATE TRIGGER reject_work BEFORE INSERT ON team_deliveries WHEN NEW.purpose = 'work'
      BEGIN SELECT RAISE(ABORT, 'could not queue work'); END;`);
    await expect(subject.tick()).rejects.toThrow('could not queue work');
    expect(store.items(taskId)).toEqual([]);
    expect(kinds()).toEqual(['message']);
    expect(store.deliveries('running')).toMatchObject([{ purpose: 'chat' }]);
    db.exec('DROP TRIGGER reject_work');
    store.addDelivery({ teamId: team.id, taskId, memberId: dev.id, purpose: 'chat', event: 'Continue', replyTo: message.id });
    await settle(engine(transport));
    expect(store.items(taskId)).toMatchObject([{ status: 'done' }]);
    expect(kinds().filter((kind) => kind === 'plan')).toHaveLength(1);
    expect(transport.turns.filter(({ prompt }) => prompt.includes('Your assignment'))).toHaveLength(1);
  });

  it('queues direct requests for a busy member and reopens finished tasks without reusing keys or reviewing read-only work', async () => {
    const [, dev] = store.members(team.id);
    const transport = new FakeTransport(({ handle, prompt }) => handle === 'lead' ? report :
      prompt.includes('Your assignment') ? { actions: [{ type: 'done', summary: 'Read.' }] }
        : { actions: [{ ...startWork, files: false, review: true }] });
    const subject = engine(transport);
    const memberIds = [dev.id];
    const { taskId } = subject.say(team, 'Read', { memberIds });
    await subject.tick();
    await subject.tick();
    transport.hold = true;
    await subject.tick();
    subject.say(team, 'Read more', { taskId, memberIds });
    await subject.tick();
    expect(transport.turns).toHaveLength(2);
    expect(transport.interrupted).toEqual([]);
    transport.hold = false;
    transport.sessions.get(transport.turns[1].sessionId)!.busy = false;
    await settle(subject);
    expect(task().phase).toBe('done');
    const { message } = subject.say(team, 'One more', { taskId, memberIds });
    store.updateItem(store.items(taskId)[0].id, { key: `direct-${message.id}` });
    await subject.tick();
    await subject.tick();
    expect(task().phase).toBe('working');
    expect(task().finishedAt).toBeUndefined();
    await settle(subject);
    const items = store.items(taskId);
    expect(new Set(items.map(({ key }) => key)).size).toBe(3);
    expect(items.every(({ review, files, status }) => !review && !files && status === 'done')).toBe(true);
    expect(transport.worktreeCalls).toEqual([]);
    expect(transport.turns.map(({ handle }) => handle)).toEqual(['dev', 'dev', 'dev', 'dev', 'lead', 'dev', 'dev', 'lead']);
    expect(task().phase).toBe('done');
  });

  it('allows a direct task helper to clarify before starting, only on its own task', async () => {
    const transport = new FakeTransport(({ handle, prompt }) => {
      if (handle === 'lead') return report;
      if (prompt.includes('Your assignment')) return { actions: [{ type: 'done', summary: 'Checked.' }] };
      if (prompt.includes('The user answered')) return { actions: [{ ...startWork, files: false }] };
      return { actions: [{ type: 'ask_user', text: 'Which format?' }] };
    });
    const subject = engine(transport);
    const { id: taskId } = store.createTask(team.id, 'Check', 40);
    const helper = store.addMember(team.id, { ...members[1], handle: 'helper' }, taskId);
    const memberIds = [helper.id];
    expect(() => subject.say(team, 'Check', { memberIds })).toThrow('Member not found');
    const { id: other } = store.createTask(team.id, 'Other', 40);
    expect(() => subject.say(team, 'Check', { memberIds, taskId: other })).toThrow('Member not found');
    subject.say(team, 'Check', { memberIds, taskId });
    await settle(subject);
    subject.answer(store.openMessages(taskId, 'question')[0].id, 'CSV');
    await settle(subject);
    expect(store.items(taskId)).toMatchObject([{ status: 'done', assigneeId: helper.id }]);
  });

  it.each(['teammate', 'several'])('refuses start in a %s chat even if the reply tries it', async (scenario) => {
    const [, dev, reviewer] = store.members(team.id);
    let attempted = false;
    const transport = new FakeTransport(({ handle, prompt }) => {
      if (handle === 'lead') {
        if (scenario === 'teammate' && !attempted) return { actions: [{ type: 'ask', to: 'dev', text: 'Check?' }] };
        return { actions: [{ type: 'finish' }] };
      }
      if (handle === 'dev' && !attempted) {
        attempted = true;
        expect(prompt).not.toContain('"type":"start"');
        return { actions: [startWork] };
      }
      return { say: 'Yes.' };
    });
    const subject = engine(transport);
    const { taskId } = subject.say(team, 'Check?', scenario === 'several' ? { memberIds: [dev.id, reviewer.id] } : {});
    await settle(subject);
    expect(attempted).toBe(true);
    expect(store.items(taskId)).toEqual([]);
    expect(task().phase).toBe('done');
    expect(transport.worktreeCalls).toEqual([]);
  });

  it.each(['stop', 'pause', 'remove'])('handles %s during a direct chat before starting the assignment', async (action) => {
    const [, dev] = store.members(team.id);
    const transport = new FakeTransport(({ handle, prompt }) => handle === 'lead' ? report :
      prompt.includes('Your assignment') ? { actions: [{ type: 'done', summary: 'Read.' }] } : { actions: [{ ...startWork, files: false }] });
    const subject = engine(transport);
    const { taskId } = subject.say(team, 'Read', { memberIds: [dev.id] });
    await subject.tick();
    if (action === 'stop') await subject.cancel(taskId);
    else store.updateMember(dev.id, action === 'pause' ? { paused: true } : { removed: true });
    await subject.tick();
    await subject.tick();
    expect(transport.turns.filter(t => t.handle === 'dev')).toHaveLength(1);
    if (action === 'pause') {
      expect(store.deliveries('queued')).toMatchObject([{ purpose: 'work' }]);
      store.updateMember(dev.id, { paused: false });
      await settle(engine(transport));
      expect(store.items(taskId)).toMatchObject([{ status: 'done' }]);
    } else {
      expect(store.items(taskId)).toEqual([]);
      if (action === 'remove') {
        expect(transport.turns[1]).toMatchObject({ handle: 'lead', prompt: expect.stringContaining('removed') });
        expect(store.openMessages(taskId, 'question')).toEqual([]);
      }
      else expect(task().phase).toBe('cancelled');
    }
  });

  it('lets a member answer the user directly without starting the lead', async () => {
    const transport: FakeTransport = new FakeTransport((turn) => ({ say: `I am ${turn.handle}.`, actions: [] }));
    const subject = engine(transport);
    subject.say(team, 'Who are you?', { memberIds: [store.members(team.id).find(({ handle }) => handle === 'dev')!.id] });
    await settle(subject);
    expect(transport.turns.map(({ handle }) => handle)).toEqual(['dev']);
    expect(task().phase).toBe('done');
  });

  it('sends one user message to several members, each answering once', async () => {
    const transport = new FakeTransport(({ prompt, handle }) => ({
      say: prompt.includes('Arrange any requested work') ? '' : `I am ${handle}.`,
      actions: handle === 'lead' ? [{ type: 'finish' }] : [],
    }));
    const subject = engine(transport);
    const ids = (...names: string[]) => store.members(team.id).filter(({ handle }) => names.includes(handle)).map(({ id }) => id);
    subject.say(team, '@dev @tester status?', { memberIds: ids('dev', 'tester') });
    await settle(subject);
    expect(transport.turns.map(({ handle }) => handle).sort()).toEqual(['dev', 'lead', 'tester']);
    expect(transport.turns.find(({ handle }) => handle === 'lead')?.prompt).toContain('Arrange any requested work');
    expect(store.taskMessages(task().id).filter(({ kind }) => kind === 'answer')).toHaveLength(2);
    subject.say(team, '@all status?', { memberIds: ids('lead', 'dev', 'reviewer', 'tester') });
    await settle(subject);
    expect(transport.turns.slice(3).map(({ handle }) => handle).sort()).toEqual(['dev', 'lead', 'reviewer', 'tester']);
    expect(store.tasks(team.id).map(({ phase }) => phase)).toEqual(['done', 'done']);
    expect(() => subject.say(team, 'Hi', { memberIds: ['nobody'] })).toThrow('Member not found.');
  });

  it('continues with the other answers when one asked member fails', async () => {
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (turn.handle === 'lead') return turn.prompt.includes('could not answer') ? { say: 'Done.', actions: [{ type: 'finish' }] }
        : { say: '', actions: [{ type: 'ask', to: ['@dev', 'tester'], text: 'Who are you?' }] };
      return turn.handle === 'dev' ? '' : { say: 'I test.', actions: [] };
    });
    const subject = engine(transport);
    subject.say(team, 'Introduce yourselves');
    await settle(subject);
    expect(store.openMessages(task().id, 'question')).toEqual([]);
    expect(transport.turns.filter(({ handle }) => handle === 'lead')).toHaveLength(2);
    expect(transport.turns.at(-1)!.prompt).toMatch(/@dev could not answer[\s\S]*@tester answered: I test\./);
    expect(task().phase).toBe('done');
  });

  it('takes a message in the group as the answer to an open question', async () => {
    const transport: FakeTransport = new FakeTransport((turn) => turn.prompt.includes('Keep it short')
      ? { say: 'Short it is.', actions: [{ type: 'finish' }] } : { say: '', actions: [{ type: 'ask_user', text: 'Long or short?' }] });
    const subject = engine(transport);
    subject.say(team, 'Describe the project');
    await settle(subject);
    subject.say(team, 'Keep it short', { taskId: task().id });
    await settle(subject);
    expect(transport.turns.at(-1)!.prompt).toContain('Long or short?');
    expect(store.openMessages(task().id, 'question')).toEqual([]);
    expect(task().phase).toBe('done');
  });

  it.each(['finish', 'report'])('keeps the disputed result open after a group follow-up and a lead %s', async action => {
    let round = 0;
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (isAccept(turn)) return { say: 'No.', actions: [{ type: 'reject', reasons: ['Not enough'] }] };
      if (turn.handle !== 'lead') return { say: 'Ok.', actions: [{ type: turn.handle === 'dev' ? 'done' : 'approve' }] };
      if (turn.prompt.includes('The user accepted')) return { actions: [{ type: 'report', text: 'Accepted.' }] };
      if (turn.prompt.includes('The user added')) return { say: 'I will investigate.', actions: [{ type: action, text: 'Investigating.' }] };
      return plan({ key: `look-${round++}`, to: 'dev', title: 'Look' });
    });
    const subject = engine(transport);
    subject.say(team, 'Build it');
    await settle(subject);
    expect(task().acceptRounds).toBe(6);
    const [question] = store.openMessages(task().id, 'question');
    subject.say(team, 'Why did it fail? Do not deliver yet.', { taskId: task().id });
    await settle(subject);
    expect(store.openMessages(task().id, 'question')).toEqual([question]);
    expect(task().phase).toBe('working');
    expect(kinds()).not.toContain('report');
    subject.answer(question.id, 'Accept the result');
    await settle(subject);
    expect(task().phase).toBe('done');
    // The report does not hide that the check failed.
    expect(store.messages(team.id, 200).at(-1)).toMatchObject({ kind: 'report', payload: { unverified: expect.arrayContaining(['The final check did not pass.']) } });
  });

  it('requires a fresh check when the lead assigns fixes after a disputed result', async () => {
    let checks = 0;
    const transport: FakeTransport = new FakeTransport(turn => {
      if (isAccept(turn)) return ++checks <= 6
        ? { actions: [{ type: 'reject', reasons: ['Missing export'] }] }
        : { actions: [{ type: 'approve', evidence: ['Export verified'] }] };
      if (turn.handle !== 'lead') return happy(() => transport)(turn);
      if (isReport(turn)) return { actions: [{ type: 'report', text: 'Verified.' }] };
      if (turn.prompt.includes('The user added')) return plan({ key: 'fix', to: 'dev', title: 'Fix export', review: false });
      if (checks) return { say: 'Please check again.' };
      return plan({ key: 'api', to: 'dev', title: 'API', review: false });
    });
    const subject = engine(transport);
    const { taskId } = subject.say(team, 'Export');
    await settle(subject);
    const [question] = store.openMessages(taskId, 'question');
    expect(question.payload.options, question.text).toContain('Accept the result');
    subject.say(team, 'Fix export first.', { taskId });
    await settle(subject);
    expect(checks).toBe(7);
    expect(() => subject.answer(question.id, 'Accept the result')).toThrow('already settled');
    expect(task().phase).toBe('done');
    expect(store.messages(team.id, 200).at(-1)?.payload.evidence).toEqual(['Export verified']);
  });

  it('holds delivery until somebody else settles a doubt', async () => {
    let raised = false;
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (turn.handle === 'reviewer' && !raised) { raised = true; return { say: 'Fine, one doubt.', actions: [{ type: 'approve' }, { type: 'doubt', text: 'Is the encoding right?' }] }; }
      const id = /- (\d+): @reviewer: Is the encoding/.exec(turn.prompt)?.[1];
      if (turn.handle === 'lead' && id && !isReport(turn)) return { say: 'Checked.', actions: [{ type: 'resolve', doubt: Number(id), text: 'UTF-8 confirmed' }] };
      return happy(() => transport)(turn);
    });
    const subject = engine(transport);
    subject.say(team, 'Add export');
    await settle(subject);
    expect(task().phase).toBe('done');
    const all = kinds();
    expect(all.indexOf('resolved')).toBeGreaterThan(all.indexOf('doubt'));
    expect(all.indexOf('resolved')).toBeLessThan(all.lastIndexOf('approve'));
  });

  it('answers a plain question without starting work and keeps a finished task finished', async () => {
    const transport = new FakeTransport(() => ({ say: 'It is ready.', actions: [{ type: 'finish' }] }));
    const subject = engine(transport);
    const { taskId } = subject.say(team, 'How is it going?');
    await settle(subject);
    expect(task().phase).toBe('done');
    subject.say(team, 'And now?', { taskId });
    await settle(subject);
    expect(task().phase).toBe('done');
    expect(transport.turns).toHaveLength(2);
    expect(transport.worktreeCalls).toEqual([]);
  });

  describe('direct follow-ups', () => {
    const choice = { ...startWork, title: 'Confirm button size', detail: 'Use the larger one', files: false };
    const done = { actions: [{ type: 'done', summary: 'Confirmed.' }] };

    it('moves the direct request, clarification and images into the active task before restarting', async () => {
      const [, dev] = store.members(team.id);
      const notices: string[] = [];
      store.onTaskNotice(n => { if (!n.questionId) notices.push(n.taskId); });
      const transport = new FakeTransport(({ prompt, handle }) => {
        if (handle === 'lead') return report;
        if (prompt.includes('The user wrote to you directly')) return { actions: [{ type: 'ask_user', text: 'Which size?' }] };
        if (prompt.includes('The user answered')) return { actions: [{ ...choice, task: '#125' }] };
        return done;
      });
      const subject = engine(transport);
      const original = store.createTask(team.id, 'Attachment button', 40);
      store.updateTask(original.id, { number: 125, phase: 'working' });
      store.addMessage({ teamId: team.id, taskId: original.id, from: 'user', kind: 'message', text: original.request });
      const image = png('button');
      const { taskId, message } = subject.say(team, 'Use this size', { memberIds: [dev.id], images: decoded(image) });
      store.updateTask(taskId, { number: 131 });
      await settle(subject);
      expect(transport.turns[0].prompt).toContain('#125 Attachment button (open)');
      expect(transport.turns[0].prompt).toContain('when unsure');
      subject.answer(store.openMessages(taskId, 'question')[0].id, 'Larger');
      await subject.tick();
      await subject.tick();
      expect(store.message(message.id)?.taskId).toBe(original.id);
      expect(store.task(taskId)?.phase).toBe('cancelled');
      expect(store.taskMessages(taskId)).toEqual([]);
      expect(store.items(taskId)).toEqual([]);
      expect(store.deliveries('queued')).toMatchObject([{ taskId: original.id, purpose: 'work', replyTo: message.id }]);
      store = createTeamStore(db);
      store.onTaskNotice(n => { if (!n.questionId) notices.push(n.taskId); });
      await settle(engine(transport));
      const work = transport.turns.find(t => t.prompt.includes('Your assignment'))!;
      expect(work.images).toEqual([image]);
      expect(work.prompt).toContain('task #125');
      expect(work.prompt).toContain('Larger');
      expect(store.items(original.id)).toMatchObject([{ status: 'done', assigneeId: dev.id }]);
      expect(kinds().filter(kind => kind === 'report')).toHaveLength(1);
      expect(notices).toEqual([original.id]);
    });

    it.each(['before', 'after'] as const)('dates a delayed direct start by the request sent %s the original result', async timing => {
      const [, dev] = store.members(team.id);
      const events: string[] = [];
      const listen = () => store.onTaskNotice(n => { if (!n.questionId) events.push(n.taskId); });
      listen();
      const transport: FakeTransport = new FakeTransport(turn => {
        if (turn.prompt.includes('The user wrote to you directly')) return { actions: [{ ...choice, task: 125 }] };
        if (turn.prompt.includes('Your assignment [direct-')) return done;
        if (isReport(turn) && transport.turns.filter(isReport).length > 1) return report;
        return happy(() => transport)(turn);
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Add export');
      store.updateTask(taskId, { number: 125 });
      for (let i = 0; i < 30 && !store.deliveries('running').some(d => d.purpose === 'accept'); i++) await subject.tick();
      expect(store.deliveries('running').some(d => d.purpose === 'accept')).toBe(true);
      if (timing === 'after') await settle(subject);

      const image = png('larger');
      const extra = subject.say(team, 'Use larger buttons', { memberIds: [dev.id], images: decoded(image) });
      store.updateTask(extra.taskId, { number: 131 });
      await subject.tick();
      const chat = transport.turns.find(t => t.prompt.includes('The user wrote to you directly'))!;
      expect(chat.prompt).toContain('#125 Export (' + (timing === 'before' ? 'open' : 'finished') + ')');
      transport.sessions.get(chat.sessionId)!.busy = true;
      for (let i = 0; i < 6; i++) await subject.tick();
      const results = () => store.taskMessages(taskId).filter(m => m.kind === 'report');
      const [first] = results();
      expect(first.text).toBe('Export works.');
      expect(events).toEqual([taskId]);

      transport.sessions.get(chat.sessionId)!.busy = false;
      await engine(transport).tick();
      expect(store.task(extra.taskId)?.phase).toBe('cancelled');
      expect(store.message(extra.message.id)?.taskId).toBe(taskId);
      store = createTeamStore(db);
      listen();
      const changes = store.trackChanges();
      const cursor = changes.sequence();
      await settle(engine(transport));
      expect(store.task(taskId)?.phase).toBe('done');
      expect(transport.turns.find(t => t.prompt.includes('Your assignment [direct-'))?.images).toEqual([image]);
      const checks = transport.turns.filter(isAccept);
      expect(checks).toHaveLength(2);
      expect(checks[1].prompt).toContain('Use larger buttons');
      expect(results()).toHaveLength(timing === 'before' ? 1 : 2);
      expect(results().at(-1)).toMatchObject({ text: 'Export ready.', payload: {
        items: store.items(taskId).map(i => i.id), evidence: ['ran export'],
      } });
      const prompt = transport.turns.filter(isReport).at(-1)!.prompt;
      if (timing === 'before') {
        expect(prompt).toContain('replace it in place');
        expect(prompt).toContain(first.text);
        expect(results()[0].id).toBe(first.id);
        expect(changes.since(team.id, cursor).messages.filter(m => m.kind === 'report')).toEqual(results());
      } else {
        expect(prompt).not.toContain('replace it in place');
        expect(results()[0]).toEqual(first);
      }
      expect(events).toEqual(timing === 'before' ? [taskId] : [taskId, taskId]);
    });

    it('reopens a finished task for actual new file work and checks the combined request', async () => {
      const [, dev] = store.members(team.id);
      const transport: FakeTransport = new FakeTransport(turn => {
        if (turn.prompt.includes('The user wrote to you directly')) return { actions: [{ ...startWork, task: 1 }] };
        return happy(() => transport)(turn);
      });
      const subject = engine(transport);
      const original = store.createTask(team.id, 'Export tool', 40);
      store.addMessage({ teamId: team.id, taskId: original.id, from: 'user', kind: 'message', text: original.request });
      store.updateTask(original.id, { phase: 'done', finishedAt: 1 });
      const { taskId } = subject.say(team, 'Add CSV', { memberIds: [dev.id] });
      await subject.tick();
      await subject.tick();
      expect(transport.turns[0].prompt).toContain('#1 Export tool (finished)');
      expect(store.task(original.id)?.phase).toBe('working');
      expect(store.task(original.id)?.finishedAt).toBeUndefined();
      await settle(subject);
      expect(store.task(taskId)?.phase).toBe('cancelled');
      expect(store.task(original.id)?.phase).toBe('done');
      expect(store.items(original.id)).toMatchObject([{ status: 'done', review: true, commit: expect.any(String) }]);
      expect(transport.turns.find(isAccept)?.prompt).toMatch(/Export tool[\s\S]*Later they added:[\s\S]*Add CSV/);
    });

    it.each(['start', 'merge_into'])('rechecks the combined request when %s arrives during final review', async route => {
      const [, dev] = store.members(team.id);
      const events: string[] = [];
      store.onTaskNotice(({ taskId }) => events.push(taskId));
      const transport: FakeTransport = new FakeTransport(turn => {
        if (isAccept(turn) && !turn.prompt.includes('Use larger buttons')) return undefined;
        if (turn.prompt.includes('The user wrote to you directly')) {
          return { actions: [route === 'start' ? { ...choice, task: 1 } : choice] };
        }
        if (turn.prompt.includes('Your assignment [direct-')) return done;
        if (turn.prompt.includes('No files were changed')) return { actions: [{ type: 'merge_into', task: 1 }] };
        return happy(() => transport)(turn);
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Add export');
      for (let i = 0; i < 25 && !transport.turns.some(isAccept); i++) await subject.tick();
      const [check] = store.deliveries('running');
      expect(check.purpose).toBe('accept');
      const { taskId: extra } = subject.say(team, 'Use larger buttons', { memberIds: [dev.id] });
      await settle(subject);
      expect(store.delivery(check.id)?.status).toBe('dropped');
      expect(store.task(extra)?.phase).toBe('cancelled');
      expect(transport.turns.filter(isAccept)).toHaveLength(2);
      expect(transport.turns.filter(isAccept)[1].prompt).toContain('Use larger buttons');
      expect(kinds().filter(k => k === 'report')).toHaveLength(1);
      expect(events).toEqual([taskId]);
    });

    it.each([['stopped', 1, 'was stopped'], ['other team', 3, 'does not exist in this team'],
      ['missing', 99, 'does not exist in this team'], ['invalid', 0, 'positive task number']] as const)(
      'asks for correction before moving a request to a %s task', async (_, number, reason) => {
        const [, dev] = store.members(team.id);
        const transport = new FakeTransport(({ prompt }) => prompt.includes('reply again') ? { say: 'Understood.' }
          : { actions: [{ ...choice, task: number }] });
        const subject = engine(transport);
        const other = store.createTeam('Other', 'Separate', members);
        store.updateTask(store.createTask(other.id, 'Elsewhere', 40).id, { number: 3 });
        const stopped = store.createTask(team.id, 'Stopped', 40);
        await subject.cancel(stopped.id);
        const { taskId, message } = subject.say(team, 'Confirm', { memberIds: [dev.id] });
        await settle(subject);
        expect(transport.turns[1].prompt).toContain(reason);
        expect(store.message(message.id)?.taskId).toBe(taskId);
        expect(store.task(stopped.id)?.phase).toBe('cancelled');
        expect(store.teamItems(team.id)).toEqual([]);
        expect(store.teamItems(other.id)).toEqual([]);
      });

    it('lets the lead fold a completed read-only follow-up without reporting or waking the original again', async () => {
      const [, dev] = store.members(team.id);
      const events: string[] = [];
      store.onTaskNotice(({ taskId }) => events.push(taskId));
      const transport = new FakeTransport(({ prompt, handle }) => {
        if (handle === 'lead') return prompt.includes('task #131')
          ? { say: 'Already included.', actions: [{ type: 'merge_into', task: 125 }] } : report;
        return prompt.includes('Your assignment') ? done : { actions: [choice] };
      });
      const subject = engine(transport);
      const { taskId: first } = subject.say(team, 'Attachment button', { memberIds: [dev.id] });
      store.updateTask(first, { number: 125 });
      await settle(subject);
      const before = store.task(first);
      const { taskId: second, message } = subject.say(team, 'Use the larger one', { memberIds: [dev.id], images: decoded(png()) });
      store.updateTask(second, { number: 131 });
      await subject.tick();
      await subject.tick();
      const [extra] = store.items(second);
      store.updateItem(extra.id, { key: store.items(first)[0].key });
      await settle(engine(transport));
      expect(transport.turns.at(-1)?.prompt).toContain('merge_into');
      expect(transport.turns.at(-1)?.prompt).toContain('#125 Attachment button (finished)');
      expect(store.message(message.id)?.taskId).toBe(first);
      expect(store.task(first)).toEqual(before);
      expect(store.task(second)?.phase).toBe('cancelled');
      expect(store.items(second)).toEqual([]);
      expect(new Set(store.items(first).map(i => i.key)).size).toBe(2);
      expect(store.item(extra.id)).toMatchObject({ status: 'done', taskId: first, summary: 'Confirmed.' });
      expect(kinds().filter(k => k === 'report')).toHaveLength(1);
      expect(events).toEqual([first]);
    });

    it.each(['files', 'commit', 'question', 'doubt', 'turn', 'unfinished', 'check'])(
      'refuses to merge a task with outstanding obligations: %s', async reason => {
        const [lead, dev] = store.members(team.id);
        const subject = engine(new FakeTransport(() => ({ actions: [{ type: 'merge_into', task: 1 }] })));
        const target = store.createTask(team.id, 'Button', 40);
        const source = store.createTask(team.id, 'Larger', 40);
        store.updateTask(source.id, { phase: reason === 'check' ? 'accepting' : 'reporting' });
        const item = store.addItem(source.id, { key: 'choice', ...choice, files: reason === 'files', after: [], review: false, assigneeId: dev.id });
        store.updateItem(item.id, { status: reason === 'unfinished' ? 'working' : 'done', commit: reason === 'commit' ? 'abc' : undefined });
        store.addDelivery({ teamId: team.id, taskId: source.id, memberId: lead.id, purpose: 'lead', event: 'Consider merging' });
        if (reason === 'turn') {
          store.updateMember(dev.id, { paused: true });
          store.addDelivery({ teamId: team.id, taskId: source.id, memberId: dev.id, purpose: 'work', event: 'Pending' });
        }
        if (reason === 'question' || reason === 'doubt') store.addMessage({ teamId: team.id, taskId: source.id, from: dev.id,
          kind: reason, text: 'Still open', payload: { open: true } });
        await subject.tick();
        await subject.tick();
        expect(store.deliveries('queued').some(d => d.nudged && d.memberId === lead.id)).toBe(true);
        expect(store.item(item.id)?.taskId).toBe(source.id);
        expect(store.task(source.id)?.phase).not.toBe('cancelled');
        expect(store.task(target.id)).toEqual(target);
        expect(kinds()).not.toContain('report');
      });
  });

  it('merges a follow-up into the open task the lead names', async () => {
    const transport: FakeTransport = new FakeTransport((turn) => turn.prompt.includes('Second') && turn.prompt.includes('new request')
      ? { say: 'Part of #1.', actions: [{ type: 'merge_into', task: 1 }] } : happy(() => transport)(turn));
    const subject = engine(transport);
    subject.say(team, 'First');
    await subject.tick(); await subject.tick();
    subject.say(team, 'Second');
    await settle(subject);
    const [first, second] = store.tasks(team.id);
    expect(second.phase).toBe('cancelled');
    expect(store.taskMessages(first.id).some(({ text, from }) => from === 'user' && text === 'Second')).toBe(true);
  });

  it('continues a finished task when the user follows up', async () => {
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (turn.prompt.includes('Merge it') && turn.prompt.includes('new request')) return { say: '', actions: [{ type: 'merge_into', task: 1 }] };
      if (turn.prompt.includes('added to this task')) return { say: 'Merging.', actions: [{ type: 'assign', key: 'merge', to: 'dev', title: 'Merge', review: false }] };
      return happy(() => transport)(turn);
    });
    const subject = engine(transport);
    subject.say(team, 'Add export');
    await settle(subject);
    subject.say(team, 'Merge it');
    await settle(subject);
    expect(store.tasks(team.id).map(({ phase }) => phase)).toEqual(['done', 'cancelled']);
    expect(store.items(task().id).map(({ key }) => key)).toEqual(['api', 'docs', 'merge']);
    expect(kinds().filter((kind) => kind === 'report')).toHaveLength(2);
    // The second check judges the request together with the follow-up.
    expect(transport.turns.filter(isAccept).at(-1)!.prompt).toMatch(/Later they added:\n"""\nMerge it/);
  });

  it('asks once for a missing block, then asks the user instead of looping', async () => {
    const transport = new FakeTransport(() => 'All good, I did it.');
    const subject = engine(transport);
    subject.say(team, 'Add export');
    await settle(subject);
    expect(transport.turns).toHaveLength(2);
    expect(store.openMessages(task().id, 'question')[0].payload.options).toEqual(['Try again', 'Let the lead decide']);
  });

  it('never resends a turn whose start could not be confirmed', async () => {
    const transport = new FakeTransport(() => plan());
    transport.failStart = 'Could not reach Linux.';
    const subject = engine(transport);
    subject.say(team, 'Add export');
    await subject.tick(); await subject.tick(); await subject.tick();
    expect(store.openMessages(task().id, 'question')).toHaveLength(1);
    expect(store.deliveries('failed')).toHaveLength(1);
    // A restart in the middle of a new conversation is just as uncertain.
    store.addDelivery({ teamId: team.id, taskId: task().id, memberId: store.members(team.id)[0].id, purpose: 'lead', event: 'x' });
    store.claim(store.deliveries('queued')[0].id);
    engine(transport);
    expect(store.deliveries('sending')).toEqual([]);
    expect(store.openMessages(task().id, 'question')).toHaveLength(2);
  });

  it('waits for a disconnected machine without failing the turn', async () => {
    const transport: FakeTransport = new FakeTransport(happy(() => transport));
    transport.list[0].state = 'error';
    const subject = engine(transport);
    subject.say(team, 'Add export');
    await subject.tick();
    expect(transport.turns).toEqual([]);
    expect(subject.activity(team.id)[0]).toMatchObject({ state: 'queued', note: expect.stringContaining('Linux') });
    transport.list[0].state = 'connected';
    await settle(subject);
    expect(task().phase).toBe('done');
  });

  it('lets one member at a time change a shared directory without Git', async () => {
    store.addMember(team.id, { handle: 'dev2', role: 'developer', duty: 'Build', serverId: 'codex', cwd: '/repo/server' });
    const transport: FakeTransport = new FakeTransport((turn) => turn.handle === 'lead'
      ? plan({ key: 'a', to: 'dev', title: 'A' }, { key: 'b', to: 'dev2', title: 'B' }) : undefined);
    transport.git = false;
    const subject = engine(transport);
    subject.say(team, 'Do both');
    for (let i = 0; i < 4; i++) await subject.tick();
    expect(transport.turns.filter(({ handle }) => handle.startsWith('dev'))).toHaveLength(1);
    // Members on another machine have their own files and work in parallel.
    store.deleteTeam(team.id);
    transport.list[1].host = 'mac';
    const other = store.createTeam('Two', 'Goal', [...members, { handle: 'dev2', role: 'developer', duty: '', serverId: 'codex', cwd: '/repo' }]);
    transport.turns = [];
    const second = engine(transport);
    second.say(other, 'Do both');
    for (let i = 0; i < 4; i++) await second.tick();
    expect(transport.turns.filter(({ handle }) => handle.startsWith('dev')).map(({ handle }) => handle).sort()).toEqual(['dev', 'dev2']);
  });

  it.each([false, true])('checker selection keeps a waiting check on its machine and leaves the other running check alone (upgrade: %s)', async upgrade => {
    const transport: FakeTransport = new FakeTransport(turn => {
      if (isAccept(turn) || turn.handle === 'mac-tester') return undefined;
      if (turn.handle === 'lead') return plan({ key: 'a', to: 'dev', title: 'A' }, { key: 'b', to: 'mac', title: 'B', review: false });
      return happy(() => transport)(turn.handle === 'mac' ? { ...turn, handle: 'dev' } : turn);
    });
    transport.list.push(server('mac', 'claude', { host: 'mac' }));
    store.addMember(team.id, { ...members[1], serverId: 'mac', handle: 'mac' });
    const tester = store.addMember(team.id, { ...members[3], serverId: 'mac', handle: 'mac-tester' });
    store.addMember(team.id, { ...members[1], handle: 'idle-linux' });
    const subject = engine(transport);
    subject.say(team, 'Stay busy', { memberIds: [tester.id] });
    const { taskId } = subject.say(team, 'Do both');
    for (let i = 0; i < 15; i++) await subject.tick();
    expect(store.deliveries('queued')).toMatchObject([{ memberId: tester.id, purpose: 'accept' }]);
    expect(transport.turns.filter(isAccept).map(t => t.handle)).toEqual(['tester']);
    if (upgrade) {
      // Both machines have the same directory and branch. Only the handoff order disambiguates them.
      const places = store.task(taskId)!.workspaces;
      expect(places[0].directory).toBe(places[1].directory);
      upgradeLegacy();
      expect(store.deliveries('queued')[0].checkEndpoint).toBe(places.find(w => w.serverId === 'mac')?.endpoint);
      store.updateMember(tester.id, { serverId: 'claude' });
    }
    store.addMember(team.id, { ...members[1], serverId: 'mac', handle: 'idle-mac' });
    await (upgrade ? engine(transport) : subject).tick();
    expect(transport.turns.filter(isAccept).map(t => t.handle)).toEqual(['tester', 'idle-mac']);
    expect(store.taskMessages(taskId).filter(m => m.payload.acceptance)).toHaveLength(2);
  });

  it('checks the result on every machine that has changes', async () => {
    const transport: FakeTransport = new FakeTransport((turn) => turn.handle === 'lead' && !isReport(turn)
      ? plan({ key: 'a', to: 'dev', title: 'A' }, { key: 'b', to: 'mac', title: 'B', review: false })
      : happy(() => transport)(turn.handle === 'mac' ? { ...turn, handle: 'dev' } : turn));
    transport.list.push(server('mac', 'claude', { host: 'mac' }));
    store.addMember(team.id, { handle: 'mac', role: 'developer', duty: 'Mac', serverId: 'mac', cwd: '/repo' });
    store.addMember(team.id, { handle: 'mac-tester', role: 'tester', duty: 'Mac tests', serverId: 'mac', cwd: '/repo' });
    const subject = engine(transport);
    subject.say(team, 'Do both');
    await settle(subject);
    expect(transport.turns.filter(isAccept).map(({ handle }) => handle).sort()).toEqual(['mac-tester', 'tester']);
    expect(kinds().filter((kind) => kind === 'report')).toHaveLength(1);
    expect(kinds().at(-1)).toBe('report');
    expect(task().phase).toBe('done');
  });

  it('brings the patch to a reviewer on another machine', async () => {
    const transport: FakeTransport = new FakeTransport(happy(() => transport));
    transport.list[1].host = 'mac'; transport.list[1].name = 'Mac';
    const subject = engine(transport);
    subject.say(team, 'Add export');
    await settle(subject);
    const review = transport.turns.find(({ handle, prompt }) => handle === 'reviewer' && prompt.includes('Review [api]'))!;
    expect(review.prompt).toContain('Patch:\nTHE PATCH');
    expect(review.prompt).toContain('@reviewer (reviewer, Mac:/repo)');
    expect(review.prompt).toContain('Do not log in to other machines');
  });

  it('sends uncommitted legacy work back once and reports what stays open', async () => {
    const transport: FakeTransport = new FakeTransport(happy(() => transport));
    transport.dirty = true;
    const subject = engine(transport);
    subject.say(team, 'Add export');
    await subject.tick();
    store.updateTeam(team.id, { paused: true });
    await subject.tick();
    for (const item of store.items(task().id)) store.updateItem(item.id, { base: transport.head });
    store.updateTeam(team.id, { paused: false });
    await settle(subject);
    expect(transport.turns.filter(({ prompt }) => prompt.includes('uncommitted changes in the working directory. Commit'))).toHaveLength(2);
    expect(store.messages(team.id, 500).at(-1)!.payload.earlier).toContain('Uncommitted changes remain in the working directory.');
  });

  it('stops a runaway task at its turn limit until the user continues', async () => {
    const transport: FakeTransport = new FakeTransport(happy(() => transport));
    const subject = engine(transport);
    subject.say(team, 'Add export');
    store.updateTask(task().id, { turnLimit: 2 });
    for (let i = 0; i < 10; i++) await subject.tick();
    expect(transport.turns).toHaveLength(2);
    const [question] = store.openMessages(task().id, 'question');
    expect(question.payload.budget).toBe(true);
    subject.answer(question.id, 'Continue');
    await settle(subject);
    expect(task().phase).toBe('done');
  });

  it('pauses, stops and hires as the user decides', async () => {
    const transport: FakeTransport = new FakeTransport((turn) => turn.prompt.includes('Nobody') || turn.prompt.includes('hiring') ? { say: 'Ok.', actions: [{ type: 'finish' }] }
      : { say: 'Two hires.', actions: [{ type: 'hire', role: 'reviewer', duty: 'Security' }, { type: 'hire', role: 'developer', duty: 'Android', permanent: true }, { type: 'assign', key: 'a', to: 'dev', title: 'A' }] });
    const subject = engine(transport);
    store.updateTeam(team.id, { paused: true });
    subject.say(team, 'Go');
    await subject.tick();
    expect(transport.turns).toEqual([]);
    store.updateTeam(team.id, { paused: false });
    await subject.tick();
    transport.hold = true;
    await subject.tick();
    const added = () => store.members(team.id).slice(4).map(({ handle, taskId }) => [handle, !!taskId]);
    expect(added()).toEqual([['reviewer-2', true]]);
    subject.answer(store.openMessages(task().id, 'question')[0].id, 'Approve');
    expect(added()).toContainEqual(['developer', false]);
    await subject.cancel(task().id);
    expect(task().phase).toBe('cancelled');
    expect(store.deliveries('queued', 'running')).toEqual([]);
    store.deleteTeam(team.id);
    expect(store.tasks(team.id)).toEqual([]);
  });

  it('repairs a plan whose items wait for each other or name nobody', async () => {
    let first = true;
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (turn.handle === 'lead' && first) { first = false; return plan({ key: 'a', to: 'dev', title: 'A', after: ['b'] }, { key: 'b', to: 'dev', title: 'B', after: ['a'] }, { key: 'c', to: 'nobody', title: 'C' }); }
      if (turn.handle === 'lead' && !isReport(turn)) return { say: 'Fixed.', actions: [{ type: 'assign', key: 'c', to: 'developer', title: 'C' }] };
      return happy(() => transport)(turn);
    });
    const subject = engine(transport);
    subject.say(team, 'Go');
    await settle(subject);
    expect(task().phase).toBe('done');
    expect(store.items(task().id).map(({ key, status }) => [key, status])).toEqual([['a', 'done'], ['b', 'done'], ['c', 'done']]);
  });

  it('holds back a second turn for the same member while the first is still starting', async () => {
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const [, dev] = store.members(team.id);
    const transport = new FakeTransport(() => ({ say: 'Ok.', actions: [] }));
    const origServers = transport.servers.bind(transport);
    let calls = 0, blocked = 0;
    transport.servers = async () => {
      if (++calls === 2) { blocked++; await paused; }
      return origServers();
    };
    const subject = engine(transport);
    subject.say(team, 'First', { memberIds: [dev.id] });
    subject.say(team, 'Second', { memberIds: [dev.id] });
    const t1 = subject.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(blocked).toBe(1);
    const t2 = subject.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await Promise.all([t1, t2]);
    expect(transport.turns.filter(({ handle }) => handle === 'dev')).toHaveLength(1);
  });

  it('holds back a peer on a shared worktree while another member is still starting', async () => {
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    store.addMember(team.id, { handle: 'dev2', role: 'developer', duty: 'Build', serverId: 'codex', cwd: '/repo/client' });
    const transport = new FakeTransport((turn) => turn.handle === 'lead'
      ? plan({ key: 'a', to: 'dev', title: 'A' }, { key: 'b', to: 'dev2', title: 'B' }) : undefined);
    const origWorktrees = transport.worktrees.bind(transport);
    let held = false;
    transport.worktrees = async (serverId, cwd) => {
      if (!held) { held = true; await paused; }
      return origWorktrees(serverId, cwd);
    };
    const subject = engine(transport);
    subject.say(team, 'Do both');
    while (!store.deliveries('queued').some(({ purpose }) => purpose === 'work')) await subject.tick();
    const t1 = subject.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(held).toBe(true);
    const t2 = subject.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await Promise.all([t1, t2]);
    expect(transport.worktreeCalls).toHaveLength(2);
    expect(transport.turns.filter(({ handle }) => handle.startsWith('dev'))).toHaveLength(1);
  });

  it('keeps a starting member busy across overlapping ticks without blocking other members', async () => {
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const all = store.members(team.id);
    const transport = new FakeTransport(() => ({ say: 'Done.', actions: [{ type: 'done', evidence: ['ok'] }] }));
    const subject = engine(transport);
    for (const { id, cwd, serverId, handle } of all) {
      transport.sessions.set(handle, { cwd, serverId, items: [], busy: false, handle });
      await subject.adopt(id, handle);
    }
    const read = transport.read.bind(transport);
    let blocked = 0;
    transport.read = async (...args) => {
      blocked++;
      await paused;
      return read(...args);
    };
    const workTask = store.createTask(team.id, 'Concurrent work', 40);
    for (const [index, member] of [...all, all[1]].entries()) {
      const item = store.addItem(workTask.id, { key: `k${index}`, title: `Task ${index}`, detail: '', assigneeId: member.id, after: [], review: false, files: false });
      store.addDelivery({ teamId: team.id, taskId: workTask.id, itemId: item.id, memberId: member.id, purpose: 'work', event: `Do ${index}` });
    }
    const t1 = subject.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const t2 = subject.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await Promise.all([t1, t2]);
    expect(blocked).toBe(all.length);
    expect(transport.turns.map(t => t.handle).sort()).toEqual(all.map(m => m.handle).sort());
    expect(store.deliveries('queued')).toMatchObject([{ memberId: all[1].id, event: `Do ${all.length}` }]);
  });

  it('counts starting deliveries toward the task turn limit', async () => {
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const [, dev, reviewer, tester] = store.members(team.id);
    const transport = new FakeTransport(() => ({ say: 'Ok.', actions: [] }));
    const origServers = transport.servers.bind(transport);
    let calls = 0, blocked = 0;
    transport.servers = async () => {
      if (++calls === 2) { blocked++; await paused; }
      return origServers();
    };
    const subject = engine(transport);
    const { taskId } = subject.say(team, 'Status?', { memberIds: [dev.id, reviewer.id, tester.id] });
    store.updateTask(taskId, { turnLimit: 1 });
    const t1 = subject.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(blocked).toBe(1);
    const t2 = subject.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await Promise.all([t1, t2]);
    expect(store.task(taskId)!.turns).toBe(1);
    expect(transport.turns).toHaveLength(1);
  });

  it('blocks renew and adopt while a member delivery is still starting', async () => {
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const [, dev] = store.members(team.id);
    const transport = new FakeTransport(() => ({ say: 'Ok.', actions: [] }));
    transport.sessions.set('mine', { cwd: '/repo/server', serverId: 'claude', items: [], busy: false, handle: '' });
    const origServers = transport.servers.bind(transport);
    let calls = 0, blocked = 0;
    transport.servers = async () => {
      if (++calls === 2) { blocked++; await paused; }
      return origServers();
    };
    const subject = engine(transport);
    subject.say(team, 'Check', { memberIds: [dev.id] });
    const runningTick = subject.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(blocked).toBe(1);
    expect(() => subject.renew(dev.id)).toThrow('Wait until the member has finished its turn.');
    await expect(subject.adopt(dev.id, 'mine')).rejects.toThrow('Wait until the member has finished its turn.');
    release();
    await runningTick;
  });

  it.each(['ask', 'ask_user', 'group answer', 'reminder'])('rechecks a failed result after a lead clarification via %s', async mode => {
    let checks = 0;
    const transport: FakeTransport = new FakeTransport(turn => {
      if (isAccept(turn)) return ++checks === 1
        ? { actions: [{ type: 'reject', reasons: ['Test environment unavailable'] }] }
        : { actions: [{ type: 'approve', evidence: ['Verified after clarification'] }] };
      if (turn.handle === 'lead') {
        if (isReport(turn)) return { actions: [{ type: 'report', text: 'Verified.' }] };
        if (turn.prompt.includes('Environment restored') || turn.prompt.includes('Nobody is working')) return { say: 'Please check again.' };
        if (turn.prompt.includes('The acceptance check by')) {
          if (mode === 'reminder') return { actions: [{ type: 'finish' }] };
          return { actions: [{ type: mode === 'ask' ? 'ask' : 'ask_user', to: 'dev', text: 'Is the environment ready?' }] };
        }
        return plan({ key: 'api', to: 'dev', title: 'API', review: false });
      }
      if (turn.prompt.includes('asks you: Is the environment ready?')) return { say: 'Environment restored' };
      return happy(() => transport)(turn);
    });
    const subject = engine(transport);
    const { taskId } = subject.say(team, 'Add export');
    await settle(subject);
    if (mode === 'ask_user' || mode === 'group answer') {
      const [question] = store.openMessages(taskId, 'question');
      expect(question.text).toBe('Is the environment ready?');
      const restarted = engine(transport);
      if (mode === 'ask_user') restarted.answer(question.id, 'Environment restored');
      else restarted.say(team, 'Environment restored', { taskId });
      await settle(restarted);
    }
    expect(checks).toBe(2);
    expect(task().phase).toBe('done');
    expect(store.openMessages(taskId, 'question')).toHaveLength(0);
    expect(transport.turns.filter(t => t.prompt.includes('Nobody is working'))).toHaveLength(mode === 'reminder' ? 1 : 0);
    expect(store.messages(team.id, 200).at(-1)?.payload.evidence).toEqual(['Verified after clarification']);
  });

  it('completes acceptance when a second check runs with the same number of items', async () => {
    let acceptAttempt = 0;
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (isAccept(turn)) {
        acceptAttempt++;
        return acceptAttempt === 1
          ? { say: 'Needs re-check.', actions: [{ type: 'reject', reasons: ['Flaky run'] }] }
          : { say: 'Verified now.', actions: [{ type: 'approve', evidence: ['re-ran cleanly'] }] };
      }
      if (turn.handle === 'lead') {
        if (isReport(turn)) return { say: '', actions: [{ type: 'report', text: 'Export works.' }] };
        if (turn.prompt.includes('acceptance check')) return { say: 'Already fixed, please re-check.', actions: [] };
        return plan({ key: 'api', to: 'dev', title: 'API', review: false });
      }
      return happy(() => transport)(turn);
    });
    const subject = engine(transport);
    subject.say(team, 'Add export');
    await settle(subject);
    expect(acceptAttempt).toBe(2);
    expect(task().phase).toBe('done');
    expect(kinds().filter((kind) => kind === 'report')).toHaveLength(1);
    expect(store.messages(team.id, 500).at(-1)!.payload.evidence).toEqual(['re-ran cleanly']);
  });

  it.each(['uncertain', 'legacy'])('holds another task’s check for a member with an unanswered %s send', async mode => {
    const tester = store.members(team.id)[3];
    const transport = new FakeTransport(() => undefined);
    const queueCheck = () => {
      const { id: taskId } = store.createTask(team.id, 'Check', 40);
      store.updateTask(taskId, { phase: 'accepting' });
      return store.addDelivery({ teamId: team.id, taskId, memberId: tester.id, purpose: 'accept', event: 'Check' });
    };
    const first = queueCheck();
    transport.failStart = 'Lost acknowledgement';
    const subject = engine(transport);
    await subject.tick();
    transport.failStart = '';
    const [question] = store.openMessages(first.taskId, 'question');
    if (mode === 'legacy') store.updateMessage(question.id, { payload: { ...question.payload, checkOutcome: undefined } });
    const next = queueCheck();
    const restarted = engine(transport);
    await restarted.tick();
    expect(store.delivery(next.id)?.status).toBe('queued');
    await restarted.cancel(first.taskId);
    await restarted.tick();
    expect(store.message(question.id)?.payload.open).toBe(true);
    expect(store.delivery(next.id)?.status).toBe('queued');
    restarted.answer(question.id, 'Do not retry');
    await restarted.tick();
    expect(store.task(first.taskId)?.phase).toBe('cancelled');
    expect(store.delivery(next.id)?.status).toBe('running');
  });

  it('retires a confirmed ended check when a new assignment supersedes it', async () => {
    const [lead] = store.members(team.id);
    const { id: taskId } = store.createTask(team.id, 'Check', 40);
    store.updateTask(taskId, { phase: 'accepting' });
    store.addDelivery({ teamId: team.id, taskId, memberId: lead.id, purpose: 'accept', event: 'Check' });
    const transport = new FakeTransport(turn => isAccept(turn) ? 'Invalid block' : plan({ key: 'fix', to: 'dev', title: 'Fix' }));
    const subject = engine(transport);
    await settle(subject);
    const [failed] = store.openMessages(taskId, 'question');
    expect(failed.payload.checkOutcome).toBe('ended');
    const restarted = engine(transport);
    restarted.say(team, 'Also fix this', { taskId });
    await restarted.tick();
    await restarted.tick();
    expect(store.message(failed.id)?.payload.open).toBe(false);
    expect(store.delivery(failed.payload.deliveryId!)?.status).toBe('dropped');
    expect(() => restarted.answer(failed.id, 'Try again')).toThrow('already settled');
  });

  const parallelFailures = ['recheck', 'restart', 'new work', 'delegate', 'late disconnect', 'late acknowledgement', 'late new work'];
  it.each(parallelFailures)('handles a parallel check when another machine rejects: %s', async mode => {
    const late = mode.startsWith('late ');
    const addWork = mode.endsWith('new work');
    let linux = 0, mac = 0;
    const transport: FakeTransport = new FakeTransport(turn => {
      if (isAccept(turn)) {
        if (turn.handle === 'mac-tester') {
          if (++mac === 1) return undefined; // The tool is still running when its acknowledgement is lost.
          return { actions: [{ type: 'approve', evidence: ['mac ok'] }] };
        }
        return ++linux === 1
          ? { actions: [{ type: 'reject', reasons: ['Linux test failed'] }] }
          : { actions: [{ type: 'approve', evidence: ['linux ok'] }] };
      }
      if (turn.handle === 'lead') {
        if (isReport(turn)) return report;
        if (turn.prompt.includes('The user decided') || turn.prompt.includes('Nobody is working')) return { say: 'Investigating.' };
        if (turn.prompt.includes('The acceptance check by')) return addWork
          ? plan({ key: 'fix', to: 'dev', title: 'Fix Linux', review: false })
          : { say: 'Please check again.' };
        return plan({ key: 'a', to: 'dev', title: 'Linux', review: false }, { key: 'b', to: 'mac', title: 'Mac', review: false });
      }
      transport.head = String((transport.turns.length % 9) + 1).repeat(40);
      return { actions: [{ type: 'done', summary: 'Built' }] };
    });
    transport.list.push(server('mac', 'claude', { host: 'mac' }));
    store.addMember(team.id, { handle: 'mac', role: 'developer', duty: 'Mac', serverId: 'mac', cwd: '/repo' });
    store.addMember(team.id, { handle: 'mac-tester', role: 'tester', duty: 'Test', serverId: 'mac', cwd: '/repo' });
    let entered!: () => void, release!: () => void;
    const sent = new Promise<void>(resolve => { entered = resolve; });
    const awaitingAck = new Promise<void>(resolve => { release = resolve; });
    const start = transport.start.bind(transport);
    transport.start = async (...args) => {
      const started = await start(...args);
      if (args[0] === 'mac' && mac === 1) {
        entered();
        if (late) await awaitingAck;
        if (mode === 'late acknowledgement') return started;
        throw new Error('Missing Mac acknowledgement');
      }
      return started;
    };
    let subject = engine(transport);
    const { taskId } = subject.say(team, 'Build both');
    if (late) {
      for (let i = 0; i < 20 && !store.deliveries('queued').some(d => d.purpose === 'accept'); i++) await subject.tick();
      const starting = subject.tick();
      try {
        await sent;
        // Let the lead respond (or finish additional work) before the Mac send settles.
        for (let i = 0; i < 12; i++) await subject.tick(Date.now() + 60_000 * i);
        expect(task().acceptRounds).toBe(1);
        expect(task().phase).toBe('working');
        expect(store.deliveries('sending')).toMatchObject([{ purpose: 'accept', superseded: true }]);
        expect(store.deliveries('queued', 'running')).toHaveLength(0);
        expect(store.openMessages(taskId, 'question')).toHaveLength(0);
        expect([linux, mac]).toEqual([1, 1]);
        if (addWork) expect(store.items(taskId).find(item => item.key === 'fix')?.status).toBe('done');
      } finally {
        release();
        await starting;
      }
    } else {
      for (let i = 0; i < 20 && !mac; i++) await subject.tick();
    }
    if (mode === 'late acknowledgement') {
      expect(transport.interrupted).toHaveLength(1);
      await settle(subject);
      expect(store.openMessages(taskId, 'question')).toHaveLength(0);
      expect([linux, mac]).toEqual([2, 2]);
      expect(task().phase).toBe('done');
      return;
    }
    expect(store.openMessages(taskId, 'question')).toHaveLength(1);
    const [question] = store.openMessages(taskId, 'question');
    expect(question.text).toContain('Missing Mac acknowledgement');
    expect(question.payload.checkOutcome).toBe('uncertain');
    if (!late) expect(task().phase).toBe('accepting');
    if (mode === 'restart') subject = engine(transport);
    await subject.tick();
    expect(task().acceptRounds).toBe(1);
    expect(store.message(question.id)?.payload.open).toBe(true);
    await settle(subject);
    expect(transport.turns.some(turn => turn.handle === 'lead' && turn.prompt.includes('The acceptance check by'))).toBe(true);
    if (addWork) expect(store.items(taskId).find(item => item.key === 'fix')?.status).toBe('done');
    expect(store.openMessages(taskId, 'question')).toEqual([question]);
    expect([linux, mac]).toEqual([1, 1]);
    expect(task().phase).not.toBe('done');
    expect(kinds()).not.toContain('report');
    if (mode === 'restart') subject = engine(transport);
    subject.answer(question.id, mode === 'delegate' ? 'Let the lead decide' : 'Try again');
    if (mode === 'restart') {
      subject = engine(transport);
      vi.spyOn(transport, 'servers').mockResolvedValueOnce(transport.list.filter(s => s.id !== 'mac'));
      const now = Date.now();
      await subject.tick(now);
      expect(store.deliveries('recheck')).toHaveLength(1);
      expect(store.deliveries('queued', 'running')).toHaveLength(0);
      await subject.tick(now + 60_000);
    }
    await settle(subject);
    expect(store.message(question.id)?.payload.open).toBe(false);
    if (mode === 'delegate') {
      expect([linux, mac]).toEqual([1, 1]);
      expect(kinds()).not.toContain('report');
      expect(store.openMessages(taskId, 'question')).toHaveLength(1);
      return;
    }
    expect([linux, mac]).toEqual([2, 2]);
    expect(task().phase).toBe('done');
    expect(store.taskMessages(taskId).at(-1)?.payload.evidence?.sort()).toEqual(['linux ok', 'mac ok']);
  });

  it('drops and interrupts peer acceptance checks when one machine rejects', async () => {
    let linuxAccept = 0;
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (turn.handle === 'lead') {
        if (isReport(turn)) return { say: '', actions: [{ type: 'report', text: 'Both machines work.' }] };
        if (turn.prompt.includes('acceptance check')) return { say: 'Fixed Linux.', actions: [{ type: 'assign', key: 'fix-linux', to: 'dev', title: 'Fix Linux', review: false }] };
        return plan({ key: 'a', to: 'dev', title: 'Linux', review: false }, { key: 'b', to: 'mac', title: 'Mac', review: false });
      }
      if (turn.handle === 'dev' || turn.handle === 'mac') {
        transport.head = String((transport.turns.length % 9) + 1).repeat(40);
        return { say: 'Built.', actions: [{ type: 'done', summary: 'Built' }] };
      }
      if (turn.handle === 'tester' && isAccept(turn)) {
        linuxAccept++;
        return linuxAccept === 1
          ? { say: 'Linux failed.', actions: [{ type: 'reject', reasons: ['Linux test failed'] }] }
          : { say: 'Linux ok.', actions: [{ type: 'approve', evidence: ['linux ok'] }] };
      }
      if (turn.handle === 'mac-tester' && isAccept(turn)) {
        if (linuxAccept <= 1) return undefined;
        return { say: 'Mac ok.', actions: [{ type: 'approve', evidence: ['mac ok'] }] };
      }
      return { say: 'Ok.', actions: [{ type: 'approve' }] };
    });
    transport.list.push(server('mac', 'claude', { host: 'mac' }));
    store.addMember(team.id, { handle: 'mac', role: 'developer', duty: 'Mac', serverId: 'mac', cwd: '/repo' });
    store.addMember(team.id, { handle: 'mac-tester', role: 'tester', duty: 'Mac tests', serverId: 'mac', cwd: '/repo' });
    const subject = engine(transport);
    subject.say(team, 'Do both');
    await settle(subject);
    expect(task().phase).toBe('done');
    expect(transport.interrupted.length).toBeGreaterThanOrEqual(1);
    expect(kinds().filter((kind) => kind === 'report')).toHaveLength(1);
    expect(store.messages(team.id, 500).at(-1)!.payload.evidence?.sort()).toEqual(['linux ok', 'mac ok']);
  });

  const acknowledgementCases = ['new session', 'reused session', 'legacy peer', 'legacy peer with newer input',
    'queued', 'unavailable', 'restart', 'restart with session'];
  it.each(acknowledgementCases)('retires a superseded acceptance safely: %s', async (mode) => {
    const transport = new FakeTransport(() => undefined);
    const interrupt = vi.spyOn(transport, 'interrupt');
    transport.list.push(server('mac', 'claude', { host: 'mac' }));
    const subject = engine(transport);
    const [, , , linux] = store.members(team.id);
    const mac = store.addMember(team.id, { handle: 'mac-tester', role: 'tester', duty: '', serverId: 'mac', cwd: '/repo' });
    const acknowledgedTurnId = mode.startsWith('legacy') ? undefined : 'accepted-turn';
    const restart = mode.startsWith('restart');
    if (mode === 'reused session' || mode === 'restart with session') {
      transport.sessions.set('existing', { cwd: mac.cwd, serverId: mac.serverId, handle: mac.handle, busy: false, items: [] });
      await subject.adopt(mac.id, 'existing');
    }
    const { id: taskId } = store.createTask(team.id, 'Check both machines', 40);
    store.updateTask(taskId, { phase: 'accepting' });
    const [first, second] = [linux, mac].map((member) => {
      const handoff = store.addMessage({ teamId: team.id, taskId, from: 'gate', kind: 'handoff', to: member.id,
        text: 'Check', payload: { acceptance: true, check: 1 } });
      return store.addDelivery({ teamId: team.id, taskId, memberId: member.id, purpose: 'accept', event: 'Check', replyTo: handoff.id });
    });
    const linuxSession = { cwd: linux.cwd, serverId: linux.serverId, handle: linux.handle, busy: true, items: [
      { id: 'user', kind: 'user' as const, text: deliveryTag(first.id) },
      { id: 'reply', kind: 'assistant' as const, text: '```gate-team\n{"actions":[{"type":"reject","reasons":["Check failed."]}]}\n```' },
    ] };
    transport.sessions.set('linux', linuxSession);
    store.updateDelivery(first.id, { status: 'running', serverId: linux.serverId, sessionId: 'linux' });
    if (mode === 'queued') {
      store.updateMember(mac.id, { paused: true });
      linuxSession.busy = false;
      await subject.tick();
      expect(store.delivery(second.id)?.status).toBe('dropped');
      expect(transport.turns.some(turn => turn.handle === mac.handle)).toBe(false);
      expect(store.openMessages(taskId, 'question')).toHaveLength(0);
      return;
    }
    let entered!: () => void, release!: () => void;
    const sent = new Promise<void>((resolve) => { entered = resolve; });
    const awaitingAck = new Promise<void>((resolve) => { release = resolve; });
    const start = transport.start.bind(transport), send = transport.send.bind(transport);
    transport.start = async (...args) => {
      if (args[0] === mac.serverId && mode === 'unavailable') {
        entered();
        await awaitingAck;
        throw new Unavailable('Offline before sending');
      }
      const result = await start(...args);
      if (args[0] === mac.serverId) {
        entered();
        await awaitingAck;
        return { ...result, turnId: acknowledgedTurnId };
      }
      return result;
    };
    transport.send = async (...args) => {
      await send(...args);
      if (args[0] === mac.serverId) {
        entered();
        await awaitingAck;
        return { turnId: acknowledgedTurnId };
      }
    };
    const starting = subject.tick();
    try {
      await sent;
      expect(store.delivery(second.id)?.status).toBe('sending');
      linuxSession.busy = false;
      await subject.tick();
      expect(store.delivery(second.id)).toMatchObject({ status: 'sending', superseded: true });
      expect(transport.interrupted).toEqual([]);
      expect(() => subject.renew(mac.id)).toThrow('Wait until the member has finished its turn.');
      if (restart) {
        store = createTeamStore(db);
        const restarted = engine(transport);
        await restarted.tick();
        expect(store.delivery(second.id)?.status).toBe('failed');
        expect(store.openMessages(taskId, 'question')).toMatchObject([
          { payload: { deliveryId: second.id, checkOutcome: 'uncertain' } },
        ]);
      }
      if (mode !== 'unavailable') {
        const macTurn = transport.turns.find(({ handle }) => handle === mac.handle)!;
        const macSession = transport.sessions.get(macTurn.sessionId)!;
        macSession.items.push({ id: 'late-approval', kind: 'assistant', text: '```gate-team\n{"actions":[{"type":"approve"}]}\n```' });
        if (mode === 'reused session' || mode === 'legacy peer with newer input') {
          macSession.items.push({ id: 'new-user', kind: 'user', text: 'A later user turn' });
        }
      }
    } finally {
      release();
      await starting;
    }
    expect(kinds()).not.toContain('approve');
    if (restart) {
      await engine(transport).tick();
      expect(store.openMessages(taskId, 'question')).toHaveLength(1);
      expect(store.delivery(second.id)?.status).toBe('failed');
      expect(task().phase).not.toBe('done');
      return;
    }
    expect(store.openMessages(taskId, 'question')).toHaveLength(0);
    if (mode === 'unavailable' || mode === 'legacy peer with newer input') expect(interrupt).not.toHaveBeenCalled();
    else expect(interrupt).toHaveBeenCalledExactlyOnceWith(mac.serverId, store.delivery(second.id)?.sessionId, acknowledgedTurnId ?? 't');
    await subject.tick();
    expect(store.delivery(second.id)?.status).toBe('dropped');
    expect(store.task(taskId)?.acceptRounds).toBe(1);
  });

  it.each([
    ['Do not deliver. Find out why the check failed.', 'finish', 'Try again'],
    ['Let the lead decide', 'report', 'Accept the result'],
    ['Let the lead decide', 'say', 'Try again'],
  ])('does not waive or replay an uncertain recheck after "%s" and lead %s', async (answer, action, choice) => {
    let checks = 0;
    const transport: FakeTransport = new FakeTransport(turn => {
      if (isAccept(turn)) return ++checks === 1
        ? { actions: [{ type: 'reject', reasons: ['Check the environment'] }] }
        : { actions: [{ type: 'approve', evidence: ['Verified after retry'] }] };
      if (turn.handle !== 'lead') return happy(() => transport)(turn);
      if (isReport(turn) || turn.prompt.includes('The user accepted')) return report;
      if (turn.prompt.includes('The user decided') || turn.prompt.includes('Nobody is working')) {
        return { say: 'Investigating. Delivery is on hold.', actions: action === 'say' ? [] : [{ type: action, text: 'On hold.' }] };
      }
      if (checks) return { say: 'Please recheck.' };
      return plan({ key: 'api', to: 'dev', title: 'API', review: false });
    });
    const send = transport.send.bind(transport);
    let attempts = 0;
    transport.send = async (serverId, sessionId, prompt, options) => {
      if (prompt.includes('You did not build this') && ++attempts === 1) throw new Error('Connection lost during recheck');
      return send(serverId, sessionId, prompt, options);
    };
    const subject = engine(transport);
    const { taskId } = subject.say(team, 'Add export');
    await settle(subject);
    const [failed] = store.openMessages(taskId, 'question');
    expect(failed.text).toContain('Connection lost during recheck');
    expect(task().acceptRounds).toBe(1);
    const restarted = engine(transport);
    restarted.answer(failed.id, answer);
    expect(task().phase).toBe('accepting');
    await settle(restarted);
    expect(store.message(failed.id)?.payload.open).toBe(false);
    expect(transport.turns.some(t => t.handle === 'lead' && t.prompt.includes('The user decided: ' + answer))).toBe(true);
    expect(task().phase).toBe('accepting');
    expect(kinds()).not.toContain('report');
    expect(attempts).toBe(1);
    if (action === 'say') {
      // Returning the reminder to the lead is still not a retry.
      const [reminder] = store.openMessages(taskId, 'question');
      restarted.answer(reminder.id, 'Let the lead decide');
      await settle(restarted);
      expect(attempts).toBe(1);
      expect(kinds()).not.toContain('report');
    }
    const [decision] = store.openMessages(taskId, 'question');
    expect(decision.payload.options).toContain(choice);
    const resumed = engine(transport);
    resumed.answer(decision.id, choice);
    await settle(resumed);
    expect(task().phase).toBe('done');
    expect(attempts).toBe(choice === 'Try again' ? 2 : 1);
    const result = store.taskMessages(taskId).at(-1)!;
    expect(result.kind).toBe('report');
    if (choice === 'Try again') expect(result.payload.evidence).toContain('Verified after retry');
    else expect(result.payload.unverified).toContain('The final check did not pass.');
  });

  it('still answers a legacy acceptance failure question after upgrade', async () => {
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (turn.handle === 'lead') {
        if (isReport(turn)) return report;
        if (turn.prompt.includes('could not finish')) return plan({ key: 'fix', to: 'dev', title: 'Fix export', review: false });
        return plan({ key: 'api', to: 'dev', title: 'API', review: false });
      }
      return happy(() => transport)(turn);
    });
    const subject = engine(transport);
    const { id: taskId } = store.createTask(team.id, 'Add export', 40);
    store.updateTask(taskId, { phase: 'accepting' });
    const [, dev, , tester] = store.members(team.id);
    const original = store.addItem(taskId, { key: 'api', title: 'API', detail: '', assigneeId: dev.id, files: true, review: false, after: [] });
    store.updateItem(original.id, { status: 'done' });
    const handoff = store.addMessage({ teamId: team.id, taskId, from: 'gate', to: tester.id, kind: 'handoff',
      text: 'Check', payload: { acceptance: true, check: 1 } });
    const failed = store.addDelivery({ teamId: team.id, taskId, memberId: tester.id, purpose: 'accept', event: 'Check', replyTo: handoff.id });
    store.updateDelivery(failed.id, { status: 'failed' });
    const question = store.addMessage({ teamId: team.id, taskId, from: 'gate', to: 'user', kind: 'question', text: 'Missing block',
      payload: { open: true, deliveryId: failed.id, options: ['Try again', 'Let the lead decide'] } });
    subject.answer(question.id, 'Let the lead decide');
    expect(task().phase).toBe('accepting');
    await settle(subject);
    expect(task().phase).toBe('done');
    expect(store.message(question.id)?.payload.open).toBe(false);
    expect(transport.turns[0].prompt).toContain('Missing block');
    expect(transport.turns[1].prompt).toContain('Your assignment [fix]');
    expect(transport.turns.filter(isAccept)).toHaveLength(1);
    expect(store.taskMessages(taskId).at(-1)).toMatchObject({ kind: 'report', payload: { evidence: ['ran export'] } });
  });

  it('lets the lead finish or report after dropping every item in a working task', async () => {
    // Variant A: dev is blocked, lead drops the only item and finishes.
    {
      const transport = new FakeTransport((turn) => {
        if (turn.handle === 'lead' && turn.prompt.includes('is blocked')) {
          return { say: 'No longer needed.', actions: [{ type: 'drop', key: 'api' }, { type: 'finish' }] };
        }
        if (turn.handle === 'lead') return plan({ key: 'api', to: 'dev', title: 'API', review: false });
        return { say: 'Blocked.', actions: [{ type: 'blocked', text: 'Need decision' }] };
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Build export');
      await settle(subject);
      expect(store.task(taskId)!.phase).toBe('done');
      expect(store.items(taskId).map(({ status }) => status)).toEqual(['dropped']);
      expect(store.openMessages(taskId, 'question')).toEqual([]);
    }

    // Variant B: dev is blocked, lead drops the only item first, then reports when nudged.
    {
      store.deleteTeam(team.id);
      team = store.createTeam('Gate', 'Build Gate', members);
      const transport = new FakeTransport((turn) => {
        if (turn.handle === 'lead' && turn.prompt.includes('is blocked')) {
          return { say: 'Dropped the item.', actions: [{ type: 'drop', key: 'api' }] };
        }
        if (turn.handle === 'lead' && turn.prompt.includes('did not assign')) {
          return { say: '', actions: [{ type: 'report', text: 'Nothing left to do.' }] };
        }
        if (turn.handle === 'lead') return plan({ key: 'api', to: 'dev', title: 'API', review: false });
        return { say: 'Blocked.', actions: [{ type: 'blocked', text: 'Need decision' }] };
      });
      const subject = engine(transport);
      const { taskId } = subject.say(team, 'Build export 2');
      await settle(subject);
      expect(store.task(taskId)!.phase).toBe('done');
      expect(store.taskMessages(taskId).at(-1)).toMatchObject({ kind: 'report', text: 'Nothing left to do.' });
    }
  });

  it('reloads server endpoints before finishing running deliveries after a restart', async () => {
    // Subcase A: after restart with a running delivery, recover endpoints for shared same-machine worktree inspect and per-machine acceptance.
    {
      let holdDev2 = true;
      const transport: FakeTransport = new FakeTransport((turn) => {
        if (turn.handle === 'lead') {
          return isReport(turn) ? { say: '', actions: [{ type: 'report', text: 'All done.' }] }
            : plan(
              { key: 'a', to: 'dev', title: 'Linux 1', review: false },
              { key: 'b', to: 'dev2', title: 'Linux 2', after: ['a'], review: false },
              { key: 'c', to: 'mac', title: 'Mac', review: false },
            );
        }
        if (turn.handle === 'dev2' && holdDev2) {
          transport.head = String((transport.turns.length % 9) + 1).repeat(40);
          transport.hold = true;
          return { say: 'Built 2.', actions: [{ type: 'done', summary: 'Built 2' }] };
        }
        if (['dev', 'dev2', 'mac'].includes(turn.handle)) {
          transport.head = String((transport.turns.length % 9) + 1).repeat(40);
          return { say: 'Built.', actions: [{ type: 'done', summary: 'Built' }] };
        }
        return { say: 'Checked.', actions: [{ type: 'approve', evidence: [`checked by ${turn.handle}`] }] };
      });
      transport.list.push(server('mac', 'claude', { host: 'mac', name: 'Mac' }));
      store.addMember(team.id, { handle: 'dev2', role: 'developer', duty: 'Linux 2', serverId: 'codex', cwd: '/repo/client' });
      store.addMember(team.id, { handle: 'mac', role: 'developer', duty: 'Mac', serverId: 'mac', cwd: '/repo' });
      store.addMember(team.id, { handle: 'mac-tester', role: 'tester', duty: 'Mac tests', serverId: 'mac', cwd: '/repo' });

      const beforeRestart = engine(transport);
      beforeRestart.say(team, 'Build both');
      for (let i = 0; i < 10 && !transport.hold; i++) await beforeRestart.tick();
      expect(store.deliveries('running').some(({ memberId }) => store.member(memberId)?.handle === 'dev2')).toBe(true);
      expect(store.deliveries('queued')).toHaveLength(0);

      // Simulate Gate restart: fresh TeamEngine has empty endpoints/machines maps.
      const afterRestart = engine(transport);
      holdDev2 = false;
      transport.hold = false;
      for (const session of transport.sessions.values()) session.busy = false;
      await settle(afterRestart);

      expect(task().phase).toBe('done');
      expect(store.items(task().id).find(({ key }) => key === 'b')!.commit).toBeTruthy();
      expect(transport.turns.filter(isAccept).map(({ handle }) => handle).sort()).toEqual(['mac-tester', 'tester']);
      expect(store.messages(team.id, 500).some(({ text }) => text.includes('Nobody else on the team works on the machine'))).toBe(false);
    }

    // Subcase B: after restart with a running developer turn, cross-machine reviewer must get remote patch prompt instead of local git diff.
    {
      store.deleteTeam(team.id);
      team = store.createTeam('Gate', 'Build Gate', members);
      let holdDev = true;
      const transport: FakeTransport = new FakeTransport((turn) => {
        if (turn.handle === 'dev' && holdDev) {
          transport.hold = true;
          return happy(() => transport)(turn);
        }
        return happy(() => transport)(turn);
      });
      transport.list[1].host = 'mac';
      transport.list[1].name = 'Mac';

      const beforeRestart = engine(transport);
      beforeRestart.say(team, 'Add export');
      for (let i = 0; i < 10 && !transport.hold; i++) await beforeRestart.tick();
      expect(store.deliveries('running')).toHaveLength(1);
      expect(store.deliveries('queued')).toHaveLength(0);

      const afterRestart = engine(transport);
      holdDev = false;
      transport.hold = false;
      for (const session of transport.sessions.values()) session.busy = false;
      await settle(afterRestart);

      const review = transport.turns.find(({ handle, prompt }) => handle === 'reviewer' && prompt.includes('Review [api]'))!;
      expect(review.prompt).toContain('You are on a different machine, so the patch is attached.');
      expect(review.prompt).toContain('Patch:\nTHE PATCH');
      expect(review.prompt).not.toContain('Change: git diff');
    }
  });

  it('surfaces poll errors from tick without unhandledRejection while learnEndpoints is pending', async () => {
    const transport = new FakeTransport(({ handle }) => ({ say: `Hi from ${handle}.`, actions: [] }));
    const [, dev, reviewer, tester] = store.members(team.id);
    const { id: taskId } = store.createTask(team.id, 'Status', 40);
    const d1 = store.addDelivery({ teamId: team.id, taskId, memberId: dev.id, purpose: 'chat', event: 'Hi' });
    const d2 = store.addDelivery({ teamId: team.id, taskId, memberId: tester.id, purpose: 'chat', event: 'Hi' });
    const d3 = store.addDelivery({ teamId: team.id, taskId, memberId: reviewer.id, purpose: 'chat', event: 'Hi' });
    transport.sessions.set('s1', { cwd: dev.cwd, serverId: dev.serverId, handle: dev.handle, busy: false, items: [
      { id: 'u1', kind: 'user', text: deliveryTag(d1.id) },
      { id: 'a1', kind: 'assistant', text: '```gate-team\n{"say":"ok","actions":[]}\n```' },
    ] });
    transport.sessions.set('s2', { cwd: tester.cwd, serverId: tester.serverId, handle: tester.handle, busy: false, items: [
      { id: 'u2', kind: 'user', text: deliveryTag(d2.id) },
      { id: 'a2', kind: 'assistant', text: '```gate-team\n{"say":"ok","actions":[]}\n```' },
    ] });
    store.updateDelivery(d1.id, { status: 'running', serverId: dev.serverId, sessionId: 's1' });
    store.updateDelivery(d2.id, { status: 'running', serverId: tester.serverId, sessionId: 's2' });

    let releaseServers!: () => void;
    const serversHeld = new Promise<void>((resolve) => { releaseServers = resolve; });
    const origServers = transport.servers.bind(transport);
    let serversEntered = false;
    transport.servers = async () => {
      serversEntered = true;
      await serversHeld;
      return origServers();
    };
    const origRead = transport.read.bind(transport);
    transport.read = async (serverId, sessionId) => {
      if (sessionId === 's2') await new Promise((resolve) => setTimeout(resolve, 15));
      return origRead(serverId, sessionId);
    };
    const origDelivery = store.delivery.bind(store);
    const deliverySpy = vi.spyOn(store, 'delivery').mockImplementation((id) => {
      if (id === d1.id) throw new Error('sqlite busy');
      return origDelivery(id);
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const subject = engine(transport);
      const tick = subject.tick();
      // Let d1 reject while learnEndpoints() is still awaiting transport.servers().
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(serversEntered).toBe(true);
      releaseServers();
      await expect(tick).rejects.toThrow('sqlite busy');
      expect(unhandled).toEqual([]);
      expect(origDelivery(d2.id)?.status).toBe('done');
      expect(origDelivery(d3.id)?.status).toBe('running');
      expect(transport.turns.some(({ handle }) => handle === 'reviewer')).toBe(true);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      deliverySpy.mockRestore();
    }
  });

  it('waits for in-flight polls to finish before rethrowing when startable throws', async () => {
    const transport = new FakeTransport(() => ({ say: 'Ok.', actions: [] }));
    const [, dev, tester] = store.members(team.id);
    const { id: taskId } = store.createTask(team.id, 'Status', 40);
    const d1 = store.addDelivery({ teamId: team.id, taskId, memberId: dev.id, purpose: 'chat', event: 'Hi' });
    const d2 = store.addDelivery({ teamId: team.id, taskId, memberId: tester.id, purpose: 'chat', event: 'Hi' });
    transport.sessions.set('s1', { cwd: dev.cwd, serverId: dev.serverId, handle: dev.handle, busy: false, items: [
      { id: 'u1', kind: 'user', text: deliveryTag(d1.id) },
      { id: 'a1', kind: 'assistant', text: '```gate-team\n{"say":"ok","actions":[]}\n```' },
    ] });
    transport.sessions.set('s2', { cwd: tester.cwd, serverId: tester.serverId, handle: tester.handle, busy: false, items: [
      { id: 'u2', kind: 'user', text: deliveryTag(d2.id) },
      { id: 'a2', kind: 'assistant', text: '```gate-team\n{"say":"ok","actions":[]}\n```' },
    ] });
    store.updateDelivery(d1.id, { status: 'running', serverId: dev.serverId, sessionId: 's1' });
    store.updateDelivery(d2.id, { status: 'running', serverId: tester.serverId, sessionId: 's2' });

    let releaseRead!: () => void;
    const readHeld = new Promise<void>((resolve) => { releaseRead = resolve; });
    const origRead = transport.read.bind(transport);
    transport.read = async (serverId, sessionId) => {
      if (sessionId === 's1') await readHeld;
      return origRead(serverId, sessionId);
    };
    const origDelivery = store.delivery.bind(store);
    const deliverySpy = vi.spyOn(store, 'delivery').mockImplementation((id) => {
      if (id === d2.id) throw new Error('poll db error');
      return origDelivery(id);
    });
    const origDeliveries = store.deliveries.bind(store);
    const deliveriesSpy = vi.spyOn(store, 'deliveries').mockImplementation((...statuses) => {
      if (statuses.length === 1 && statuses[0] === 'queued') throw new Error('startable db error');
      return origDeliveries(...statuses);
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const subject = engine(transport);
      let settled = false;
      const tick = subject.tick().finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 20));
      // tick() must still wait for d1's poll to finish instead of rejecting early.
      expect(settled).toBe(false);
      releaseRead();
      await expect(tick).rejects.toThrow(/poll db error|startable db error/);
      expect(unhandled).toEqual([]);
      expect(origDelivery(d1.id)?.status).toBe('done');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      deliverySpy.mockRestore();
      deliveriesSpy.mockRestore();
    }
  });

  it('delivers images to mentioned members, joining members, and final check without resending to the same session', async () => {
    const transport = new FakeTransport((turn) => {
      if (isReport(turn)) return { say: 'Done.', actions: [{ type: 'report', text: 'Shipped.' }] };
      if (isAccept(turn)) return { say: 'Matches screenshot.', actions: [{ type: 'approve', evidence: ['checked UI'] }] };
      if (turn.prompt.includes('Arrange any requested work')) return { actions: [{ type: 'finish' }] };
      if (turn.handle === 'lead') return plan({ key: 'ui', to: 'dev', title: 'Fix layout', reviewer: 'reviewer' });
      if (turn.handle === 'dev') return { say: 'Fixed.', actions: [{ type: 'done', summary: 'Fixed', evidence: ['ok'] }] };
      return { say: 'Looks good.', actions: [{ type: 'approve', evidence: ['ok'] }] };
    });
    const subject = engine(transport);
    const img1 = png('layout');
    const { message, taskId } = subject.say(team, 'Fix this button overlap', { images: decoded(img1) });
    expect(message.payload.images).toHaveLength(1);
    expect(message.payload.images![0]).toEqual({ id: expect.any(String), type: 'image/png' });
    await settle(subject);

    const byHandle = (h: string) => transport.turns.filter((t) => t.handle === h);
    expect(byHandle('lead')[0].images).toEqual([img1]);
    expect(byHandle('lead')[0].prompt).toContain(`user message #${message.id} ("Fix this button overlap")`);
    expect(byHandle('dev')[0].images).toEqual([img1]);
    expect(byHandle('reviewer')[0].images).toEqual([img1]);
    expect(byHandle('tester')[0].images).toEqual([img1]);
    // Lead's report turn stays in the same session and does not resend the already-seen image.
    expect(byHandle('lead')[1].images).toBeUndefined();

    // Multi-mention (@dev @reviewer): every addressed member receives the new image.
    const [, dev, reviewer] = store.members(team.id);
    const img2 = jpeg('closeup');
    subject.say(team, 'Check this detail', { taskId, memberIds: [dev.id, reviewer.id], images: decoded(img2) });
    await settle(subject);
    expect(byHandle('dev').at(-1)?.images).toEqual([img2]);
    expect(byHandle('reviewer').at(-1)?.images).toEqual([img2]);
  });

  it('allows resending images after renewing a session or re-introducing after 20 turns', async () => {
    const transport = new FakeTransport(() => ({ say: 'Noted.', actions: [] }));
    const subject = engine(transport);
    const [, dev] = store.members(team.id);
    const img = png('spec');
    const { taskId } = subject.say(team, 'Look at this spec', { memberIds: [dev.id], images: decoded(img) });
    await settle(subject);
    expect(transport.turns[0].images).toEqual([img]);

    // Same session follow-up does not resend the earlier image.
    subject.say(team, 'Any update?', { taskId, memberIds: [dev.id] });
    await settle(subject);
    expect(transport.turns[1].images).toBeUndefined();

    // Renewing the member's session resets told state so the task's image is sent again.
    subject.renew(dev.id);
    subject.say(team, 'Fresh eyes?', { taskId, memberIds: [dev.id] });
    await settle(subject);
    expect(transport.turns[2].images).toEqual([img]);

    // After 20 turns (re-introduction), the task image can be sent again.
    const current = store.session(dev.id)!;
    store.saveSession(dev.id, { ...current, told: { ...current.told, turns: 20 } });
    subject.say(team, 'Long session check', { taskId, memberIds: [dev.id] });
    await settle(subject);
    expect(transport.turns[3].images).toEqual([img]);
  });

  it('prioritizes current message images, caps at 4 images and 10 MB total, and reports omissions with message attribution', async () => {
    const transport = new FakeTransport(() => ({ say: 'Got it.', actions: [] }));
    const subject = engine(transport);
    const [lead, dev] = store.members(team.id);

    // Three earlier images in message 1, then two images in message 2 -> total 5 images for @dev joining the task.
    const m1Imgs = [png('m1-1'), png('m1-2'), png('m1-3')];
    const m2Imgs = [png('m2-1'), png('m2-2')];
    const { message: m1, taskId } = subject.say(team, 'First batch', { memberIds: [lead.id], images: decoded(...m1Imgs) });
    await settle(subject);
    const { message: m2 } = subject.say(team, 'Second batch', { taskId, memberIds: [dev.id], images: decoded(...m2Imgs) });
    await settle(subject);

    const devTurn = transport.turns.find((t) => t.handle === 'dev')!;
    // Current message (m2) keeps both images; newest earlier message (m1) contributes 2 of 3; 1 omitted.
    expect(devTurn.images).toHaveLength(4);
    expect(devTurn.images).toEqual([m1Imgs[0], m1Imgs[1], m2Imgs[0], m2Imgs[1]]);
    expect(devTurn.prompt).toContain(`user message #${m1.id} ("First batch")`);
    expect(devTurn.prompt).toContain(`user message #${m2.id} ("Second batch")`);
    expect(devTurn.prompt).toContain('1 image was omitted');

    // Next turn for @dev in the same task automatically backfills the 1 omitted image, then stops resending.
    subject.say(team, 'Continue with the rest', { taskId, memberIds: [dev.id] });
    await settle(subject);
    const backfillTurn = transport.turns.filter((t) => t.handle === 'dev')[1];
    expect(backfillTurn.images).toEqual([m1Imgs[2]]);
    expect(backfillTurn.prompt).toContain(`user message #${m1.id} ("First batch")`);
    expect(backfillTurn.prompt).not.toContain('omitted');

    subject.say(team, 'Any more images?', { taskId, memberIds: [dev.id] });
    await settle(subject);
    expect(transport.turns.filter((t) => t.handle === 'dev')[2].images).toBeUndefined();

    // Byte-size cap (10 MB total): three 4 MB images -> only 2 fit (8 MB <= 10 MB), prioritizing current message.
    const big = (ch: string) => {
      const body = Buffer.alloc(4 * 1024 * 1024, ch);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(body, 0);
      return `data:image/png;base64,${body.toString('base64')}`;
    };
    const big1 = big('1'), big2 = big('2'), big3 = big('3');
    const [, , reviewer] = store.members(team.id);
    const { taskId: t2 } = subject.say(team, 'Old big', { memberIds: [lead.id], images: decoded(big1, big2) });
    await settle(subject);
    subject.say(team, 'New big', { taskId: t2, memberIds: [reviewer.id], images: decoded(big3) });
    await settle(subject);
    const revTurn = transport.turns.find((t) => t.handle === 'reviewer')!;
    expect(revTurn.images).toEqual([big1, big3]);
    expect(revTurn.prompt).toContain('1 image was omitted');
  });

  it('delivers unseen task images even after the member handled a newer message in another task', async () => {
    const transport = new FakeTransport((turn) => ({
      say: 'Noted.',
      actions: turn.handle === 'lead' ? [{ type: 'finish' }] : [],
    }));
    const subject = engine(transport);
    const [lead, dev] = store.members(team.id);

    // Member @dev participates in Task B and Task A first.
    const { taskId: taskB } = subject.say(team, 'Task B start', { memberIds: [dev.id] });
    await settle(subject);
    const { taskId: taskA } = subject.say(team, 'Task A start', { memberIds: [dev.id] });
    await settle(subject);

    // User sends a design screenshot to @lead in Task B.
    const design = png('design-b');
    const { message: designMsg } = subject.say(team, 'Design spec for B', { taskId: taskB, memberIds: [lead.id], images: decoded(design) });
    await settle(subject);

    // @dev answers a newer turn in Task A, advancing told.message past designMsg.id.
    subject.say(team, 'Quick question in A', { taskId: taskA, memberIds: [dev.id] });
    await settle(subject);
    expect(store.session(dev.id)!.told.message!).toBeGreaterThanOrEqual(designMsg.id);

    // Later in Task B, @dev is asked to build from the design spec and MUST receive the unseen image.
    subject.say(team, 'Build according to the design spec', { taskId: taskB, memberIds: [dev.id] });
    await settle(subject);
    const devB = transport.turns.filter((t) => t.handle === 'dev').at(-1)!;
    expect(devB.images).toEqual([design]);
    expect(devB.prompt).toContain(`user message #${designMsg.id} ("Design spec for B")`);
  });

  it('preserves images across failed sends + Try again, restart recovery, question answers, and merge_into', async () => {
    let answerStep = false;
    const transport = new FakeTransport((turn) => {
      if (turn.prompt.includes('This is a new request') && turn.prompt.includes('merge_into')) {
        return { say: 'Belongs to #1.', actions: [{ type: 'merge_into', task: 1 }] };
      }
      if (turn.handle === 'lead' && !answerStep) {
        answerStep = true;
        return { say: 'Need a screenshot.', actions: [{ type: 'ask_user', text: 'Share the error screen' }] };
      }
      return { say: 'Handled.', actions: turn.handle === 'lead' ? [{ type: 'finish' }] : [] };
    });
    const subject = engine(transport);
    const img1 = png('initial');

    // 1. Failed send must NOT mark images as seen; "Try again" sends the image cleanly.
    transport.failStart = 'transient disconnect';
    const { taskId } = subject.say(team, 'Start with image', { images: decoded(img1) });
    await subject.tick();
    const stuckQuestion = store.openMessages(taskId, 'question')[0];
    expect(stuckQuestion).toBeTruthy();
    expect(store.session(store.members(team.id)[0].id)?.told.images ?? []).toEqual([]);

    transport.failStart = '';
    subject.answer(stuckQuestion.id, 'Try again');
    await settle(subject);
    expect(transport.turns[0].images).toEqual([img1]);
    expect(store.session(store.members(team.id)[0].id)?.told.images).toHaveLength(1);

    // 2. Answering ask_user with an image-only reply delivers the answer image and settles payload.answer to "".
    const askQuestion = store.openMessages(taskId, 'question')[0];
    expect(askQuestion).toBeTruthy();
    const answerImg = png('error-screen');
    subject.answer(askQuestion.id, '', decoded(answerImg));
    await settle(subject);
    expect(store.message(askQuestion.id)?.payload.answer).toBe('');
    expect(transport.turns.at(-1)?.images).toEqual([answerImg]);
    expect(transport.turns.at(-1)?.prompt).toContain('(attached 1 image)');
    expect(transport.turns.at(-1)?.prompt).toContain('image-only');

    // 2b. Replying directly in the group with only an image settles an open lead question with payload.answer === "".
    const leadQuestion = store.addMessage({ teamId: team.id, taskId, from: store.members(team.id)[0].id, kind: 'question', text: 'Send another shot', payload: { open: true } });
    const groupImg = png('group-answer');
    subject.say(team, '', { taskId, images: decoded(groupImg) });
    await settle(subject);
    expect(store.message(leadQuestion.id)?.payload.open).toBe(false);
    expect(store.message(leadQuestion.id)?.payload.answer).toBe('');
    expect(transport.turns.at(-1)?.prompt).toContain('(attached 1 image)');
    expect(transport.turns.at(-1)?.images).toEqual([groupImg]);

    // 3. merge_into moves an image-only follow-up message into task #1 so other members see it.
    const mergedImg = png('followup');
    const { taskId: tempTaskId } = subject.say(team, '', { images: decoded(mergedImg) });
    expect(store.task(tempTaskId)?.title).toBe('1 image');
    await settle(subject);
    expect(store.task(tempTaskId)?.phase).toBe('cancelled');
    // Lead already received mergedImg on the merge_into turn; no duplicate on the merged task turn.
    expect(transport.turns.at(-2)?.images).toEqual([mergedImg]);
    expect(transport.turns.at(-1)?.images).toBeUndefined();

    // 4. Restart recovery: create a fresh TeamEngine on the same DB with a queued delivery for @dev.
    const [, dev] = store.members(team.id);
    subject.say(team, 'Check all task images', { taskId, memberIds: [dev.id] });
    const restarted = engine(transport);
    await settle(restarted);
    const devTurn = transport.turns.find((t) => t.handle === 'dev')!;
    expect(devTurn.images).toEqual([img1, answerImg, groupImg, mergedImg]);
  });

  it('sends text-only, remembers noted images per session, and posts one group notice when a tool does not support images', async () => {
    const transport = new FakeTransport(() => ({ say: 'I can help with the text.', actions: [] }));
    transport.list = [
      server('claude', 'claude', { supportsImages: true }),
      server('codex', 'codex', { supportsImages: false }),
    ];
    const subject = engine(transport);
    const [, , reviewer] = store.members(team.id);
    const img1 = png('ui-1'), img2 = png('ui-2');

    const { message: m1, taskId } = subject.say(team, 'Review this mockup', { memberIds: [reviewer.id], images: decoded(img1) });
    await settle(subject);
    expect(transport.turns[0].images).toBeUndefined();
    expect(transport.turns[0].prompt).toContain('cannot view images');
    expect(transport.turns[0].prompt).toContain(`user message #${m1.id}`);
    expect(store.taskMessages(taskId).filter(({ kind, text }) => kind === 'system' && text.includes('cannot view images'))).toHaveLength(1);
    expect(store.session(reviewer.id)?.told.images ?? []).toEqual([]);
    expect(store.session(reviewer.id)?.told.notedImages).toEqual([m1.payload.images![0].id]);

    // Follow-up without new images does NOT repeat the unviewable-image note or the group notice.
    subject.say(team, 'Follow-up text only', { taskId, memberIds: [reviewer.id] });
    await settle(subject);
    expect(transport.turns[1].images).toBeUndefined();
    expect(transport.turns[1].prompt).not.toContain('cannot view images');
    expect(store.taskMessages(taskId).filter(({ kind, text }) => kind === 'system' && text.includes('cannot view images'))).toHaveLength(1);

    // New image in a later message notes ONLY the new image and does NOT spam another group notice.
    const { message: m2 } = subject.say(team, 'Second mockup', { taskId, memberIds: [reviewer.id], images: decoded(img2) });
    await settle(subject);
    expect(transport.turns[2].images).toBeUndefined();
    expect(transport.turns[2].prompt).toContain('cannot view images');
    expect(transport.turns[2].prompt).toContain(`user message #${m2.id}`);
    expect(transport.turns[2].prompt).not.toContain(`user message #${m1.id}`);
    expect(store.taskMessages(taskId).filter(({ kind, text }) => kind === 'system' && text.includes('cannot view images'))).toHaveLength(1);

    // Renewing the session clears notedImages so the fresh session is reminded again.
    subject.renew(reviewer.id);
    subject.say(team, 'Fresh session check', { taskId, memberIds: [reviewer.id] });
    await settle(subject);
    expect(transport.turns[3].prompt).toContain('cannot view images');
    expect(transport.turns[3].prompt).toContain(`user message #${m1.id}`);
    expect(transport.turns[3].prompt).toContain(`user message #${m2.id}`);
  });

  it('respects existing session supportsImages: false from transport.read() without retrying', async () => {
    const transport = new FakeTransport(() => ({ say: 'Working.', actions: [] }));
    const subject = engine(transport);
    const [, dev] = store.members(team.id);
    const { taskId } = subject.say(team, 'Hello', { memberIds: [dev.id] });
    await settle(subject);
    // Simulate an existing session whose tool reports capabilities.images === false.
    transport.sessions.get(store.session(dev.id)!.sessionId)!.supportsImages = false;
    subject.say(team, 'See screenshot', { taskId, memberIds: [dev.id], images: decoded(png('shot')) });
    await settle(subject);
    expect(transport.turns.at(-1)?.images).toBeUndefined();
    expect(transport.turns.at(-1)?.prompt).toContain('cannot view images');
    expect(store.taskMessages(taskId).filter(({ kind, text }) => kind === 'system' && text.includes('cannot view images'))).toHaveLength(1);
  });

  it('prioritizes messages while a superseded check awaits confirmation and then a user decision', async () => {
    const [lead, dev, reviewer, tester] = store.members(team.id);
    const transport = new FakeTransport(turn => {
      if (isAccept(turn)) return { actions: [{ type: 'approve', evidence: ['Fresh check'] }] };
      if (isReport(turn)) return report;
      if (turn.handle === 'lead' || turn.handle === 'tester') return { say: 'Still investigating.' };
      return undefined;
    });
    const subject = engine(transport);
    const { id: taskId } = store.createTask(team.id, 'Check the changes', 40);
    store.updateTask(taskId, { phase: 'working' });
    const built = store.addItem(taskId, { key: 'a', title: 'Build', detail: '', assigneeId: dev.id, after: [], review: true, files: true });
    store.updateItem(built.id, { status: 'done' });
    const check = store.addDelivery({ teamId: team.id, taskId, memberId: tester.id, purpose: 'accept', event: 'Old check' });
    store.updateDelivery(check.id, { status: 'sending', superseded: true });
    // Run unrelated work alongside the pending send.
    const other = store.createTask(team.id, 'Other work', 40);
    for (const member of [dev, reviewer]) {
      const item = store.addItem(other.id, { key: member.handle, title: 'Work', detail: '', assigneeId: member.id, after: [], review: false, files: false });
      store.addDelivery({ teamId: team.id, taskId: other.id, itemId: item.id, memberId: member.id, purpose: 'work', event: 'Work' });
    }
    await subject.tick();
    expect(store.deliveries('sending', 'running')).toHaveLength(3);
    subject.say(team, 'Why the delay?', { taskId });
    subject.say(team, 'Any news?', { taskId, memberIds: [tester.id] });
    expect(subject.activity(team.id).find(d => d.memberId === tester.id && d.state === 'queued')?.note)
      .toBe('is finishing #1 and will read your message next');
    await subject.tick();
    expect(store.deliveries('running')).toContainEqual(expect.objectContaining({ memberId: lead.id, priority: 1 }));
    expect(store.deliveries('queued')).toMatchObject([{ memberId: tester.id, purpose: 'chat', priority: 1 }]);

    const restarted = engine(transport);
    const [question] = store.openQuestions(team.id);
    expect(question.payload).toMatchObject({ deliveryId: check.id, checkOutcome: 'uncertain' });
    await restarted.tick();
    await restarted.tick();
    expect(transport.turns.filter(t => t.handle === 'tester')).toMatchObject([{ prompt: expect.stringContaining('Any news?') }]);
    expect(store.openQuestions(team.id)).toEqual([question]);
    expect(store.task(taskId)?.phase).toBe('working');
    expect(transport.turns.some(isAccept)).toBe(false);

    restarted.answer(question.id, 'Try again');
    expect(store.deliveries('recheck')).toMatchObject([{ id: check.id, superseded: true, priority: 0 }]);
    restarted.say(team, 'Before the fresh check', { taskId, memberIds: [tester.id] });
    const resumed = engine(transport);
    await resumed.tick();
    expect(transport.turns.at(-1)?.prompt).toContain('Before the fresh check');
    expect(transport.turns.some(isAccept)).toBe(false);
    for (let i = 0; i < 10 && store.task(taskId)?.phase !== 'done'; i++) await resumed.tick();
    expect(store.delivery(check.id)?.status).toBe('dropped');
    expect(transport.turns.filter(isAccept)).toHaveLength(1);
    expect(store.task(taskId)?.phase).toBe('done');
    expect(store.taskMessages(taskId).at(-1)?.payload.evidence).toEqual(['Fresh check']);
  });

  it('starts seven independent workers together and still answers lead and chat messages', async () => {
    const workers = Array.from({ length: 7 }, (_, i) => store.addMember(team.id, {
      handle: `worker${i}`, role: 'developer', duty: 'Build', serverId: 'codex', cwd: `/work${i}`,
    }));
    const chatMember = store.addMember(team.id, { handle: 'helper', role: 'developer', duty: 'Help', serverId: 'codex', cwd: '/repo5' });
    const transport = new FakeTransport(() => undefined);
    const subject = engine(transport);
    const workTask = store.createTask(team.id, 'Parallel work', 40);
    for (const member of workers) {
      const key = member.handle;
      const item = store.addItem(workTask.id, { key, title: key, detail: '', assigneeId: member.id, after: [], review: false, files: false });
      store.addDelivery({ teamId: team.id, taskId: workTask.id, itemId: item.id, memberId: member.id, purpose: 'work', event: `Run ${key}` });
    }
    await subject.tick();
    expect(store.deliveries('running').map(d => d.memberId).sort()).toEqual(workers.map(m => m.id).sort());

    subject.say(team, 'Quick question for lead');
    subject.say(team, 'Quick question for helper', { memberIds: [chatMember.id] });
    await subject.tick();
    expect(transport.turns.map(({ handle }) => handle)).toContain('lead');
    expect(transport.turns.map(({ handle }) => handle)).toContain('helper');
    expect(store.deliveries('running')).toHaveLength(workers.length + 2);
  });

  it('prioritizes user messages and answers ahead of automatic turns for the same member, preserves FIFO among user turns, and keeps order across restart', async () => {
    const order: string[] = [];
    let holdFirst = true;
    const transport = new FakeTransport((turn) => {
      order.push(turn.prompt);
      if (holdFirst) { holdFirst = false; return undefined; }
      return { say: 'Replied.', actions: [{ type: 'finish' }] };
    });
    const subject = engine(transport);
    const [lead] = store.members(team.id);
    const { taskId: t1 } = subject.say(team, 'First task');
    await subject.tick();
    expect(store.deliveries('running')).toHaveLength(1);

    // Queue an automatic lead turn, then two user messages, a user answer, and another automatic lead turn.
    store.addDelivery({ teamId: team.id, taskId: t1, memberId: lead.id, purpose: 'lead', event: 'AUTO_ONE' });
    subject.say(team, 'USER_ONE');
    subject.say(team, 'USER_TWO');
    const qMsg = store.addMessage({ teamId: team.id, taskId: t1, from: lead.id, to: 'user', kind: 'question', text: 'Pick color?', payload: { open: true } });
    subject.answer(qMsg.id, 'USER_ANSWER');
    store.addDelivery({ teamId: team.id, taskId: t1, memberId: lead.id, purpose: 'lead', event: 'AUTO_TWO' });

    // Running turn is never interrupted.
    await subject.tick();
    expect(order).toHaveLength(1);

    // Simulate a server restart: create a brand-new TeamEngine on the same store.
    const restarted = engine(transport);
    const runningSession = [...transport.sessions.values()][0];
    runningSession.busy = false;
    runningSession.items.push({ id: 'a-first', kind: 'assistant', text: '```gate-team\n{"say":"Done 1","actions":[{"type":"finish"}]}\n```' });

    await settle(restarted);
    const afterFirst = order.slice(1).map((prompt) =>
      prompt.includes('AUTO_ONE') ? 'AUTO_ONE'
        : prompt.includes('AUTO_TWO') ? 'AUTO_TWO'
          : prompt.includes('The user answered: USER_ANSWER') ? 'USER_ANSWER'
            : prompt.includes('"""\nUSER_ONE\n"""') ? 'USER_ONE'
              : prompt.includes('"""\nUSER_TWO\n"""') ? 'USER_TWO' : 'OTHER');
    expect(afterFirst).toEqual(['USER_ONE', 'USER_TWO', 'USER_ANSWER', 'AUTO_ONE', 'AUTO_TWO']);
  });

  it('reports immediate activity notes for waiting user messages without flashing when idle', async () => {
    const transport = new FakeTransport(() => undefined);
    const subject = engine(transport);
    const [lead, dev] = store.members(team.id);

    // Idle member: no queued note flashes before tick starts the turn.
    const { taskId: t1 } = subject.say(team, 'Work on #1');
    expect(subject.activity(team.id)).toEqual([expect.objectContaining({ memberId: lead.id, taskId: t1, state: 'queued', note: undefined })]);
    await subject.tick();
    expect(subject.activity(team.id)[0]).toMatchObject({ memberId: lead.id, state: 'running' });

    // Busy lead: user messages immediately show finishing #1 and queue position before the next tick.
    const { taskId: t2 } = subject.say(team, 'Second question');
    const { taskId: t3 } = subject.say(team, 'Third question');
    const { taskId: t4 } = subject.say(team, 'Fourth question');
    const queued = subject.activity(team.id).filter(({ state }) => state === 'queued');
    expect(queued.find(({ taskId }) => taskId === t2)?.note).toBe('is finishing #1 and will read your message next');
    expect(queued.find(({ taskId }) => taskId === t3)?.note).toBe('is finishing #1 (1 message ahead)');
    expect(queued.find(({ taskId }) => taskId === t4)?.note).toBe('is finishing #1 (2 messages ahead)');

    // Paused member and paused team immediately show paused notes.
    store.updateMember(dev.id, { paused: true });
    const { taskId: tPaused } = subject.say(team, 'Ping paused dev', { memberIds: [dev.id] });
    expect(subject.activity(team.id).find(({ taskId }) => taskId === tPaused)?.note).toBe('is paused and will read your message once resumed');
    store.updateTeam(team.id, { paused: true });
    expect(subject.activity(team.id).find(({ taskId }) => taskId === tPaused)?.note).toBe('is waiting because the team is paused');
    store.updateTeam(team.id, { paused: false });
    store.updateMember(dev.id, { paused: false });

    // Offline server: shows offline note with machine name.
    const devServer = transport.list.find(({ id }) => id === dev.serverId)!;
    devServer.state = 'error';
    await subject.tick();
    expect(subject.activity(team.id).find(({ taskId }) => taskId === tPaused)?.note).toMatch(/offline.*Linux/i);

    // Session busy with the user: shows waiting for session to become idle.
    devServer.state = 'connected';
    store.saveSession(dev.id, { serverId: dev.serverId, cwd: dev.cwd, sessionId: 'user-busy', told: {} });
    transport.sessions.set('user-busy', { cwd: dev.cwd, serverId: dev.serverId, handle: dev.handle, busy: true, items: [] });
    await subject.tick();
    expect(subject.activity(team.id).find(({ taskId }) => taskId === tPaused)?.note).toBe('is waiting for its session to become idle');
  });

  it('keeps user messages in order during the default 3-second retry window after a busy session', async () => {
    const started: string[] = [];
    const transport = new FakeTransport((turn) => {
      started.push(turn.prompt);
      return undefined; // hold each turn until manually completed
    });
    const [lead] = store.members(team.id);
    store.saveSession(lead.id, { serverId: lead.serverId, cwd: lead.cwd, sessionId: 'lead-s', told: {} });
    const session = { cwd: lead.cwd, serverId: lead.serverId, handle: lead.handle, busy: true, items: [] as { id: string; kind: 'user' | 'assistant' | 'tool' | 'notice'; text: string }[] };
    transport.sessions.set('lead-s', session);

    // Use the default 3-second pollInterval (not 0) to reproduce the retry backoff window.
    const subject = new TeamEngine(store, transport, () => {}, { settleTime: 0 });
    const now = vi.spyOn(Date, 'now');
    const t0 = 1_700_000_000_000;
    try {
      now.mockReturnValue(t0);
      const { taskId: tA } = subject.say(team, 'MSG_A');
      await subject.tick(t0);
      expect(started).toEqual([]);
      expect(subject.activity(team.id).find(({ taskId }) => taskId === tA)?.note).toBe('is waiting for its session to become idle');

      // Session becomes idle within the 3-second backoff window, and user sends B.
      session.busy = false;
      now.mockReturnValue(t0 + 1_000);
      const { taskId: tB } = subject.say(team, 'MSG_B');
      await subject.tick(t0 + 1_000);
      // B must NOT jump ahead of A during A's backoff window.
      expect(started).toEqual([]);
      expect(subject.activity(team.id).find(({ taskId }) => taskId === tA)?.note).toBe('is waiting for its session to become idle');
      expect(subject.activity(team.id).find(({ taskId }) => taskId === tB)?.note).toBe('is waiting for its session to become idle (1 message ahead)');

      // Once A's 3-second backoff expires, A starts first and B waits behind A.
      now.mockReturnValue(t0 + 3_000);
      await subject.tick(t0 + 3_000);
      expect(started).toHaveLength(1);
      expect(started[0]).toContain('MSG_A');
      expect(subject.activity(team.id).find(({ taskId }) => taskId === tA)?.state).toBe('running');
      expect(subject.activity(team.id).find(({ taskId }) => taskId === tB)?.note).toBe('is finishing #1 and will read your message next');

      // Finish A, then B runs second.
      session.busy = false;
      session.items.push({ id: 'a-done', kind: 'assistant', text: '```gate-team\n{"say":"Done A","actions":[{"type":"finish"}]}\n```' });
      now.mockReturnValue(t0 + 6_000);
      await subject.tick(t0 + 6_000);
      now.mockReturnValue(t0 + 9_000);
      await subject.tick(t0 + 9_000);
      expect(started).toHaveLength(2);
      expect(started[1]).toContain('MSG_B');
    } finally {
      now.mockRestore();
    }
  });

  it('starts a user answer while others work and keeps automatic work for that member queued until it finishes', async () => {
    const dev2 = store.addMember(team.id, { handle: 'dev2', role: 'developer', duty: 'Build 2', serverId: 'codex', cwd: '/repo2' });
    const dev3 = store.addMember(team.id, { handle: 'dev3', role: 'developer', duty: 'Build 3', serverId: 'codex', cwd: '/repo3' });
    const dev4 = store.addMember(team.id, { handle: 'dev4', role: 'developer', duty: 'Build 4', serverId: 'codex', cwd: '/repo4' });
    const [, dev] = store.members(team.id);
    const dev4Turns: string[] = [];
    const transport = new FakeTransport((turn) => {
      if (turn.handle === 'dev4') dev4Turns.push(turn.prompt);
      return undefined;
    });
    const subject = engine(transport);

    const workTask = store.createTask(team.id, 'Independent work', 40);
    for (const [key, member] of [['w1', dev], ['w2', dev2], ['w3', dev3]] as const) {
      const item = store.addItem(workTask.id, { key, title: key, detail: '', assigneeId: member.id, after: [], review: false, files: false });
      store.addDelivery({ teamId: team.id, taskId: workTask.id, itemId: item.id, memberId: member.id, purpose: 'work', event: `Run ${key}` });
    }
    const dev4Item = store.addItem(workTask.id, { key: 'w4', title: 'w4', detail: '', assigneeId: dev4.id, after: [], review: false, files: false });
    store.updateItem(dev4Item.id, { status: 'working' });
    await subject.tick();
    expect(transport.turns.map(({ handle }) => handle).sort()).toEqual(['dev', 'dev2', 'dev3']);

    // The answer takes priority over previously queued automatic work for dev4.
    const next = store.addItem(workTask.id, { key: 'next', title: 'Next', detail: '', assigneeId: dev4.id, after: [], review: false, files: false });
    store.addDelivery({ teamId: team.id, taskId: workTask.id, itemId: next.id, memberId: dev4.id, purpose: 'work', event: 'AUTO_B' });
    const q = store.addMessage({ teamId: team.id, taskId: workTask.id, itemId: dev4Item.id, from: dev4.id, to: 'user',
      kind: 'question', text: 'Use option X?', payload: { open: true } });
    subject.answer(q.id, 'ANSWER_WORK_A');
    expect(subject.activity(team.id).find(a => a.itemId === dev4Item.id)).toMatchObject({ state: 'queued', note: undefined });
    await subject.tick();
    expect(store.deliveries('running')).toHaveLength(4);
    await subject.tick();
    expect(store.deliveries('queued')).toMatchObject([{ itemId: next.id }]);
    expect(dev4Turns).toHaveLength(1);
    expect(dev4Turns[0]).toContain('ANSWER_WORK_A');

    const dev4Session = [...transport.sessions.values()].find(({ handle }) => handle === 'dev4')!;
    dev4Session.busy = false;
    dev4Session.items.push({ id: 'w4-done', kind: 'assistant', text: '```gate-team\n{"say":"Done w4","actions":[{"type":"done","evidence":["ok"]}]}\n```' });
    await subject.tick();
    await subject.tick();
    expect(dev4Turns).toHaveLength(2);
    expect(dev4Turns[1]).toContain('AUTO_B');
  });

  it('restores priority and waiting notes for queued user-triggered deliveries when upgrading a legacy database', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'gate-legacy-prio-'));
    const path = join(scratch, 'gate.db');
    let legacy = openSqlite(path);
    try {
      legacy.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL, handbook TEXT NOT NULL DEFAULT '',
          paused INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL);
        CREATE TABLE team_members (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          handle TEXT NOT NULL, role TEXT NOT NULL, duty TEXT NOT NULL, serverId TEXT NOT NULL, cwd TEXT NOT NULL,
          model TEXT, effort TEXT, paused INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0, taskId TEXT);
        CREATE TABLE team_tasks (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          number INTEGER NOT NULL, title TEXT NOT NULL, request TEXT NOT NULL, understanding TEXT NOT NULL DEFAULT '',
          phase TEXT NOT NULL DEFAULT 'planning', turns INTEGER NOT NULL DEFAULT 0, turnLimit INTEGER NOT NULL,
          acceptRounds INTEGER NOT NULL DEFAULT 0, workspaces TEXT NOT NULL DEFAULT '[]', createdAt INTEGER NOT NULL, finishedAt INTEGER);
        CREATE TABLE team_items (id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES team_tasks(id) ON DELETE CASCADE,
          key TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, assigneeId TEXT NOT NULL,
          dependsOn TEXT NOT NULL DEFAULT '[]', review INTEGER NOT NULL DEFAULT 1, files INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'waiting', rounds INTEGER NOT NULL DEFAULT 0, reviewerId TEXT, summary TEXT, base TEXT, "commit" TEXT,
          evidence TEXT NOT NULL DEFAULT '[]', unverified TEXT NOT NULL DEFAULT '[]');
        CREATE TABLE team_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          taskId TEXT, itemId TEXT, sender TEXT NOT NULL, recipient TEXT, kind TEXT NOT NULL, text TEXT NOT NULL,
          payload TEXT NOT NULL DEFAULT '{}', serverId TEXT, sessionId TEXT, createdAt INTEGER NOT NULL);
        CREATE TABLE team_deliveries (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          taskId TEXT NOT NULL, itemId TEXT, memberId TEXT NOT NULL, purpose TEXT NOT NULL, event TEXT NOT NULL, replyTo INTEGER,
          nudged INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'queued', serverId TEXT, sessionId TEXT, startedAt INTEGER);
        CREATE TABLE team_sessions (memberId TEXT PRIMARY KEY REFERENCES team_members(id) ON DELETE CASCADE,
          serverId TEXT NOT NULL, cwd TEXT NOT NULL, sessionId TEXT NOT NULL, told TEXT NOT NULL DEFAULT '{}');
      `);
      // Legacy DB: lead is paused with an automatic turn, a user message A, and a Try again work retry queued.
      legacy.exec(`
        INSERT INTO teams (id, name, goal, createdAt) VALUES ('t1', 'Gate', 'Goal', 1);
        INSERT INTO team_members (id, teamId, handle, role, duty, serverId, cwd, paused)
          VALUES ('m-lead', 't1', 'lead', 'lead', 'Lead', 'claude', '/repo', 1);
        INSERT INTO team_members (id, teamId, handle, role, duty, serverId, cwd, paused)
          VALUES ('m-dev', 't1', 'dev', 'developer', 'Dev', 'codex', '/repo', 1);
        INSERT INTO team_tasks (id, teamId, number, title, request, turnLimit, createdAt)
          VALUES ('taskA', 't1', 1, 'LEGACY_A', 'LEGACY_A', 40, 2);
        INSERT INTO team_items (id, taskId, key, title, detail, assigneeId, files, review, status)
          VALUES ('item1', 'taskA', 'a', 'Work', '', 'm-dev', 0, 0, 'working');
        INSERT INTO team_messages (id, teamId, taskId, sender, recipient, kind, text, createdAt)
          VALUES (1, 't1', 'taskA', 'user', 'm-lead', 'message', 'LEGACY_A', 3);
        INSERT INTO team_deliveries (id, teamId, taskId, memberId, purpose, event, status)
          VALUES ('d-auto', 't1', 'taskA', 'm-lead', 'lead', 'AUTO_LEGACY', 'queued');
        INSERT INTO team_deliveries (id, teamId, taskId, memberId, purpose, event, replyTo, status)
          VALUES ('d-user-a', 't1', 'taskA', 'm-lead', 'lead', 'This is a new request. State your understanding and start.', 1, 'queued');
        INSERT INTO team_deliveries (id, teamId, taskId, itemId, memberId, purpose, event, status)
          VALUES ('d-fail', 't1', 'taskA', 'item1', 'm-dev', 'work', 'Work on a', 'failed');
        INSERT INTO team_messages (id, teamId, taskId, itemId, sender, recipient, kind, text, payload, createdAt)
          VALUES (2, 't1', 'taskA', 'item1', 'gate', 'user', 'question', 'Retry?', '{"open":false,"answer":"Try again","deliveryId":"d-fail"}', 4);
        INSERT INTO team_deliveries (id, teamId, taskId, itemId, memberId, purpose, event, status)
          VALUES ('d-retry', 't1', 'taskA', 'item1', 'm-dev', 'work', 'Work on a', 'queued');
      `);
      legacy.close();
      legacy = openSqlite(path);

      const upgraded = createTeamStore(legacy);
      expect(upgraded.delivery('d-user-a')?.priority).toBe(1);
      expect(upgraded.delivery('d-auto')?.priority).toBe(0);
      expect(upgraded.delivery('d-retry')?.priority).toBe(1);

      const order: string[] = [];
      const transport = new FakeTransport((turn) => {
        if (turn.handle === 'lead') order.push(turn.prompt);
        return { say: 'Ok.', actions: [{ type: 'finish' }] };
      });
      const subject = new TeamEngine(upgraded, transport, () => {}, { pollInterval: 0, settleTime: 0 });
      const upgradedTeam = upgraded.team('t1')!;

      // Before sending B, upgraded A already shows the paused waiting note.
      expect(subject.activity('t1').find(({ memberId, taskId }) => memberId === 'm-lead' && taskId === 'taskA')?.note)
        .toBe('is paused and will read your message once resumed');

      // Send B after upgrade: A stays ahead of B, and B shows 1 message ahead.
      const { taskId: taskB } = subject.say(upgradedTeam, 'NEW_B');
      const leadQueued = subject.activity('t1').filter(({ memberId, state }) => memberId === 'm-lead' && state === 'queued');
      expect(leadQueued.find(({ taskId }) => taskId === 'taskA')?.note).toBe('is paused and will read your message once resumed');
      expect(leadQueued.find(({ taskId }) => taskId === taskB)?.note).toBe('is paused (1 message ahead)');

      // Unpause lead and let turns finish: LEGACY_A -> NEW_B -> AUTO_LEGACY.
      upgraded.updateMember('m-lead', { paused: false });
      for (let i = 0; i < 20; i++) {
        await subject.tick(Date.now() + 60_000 * i);
        if (!upgraded.deliveries('queued', 'sending', 'running').some(({ memberId }) => memberId === 'm-lead')) break;
      }
      const labels = order.map((prompt) =>
        prompt.includes('AUTO_LEGACY') ? 'AUTO_LEGACY'
          : prompt.includes('"""\nNEW_B\n"""') ? 'NEW_B'
            : prompt.includes('"""\nLEGACY_A\n"""') ? 'LEGACY_A' : 'OTHER');
      expect(labels).toEqual(['LEGACY_A', 'NEW_B', 'AUTO_LEGACY']);
    } finally {
      legacy.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('restores priority for dropped review/acceptance Try again retries and keeps legacy direct-start work at priority 0', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'gate-legacy-retries-'));
    const path = join(scratch, 'gate.db');
    let legacy = openSqlite(path);
    try {
      legacy.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL, handbook TEXT NOT NULL DEFAULT '',
          paused INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL);
        CREATE TABLE team_members (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          handle TEXT NOT NULL, role TEXT NOT NULL, duty TEXT NOT NULL, serverId TEXT NOT NULL, cwd TEXT NOT NULL,
          model TEXT, effort TEXT, paused INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0, taskId TEXT);
        CREATE TABLE team_tasks (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          number INTEGER NOT NULL, title TEXT NOT NULL, request TEXT NOT NULL, understanding TEXT NOT NULL DEFAULT '',
          phase TEXT NOT NULL DEFAULT 'planning', turns INTEGER NOT NULL DEFAULT 0, turnLimit INTEGER NOT NULL,
          acceptRounds INTEGER NOT NULL DEFAULT 0, workspaces TEXT NOT NULL DEFAULT '[]', createdAt INTEGER NOT NULL, finishedAt INTEGER);
        CREATE TABLE team_items (id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES team_tasks(id) ON DELETE CASCADE,
          key TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, assigneeId TEXT NOT NULL,
          dependsOn TEXT NOT NULL DEFAULT '[]', review INTEGER NOT NULL DEFAULT 1, files INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'waiting', rounds INTEGER NOT NULL DEFAULT 0, reviewerId TEXT, summary TEXT, base TEXT, "commit" TEXT,
          evidence TEXT NOT NULL DEFAULT '[]', unverified TEXT NOT NULL DEFAULT '[]');
        CREATE TABLE team_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          taskId TEXT, itemId TEXT, sender TEXT NOT NULL, recipient TEXT, kind TEXT NOT NULL, text TEXT NOT NULL,
          payload TEXT NOT NULL DEFAULT '{}', serverId TEXT, sessionId TEXT, createdAt INTEGER NOT NULL);
        CREATE TABLE team_deliveries (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          taskId TEXT NOT NULL, itemId TEXT, memberId TEXT NOT NULL, purpose TEXT NOT NULL, event TEXT NOT NULL, replyTo INTEGER,
          nudged INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'queued', serverId TEXT, sessionId TEXT, startedAt INTEGER);
        CREATE TABLE team_sessions (memberId TEXT PRIMARY KEY REFERENCES team_members(id) ON DELETE CASCADE,
          serverId TEXT NOT NULL, cwd TEXT NOT NULL, sessionId TEXT NOT NULL, told TEXT NOT NULL DEFAULT '{}');
      `);
      // Reproduce exact legacy rows created by 2c10948:
      // 1) 3-round review rejection -> held delivery saved as 'dropped', user answered 'Try again' -> queued retry for dev1.
      // 2) 3-round acceptance failure -> held delivery saved as 'dropped', user answered 'Try again' -> queued retry for lead.
      // 3) Direct-start work -> automatic work delivery with replyTo pointing to user's original message for devDirect.
      legacy.exec(`
        INSERT INTO teams (id, name, goal, createdAt) VALUES ('t1', 'Gate', 'Goal', 1);
        INSERT INTO team_members (id, teamId, handle, role, duty, serverId, cwd, paused) VALUES
          ('m-lead', 't1', 'lead', 'lead', 'Lead', 'claude', '/repo', 1),
          ('m-dev1', 't1', 'dev1', 'developer', 'Dev1', 'codex', '/repo1', 1),
          ('m-direct', 't1', 'direct', 'developer', 'Direct', 'codex', '/repo2', 1),
          ('m-w1', 't1', 'w1', 'developer', 'W1', 'codex', '/repo3', 0),
          ('m-w2', 't1', 'w2', 'developer', 'W2', 'codex', '/repo4', 0),
          ('m-w3', 't1', 'w3', 'developer', 'W3', 'codex', '/repo5', 0);
        INSERT INTO team_tasks (id, teamId, number, title, request, phase, acceptRounds, turnLimit, createdAt) VALUES
          ('task1', 't1', 1, 'Review retry', 'Fix bug', 'working', 0, 40, 2),
          ('task2', 't1', 2, 'Accept retry', 'Ship it', 'working', 3, 40, 3),
          ('task3', 't1', 3, 'Direct start', 'Build direct', 'working', 0, 40, 4);
        INSERT INTO team_items (id, taskId, key, title, detail, assigneeId, files, review, status, rounds) VALUES
          ('item-rev', 'task1', 'fix', 'Fix bug', '', 'm-dev1', 0, 1, 'working', 3),
          ('item-dir', 'task3', 'direct-1', 'Build direct', '', 'm-direct', 0, 0, 'working', 0),
          ('item-w1', 'task3', 'w1', 'W1', '', 'm-w1', 0, 0, 'working', 0),
          ('item-w2', 'task3', 'w2', 'W2', '', 'm-w2', 0, 0, 'working', 0),
          ('item-w3', 'task3', 'w3', 'W3', '', 'm-w3', 0, 0, 'working', 0);

        -- 1) 3-round review rejection held as dropped + Try again retry
        INSERT INTO team_deliveries (id, teamId, taskId, itemId, memberId, purpose, event, status)
          VALUES ('d-rev-held', 't1', 'task1', 'item-rev', 'm-dev1', 'work', '@reviewer returned [fix] Fix bug:\n- fix it', 'dropped');
        INSERT INTO team_messages (id, teamId, taskId, itemId, sender, recipient, kind, text, payload, createdAt)
          VALUES (1, 't1', 'task1', 'item-rev', 'gate', 'user', 'question', '3 rounds disagreed',
            '{"open":false,"answer":"Try again","deliveryId":"d-rev-held"}', 5);
        INSERT INTO team_deliveries (id, teamId, taskId, itemId, memberId, purpose, event, status)
          VALUES ('d-rev-retry', 't1', 'task1', 'item-rev', 'm-dev1', 'work', '@reviewer returned [fix] Fix bug:\n- fix it', 'queued');

        -- 2) 3-round acceptance failure held as dropped + Try again retry
        INSERT INTO team_deliveries (id, teamId, taskId, memberId, purpose, event, status)
          VALUES ('d-acc-held', 't1', 'task2', 'm-lead', 'lead', 'The acceptance check by @tester failed:\n- broken', 'dropped');
        INSERT INTO team_messages (id, teamId, taskId, sender, recipient, kind, text, payload, createdAt)
          VALUES (2, 't1', 'task2', 'gate', 'user', 'question', 'Failed acceptance 3 times',
            '{"open":false,"answer":"Try again","deliveryId":"d-acc-held"}', 6);
        INSERT INTO team_deliveries (id, teamId, taskId, memberId, purpose, event, status)
          VALUES ('d-acc-retry', 't1', 'task2', 'm-lead', 'lead', 'The acceptance check by @tester failed:\n- broken', 'queued');

        -- 3) Direct-start automatic work carrying replyTo = user message 3
        INSERT INTO team_messages (id, teamId, taskId, sender, recipient, kind, text, createdAt)
          VALUES (3, 't1', 'task3', 'user', 'm-direct', 'message', '@direct build it', 7);
        INSERT INTO team_messages (id, teamId, taskId, itemId, sender, kind, text, payload, createdAt)
          VALUES (4, 't1', 'task3', 'item-dir', 'm-direct', 'plan', 'Build direct', '{"items":["item-dir"],"replyTo":3}', 8);
        INSERT INTO team_deliveries (id, teamId, taskId, itemId, memberId, purpose, event, replyTo, status)
          VALUES ('d-direct-work', 't1', 'task3', 'item-dir', 'm-direct', 'work', 'Your assignment [direct-1] Build direct', 3, 'queued');

        -- Independent work on the same task
        INSERT INTO team_deliveries (id, teamId, taskId, itemId, memberId, purpose, event, status) VALUES
          ('d-w1', 't1', 'task3', 'item-w1', 'm-w1', 'work', 'Run w1', 'queued'),
          ('d-w2', 't1', 'task3', 'item-w2', 'm-w2', 'work', 'Run w2', 'queued'),
          ('d-w3', 't1', 'task3', 'item-w3', 'm-w3', 'work', 'Run w3', 'queued');
      `);
      legacy.close();
      legacy = openSqlite(path);

      const upgraded = createTeamStore(legacy);
      // Both dropped-held Try again retries must have priority 1; direct-start automatic work must stay priority 0.
      expect(upgraded.delivery('d-rev-retry')?.priority).toBe(1);
      expect(upgraded.delivery('d-acc-retry')?.priority).toBe(1);
      expect(upgraded.delivery('d-direct-work')?.priority).toBe(0);

      const leadOrder: string[] = [];
      const dev1Order: string[] = [];
      const directStarted: string[] = [];
      const transport = new FakeTransport((turn) => {
        if (turn.handle === 'lead') { leadOrder.push(turn.prompt); return { say: 'Ok.', actions: [{ type: 'finish' }] }; }
        if (turn.handle === 'dev1') { dev1Order.push(turn.prompt); return { say: 'Ok.', actions: [{ type: 'done', evidence: ['ok'] }] }; }
        if (turn.handle === 'direct') { directStarted.push(turn.prompt); return undefined; }
        return undefined;
      });
      const subject = new TeamEngine(upgraded, transport, () => {}, { pollInterval: 0, settleTime: 0 });
      const upgradedTeam = upgraded.team('t1')!;

      await subject.tick();
      expect(transport.turns.map(({ handle }) => handle).sort()).toEqual(['w1', 'w2', 'w3']);

      // The chat starts as soon as devDirect resumes.
      const { taskId: chatTask } = subject.say(upgradedTeam, 'DIRECT_CHAT_B', { memberIds: ['m-direct'] });
      expect(subject.activity('t1').find(({ memberId, taskId }) => memberId === 'm-direct' && taskId === chatTask)?.note)
        .toBe('is paused and will read your message once resumed');
      upgraded.updateMember('m-direct', { paused: false });
      await subject.tick();
      expect(directStarted).toHaveLength(1);
      expect(directStarted[0]).toContain('DIRECT_CHAT_B');

      // Send message B to paused lead: upgraded acceptance retry stays ahead of B with paused note, then runs before B!
      expect(subject.activity('t1').find(({ memberId, taskId }) => memberId === 'm-lead' && taskId === 'task2')?.note)
        .toBe('is paused and will read your message once resumed');
      const { taskId: leadB } = subject.say(upgradedTeam, 'LEAD_MSG_B');
      expect(subject.activity('t1').find(({ memberId, taskId }) => memberId === 'm-lead' && taskId === leadB)?.note)
        .toBe('is paused (1 message ahead)');
      upgraded.updateMember('m-lead', { paused: false });
      for (let i = 0; i < 10; i++) {
        await subject.tick(Date.now() + 60_000 * i);
        if (!upgraded.deliveries('queued', 'sending', 'running').some(({ memberId }) => memberId === 'm-lead')) break;
      }
      expect(leadOrder.map((p) => p.includes('The acceptance check by @tester failed') ? 'ACC_RETRY' : 'LEAD_B'))
        .toEqual(['ACC_RETRY', 'LEAD_B']);

      // The review retry stays ahead of chat B when dev1 resumes.
      expect(subject.activity('t1').find(({ memberId, taskId }) => memberId === 'm-dev1' && taskId === 'task1')?.note)
        .toBe('is paused and will read your message once resumed');
      const { taskId: dev1B } = subject.say(upgradedTeam, 'DEV1_MSG_B', { memberIds: ['m-dev1'] });
      expect(subject.activity('t1').find(({ memberId, taskId }) => memberId === 'm-dev1' && taskId === dev1B)?.note)
        .toBe('is paused (1 message ahead)');
      upgraded.updateMember('m-dev1', { paused: false });
      for (let i = 0; i < 10; i++) {
        await subject.tick(Date.now() + 60_000 * i);
        if (dev1Order.length >= 2) break;
      }
      expect(dev1Order.map((p) => p.includes('@reviewer returned [fix]') ? 'REV_RETRY' : 'DEV1_B'))
        .toEqual(['REV_RETRY', 'DEV1_B']);
    } finally {
      legacy.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('team images routes, storage, and DB upgrade', () => {
  let db: GateSqlite, store: TeamStore, teamA: Team, teamB: Team;
  let http: HttpServer, origin: string;
  let transport: FakeTransport, eng: TeamEngine;
  const changed = vi.fn();

  beforeEach(async () => {
    db = openSqlite(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    store = createTeamStore(db);
    teamA = store.createTeam('Alpha', 'Goal A', members);
    teamB = store.createTeam('Beta', 'Goal B', members);
    transport = new FakeTransport(() => ({ say: 'Ok.', actions: [] }));
    eng = new TeamEngine(store, transport, () => {}, { pollInterval: 0, settleTime: 0 });
    const app = express();
    app.use(express.json({ limit: INPUT_BODY_LIMIT }));
    app.use(teamRoutes({ teams: store, recentDirectories: () => [] } as unknown as Database, eng, transport, changed.mockClear()));
    app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(error instanceof HttpError ? error.status : 400).json({ error: error.message });
    });
    http = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => http.once('listening', resolve));
    const address = http.address();
    origin = `http://127.0.0.1:${typeof address === 'object' && address?.port}`;
  });
  afterEach(async () => {
    await new Promise<void>((resolve) => http.close(() => resolve()));
    db.close();
  });

  const postJson = (path: string, body: object) => fetch(origin + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  const readTeam = (version: string, team = teamA, base = origin) =>
    fetch(`${base}/teams/${team.id}`, { headers: { 'X-Gate-Team-Version': version, 'Accept-Encoding': 'gzip' } });

  const putTeam = (body: object, url = origin + '/teams/' + teamA.id) => fetch(url, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  it('rejects the entire settings update when the lead changed the handbook, even just whitespace', async () => {
    const handbook = '- Keep this line.\r\n  需要确认。\n';
    store.updateTeam(teamA.id, { handbook: handbook.trim(), paused: true });
    // Commit a lead edit just before the save transaction starts. A comparison
    // made outside that transaction would already have accepted the stale text.
    const transaction = store.transaction;
    vi.spyOn(store, 'transaction').mockImplementationOnce(work => {
      store.updateTeam(teamA.id, { handbook });
      return transaction(work);
    });
    const before = store.members(teamA.id, true);
    const tick = vi.spyOn(eng, 'tick');
    const response = await putTeam({
      handbookBefore: handbook.trim(), handbook: '', name: 'New', goal: 'New goal', paused: false,
      members: members.slice(0, 2),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: expect.any(String), handbook });
    expect(store.team(teamA.id)).toEqual({ ...teamA, handbook, paused: true });
    expect(store.members(teamA.id, true)).toEqual(before);
    expect(store.messages(teamA.id, 10)).toEqual([]);
    expect(changed).not.toHaveBeenCalled();
    expect(tick).not.toHaveBeenCalled();

    expect((await putTeam({ handbookBefore: handbook, handbook: '', name: 'New' })).status).toBe(200);
    expect(store.team(teamA.id)).toMatchObject({ handbook: '', name: 'New' });
    expect(changed).toHaveBeenCalledExactlyOnceWith(teamA.id);
    const stale = await putTeam({ handbookBefore: handbook, name: 'Stale' });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ handbook: '' });
    expect(store.team(teamA.id)?.name).toBe('New');
  });

  it('allows just one of two editors saving the same empty handbook', async () => {
    const responses = await Promise.all(['First', 'Second'].map(name => putTeam({ name, handbookBefore: '', handbook: name })));
    expect(responses.map(response => response.status).sort()).toEqual([200, 409]);
    const saved = await responses.find(response => response.ok)!.json();
    expect(await responses.find(response => response.status === 409)!.json()).toMatchObject({ handbook: saved.handbook });
    expect(store.team(teamA.id)).toMatchObject({ name: saved.handbook, handbook: saved.handbook });
    expect(store.messages(teamA.id, 10)).toHaveLength(1);
    expect(changed).toHaveBeenCalledTimes(1);
    expect((await putTeam({ handbookBefore: null, handbook: 'Invalid' })).status).toBe(400);
    expect((await putTeam({ handbook: 'Unchecked' }, origin + '/teams/' + teamA.id + '/checked')).status).toBe(400);
    expect(store.team(teamA.id)?.handbook).toBe(saved.handbook);
  });

  it.each([false, true])('relays the handbook check and conflict without falling back to an unchecked write (legacy peer: %s)', async legacy => {
    const local = createDb(':memory:');
    const peer = express().use(express.json());
    if (legacy) {
      peer.put('/api/teams/:id', (req, res) => {
        store.updateTeam(req.params.id, { handbook: req.body.handbook });
        res.json(store.team(req.params.id));
      });
      peer.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));
    } else {
      peer.use('/api', teamRoutes({ teams: store } as Database, eng, transport, changed));
      peer.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
        res.status(error.status ?? 400).json({ error: error.message });
      });
    }
    const owner = peer.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => owner.once('listening', resolve));
    const url = 'http://127.0.0.1:' + (owner.address() as { port: number }).port;
    local.saveGateway({ id: 'peer', name: 'Peer', url, token: 'test', instanceId: 'p' });
    const gateways = new Gateways(local, () => {});
    const front = express().use(express.json()).use('/api', gateways.router()).listen(0, '127.0.0.1');
    try {
      await new Promise<void>(resolve => front.once('listening', resolve));
      const base = 'http://127.0.0.1:' + (front.address() as { port: number }).port + '/api/teams/peer~';
      const path = base + teamA.id;
      const handbook = '- 保留原文\n';
      const save = await putTeam({ handbookBefore: '', handbook }, path);
      if (legacy) {
        expect(save.status).toBe(404);
        expect(await save.json()).toEqual({ error: expect.stringMatching(/older Gate.*Upgrade Peer/i) });
        expect(store.team(teamA.id)).toEqual(teamA);
        return;
      }
      const missing = await putTeam({ handbookBefore: '', handbook }, base + 'missing-team');
      expect(missing.status).toBe(404);
      expect(await missing.json()).toEqual({ error: 'Team not found.' });
      expect(save.status).toBe(200);
      const stale = await putTeam({ handbookBefore: '', handbook: 'Overwrite', name: 'Stale' }, path);
      expect(stale.status).toBe(409);
      expect(await stale.json()).toEqual({ error: expect.any(String), handbook });
      expect(store.team(teamA.id)).toEqual({ ...teamA, handbook });
      expect(changed).toHaveBeenCalledExactlyOnceWith(teamA.id);
    } finally {
      gateways.close();
      front.close();
      owner.close();
      local.close();
    }
  });

  it('keeps the settings text intact above the lead limit and records manual changes quietly', async () => {
    const edit = (handbook: string) => putTeam({ handbook });
    const text = 'x'.repeat(4800);
    const before = '- Authorized only for testing\n- ' + text;
    expect((await edit(before)).status).toBe(200);
    expect(store.team(teamA.id)?.handbook).toBe(before);
    const after = '- Require permission\n- ' + text;
    expect((await edit(after)).status).toBe(200);
    expect((await edit('x'.repeat(20_001))).status).toBe(400);
    expect(store.team(teamA.id)?.handbook).toBe(after);
    const notes = store.messages(teamA.id, 10);
    expect(notes).toHaveLength(3);
    expect(notes.every(m => m.kind === 'system' && m.payload.routine)).toBe(true);
    expect(notes.at(-1)?.text).toContain('Before: Authorized only for testing\nAfter: Require permission');
    expect(store.deliveries('queued')).toHaveLength(0);
  });

  it('compresses the unchanged legacy format and sends independent deltas to two team readers', async () => {
    const teamId = teamA.id;
    const { id: taskId } = store.createTask(teamId, 'Check', 40);
    const [, dev] = store.members(teamId);
    const item = store.addItem(taskId, { assigneeId: dev.id, key: 'a', title: 'A', after: [], detail: '', files: false, review: false });
    const question = store.addMessage({ teamId, taskId, from: 'gate', to: 'user', kind: 'question', text: 'Go?', payload: { open: true } });
    const add = (text: string) => store.addMessage({ teamId, taskId, from: 'user', kind: 'message', text });
    for (let i = 0; i < 205; i++) add('x'.repeat(1400));
    const legacy = await fetch(`${origin}/teams/${teamId}`, { headers: { 'Accept-Encoding': 'gzip' } });
    expect(legacy.headers.get('content-encoding')).toBe('gzip');
    const initial = await readTeam('0');
    expect(initial.headers.get('content-encoding')).toBe('gzip');
    const { version, ...body } = await initial.json();
    expect(body).toEqual(await legacy.json());
    expect(body.messages).toHaveLength(200);
    expect(body.questions).toEqual([question]);
    const page = await fetch(`${origin}/teams/${teamId}?before=${body.messages[0].id}`, { headers: { 'X-Gate-Team-Version': version } });
    expect((await page.json()).messages[0]).toEqual(question);

    expect(() => store.transaction(() => { add('rolled back'); throw new Error('Abort'); })).toThrow('Abort');
    const idle = await (await readTeam(version)).text();
    expect(Buffer.byteLength(idle)).toBeLessThan(1024);
    expect(JSON.parse(idle)).toEqual({ delta: true, messages: [], version });
    const added = add('Small follow-up');
    const update = await (await readTeam(version)).text();
    expect(Buffer.byteLength(update)).toBeLessThan(5 * 1024);
    const first = JSON.parse(update);
    expect(first).toEqual({ delta: true, version: expect.any(String), messages: [added] });

    store.updateMessage(question.id, { payload: { open: false, answer: 'Yes' } });
    store.updateItem(item.id, { status: 'working' });
    store.updateItem(item.id, { status: 'done' });
    store.updateTask(taskId, { phase: 'reporting' });
    store.updateMember(dev.id, { removed: true });
    store.updateTeam(teamId, { name: 'Updated' });
    store.addMessage({ teamId: teamB.id, from: 'user', kind: 'message', text: 'Private to B' });
    const a = await (await readTeam(first.version)).json();
    const b = await (await readTeam(version)).json();
    expect(a).toMatchObject({ delta: true, messages: [store.message(question.id)], members: [{ id: dev.id, removed: true }],
      tasks: [{ id: taskId, phase: 'reporting' }], items: [{ id: item.id, status: 'done' }], team: { name: 'Updated' } });
    expect(b).toEqual({ ...a, messages: [...a.messages, added] });
    const activity = [{ memberId: dev.id, serverId: dev.serverId, state: 'running' as const, note: 'Checking' }];
    vi.spyOn(eng, 'activity').mockReturnValueOnce(activity);
    const progress = await (await readTeam(a.version)).json();
    expect(progress).toEqual({ delta: true, version: expect.any(String), messages: [], activity });
    expect((await (await readTeam(progress.version)).json()).activity).toEqual([]);
  });

  const listTeams = async () => (await (await fetch(`${origin}/teams`)).json()).teams as TeamSummary[];

  it('scopes GET /teams members and running counts to each team', async () => {
    const teamId = teamA.id;
    const { id: taskId } = store.createTask(teamId, 'Check counts', 40);
    const roster = store.members(teamId);
    for (const [index, status] of (['queued', 'sending', 'running', 'recheck'] as const).entries()) {
      const job = store.addDelivery({ teamId, taskId, memberId: roster[index].id, purpose: 'accept', event: 'Check' });
      store.updateDelivery(job.id, { status });
    }
    const teams = await listTeams();
    expect(teams.find(t => t.id === teamId)).toMatchObject({ activeTasks: 1, running: 2 });
    const other = teams.find(t => t.id === teamB.id)!;
    expect(other).toMatchObject({ activeTasks: 0, running: 0 });
    expect(other.members?.map(m => m.id)).toEqual(store.members(teamB.id).map(m => m.id));
  });

  it('keeps GET /teams avatar positions and the last speaker across membership changes', async () => {
    const teamId = teamA.id;
    const summary = async () => (await listTeams()).find(entry => entry.id === teamId)!;
    const save = async (list: TeamMemberInput[]) => {
      const result = await fetch(`${origin}/teams/${teamId}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ members: list }),
      });
      expect(result.status).toBe(200);
      expect(changed).toHaveBeenLastCalledWith(teamId);
    };
    const permanent = store.members(teamId);
    const [lead, dev, reviewer, tester] = permanent;
    const task = store.createTask(teamId, 'Help', 40);
    const helper = store.addMember(teamId, { ...members[2], handle: 'helper' }, task.id);
    store.addMessage({ teamId, taskId: task.id, from: helper.id, kind: 'message', text: 'Ready' });
    expect((await summary()).last?.handle).toBe('helper');
    await save([...permanent, { ...members[1], handle: 'extra' }]);
    const extra = store.members(teamId).at(-1)!;
    expect((await summary()).members?.map(m => m.order)).toEqual([0, 1, 2, 3, 5]);

    store.addMessage({ teamId, from: dev.id, kind: 'message', text: 'Update' });
    await save([lead, { ...dev, handle: 'renamed' }, reviewer, tester, extra]);
    expect((await summary()).members?.[1]?.handle).toBe('renamed');
    expect((await summary()).last?.handle).toBe('renamed');
    await save([lead, reviewer, tester, extra]);
    expect(changed).toHaveBeenCalledTimes(3);
    const result = await summary();
    expect(result.members).toEqual([
      { id: lead.id, handle: 'lead', role: 'lead', duty: 'Lead', order: 0 },
      { id: reviewer.id, handle: 'reviewer', role: 'reviewer', duty: 'Review', order: 2 },
      { id: tester.id, handle: 'tester', role: 'tester', duty: 'Test', order: 3 },
      { id: extra.id, handle: 'extra', role: 'developer', duty: 'Build', order: 5 },
    ]);
    expect(result.last).toMatchObject({ from: dev.id, handle: 'renamed' });
    for (const from of ['user', 'gate']) {
      store.addMessage({ teamId, from, kind: 'message', text: 'Reply' });
      const { last } = await summary();
      expect(last?.from).toBe(from);
      expect(last).not.toHaveProperty('handle');
    }
  });

  it('returns GET /teams last from the shared direct-visibility rules and streams blocked open changes in deltas', async () => {
    const teamId = teamA.id;
    const [lead, dev] = store.members(teamId);
    const { id: taskId } = store.createTask(teamId, 'Check last', 40);
    const item = store.addItem(taskId, { assigneeId: dev.id, key: 'api', title: 'API', after: [], detail: '', files: false, review: false });

    // Empty team omits both latest and last.
    expect((await listTeams()).find(({ id }) => id === teamId)?.last).toBeUndefined();

    const longText = 'A'.repeat(260);
    const userMsg = store.addMessage({ teamId, taskId, from: 'user', kind: 'message', text: longText });
    // Folded and routine messages after userMsg must be skipped for `last`.
    store.addMessage({ teamId, taskId, from: 'gate', kind: 'system', text: 'Created branch team/1 in /r', payload: { routine: true } });
    store.addMessage({ teamId, taskId, itemId: item.id, from: dev.id, to: lead.id, kind: 'notify', text: 'Heads up' });
    store.addMessage({ teamId, taskId, itemId: item.id, from: dev.id, to: lead.id, kind: 'message', text: 'Private chat' });
    store.addMessage({ teamId, taskId, itemId: item.id, from: dev.id, to: lead.id, kind: 'done', text: 'Done' });

    let summary = (await listTeams()).find(({ id }) => id === teamId)!;
    expect(summary.latest).toBeUndefined();
    expect(summary.last).toEqual({
      id: userMsg.id,
      from: 'user',
      kind: 'message',
      text: 'A'.repeat(200),
      createdAt: userMsg.createdAt,
    });

    // Open doubt is directly visible; resolving it folds it and reveals the previous direct message again.
    const doubt = store.addMessage({ teamId, taskId, from: dev.id, kind: 'doubt', text: 'Unclear spec', payload: { open: true } });
    expect((await listTeams()).find(({ id }) => id === teamId)?.last).toMatchObject({ id: doubt.id, from: dev.id, kind: 'doubt', text: 'Unclear spec' });
    store.updateMessage(doubt.id, { payload: { open: false, answer: 'Clarified' } });
    expect((await listTeams()).find(({ id }) => id === teamId)?.last?.id).toBe(userMsg.id);

    // Blocked notify appears in `last` and updating open -> false flows through X-Gate-Team-Version delta.
    const initial = await (await readTeam('0')).json();
    const blocked = store.addMessage({
      teamId, taskId, itemId: item.id, from: dev.id, to: lead.id, kind: 'notify', text: 'Blocked on token',
      payload: { blocked: true, open: true },
    });
    const afterBlock = await (await readTeam(initial.version)).json();
    expect(afterBlock).toMatchObject({ delta: true, messages: [{ id: blocked.id, itemId: item.id, payload: { blocked: true, open: true } }] });
    expect((await listTeams()).find(({ id }) => id === teamId)?.last).toMatchObject({ id: blocked.id, from: dev.id, kind: 'notify', text: 'Blocked on token' });

    // Report updates both `latest` (unchanged behavior) and `last`.
    const report = store.addMessage({ teamId, taskId, from: lead.id, to: 'user', kind: 'report', text: 'R'.repeat(250) });
    summary = (await listTeams()).find(({ id }) => id === teamId)!;
    expect(summary.latest).toEqual({ id: report.id, kind: 'report', text: 'R'.repeat(250) });
    expect(summary.last).toEqual({ id: report.id, from: lead.id, handle: lead.handle, kind: 'report', text: 'R'.repeat(200), createdAt: report.createdAt });

    // Flipping blocked open -> false pushes the updated message via delta.
    store.updateMessage(blocked.id, { payload: { blocked: true, open: false } });
    const afterResolve = await (await readTeam(afterBlock.version)).json();
    expect(afterResolve.delta).toBe(true);
    expect(afterResolve.messages.find((m: { id: number }) => m.id === blocked.id)?.payload).toEqual({ blocked: true, open: false });

    // Many folded messages at the tail still resolve `last` across batches cleanly.
    for (let i = 0; i < 80; i++) {
      store.addMessage({ teamId, taskId, from: 'gate', kind: 'handoff', to: dev.id, text: `Handoff ${i}` });
    }
    expect((await listTeams()).find(({ id }) => id === teamId)?.last?.id).toBe(report.id);

    // Truncating at 200 characters must keep surrogate pairs intact (never emit lone surrogates).
    const emojiBoundary = `${'文'.repeat(199)}🙂后续文字`;
    const emojiMsg = store.addMessage({ teamId, taskId, from: 'user', kind: 'message', text: emojiBoundary });
    const emojiLast = (await listTeams()).find(({ id }) => id === teamId)?.last;
    expect(emojiLast).toEqual({
      id: emojiMsg.id,
      from: 'user',
      kind: 'message',
      text: `${'文'.repeat(199)}🙂`,
      createdAt: emojiMsg.createdAt,
    });
    expect(Array.from(emojiLast!.text)).toHaveLength(200);
    expect(emojiLast!.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it('offers a compact plan and loads full assignments only within their team', async () => {
    const path = origin + '/teams/' + teamA.id;
    const plan = async (version: string) => (await fetch(path, {
      headers: { 'X-Gate-Team-Version': version, 'X-Gate-Team-View': 'plan' },
    })).json();
    const task = store.createTask(teamA.id, 'Plan', 40);
    const assigneeId = store.members(teamA.id)[1].id;
    const item = store.addItem(task.id, { assigneeId, key: 'a', title: 'A', after: [], detail: 'a'.repeat(12000), files: false, review: false });
    const initial = await plan('0');
    expect(initial.items[0].title).toBe('A');
    expect(initial.items[0]).not.toHaveProperty('detail');
    store.updateItem(item.id, { status: 'done', summary: 'Long summary', unverified: ['Not checked'], evidence: ['Checked'] });
    const patch = await plan(initial.version);
    expect(patch.delta).toBe(true);
    expect(patch.items[0].status).toBe('done');
    for (const key of ['summary', 'detail', 'evidence', 'unverified']) expect(patch.items[0]).not.toHaveProperty(key);
    const full = store.item(item.id);
    expect(await (await fetch(path + '/items/' + item.id)).json()).toEqual(full);
    expect((await fetch(origin + '/teams/' + teamB.id + '/items/' + item.id)).status).toBe(404);
    expect((await (await readTeam(patch.version)).json()).items).toEqual([full]);
    expect((await (await fetch(path, { headers: { 'X-Gate-Team-View': 'plan' } })).json()).items).toEqual([full]);
  });

  it('returns a complete team for invalid, foreign, expired and pre-restart versions', async () => {
    const { version } = await (await readTeam('0')).json();
    expect((await (await readTeam('bad')).json()).team).toEqual(teamA);
    expect((await (await readTeam(version, teamB)).json()).team).toEqual(teamB);
    const other = express().use(teamRoutes({ teams: store } as Database, eng, transport, () => {})).listen(0, '127.0.0.1');
    try {
      await new Promise<void>(resolve => other.once('listening', resolve));
      const addr = other.address();
      const restarted = await (await readTeam(version, teamA, `http://127.0.0.1:${typeof addr === 'object' && addr?.port}`)).json();
      expect(restarted.team).toEqual(teamA);
      expect(restarted.version).not.toBe(version);
    } finally { other.close(); }
    for (let i = 0; i < 1025; i++) store.addMessage({ teamId: teamA.id, from: 'user', kind: 'message', text: String(i) });
    const expired = await (await readTeam(version)).json();
    expect(expired.team).toEqual(teamA);
    expect(expired.messages).toHaveLength(200);
    expect(expired.messages.at(-1).text).toBe('1024');
  });

  it('advertises images: true, validates uploads, serves team-scoped images, omits bytes from detail, and cascades delete', async () => {
    const list = await (await fetch(`${origin}/teams`)).json();
    expect(list.images).toBe(true);

    // Rejects empty text without images and invalid image payloads.
    expect((await postJson(`/teams/${teamA.id}/messages`, { text: '   ' })).status).toBe(400);
    expect((await postJson(`/teams/${teamA.id}/messages`, { text: 'x', images: ['data:text/plain;base64,aGk='] })).status).toBe(400);
    expect((await postJson(`/teams/${teamA.id}/messages`, { text: 'x', images: [png('1'), png('2'), png('3'), png('4'), png('5')] })).status).toBe(400);

    // Accepts image-only message and stores metadata only in payload.
    const raw = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('raw-png-bytes')]);
    const dataUrl = `data:image/png;base64,${raw.toString('base64')}`;
    const created = await postJson(`/teams/${teamA.id}/messages`, { text: '', images: [dataUrl] });
    expect(created.status).toBe(201);
    const { message } = await created.json();
    expect(message.payload.images).toEqual([{ id: expect.any(String), type: 'image/png' }]);
    const imageId = message.payload.images[0].id as string;

    // Team detail / polling never carries image bytes.
    const detailText = await (await fetch(`${origin}/teams/${teamA.id}`)).text();
    expect(detailText).toContain(imageId);
    expect(detailText).not.toContain(raw.toString('base64'));
    expect(detailText).not.toContain('data:image/');

    // Image endpoint serves raw bytes with safe headers and rejects wrong team.
    const imgRes = await fetch(`${origin}/teams/${teamA.id}/images/${imageId}`);
    expect(imgRes.status).toBe(200);
    expect(imgRes.headers.get('content-type')).toBe('image/png');
    expect(imgRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(imgRes.headers.get('cache-control')).toContain('private');
    expect(Buffer.from(await imgRes.arrayBuffer())).toEqual(raw);

    expect((await fetch(`${origin}/teams/${teamB.id}/images/${imageId}`)).status).toBe(404);
    expect((await fetch(`${origin}/teams/${teamA.id}/images/missing`)).status).toBe(404);

    // Answer endpoint accepts image-only answer and rejects both empty.
    const task = store.tasks(teamA.id)[0];
    const question = store.addMessage({ teamId: teamA.id, taskId: task.id, from: store.members(teamA.id)[0].id, kind: 'question', text: 'Send proof', payload: { open: true } });
    expect((await postJson(`/teams/${teamA.id}/messages/${question.id}/answer`, { text: '' })).status).toBe(400);
    const answered = await postJson(`/teams/${teamA.id}/messages/${question.id}/answer`, { text: '', images: [jpeg('proof')] });
    expect(answered.status).toBe(204);
    const detailAfter = await (await fetch(`${origin}/teams/${teamA.id}`)).json();
    const settledQuestion = detailAfter.messages.find((m: { id: number }) => m.id === question.id);
    expect(settledQuestion.payload).toMatchObject({ open: false, answer: '' });
    const answerMsg = store.taskMessages(task.id).find((m) => m.kind === 'answer' && m.from === 'user')!;
    expect(answerMsg.payload.images).toEqual([{ id: expect.any(String), type: 'image/jpeg' }]);

    // Deleting the team cascades and removes team_images rows.
    expect((await fetch(`${origin}/teams/${teamA.id}`, { method: 'DELETE' })).status).toBe(204);
    expect(store.image(teamA.id, imageId)).toBeUndefined();
    expect(db.prepare('SELECT COUNT(*) AS n FROM team_images').get()).toEqual({ n: 0 });
  });

  it('returns all open questions in chronological order on GET /teams/:id regardless of message pagination', async () => {
    const [lead] = store.members(teamA.id);
    const [otherLead] = store.members(teamB.id);
    const task1 = store.createTask(teamA.id, 'First task', 40);
    const task2 = store.createTask(teamA.id, 'Second task', 40);
    const otherTask = store.createTask(teamB.id, 'Other team task', 40);

    const oldOpen = store.addMessage({
      teamId: teamA.id, taskId: task1.id, from: lead.id, to: 'user', kind: 'question',
      text: 'Old buried question?', payload: { open: true, options: ['Yes', 'No'] },
    });
    const settled = store.addMessage({
      teamId: teamA.id, taskId: task1.id, from: lead.id, to: 'user', kind: 'question',
      text: 'Already answered?', payload: { open: false, answer: 'Done' },
    });
    store.addMessage({
      teamId: teamB.id, taskId: otherTask.id, from: otherLead.id, to: 'user', kind: 'question',
      text: 'Other team question?', payload: { open: true },
    });

    // Push oldOpen beyond the 200-message page window.
    for (let i = 0; i < 210; i++) {
      store.addMessage({ teamId: teamA.id, taskId: task2.id, from: lead.id, kind: 'message', text: `Chatter ${i}` });
    }
    const gateOpen = store.addMessage({
      teamId: teamA.id, taskId: task2.id, from: 'gate', to: 'user', kind: 'question',
      text: 'Could not finish this turn.', payload: { open: true, options: ['Try again', 'Skip this step'] },
    });

    const detail = await (await fetch(`${origin}/teams/${teamA.id}`)).json();
    expect(detail.hasMore).toBe(true);
    expect(detail.messages.some((m: { id: number }) => m.id === oldOpen.id)).toBe(false);
    expect(detail.questions.map((q: { id: number }) => q.id)).toEqual([oldOpen.id, gateOpen.id]);
    expect(detail.questions.some((q: { id: number }) => q.id === settled.id)).toBe(false);

    // Paginated requests with ?before= still include the full open questions list.
    const older = await (await fetch(`${origin}/teams/${teamA.id}?before=${detail.messages[0].id}`)).json();
    expect(older.messages.some((m: { id: number }) => m.id === oldOpen.id)).toBe(true);
    expect(older.questions.map((q: { id: number }) => q.id)).toEqual([oldOpen.id, gateOpen.id]);

    // Answering removes it from questions on the next read.
    expect((await postJson(`/teams/${teamA.id}/messages/${oldOpen.id}/answer`, { text: 'Yes' })).status).toBe(204);
    const afterAnswer = await (await fetch(`${origin}/teams/${teamA.id}`)).json();
    expect(afterAnswer.questions.map((q: { id: number }) => q.id)).toEqual([gateOpen.id]);
  });

  it.each([false, true])('upgrades an existing database created before team_images existed (superseded column: %s)', withSuperseded => {
    const scratch = mkdtempSync(join(tmpdir(), 'gate-team-upgrade-'));
    const path = join(scratch, 'legacy.sqlite');
    let legacy = openSqlite(path);
    try {
      legacy.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL, handbook TEXT NOT NULL DEFAULT '',
          paused INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL);
        CREATE TABLE team_members (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          handle TEXT NOT NULL, role TEXT NOT NULL, duty TEXT NOT NULL, serverId TEXT NOT NULL, cwd TEXT NOT NULL,
          model TEXT, effort TEXT, paused INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0, taskId TEXT);
        CREATE TABLE team_tasks (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          number INTEGER NOT NULL, title TEXT NOT NULL, request TEXT NOT NULL, understanding TEXT NOT NULL DEFAULT '',
          phase TEXT NOT NULL DEFAULT 'planning', turns INTEGER NOT NULL DEFAULT 0, turnLimit INTEGER NOT NULL,
          acceptRounds INTEGER NOT NULL DEFAULT 0, workspaces TEXT NOT NULL DEFAULT '[]', createdAt INTEGER NOT NULL, finishedAt INTEGER);
        CREATE TABLE team_items (id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES team_tasks(id) ON DELETE CASCADE,
          key TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, assigneeId TEXT NOT NULL,
          dependsOn TEXT NOT NULL DEFAULT '[]', review INTEGER NOT NULL DEFAULT 1, files INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'waiting', rounds INTEGER NOT NULL DEFAULT 0, reviewerId TEXT, summary TEXT, base TEXT, "commit" TEXT,
          evidence TEXT NOT NULL DEFAULT '[]', unverified TEXT NOT NULL DEFAULT '[]');
        CREATE TABLE team_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          taskId TEXT, itemId TEXT, sender TEXT NOT NULL, recipient TEXT, kind TEXT NOT NULL, text TEXT NOT NULL,
          payload TEXT NOT NULL DEFAULT '{}', serverId TEXT, sessionId TEXT, createdAt INTEGER NOT NULL);
        CREATE TABLE team_deliveries (id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
          taskId TEXT NOT NULL, itemId TEXT, memberId TEXT NOT NULL, purpose TEXT NOT NULL, event TEXT NOT NULL, replyTo INTEGER,
          nudged INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'queued', serverId TEXT, sessionId TEXT, startedAt INTEGER);
        CREATE TABLE team_sessions (memberId TEXT PRIMARY KEY REFERENCES team_members(id) ON DELETE CASCADE,
          serverId TEXT NOT NULL, cwd TEXT NOT NULL, sessionId TEXT NOT NULL, told TEXT NOT NULL DEFAULT '{}');
      `);
      legacy.exec(`
        INSERT INTO teams (id, name, goal, createdAt) VALUES ('t1', 'Legacy', 'Old', 1);
        INSERT INTO team_members (id, teamId, handle, role, duty, serverId, cwd)
          VALUES ('m1', 't1', 'dev', 'developer', 'Build', 'server', '/repo');
        INSERT INTO team_tasks (id, teamId, number, title, request, turnLimit, createdAt)
          VALUES ('task1', 't1', 1, 'Original work', 'Build it', 40, 2);
        INSERT INTO team_items (id, taskId, key, title, detail, assigneeId)
          VALUES ('item1', 'task1', 'a', 'Original work', '', 'm1');
        INSERT INTO team_messages (teamId, taskId, itemId, sender, kind, text, createdAt)
          VALUES ('t1', 'task1', 'item1', 'user', 'message', 'Before upgrade', 3);
        INSERT INTO team_sessions (memberId, serverId, cwd, sessionId, told)
          VALUES ('m1', 'server', '/repo', 's1', '{"turns":1}');
        INSERT INTO team_deliveries (id, teamId, taskId, itemId, memberId, purpose, event)
          VALUES ('d1', 't1', 'task1', 'item1', 'm1', 'work', 'Continue');
      `);
      if (withSuperseded) {
        legacy.exec(`
          ALTER TABLE team_deliveries ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0;
          INSERT INTO team_deliveries (id, teamId, taskId, memberId, purpose, event, status, superseded)
            VALUES ('check', 't1', 'task1', 'm1', 'accept', 'Old check', 'recheck', 1);
        `);
      }
      const readExisting = () => ['teams', 'team_tasks', 'team_messages', 'team_sessions']
        .map((table) => legacy.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
      const before = readExisting();
      const beforeMembers = legacy.prepare('SELECT * FROM team_members ORDER BY rowid').all() as Record<string, unknown>[];
      const beforeItems = legacy.prepare('SELECT * FROM team_items ORDER BY rowid').all() as Record<string, unknown>[];
      const beforeDeliveries = legacy.prepare('SELECT * FROM team_deliveries ORDER BY rowid').all() as Record<string, unknown>[];
      legacy.close();
      legacy = openSqlite(path);
      const upgraded = createTeamStore(legacy);
      expect(readExisting()).toEqual(before);
      expect(legacy.prepare('SELECT * FROM team_members ORDER BY rowid').all()).toEqual(
        beforeMembers.map(row => ({ ...row, title: null })));
      expect(legacy.prepare('SELECT * FROM team_items ORDER BY rowid').all()).toEqual(
        beforeItems.map(row => ({ ...row, autoReview: 0 })));
      expect(legacy.prepare('SELECT * FROM team_deliveries ORDER BY rowid').all()).toEqual(
        beforeDeliveries.map((row) => ({ superseded: 0, ...row, priority: 0, checkMessage: null, checkEndpoint: null })));
      expect(upgraded.delivery('d1')?.superseded).toBe(false);
      if (withSuperseded) expect(upgraded.delivery('check')).toMatchObject({ status: 'recheck', superseded: true, priority: 0 });
      expect(upgraded.cleanupCandidates(Date.now())).toEqual([]);
      upgraded.cleanupComplete('task1', 123);
      const workspace = { serverId: 'server', endpoint: 'local', root: '/repo', directory: '/repo-team-1', branch: 'team/1', base: 'a'.repeat(40) };
      upgraded.addWork({ id: 'w1', taskId: 'task1', itemId: 'item1', memberId: 'm1', workspace, serverId: 'server',
        checkoutRoot: '/repo', directory: '/repo-team-1-m1', branch: 'team-work/1-a', base: workspace.base });
      const msg = upgraded.addMessage({ teamId: 't1', from: 'user', kind: 'message', text: 'After upgrade' }, decoded(png('upgraded')));
      expect(msg.payload.images).toHaveLength(1);
      legacy.close();
      legacy = openSqlite(path);
      const reopened = createTeamStore(legacy);
      expect(legacy.prepare('SELECT finishedAt FROM team_cleanup WHERE taskId = ?').get('task1')).toMatchObject({ finishedAt: 123 });
      expect(reopened.itemWork('item1')).toMatchObject({ workspace, branch: 'team-work/1-a' });
      const stored = reopened.image('t1', msg.payload.images![0].id);
      expect(stored?.type).toBe('image/png');
      expect(stored?.data.subarray(8).toString()).toBe('png-upgraded');
    } finally {
      legacy.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('tracks blocked notifications, acceptance check totals, and routine system flags across the lifecycle', async () => {
    // 1. Blocked notify lifecycle: resume, reassign, drop, cancel; voluntary notify stays unflagged.
    const scenarios = ['resume', 'reassign', 'drop', 'cancel'] as const;
    for (const mode of scenarios) {
      const s = createTeamStore(openSqlite(':memory:'));
      const t = s.createTeam('Gate', 'Ship', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 's1', cwd: '/repo' },
        { handle: 'dev1', role: 'developer', duty: 'Code 1', serverId: 's1', cwd: '/repo' },
        { handle: 'dev2', role: 'developer', duty: 'Code 2', serverId: 's1', cwd: '/repo' },
      ]);
      const [lead, dev1, dev2] = s.members(t.id);
      let leadTurns = 0;
      let dev1Turns = 0;
      const tr = new FakeTransport(({ prompt }) => {
        if (prompt.includes('This is a new request.')) {
          return {
            say: 'Starting.',
            actions: [
              { type: 'remember', text: 'Always test before reporting.' },
              { type: 'assign', key: 'api', title: 'Build API', to: 'dev1', files: false, review: false },
            ],
          };
        }
        if (prompt.includes('Your assignment [api]') && dev1Turns++ === 0) {
          return {
            say: 'Stuck',
            actions: [
              { type: 'notify', to: 'dev2', text: 'Heads up, schema pending' },
              { type: 'blocked', text: 'Missing schema' },
            ],
          };
        }
        if (prompt.includes('is blocked on [api]') && leadTurns++ === 0) {
          if (mode === 'resume') return { say: 'Use v2 schema.', actions: [] };
          if (mode === 'reassign') return { say: 'Moving to dev2.', actions: [{ type: 'assign', key: 'api', title: 'Build API', to: 'dev2', files: false, review: false }] };
          if (mode === 'drop') return { say: 'Dropping api.', actions: [{ type: 'drop', key: 'api' }, { type: 'report', text: 'Dropped.' }] };
          // cancel: ask user without answering dev1 yet so block remains open until cancel()
          return { say: '', actions: [{ type: 'ask_user', text: 'Proceed?', options: ['Yes', 'No'] }] };
        }
        if (prompt.includes('@lead answered: Use v2 schema.')) {
          return { say: 'Fixed', actions: [{ type: 'done', summary: 'Done' }] };
        }
        if (prompt.includes('Your assignment [api]')) {
          return { say: 'Done by dev2', actions: [{ type: 'done', summary: 'Done' }] };
        }
        return { say: 'All done.', actions: [{ type: 'report', text: 'Finished.' }] };
      });
      tr.list = [server('s1', 'claude')];
      const e = new TeamEngine(s, tr, () => {}, { pollInterval: 0, settleTime: 0 });
      const { taskId } = e.say(t, `Test ${mode}`);
      // Run lead plan + dev1 block
      await e.tick();
      await e.tick();
      await e.tick();
      await e.tick();

      const item = s.items(taskId)[0];
      const msgsAfterBlock = s.taskMessages(taskId);
      // Remembered handbook note has routine: true.
      const handbook = msgsAfterBlock.find((m) => m.kind === 'system' && m.text.startsWith('Added to the handbook: '));
      expect(handbook?.payload.routine).toBe(true);
      // Voluntary notify omits blocked/open.
      const voluntary = msgsAfterBlock.find((m) => m.kind === 'notify' && m.to === dev2.id);
      expect(voluntary?.payload.blocked).toBeUndefined();
      expect(voluntary?.payload.open).toBeUndefined();
      // Blocked notify has itemId, blocked: true, open: true.
      const blockedMsg = msgsAfterBlock.find((m) => m.kind === 'notify' && m.to === lead.id);
      expect(blockedMsg?.itemId).toBe(item.id);
      expect(blockedMsg?.payload).toMatchObject({ blocked: true, open: true });

      // Lead processes the block.
      await e.tick();
      await e.tick();
      if (mode === 'cancel') {
        // Still open while waiting on the user.
        expect(s.message(blockedMsg!.id)?.payload).toMatchObject({ blocked: true, open: true });
        await e.cancel(taskId);
        // Stop notice is NOT routine; blocked notify is now closed.
        expect(s.message(blockedMsg!.id)?.payload).toMatchObject({ blocked: true, open: false });
        const stopMsg = s.taskMessages(taskId).find((m) => m.kind === 'system' && m.text.includes('The task was stopped'));
        expect(stopMsg?.payload.routine).toBeUndefined();
      } else {
        expect(s.message(blockedMsg!.id)?.payload).toMatchObject({ blocked: true, open: false });
      }
      expect(dev1.id).toBeTruthy();
    }

    // 2. Multi-machine acceptance checks carry payload.checks = 2 in round 1, and fresh total in round 2 after reject.
    const s2 = createTeamStore(openSqlite(':memory:'));
    const t2 = s2.createTeam('Multi', 'Two machines', [
      { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'linux', cwd: '/srv' },
      { handle: 'web', role: 'developer', duty: 'Web', serverId: 'linux', cwd: '/srv' },
      { handle: 'ios', role: 'developer', duty: 'iOS', serverId: 'mac', cwd: '/mac' },
      { handle: 'qa-linux', role: 'tester', duty: 'QA Linux', serverId: 'linux', cwd: '/srv' },
      { handle: 'qa-mac', role: 'tester', duty: 'QA Mac', serverId: 'mac', cwd: '/mac' },
    ]);
    let linuxAcceptCalls = 0;
    let macAcceptCalls = 0;
    const tr2 = new FakeTransport(({ prompt, handle }) => {
      if (prompt.includes('This is a new request.')) {
        return {
          say: 'Split across both machines.',
          actions: [
            { type: 'assign', key: 'web', title: 'Web change', to: 'web', files: true, review: true },
            { type: 'assign', key: 'ios', title: 'iOS change', to: 'ios', files: true, review: true },
          ],
        };
      }
      if (prompt.includes('Your assignment [web]') || prompt.includes('Your assignment [ios]') || prompt.includes('Your assignment [fix]')) {
        return { say: 'Done.', actions: [{ type: 'done', summary: 'Implemented', evidence: ['ok'] }] };
      }
      if (prompt.includes('Review [')) {
        return { say: 'Looks good.', actions: [{ type: 'approve', evidence: ['reviewed'] }] };
      }
      if (prompt.includes('Check it against the user')) {
        if (handle === 'qa-linux') {
          linuxAcceptCalls++;
          if (linuxAcceptCalls === 1) return { say: 'Found bug on Linux', actions: [{ type: 'reject', reasons: ['Broken on Linux'] }] };
          return { say: 'Linux passes', actions: [{ type: 'approve', evidence: ['linux ok'] }] };
        }
        macAcceptCalls++;
        return { say: 'Mac passes', actions: [{ type: 'approve', evidence: ['mac ok'] }] };
      }
      if (prompt.includes('failed:\n- Broken on Linux')) {
        return { say: 'Fixing on Linux.', actions: [{ type: 'assign', key: 'fix', title: 'Fix Linux', to: 'web', files: true, review: true }] };
      }
      if (prompt.includes('The acceptance check passed.')) {
        return { say: 'Shipped.', actions: [{ type: 'report', text: 'Both machines verified.' }] };
      }
      return { say: 'Ok.', actions: [] };
    });
    tr2.list = [
      server('linux', 'claude', { host: 'linux-host', port: 22, username: 'u' }),
      server('mac', 'claude', { host: 'mac-host', port: 22, username: 'u' }),
    ];
    const e2 = new TeamEngine(s2, tr2, () => {}, { pollInterval: 0, settleTime: 0 });
    const { taskId: task2Id } = e2.say(t2, 'Ship on both');
    for (let i = 0; i < 30 && s2.task(task2Id)?.phase !== 'done'; i++) await e2.tick();
    expect(s2.task(task2Id)?.phase).toBe('done');
    const t2Msgs = s2.taskMessages(task2Id);
    const createdBranches = t2Msgs.filter((m) => m.kind === 'system' && m.text.startsWith('Created branch '));
    expect(createdBranches.length).toBeGreaterThanOrEqual(2);
    expect(createdBranches.every((m) => m.payload.routine === true)).toBe(true);
    const round1Handoffs = t2Msgs.filter((m) => m.kind === 'handoff' && m.payload.acceptance && m.payload.check === 1);
    const round2Handoffs = t2Msgs.filter((m) => m.kind === 'handoff' && m.payload.acceptance && m.payload.check === 2);
    const round2Approvals = t2Msgs.filter((m) => m.kind === 'approve' && m.payload.acceptance && m.payload.check === 2);
    expect(round1Handoffs).toHaveLength(2);
    expect(round1Handoffs.every((m) => m.payload.checks === 2)).toBe(true);
    expect(round2Handoffs).toHaveLength(2);
    expect(round2Handoffs.every((m) => m.payload.checks === 2)).toBe(true);
    expect(round2Approvals).toHaveLength(2);
    expect(round2Approvals.every((m) => m.payload.checks === 2)).toBe(true);
    expect(macAcceptCalls).toBeGreaterThanOrEqual(1);
  });

  it('backfills reliable blocked, checks, and routine metadata on upgrade without altering message text', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'gate-team-backfill-'));
    const path = join(scratch, 'gate.db');
    let legacy = openSqlite(path);
    try {
      // Seed a pre-upgrade schema without team_migrations.
      legacy.exec(`
        CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL, handbook TEXT NOT NULL DEFAULT '',
          paused INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL);
        CREATE TABLE team_members (id TEXT PRIMARY KEY, teamId TEXT NOT NULL, handle TEXT NOT NULL, role TEXT NOT NULL,
          duty TEXT NOT NULL, serverId TEXT NOT NULL, cwd TEXT NOT NULL, model TEXT, effort TEXT,
          paused INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0, taskId TEXT);
        CREATE TABLE team_tasks (id TEXT PRIMARY KEY, teamId TEXT NOT NULL, number INTEGER NOT NULL, title TEXT NOT NULL,
          request TEXT NOT NULL, understanding TEXT NOT NULL DEFAULT '', phase TEXT NOT NULL DEFAULT 'planning',
          turns INTEGER NOT NULL DEFAULT 0, turnLimit INTEGER NOT NULL, acceptRounds INTEGER NOT NULL DEFAULT 0,
          workspaces TEXT NOT NULL DEFAULT '[]', createdAt INTEGER NOT NULL, finishedAt INTEGER);
        CREATE TABLE team_items (id TEXT PRIMARY KEY, taskId TEXT NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL,
          detail TEXT NOT NULL, assigneeId TEXT NOT NULL, dependsOn TEXT NOT NULL DEFAULT '[]', review INTEGER NOT NULL DEFAULT 1,
          files INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'waiting', rounds INTEGER NOT NULL DEFAULT 0,
          reviewerId TEXT, summary TEXT, base TEXT, "commit" TEXT, evidence TEXT NOT NULL DEFAULT '[]', unverified TEXT NOT NULL DEFAULT '[]');
        CREATE TABLE team_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, teamId TEXT NOT NULL, taskId TEXT, itemId TEXT,
          sender TEXT NOT NULL, recipient TEXT, kind TEXT NOT NULL, text TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}',
          serverId TEXT, sessionId TEXT, createdAt INTEGER NOT NULL);
        CREATE TABLE team_deliveries (id TEXT PRIMARY KEY, teamId TEXT NOT NULL, taskId TEXT NOT NULL, itemId TEXT,
          memberId TEXT NOT NULL, purpose TEXT NOT NULL, event TEXT NOT NULL, replyTo INTEGER,
          nudged INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'queued', serverId TEXT, sessionId TEXT,
          startedAt INTEGER, superseded INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE team_sessions (memberId TEXT PRIMARY KEY, serverId TEXT NOT NULL, cwd TEXT NOT NULL,
          sessionId TEXT NOT NULL, told TEXT NOT NULL DEFAULT '{}');
      `);
      legacy.exec(`
        INSERT INTO teams (id, name, goal, createdAt) VALUES ('t1', 'Gate', 'Goal', 1);
        INSERT INTO team_members (id, teamId, handle, role, duty, serverId, cwd) VALUES
          ('lead', 't1', 'lead', 'lead', 'Lead', 's1', '/repo'),
          ('dev', 't1', 'dev', 'developer', 'Dev', 's1', '/repo'),
          ('qa-a', 't1', 'qa-a', 'tester', 'QA A', 's1', '/repo'),
          ('qa-b', 't1', 'qa-b', 'tester', 'QA B', 's2', '/mac');
        INSERT INTO team_tasks (id, teamId, number, title, request, phase, turnLimit, createdAt) VALUES
          ('open-task', 't1', 1, 'Open', 'Open req', 'working', 40, 10),
          ('done-task', 't1', 2, 'Done', 'Done req', 'done', 40, 20),
          ('accept-task', 't1', 3, 'Dual accept', 'Dual req', 'accepting', 40, 30),
          ('recheck-task', 't1', 4, 'Recheck', 'Recheck req', 'accepting', 40, 40);
        INSERT INTO team_items (id, taskId, key, title, detail, assigneeId, status) VALUES
          ('item-blocked', 'open-task', 'a', 'A', '', 'dev', 'working'),
          ('item-resumed', 'open-task', 'b', 'B', '', 'dev', 'working'),
          ('item-done', 'done-task', 'c', 'C', '', 'dev', 'done');

        -- Blocked notifications (1: still open, 2: resumed by later work delivery, 3: task done) + 4: voluntary notify
        INSERT INTO team_messages (id, teamId, taskId, itemId, sender, recipient, kind, text, payload, createdAt) VALUES
          (1, 't1', 'open-task', NULL, 'dev', 'lead', 'notify', 'Still stuck on a', '{}', 100),
          (2, 't1', 'open-task', 'item-resumed', 'dev', 'lead', 'notify', 'Was stuck on b', '{}', 101),
          (3, 't1', 'done-task', 'item-done', 'dev', 'lead', 'notify', 'Was stuck on c', '{}', 102),
          (4, 't1', 'open-task', 'item-blocked', 'dev', 'lead', 'notify', 'Voluntary note', '{}', 103);
        INSERT INTO team_deliveries (id, teamId, taskId, itemId, memberId, purpose, event, replyTo, status) VALUES
          ('d1', 't1', 'open-task', 'item-blocked', 'lead', 'lead', '@dev is blocked on [a]: Still stuck on a', 1, 'done'),
          ('d2', 't1', 'open-task', 'item-resumed', 'lead', 'lead', '@dev is blocked on [b]: Was stuck on b', 2, 'done'),
          ('d2-resume', 't1', 'open-task', 'item-resumed', 'dev', 'work', '@lead answered: go ahead', NULL, 'done'),
          ('d3', 't1', 'done-task', 'item-done', 'lead', 'lead', '@dev is blocked on [c]: Was stuck on c', 3, 'done');

        -- Dual-machine acceptance: qa-a reports blocked while lead turn is still queued, qa-b approves -> qa-a MUST stay open!
        -- In recheck-task, qa-a was blocked in check 1, then a new check 2 handoff started -> qa-a MUST close!
        INSERT INTO team_messages (id, teamId, taskId, sender, recipient, kind, text, payload, createdAt) VALUES
          (30, 't1', 'accept-task', 'gate', 'qa-a', 'handoff', 'Check A', '{"acceptance":true,"check":1}', 150),
          (31, 't1', 'accept-task', 'gate', 'qa-b', 'handoff', 'Check B', '{"acceptance":true,"check":1}', 151),
          (32, 't1', 'accept-task', 'qa-a', 'lead', 'notify', 'Need Mac access', '{}', 152),
          (33, 't1', 'accept-task', 'qa-b', NULL, 'approve', 'B passed', '{"acceptance":true,"check":1}', 153),
          (40, 't1', 'recheck-task', 'gate', 'qa-a', 'handoff', 'Check 1 A', '{"acceptance":true,"check":1}', 160),
          (41, 't1', 'recheck-task', 'qa-a', 'lead', 'notify', 'Blocked in round 1', '{}', 161),
          (42, 't1', 'recheck-task', 'gate', 'qa-a', 'handoff', 'Check 2 A', '{"acceptance":true,"check":2}', 162);
        INSERT INTO team_deliveries (id, teamId, taskId, itemId, memberId, purpose, event, replyTo, status) VALUES
          ('da-lead', 't1', 'accept-task', NULL, 'lead', 'lead', '@qa-a is blocked on [the acceptance check]: Need Mac access', 32, 'queued'),
          ('db-accept', 't1', 'accept-task', NULL, 'qa-b', 'accept', 'Check B', 31, 'done'),
          ('dr-lead', 't1', 'recheck-task', NULL, 'lead', 'lead', '@qa-a is blocked on [the acceptance check]: Blocked in round 1', 41, 'done');

        -- Final checks: 2 handoffs + 2 approves for check 1 -> checks: 2; orphan approve with check 9 -> untouched
        INSERT INTO team_messages (id, teamId, taskId, sender, recipient, kind, text, payload, createdAt) VALUES
          (10, 't1', 'done-task', 'gate', 'dev', 'handoff', 'Check 1a', '{"acceptance":true,"check":1}', 200),
          (11, 't1', 'done-task', 'gate', 'lead', 'handoff', 'Check 1b', '{"acceptance":true,"check":1}', 201),
          (12, 't1', 'done-task', 'dev', NULL, 'approve', 'Ok 1a', '{"acceptance":true,"check":1}', 202),
          (13, 't1', 'done-task', 'lead', NULL, 'approve', 'Ok 1b', '{"acceptance":true,"check":1}', 203),
          (14, 't1', 'done-task', 'dev', NULL, 'approve', 'Orphan approve', '{"acceptance":true,"check":9}', 204);

        -- System messages: 4 routine prefixes -> routine: true; non-routine & user-addressed -> untouched
        INSERT INTO team_messages (id, teamId, taskId, sender, recipient, kind, text, payload, createdAt) VALUES
          (20, 't1', 'done-task', 'gate', NULL, 'system', 'Created branch team/2 in /repo-team-2.', '{}', 300),
          (21, 't1', 'done-task', 'gate', NULL, 'system', 'Task #2: removed 1 worktree. Branches and commits are preserved.', '{}', 301),
          (22, 't1', 'done-task', 'lead', NULL, 'system', 'Added to the handbook: Keep it clean.', '{}', 302),
          (23, 't1', 'done-task', 'gate', NULL, 'system', '@qa joined for this task as tester: Test it', '{}', 303),
          (24, 't1', 'done-task', 'gate', NULL, 'system', 'Your own checkout in /repo changed while @dev was working.', '{}', 304),
          (25, 't1', 'done-task', 'gate', NULL, 'system', 'Integration conflict for [c]. @dev will resolve it.', '{}', 305),
          (26, 't1', 'done-task', 'gate', NULL, 'system', 'The task was stopped. Finished work stays on its branch.', '{}', 306),
          (27, 't1', 'done-task', 'gate', 'user', 'system', 'Created branch notice addressed to user', '{}', 307);
      `);
      const textsBefore = legacy.prepare('SELECT id, text FROM team_messages ORDER BY id').all();
      legacy.close();

      legacy = openSqlite(path);
      const upgraded = createTeamStore(legacy);
      // Message texts are never altered.
      expect(legacy.prepare('SELECT id, text FROM team_messages ORDER BY id').all()).toEqual(textsBefore);

      expect(upgraded.message(1)).toMatchObject({ itemId: 'item-blocked', payload: { blocked: true, open: true } });
      expect(upgraded.message(2)).toMatchObject({ itemId: 'item-resumed', payload: { blocked: true, open: false } });
      expect(upgraded.message(3)).toMatchObject({ itemId: 'item-done', payload: { blocked: true, open: false } });
      expect(upgraded.message(4)?.payload).toEqual({});
      // Dual-machine acceptance: peer qa-b approving/delivering must NOT close qa-a's open block; a new check round DOES close it.
      expect(upgraded.message(32)?.payload).toEqual({ blocked: true, open: true });
      expect(upgraded.message(30)?.payload).toMatchObject({ acceptance: true, check: 1, checks: 2 });
      expect(upgraded.message(33)?.payload).toMatchObject({ acceptance: true, check: 1, checks: 2 });
      expect(upgraded.message(41)?.payload).toEqual({ blocked: true, open: false });

      for (const id of [10, 11, 12, 13]) expect(upgraded.message(id)?.payload).toMatchObject({ acceptance: true, check: 1, checks: 2 });
      expect(upgraded.message(14)?.payload.checks).toBeUndefined();

      for (const id of [20, 21, 22, 23]) expect(upgraded.message(id)?.payload.routine).toBe(true);
      for (const id of [24, 25, 26, 27]) expect(upgraded.message(id)?.payload.routine).toBeUndefined();

      // Reopening is idempotent.
      legacy.close();
      legacy = openSqlite(path);
      const reopened = createTeamStore(legacy);
      expect(reopened.message(1)?.payload).toEqual({ blocked: true, open: true });
      expect(reopened.message(12)?.payload.checks).toBe(2);
      expect(reopened.message(20)?.payload.routine).toBe(true);
    } finally {
      legacy.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('team transport image forwarding', () => {
  it('passes images through local agents and remote gateways and reads supportsImages', async () => {
    const agents = {
      monitor: () => ({ servers: [] }),
      create: vi.fn(async () => ({ id: 'local-1' })),
      input: vi.fn(async () => ({ turnId: 'turn-local' })),
      detail: vi.fn(async () => ({
        session: { id: 'local-1', name: 'Local', cwd: '/repo', preview: '', updatedAt: 1, state: 'idle', canInput: true },
        items: [], requests: [], turnId: null, capabilities: { images: false },
      })),
    };
    const call = vi.fn(async (id: string, path: string) => {
      if (!id.startsWith('remote:')) return null;
      if (path === '/sessions') return { value: { session: { id: 'rem-1' }, turnId: 'turn-rem' } };
      if (path.endsWith('/input')) return { value: { turnId: 'turn-rem-2' } };
      return { value: {
        session: { id: 'rem-1', name: 'Rem', cwd: '/repo', preview: '', updatedAt: 1, state: 'idle', canInput: true },
        items: [], requests: [], turnId: null, capabilities: { images: true },
      } };
    });
    const gateways = { monitor: async () => ({ servers: [] }), call };
    const transport = createTeamTransport(agents as unknown as AgentService, gateways as unknown as Gateways);
    const img = png('tx');

    await transport.start('local', '/repo', 'Hi', { images: [img] });
    expect(agents.input).toHaveBeenCalledWith('local', 'local-1', 'Hi', undefined, undefined, undefined, [img]);
    await transport.send('local', 'local-1', 'More', { images: [img] });
    expect(agents.input).toHaveBeenLastCalledWith('local', 'local-1', 'More', undefined, undefined, undefined, [img]);
    expect((await transport.read('local', 'local-1')).supportsImages).toBe(false);

    await transport.start('remote:s1', '/repo', 'Hi', { images: [img] });
    expect(call).toHaveBeenCalledWith('remote:s1', '/sessions', { cwd: '/repo', prompt: 'Hi', images: [img] });
    await transport.send('remote:s1', 'rem-1', 'More', { images: [img] });
    expect(call).toHaveBeenCalledWith('remote:s1', '/sessions/rem-1/input', { text: 'More', images: [img] });
    expect((await transport.read('remote:s1', 'rem-1')).supportsImages).toBe(true);
  });
});

describe('team replies', () => {
  it('reads the last block and explains invalid ones', () => {
    const block = (value: string) => `text\n\`\`\`gate-team\n${value}\n\`\`\`\n`;
    expect(parseReply(block('{"say":"old"}') + block('{"say":"new","actions":[{"type":"done","evidence":"one"}]}'), 'work'))
      .toMatchObject({ say: 'new', actions: [{ type: 'done', evidence: ['one'] }] });
    expect(parseReply('nothing', 'work')).toHaveProperty('problem');
    expect(parseReply(block('{oops'), 'work')).toHaveProperty('problem');
    expect(parseReply(block('{"actions":[{"type":"approve","finalCheck":" "}]}'), 'review')).toHaveProperty('problem');
    expect(parseReply(block('{"actions":[{"type":"assign","small":"false"}]}'), 'lead'))
      .toMatchObject({ actions: [expect.not.objectContaining({ small: true })] });
    expect(parseReply(block('{"actions":[{"type":"assign"}]}'), 'work')).toEqual({ problem: expect.stringContaining('done, ask') });
  });
});

describe('team proposal', () => {
  const session = (path: string, updatedAt: number) => ({ id: path, name: '', cwd: path, preview: '', updatedAt, state: 'idle', canInput: true }) as Session;
  it('suggests the repositories the goal names and a reviewer on another tool', () => {
    const servers = [server('c1', 'codex', { sessions: [session('/w/shop', 1), session('/w/shop-ios', 2), session('/w/other', 9)] }), server('c2', 'claude'),
      server('acc', 'ssh')];
    const proposal = proposeTeam(servers, 'Shop 的服务端和 iOS 客户端');
    expect(proposal.members.map(({ handle, role, serverId, cwd }) => [handle, role, serverId, cwd])).toEqual([
      ['lead', 'lead', 'c2', '/w/shop-ios'], ['shop-ios', 'developer', 'c2', '/w/shop-ios'], ['shop', 'developer', 'c2', '/w/shop'],
      ['reviewer', 'reviewer', 'c1', '/w/shop-ios'], ['tester', 'tester', 'c2', '/w/shop-ios'],
    ]);
    const unmatched = proposeTeam(servers, 'Optimize the JavaScript Virtual Machine - v8');
    expect(unmatched.projects.some(p => p.suggested)).toBe(false);
    expect(unmatched.reason).toContain('No matching');
    expect(unmatched.members.map(m => m.cwd)).toEqual(['', '']);
    expect(proposeTeam(servers, 'x', [JSON.stringify(['["","h",22,"u"]', '/w/shop'])]).name).toBe('x');
  });
});
