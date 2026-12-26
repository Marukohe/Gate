import { spawnSync } from 'node:child_process';
import type { Server as HttpServer } from 'node:http';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentService } from '../agents/service.js';
import type { Database } from '../db.js';
import type { Gateways } from '../gateways.js';
import { HttpError } from '../http-error.js';
import { decodeImageInputs, INPUT_BODY_LIMIT } from '../images.js';
import { teamRoutes } from '../routes/teams.js';
import { openSqlite, type GateSqlite } from '../sqlite.js';
import { TeamEngine } from '../teams/engine.js';
import { deliveryTag, parseReply } from '../teams/protocol.js';
import { proposeTeam } from '../teams/propose.js';
import { createTeamStore, type TeamStore } from '../teams/store.js';
import { createTeamTransport, type TeamTransport } from '../teams/transport.js';
import type { Item, MonitorServer, Session, Team, TeamMemberInput } from '../types.js';

const server = (id: string, tool: string, extra: Partial<MonitorServer> = {}): MonitorServer =>
  ({ id, name: 'Linux', host: 'h', port: 22, username: 'u', state: 'connected', sessions: [], hasMore: false, tool, toolName: tool, ...extra });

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
  async shell(_serverId: string, _sessionId: string, command: string) {
    if (command.includes('--no-pager')) return { stdout: 'THE PATCH', stderr: '', exitCode: 0, timedOut: false, truncated: false };
    if (command.includes('cksum')) return { stdout: this.checkout(), stderr: '', exitCode: 0, timedOut: false, truncated: false };
    return { stdout: `${this.head}\n${this.dirty ? ' M file\n' : ''}`, stderr: '', exitCode: 0, timedOut: false, truncated: false };
  }
  async worktrees(_serverId: string, cwd: string) {
    if (!this.git) return null;
    const root = cwd.startsWith('/repo-team') ? cwd : '/repo';
    return { root, truncated: false, worktrees: [{ path: root, branch: 'main', head: this.head, bare: false, locked: false, prunable: false }] };
  }
  async addWorktree(_serverId: string, _cwd: string, branch: string, directory: string) { this.worktreeCalls.push(`${branch} ${directory}`); }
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
      if (!store.deliveries('queued', 'sending', 'running').length) return;
    }
    throw new Error('The team did not settle.');
  };
  const kinds = () => store.messages(team.id, 500).map(({ kind }) => kind);
  const task = () => store.tasks(team.id)[0];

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

  it('asks the user how to proceed when a final checker was removed', async () => {
    const [, , reviewer] = store.members(team.id);
    const transport = new FakeTransport(() => ({ actions: [{ type: 'report', text: 'Reviewed what was available.' }] }));
    const subject = engine(transport);
    const { id: taskId } = store.createTask(team.id, 'Check the result', 40);
    store.updateTask(taskId, { phase: 'accepting' });
    const handoff = store.addMessage({ teamId: team.id, taskId, from: 'gate', to: reviewer.id, kind: 'handoff',
      text: 'Final check', payload: { acceptance: true, check: 1 } });
    store.addDelivery({ teamId: team.id, taskId, memberId: reviewer.id, purpose: 'accept', event: 'Final check', replyTo: handoff.id });
    store.updateMember(reviewer.id, { removed: true });
    await subject.tick();
    const [question] = store.openMessages(taskId, 'question');
    expect(question.payload.options).toEqual(['Let the lead decide']);
    expect(store.task(taskId)?.phase).toBe('accepting');
    expect(transport.turns).toEqual([]);
    subject.answer(question.id, 'Let the lead decide');
    await settle(subject);
    const report = store.taskMessages(taskId).find(({ kind }) => kind === 'report');
    expect(report?.payload.unverified).toContain('The final check did not pass.');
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
    // One worktree serves the task; the developer's session stays in its own directory and is told where to work.
    expect(transport.worktreeCalls).toHaveLength(1);
    expect(transport.turns[1].cwd).toBe('/repo/server');
    expect(transport.turns[1].prompt).toMatch(/Directory for this task: \/repo-team-1-\w+\/server/);
    expect(transport.turns[3]).toMatchObject({ fresh: false, sessionId: transport.turns[1].sessionId });
    // The acceptance check judges the user's words, not the lead's interpretation.
    expect(transport.turns[4].prompt).toContain('Add an export button');
    expect(transport.turns[4].prompt).not.toContain("lead's understanding");
    expect(transport.turns[2].prompt).toContain('git diff');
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
    // A changed team is introduced again, without the rules.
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
    expect(transport.turns.at(-1)).toMatchObject({ fresh: true, prompt: expect.stringContaining('Hi from lead.') });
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

  it('returns rejected work to the author and asks the user after three rounds', async () => {
    const transport: FakeTransport = new FakeTransport((turn) => turn.handle === 'lead' ? plan({ key: 'api', to: 'dev', title: 'API' })
      : turn.handle === 'dev' ? { say: 'Done.', actions: [{ type: 'done', summary: 'Mine is right' }] }
        : { say: 'No.', actions: [{ type: 'reject', reasons: ['Missing check'] }] });
    const subject = engine(transport);
    subject.say(team, 'Add export');
    await settle(subject);
    expect(kinds().filter((kind) => kind === 'reject')).toHaveLength(3);
    const question = store.openMessages(task().id, 'question')[0];
    expect(question.text).toContain('Mine is right');
    expect(question.text).toContain('Missing check');
    expect(transport.turns.filter(({ handle }) => handle === 'dev')).toHaveLength(3);
    // The reviewer keeps its context across rounds.
    expect(new Set(transport.turns.filter(({ handle }) => handle === 'reviewer').map(({ sessionId }) => sessionId)).size).toBe(1);
    subject.answer(question.id, 'Try again');
    await subject.tick();
    expect(transport.turns.filter(({ handle }) => handle === 'dev')).toHaveLength(4);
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
    expect(store.messages(team.id, 99)[2].payload).toMatchObject({ open: false, asked: [{}, {}, {}] });
    expect(transport.turns.at(-1)!.prompt).toMatch(/@dev answered[\s\S]*@reviewer answered[\s\S]*@tester answered/);
    expect(task().phase).toBe('done');
    expect(transport.worktreeCalls).toEqual([]);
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
    subject.answer(question.id, 'Accept the result');
    await settle(subject);
    expect(task().phase).toBe('done');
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
    const transport: FakeTransport = new FakeTransport((turn) => ({ say: `I am ${turn.handle}.`, actions: turn.handle === 'lead' ? [{ type: 'finish' }] : [] }));
    const subject = engine(transport);
    const ids = (...names: string[]) => store.members(team.id).filter(({ handle }) => names.includes(handle)).map(({ id }) => id);
    subject.say(team, '@dev @tester status?', { memberIds: ids('dev', 'tester') });
    await settle(subject);
    expect(transport.turns.map(({ handle }) => handle).sort()).toEqual(['dev', 'tester']);
    subject.say(team, '@all status?', { memberIds: ids('lead', 'dev', 'reviewer', 'tester') });
    await settle(subject);
    expect(transport.turns.slice(2).map(({ handle }) => handle).sort()).toEqual(['dev', 'lead', 'reviewer', 'tester']);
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
    const [question] = store.openMessages(task().id, 'question');
    expect(transport.turns.filter(({ handle }) => handle === 'lead')).toHaveLength(1);
    subject.answer(question.id, 'Let the lead decide');
    await settle(subject);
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

  it('ends a disputed task when the user writes in the group', async () => {
    let round = 0;
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (isAccept(turn)) return { say: 'No.', actions: [{ type: 'reject', reasons: ['Not enough'] }] };
      if (turn.handle !== 'lead') return { say: 'Ok.', actions: [{ type: turn.handle === 'dev' ? 'done' : 'approve' }] };
      if (turn.prompt.includes('Good enough')) return { say: 'Then this is the result.', actions: [{ type: 'finish' }] };
      return plan({ key: `look-${round++}`, to: 'dev', title: 'Look' });
    });
    const subject = engine(transport);
    subject.say(team, 'Build it');
    await settle(subject);
    subject.say(team, 'Good enough', { taskId: task().id });
    await settle(subject);
    expect(task().phase).toBe('done');
    // The report does not hide that the check failed.
    expect(store.messages(team.id, 200).at(-1)).toMatchObject({ kind: 'report', payload: { unverified: expect.arrayContaining(['The final check did not pass.']) } });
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

  it('lets one member at a time change a shared repository', async () => {
    store.addMember(team.id, { handle: 'dev2', role: 'developer', duty: 'Build', serverId: 'codex', cwd: '/repo/client' });
    const transport: FakeTransport = new FakeTransport((turn) => turn.handle === 'lead'
      ? plan({ key: 'a', to: 'dev', title: 'A' }, { key: 'b', to: 'dev2', title: 'B' }) : undefined);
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

  it('sends uncommitted work back once and reports what stays open', async () => {
    const transport: FakeTransport = new FakeTransport(happy(() => transport));
    transport.dirty = true;
    const subject = engine(transport);
    subject.say(team, 'Add export');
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
    expect(transport.worktreeCalls).toHaveLength(1);
    expect(transport.turns.filter(({ handle }) => handle.startsWith('dev'))).toHaveLength(1);
  });

  it('counts starting deliveries toward the team concurrency limit', async () => {
    let release!: () => void;
    const paused = new Promise<void>((resolve) => { release = resolve; });
    const all = store.members(team.id);
    const transport = new FakeTransport(({ handle }) => ({ say: `Hi from ${handle}.`, actions: handle === 'lead' ? [{ type: 'finish' }] : [] }));
    const subject = engine(transport);
    for (const { id, cwd, serverId, handle } of all) {
      transport.sessions.set(handle, { cwd, serverId, items: [], busy: false, handle });
      await subject.adopt(id, handle);
    }
    const read = transport.read.bind(transport);
    let blocked = 0;
    transport.read = async (...args) => {
      if (++blocked <= 3) await paused;
      return read(...args);
    };
    subject.say(team, 'Hello everyone', { memberIds: all.map(({ id }) => id) });
    const t1 = subject.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(blocked).toBe(3);
    const t2 = subject.tick();
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();
    await Promise.all([t1, t2]);
    expect(blocked).toBe(3);
    expect(transport.turns).toHaveLength(3);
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

  const acknowledgementCases = ['new session', 'reused session', 'legacy peer', 'legacy peer with newer input'];
  it.each(acknowledgementCases)('handles a cancelled acceptance after acknowledgement: %s', async (mode) => {
    const transport = new FakeTransport(() => undefined);
    const interrupt = vi.spyOn(transport, 'interrupt');
    transport.list.push(server('mac', 'claude', { host: 'mac' }));
    const subject = engine(transport);
    const [, , , linux] = store.members(team.id);
    const mac = store.addMember(team.id, { handle: 'mac-tester', role: 'tester', duty: '', serverId: 'mac', cwd: '/repo' });
    const acknowledgedTurnId = mode.startsWith('legacy') ? undefined : 'accepted-turn';
    if (mode === 'reused session') {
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
    let entered!: () => void, release!: () => void;
    const sent = new Promise<void>((resolve) => { entered = resolve; });
    const awaitingAck = new Promise<void>((resolve) => { release = resolve; });
    const start = transport.start.bind(transport), send = transport.send.bind(transport);
    transport.start = async (...args) => {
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
      expect(store.delivery(second.id)?.status).toBe('dropped');
      expect(transport.interrupted).toEqual([]);
      expect(() => subject.renew(mac.id)).toThrow('Wait until the member has finished its turn.');
      const macTurn = transport.turns.find(({ handle }) => handle === mac.handle)!;
      const macSession = transport.sessions.get(macTurn.sessionId)!;
      macSession.items.push({ id: 'late-rejection', kind: 'assistant', text: linuxSession.items[1].text });
      if (mode === 'reused session' || mode === 'legacy peer with newer input') {
        macSession.items.push({ id: 'new-user', kind: 'user', text: 'A later user turn' });
      }
    } finally {
      release();
      await starting;
    }
    if (mode === 'legacy peer with newer input') expect(interrupt).not.toHaveBeenCalled();
    else expect(interrupt).toHaveBeenCalledExactlyOnceWith(mac.serverId, store.delivery(second.id)?.sessionId, acknowledgedTurnId ?? 't');
    await subject.tick();
    expect(store.delivery(second.id)?.status).toBe('dropped');
    expect(store.task(taskId)?.acceptRounds).toBe(1);
  });

  it('lets the lead report after an acceptance turn fails and the user lets the lead decide', async () => {
    const transport: FakeTransport = new FakeTransport((turn) => {
      if (isAccept(turn)) return 'No block here.';
      if (turn.handle === 'lead') {
        if (turn.prompt.includes('could not finish')) return { say: '', actions: [{ type: 'report', text: 'Shipped without final check.' }] };
        return plan({ key: 'api', to: 'dev', title: 'API', review: false });
      }
      return happy(() => transport)(turn);
    });
    const subject = engine(transport);
    subject.say(team, 'Add export');
    await settle(subject);
    const [question] = store.openMessages(task().id, 'question');
    expect(question.payload.options).toEqual(['Try again', 'Let the lead decide']);
    subject.answer(question.id, 'Let the lead decide');
    await settle(subject);
    expect(task().phase).toBe('done');
    const report = store.messages(team.id, 500).at(-1)!;
    expect(report).toMatchObject({ kind: 'report', text: 'Shipped without final check.' });
    expect(report.payload.unverified).toContain('The final check did not pass.');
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
});

describe('team images routes, storage, and DB upgrade', () => {
  let db: GateSqlite, store: TeamStore, teamA: Team, teamB: Team;
  let http: HttpServer, origin: string;
  let transport: FakeTransport, eng: TeamEngine;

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
    app.use(teamRoutes({ teams: store, recentDirectories: () => [] } as unknown as Database, eng, transport, () => {}));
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

  it('upgrades an existing database created before team_images existed', () => {
    const legacy = openSqlite(':memory:');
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
      legacy.prepare('INSERT INTO teams (id, name, goal, createdAt) VALUES (?, ?, ?, ?)').run('t1', 'Legacy', 'Old', 1);
      const upgraded = createTeamStore(legacy);
      const msg = upgraded.addMessage({ teamId: 't1', from: 'user', kind: 'message', text: 'After upgrade' }, decoded(png('upgraded')));
      expect(msg.payload.images).toHaveLength(1);
      const stored = upgraded.image('t1', msg.payload.images![0].id);
      expect(stored?.type).toBe('image/png');
      expect(stored?.data.subarray(8).toString()).toBe('png-upgraded');
    } finally {
      legacy.close();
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
    expect(parseReply(block('{"actions":[{"type":"assign"}]}'), 'work')).toEqual({ problem: expect.stringContaining('done, ask') });
  });
});

describe('team proposal', () => {
  const session = (path: string, updatedAt: number) => ({ id: path, name: '', cwd: path, preview: '', updatedAt, state: 'idle', canInput: true }) as Session;
  it('suggests the repositories the goal names and a reviewer on another tool', () => {
    const servers = [server('c1', 'codex', { sessions: [session('/w/gate', 1), session('/w/gate-mobile', 2), session('/w/other', 9)] }), server('c2', 'claude'),
      server('acc', 'ssh')];
    const proposal = proposeTeam(servers, 'Gate 的服务端和 iOS 客户端');
    expect(proposal.members.map(({ handle, role, serverId, cwd }) => [handle, role, serverId, cwd])).toEqual([
      ['lead', 'lead', 'c2', '/w/gate-mobile'], ['gate-mobile', 'developer', 'c2', '/w/gate-mobile'], ['gate', 'developer', 'c2', '/w/gate'],
      ['reviewer', 'reviewer', 'c1', '/w/gate-mobile'], ['tester', 'tester', 'c2', '/w/gate-mobile'],
    ]);
    expect(proposeTeam(servers, 'something new').members[0].cwd).toBe('/w/other');
    expect(proposeTeam(servers, 'x', [JSON.stringify(['["","h",22,"u"]', '/w/gate'])]).name).toBe('gate');
  });
});
