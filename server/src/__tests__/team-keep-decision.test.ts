import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionGit } from '../session-git.js';
import { openSqlite, type GateSqlite } from '../sqlite.js';
import { shellCommand } from '../ssh.js';
import { TeamEngine } from '../teams/engine.js';
import { createTeamStore } from '../teams/store.js';
import type { TeamTransport } from '../teams/transport.js';
import type { MonitorServer } from '../types.js';

type TransportItem = Awaited<ReturnType<TeamTransport['read']>>['items'][number];

interface RecordedTurn {
  handle: string;
  sessionId: string;
  prompt: string;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, '-c', 'core.hooksPath=/dev/null', ...args], { encoding: 'utf8' }).trim();
}

function runSh(cwd: string, command: string) {
  const result = spawnSync('/bin/sh', ['-c', shellCommand(cwd, command)], { encoding: 'utf8', env: { ...process.env, SHELL: '/bin/sh' } });
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.status ?? 128,
    timedOut: false,
    truncated: false,
    ...(result.error && { error: result.error.message }),
  };
}

class RealGitTransport implements TeamTransport {
  turns: RecordedTurn[] = [];
  list: MonitorServer[] = [
    { id: 's1', name: 'Box', host: 'box', port: 22, username: 'me', tool: 'claude', state: 'connected', sessions: [], hasMore: false },
    { id: 's2', name: 'Remote', host: 'remote', port: 22, username: 'me', tool: 'codex', state: 'connected', sessions: [], hasMore: false },
  ];
  sessions = new Map<string, { serverId: string; cwd: string; busy: boolean; items: TransportItem[] }>();
  private next = 1;
  private handles = new Map<string, string>();

  constructor(private respond: (turn: RecordedTurn) => object | undefined) {}

  mapSession(handle: string, sessionId: string) {
    this.handles.set(sessionId, handle);
  }

  async servers() { return this.list; }

  async start(serverId: string, cwd: string, text: string) {
    const id = `sess-${this.next++}`;
    this.sessions.set(id, { serverId, cwd, busy: false, items: [] });
    await this.send(serverId, id, text);
    return { sessionId: id };
  }

  async send(_serverId: string, sessionId: string, text: string) {
    const session = this.sessions.get(sessionId)!;
    const handle = this.handles.get(sessionId) ?? (/You are @(\w+)/.exec(text)?.[1] || 'unknown');
    this.handles.set(sessionId, handle);
    session.items.push({ id: `u${session.items.length}`, kind: 'user', text });
    const turn: RecordedTurn = { handle, sessionId, prompt: text };
    this.turns.push(turn);
    const reply = this.respond(turn);
    if (reply === undefined) {
      session.busy = true;
      return;
    }
    session.items.push({ id: `a${session.items.length}`, kind: 'assistant', text: '```gate-team\n' + JSON.stringify(reply) + '\n```' });
    session.busy = false;
  }

  finish(handle: string, reply: object) {
    const turn = this.turns.findLast((entry) => entry.handle === handle)!;
    const session = this.sessions.get(turn.sessionId)!;
    session.items.push({ id: `a${session.items.length}`, kind: 'assistant', text: '```gate-team\n' + JSON.stringify(reply) + '\n```' });
    session.busy = false;
  }

  async read(_serverId: string, sessionId: string) {
    const session = this.sessions.get(sessionId)!;
    return { busy: session.busy, asking: false, turnId: session.busy ? 't' : null, items: session.items, cwd: session.cwd };
  }

  async shell(_serverId: string, sessionId: string, command: string) {
    const cwd = this.sessions.get(sessionId)!.cwd;
    return runSh(cwd, command);
  }

  async worktrees(_serverId: string, cwd: string) {
    return new SessionGit(async (command) => runSh(cwd, command)).worktrees();
  }

  async addWorktree(_serverId: string, cwd: string, branch: string, directory: string, base?: { branch: string | null; head: string }) {
    await new SessionGit(async (command) => runSh(cwd, command)).addWorktree(branch, directory, base);
  }

  async rename() {}
  async interrupt(_serverId: string, sessionId: string) {
    const session = this.sessions.get(sessionId);
    if (session) session.busy = false;
  }
}

const isAccept = (turn: RecordedTurn) => turn.prompt.includes('This is a final check') || turn.prompt.includes('Check it against the user');
const isReport = (turn: RecordedTurn) => turn.prompt.includes('Tell the user the result');
const done = (summary = 'Built.') => ({ actions: [{ type: 'done', summary, evidence: ['tests pass'] }] });
const approve = { actions: [{ type: 'approve', evidence: ['verified'] }] };
const report = { actions: [{ type: 'report', text: 'All done.' }] };

describe('lead-accepted conflict review retention', () => {
  let db: GateSqlite;
  let store: ReturnType<typeof createTeamStore>;
  let scratch: string;
  let repo: string;
  let teamId: string;

  const commitFile = (directory: string, name: string, content: string, message = 'Update ' + name) => {
    writeFileSync(join(directory, name), content);
    git(directory, 'add', '--', name);
    git(directory, 'commit', '-m', message);
    return git(directory, 'rev-parse', 'HEAD');
  };

  const task = () => store.tasks(teamId)[0];
  const itemByKey = (key: string) => store.items(task().id).find((entry) => entry.key === key)!;
  const workByKey = (key: string) => store.itemWork(itemByKey(key).id)!;
  const summary = () => task().workspaces[0];

  const makeEngine = (transport: RealGitTransport) =>
    new TeamEngine(store, transport, () => {}, { pollInterval: 0 });

  const until = async (engine: TeamEngine, condition: () => unknown) => {
    for (let i = 0; i < 60 && !condition(); i++) await engine.tick(Date.now() + i * 60_000);
    expect(condition()).toBeTruthy();
  };

  const settle = async (engine: TeamEngine) => {
    for (let i = 0; i < 80 && task().phase !== 'done'; i++) await engine.tick(Date.now() + i * 60_000);
    expect(task().phase).toBe('done');
  };

  beforeEach(() => {
    db = openSqlite(':memory:');
    store = createTeamStore(db);
    scratch = mkdtempSync(join(tmpdir(), 'gate-keep-dec-'));
    repo = join(scratch, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-b', 'main');
    git(repo, 'config', 'user.email', 'gate@example.invalid');
    git(repo, 'config', 'user.name', 'Gate Test');
    commitFile(repo, 'common.txt', 'line1\n');
    commitFile(repo, 'disputed.txt', 'orig\n');

    const created = store.createTeam('Gate', 'Ship reliable updates', [
      { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 's1', cwd: repo },
      { handle: 'dev', role: 'developer', duty: 'Dev', serverId: 's1', cwd: repo },
      { handle: 'tester', role: 'developer', duty: 'Tester', serverId: 's1', cwd: repo },
      { handle: 'reviewer', role: 'reviewer', duty: 'Review', serverId: 's1', cwd: repo },
    ]);
    teamId = created.id;
  });

  afterEach(() => {
    db.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  it('reproduces #61 end-to-end across Gate restarts: 3 rejections -> lead accept -> conflict -> conflict-only review', async () => {
    const acceptReason = 'Acceptable tradeoff: simpler code beats micro-optimization here.';
    let conflictPrompt = '';
    let postConflictReviewPrompt = '';
    let reviewerRounds = 0;
    let leadAcceptedOnce = false;

    const transport = new RealGitTransport((turn) => {
      if (isAccept(turn)) return approve;
      if (turn.handle === 'lead') {
        if (isReport(turn)) return report;
        if (turn.prompt.includes('have not agreed')) {
          leadAcceptedOnce = true;
          return { actions: [{ type: 'accept', key: 'b', text: acceptReason }] };
        }
        return {
          actions: [
            { type: 'plan', title: 'Parallel work', understanding: 'Merge a and b' },
            { type: 'assign', key: 'a', to: 'dev', title: 'Change A', detail: 'Edit common.txt for A', review: false },
            { type: 'assign', key: 'b', to: 'tester', title: 'Change B', detail: 'Edit common.txt and disputed.txt for B', review: true },
          ],
        };
      }
      if (turn.handle === 'reviewer') {
        reviewerRounds++;
        if (reviewerRounds <= 3) {
          return { actions: [{ type: 'reject', reasons: [`Disputed objection #${reviewerRounds} on disputed.txt`] }] };
        }
        postConflictReviewPrompt = turn.prompt;
        return approve;
      }
      if (turn.handle === 'tester' && turn.prompt.includes('conflicted')) {
        conflictPrompt = turn.prompt;
        const dir = workByKey('b').directory;
        const merge = runSh(dir, `git merge --no-edit ${summary().branch}`);
        expect(merge.exitCode).toBe(1);
        commitFile(dir, 'common.txt', 'resolved A + B\n', 'Resolve conflict in common.txt');
        return done('Resolved merge conflict in common.txt only.');
      }
      if (turn.handle === 'tester' && turn.prompt.includes('returned [b]')) {
        commitFile(workByKey('b').directory, 'disputed.txt', `attempt ${reviewerRounds}\n`);
        return done(`Re-submitted attempt ${reviewerRounds}.`);
      }
      return undefined;
    });

    const engine1 = makeEngine(transport);
    engine1.say(store.team(teamId)!, 'Ship both A and B');
    await until(engine1, () => store.deliveries('running').filter((d) => d.purpose === 'work').length === 2);

    // [a] finishes and integrates onto the summary branch first.
    commitFile(workByKey('a').directory, 'common.txt', 'from A\n');
    transport.finish('dev', done('Finished A.'));
    await until(engine1, () => itemByKey('a').status === 'done');

    // [b] edits both common.txt (will conflict) and disputed.txt (will be disputed 3 times).
    commitFile(workByKey('b').directory, 'common.txt', 'from B\n');
    commitFile(workByKey('b').directory, 'disputed.txt', 'disputed v1\n');
    transport.finish('tester', done('Implemented B with disputed approach.'));

    // Wait until reviewer rejects 3 times and lead accepts [b].
    await until(engine1, () => leadAcceptedOnce && itemByKey('b').status === 'merging');
    const acceptedCommit = itemByKey('b').commit!;
    expect(store.leadAcceptance(itemByKey('b').id)).toMatchObject({
      commit: acceptedCommit,
      reason: acceptReason,
    });

    // Restart Gate BEFORE integration runs: lead decision must survive restart.
    store = createTeamStore(db);
    const engine2 = makeEngine(transport);
    await until(engine2, () => Boolean(conflictPrompt));
    expect(conflictPrompt).toContain(acceptReason);
    expect(conflictPrompt).toContain(acceptedCommit.slice(0, 10));
    expect(conflictPrompt).toContain('Only resolve the merge conflict; do not rework the already-accepted disputed part');

    const persistedAfterConflict = store.leadAcceptance(itemByKey('b').id)!;
    expect(persistedAfterConflict.conflictBase).toBeTruthy();
    expect(persistedAfterConflict.conflictFiles).toEqual(['common.txt']);

    // Restart Gate AGAIN before reviewer runs.
    store = createTeamStore(db);
    const engine3 = makeEngine(transport);
    await settle(engine3);

    expect(reviewerRounds).toBe(4);
    expect(postConflictReviewPrompt).toContain(`already accepted commit ${acceptedCommit.slice(0, 10)}`);
    expect(postConflictReviewPrompt).toContain(`Reason: ${acceptReason}`);
    expect(postConflictReviewPrompt).toContain('Review ONLY the merge conflict resolution (common.txt)');
    expect(postConflictReviewPrompt).toContain('Do NOT reject for the already-accepted disputed part');
    expect(postConflictReviewPrompt).not.toContain('This is round 4');
    expect(postConflictReviewPrompt).not.toContain('Changes outside the conflict were also detected');

    // Extract and run the exact diff command given to the reviewer: it must show ONLY common.txt, not disputed.txt!
    const diffCmd = /git diff ([a-f0-9]{40}) ([a-f0-9]{40})/.exec(postConflictReviewPrompt);
    expect(diffCmd).toBeTruthy();
    const diffNames = git(workByKey('b').directory, 'diff', '--name-only', diffCmd![1], diffCmd![2]);
    expect(diffNames).toBe('common.txt');

    // Final integrated content and preserved exception note in report.
    expect(readFileSync(join(summary().directory, 'common.txt'), 'utf8')).toBe('resolved A + B\n');
    expect(store.leadAcceptance(itemByKey('b').id)).toBeUndefined();
    const finalReport = store.taskMessages(task().id).findLast((m) => m.kind === 'report');
    expect(finalReport).toBeTruthy();
    expect(itemByKey('b').unverified.some((note) => note.includes(acceptReason))).toBe(true);
  });

  it('flags outside-conflict edits for normal review and lets reviewer reject & re-review conflict-resolution bugs', async () => {
    const acceptReason = 'Design approved by lead.';
    const reviewPrompts: string[] = [];
    let reviewerCalls = 0;

    const transport = new RealGitTransport((turn) => {
      if (isAccept(turn)) return approve;
      if (turn.handle === 'lead') {
        if (isReport(turn)) return report;
        if (turn.prompt.includes('have not agreed')) return { actions: [{ type: 'accept', key: 'b', text: acceptReason }] };
        return {
          actions: [
            { type: 'assign', key: 'a', to: 'dev', title: 'A', detail: 'Edit common', review: false },
            { type: 'assign', key: 'b', to: 'tester', title: 'B', detail: 'Edit common & disputed', review: true },
          ],
        };
      }
      if (turn.handle === 'reviewer') {
        reviewerCalls++;
        if (reviewerCalls <= 3) return { actions: [{ type: 'reject', reasons: [`Dispute ${reviewerCalls}`] }] };
        reviewPrompts.push(turn.prompt);
        if (reviewerCalls === 4) {
          // Reject new bug introduced during conflict resolution / extra file edit.
          return { actions: [{ type: 'reject', reasons: ['Unexpected edit in extra.txt and typo in common.txt'] }] };
        }
        return approve;
      }
      if (turn.handle === 'tester' && turn.prompt.includes('conflicted')) {
        const dir = workByKey('b').directory;
        runSh(dir, `git merge --no-edit ${summary().branch}`);
        writeFileSync(join(dir, 'common.txt'), 'typo in resolution\n');
        writeFileSync(join(dir, 'extra.txt'), 'sneaky extra edit\n');
        git(dir, 'add', 'common.txt', 'extra.txt');
        git(dir, 'commit', '-m', 'Resolve with extra edit');
        return done('Resolved conflict and touched extra.txt.');
      }
      if (turn.handle === 'tester' && turn.prompt.includes('Unexpected edit in extra.txt')) {
        const dir = workByKey('b').directory;
        git(dir, 'rm', '-f', 'extra.txt');
        writeFileSync(join(dir, 'common.txt'), 'clean resolution\n');
        git(dir, 'add', 'common.txt');
        git(dir, 'commit', '-m', 'Fix conflict resolution and remove extra.txt');
        return done('Removed extra.txt and fixed common.txt.');
      }
      if (turn.handle === 'tester' && turn.prompt.includes('returned [b]')) {
        commitFile(workByKey('b').directory, 'disputed.txt', `v${reviewerCalls}\n`);
        return done(`Attempt ${reviewerCalls}`);
      }
      return undefined;
    });

    const engine = makeEngine(transport);
    engine.say(store.team(teamId)!, 'Test extra edits and conflict rejection');
    await until(engine, () => store.deliveries('running').filter((d) => d.purpose === 'work').length === 2);
    commitFile(workByKey('a').directory, 'common.txt', 'A\n');
    transport.finish('dev', done('A'));
    await until(engine, () => itemByKey('a').status === 'done');

    commitFile(workByKey('b').directory, 'common.txt', 'B\n');
    commitFile(workByKey('b').directory, 'disputed.txt', 'disputed\n');
    transport.finish('tester', done('B'));

    await settle(engine);
    expect(reviewPrompts).toHaveLength(2);
    // First post-conflict review flags extra.txt outside the conflict.
    expect(reviewPrompts[0]).toContain('Changes outside the conflict were also detected (extra.txt)');
    expect(reviewPrompts[0]).toContain(acceptReason);
    // Second post-conflict review (after rejection) went directly back to author (round 2, not escalated to lead),
    // keeps lead decision, and no longer flags extra.txt.
    expect(reviewPrompts[1]).toContain('This is round 2 of the conflict-resolution review.');
    expect(reviewPrompts[1]).toContain(acceptReason);
    expect(reviewPrompts[1]).not.toContain('Changes outside the conflict were also detected');
  });

  it('drops the old lead decision when the author abandons the accepted commit', async () => {
    const acceptReason = 'Accepted earlier version.';
    let reviewerCalls = 0;
    let postResetReview = '';

    const transport = new RealGitTransport((turn) => {
      if (isAccept(turn)) return approve;
      if (turn.handle === 'lead') {
        if (isReport(turn)) return report;
        if (turn.prompt.includes('have not agreed')) return { actions: [{ type: 'accept', key: 'b', text: acceptReason }] };
        return {
          actions: [
            { type: 'assign', key: 'a', to: 'dev', title: 'A', detail: 'Edit common', review: false },
            { type: 'assign', key: 'b', to: 'tester', title: 'B', detail: 'Edit common & disputed', review: true },
          ],
        };
      }
      if (turn.handle === 'reviewer') {
        reviewerCalls++;
        if (reviewerCalls <= 3) return { actions: [{ type: 'reject', reasons: [`Obj ${reviewerCalls}`] }] };
        postResetReview = turn.prompt;
        return approve;
      }
      if (turn.handle === 'tester' && turn.prompt.includes('conflicted')) {
        const dir = workByKey('b').directory;
        // Abandon the accepted commit completely and write a brand-new commit on top of integration branch.
        git(dir, 'reset', '--hard', summary().branch!);
        commitFile(dir, 'common.txt', 'brand new rewrite\n', 'Unrelated rewrite');
        return done('Rewrote from scratch.');
      }
      if (turn.handle === 'tester' && turn.prompt.includes('returned [b]')) {
        commitFile(workByKey('b').directory, 'disputed.txt', `v${reviewerCalls}\n`);
        return done(`Try ${reviewerCalls}`);
      }
      return undefined;
    });

    const engine = makeEngine(transport);
    engine.say(store.team(teamId)!, 'Test abandonment');
    await until(engine, () => store.deliveries('running').filter((d) => d.purpose === 'work').length === 2);
    commitFile(workByKey('a').directory, 'common.txt', 'A\n');
    transport.finish('dev', done('A'));
    await until(engine, () => itemByKey('a').status === 'done');
    commitFile(workByKey('b').directory, 'common.txt', 'B\n');
    commitFile(workByKey('b').directory, 'disputed.txt', 'disputed\n');
    transport.finish('tester', done('B'));

    await settle(engine);
    expect(postResetReview).not.toContain('Lead decision on');
    expect(postResetReview).not.toContain(acceptReason);
    expect(itemByKey('b').unverified.some((note) => note.includes(acceptReason))).toBe(false);
  });

  it('drops the old lead decision when the lead modifies or drops the item', async () => {
    const t2 = store.createTask(teamId, 'Modify and drop', 20);
    store.updateTask(t2.id, { phase: 'working' });
    const lead = store.members(teamId)[0];
    const dev = store.members(teamId)[1];
    const i1 = store.addItem(t2.id, { key: 'x', title: 'X', detail: 'Do X', assigneeId: dev.id, after: [], review: true, files: true });
    store.updateItem(i1.id, { status: 'conflict', unverified: ['The reviewer did not approve this. The lead accepted it: old reason'] });
    store.setLeadAcceptance(i1.id, { commit: 'a'.repeat(40), reason: 'old reason', leadId: lead.id, conflictBase: 'b'.repeat(40), conflictFiles: ['common.txt'] });
    const q1 = store.addDelivery({ teamId, taskId: t2.id, itemId: i1.id, memberId: dev.id, purpose: 'work', event: 'Note: @lead already accepted' });

    const i2 = store.addItem(t2.id, { key: 'y', title: 'Y', detail: 'Do Y', assigneeId: dev.id, after: [], review: true, files: true });
    store.updateItem(i2.id, { status: 'conflict' });
    store.setLeadAcceptance(i2.id, { commit: 'c'.repeat(40), reason: 'drop me', leadId: lead.id, conflictBase: 'd'.repeat(40) });

    const transport = new RealGitTransport((turn) => {
      if (turn.handle === 'lead') {
        return {
          actions: [
            { type: 'assign', key: 'x', add: 'Also do Y' },
            { type: 'drop', key: 'y' },
          ],
        };
      }
      return undefined;
    });
    const engine = makeEngine(transport);
    engine.say(store.team(teamId)!, 'Modify X and drop Y', { taskId: t2.id });
    await until(engine, () => store.item(i1.id)?.detail.includes('Also do Y') && store.item(i2.id)?.status === 'dropped');
    expect(store.leadAcceptance(i1.id)).toBeUndefined();
    expect(store.item(i1.id)?.unverified).toEqual([]);
    expect(store.delivery(q1.id)?.status).toBe('dropped');
    expect(store.leadAcceptance(i2.id)).toBeUndefined();

    // Full revision / reassignment of the same key also clears lead acceptance.
    const tester = store.members(teamId)[2];
    store.updateItem(i1.id, { status: 'conflict', unverified: ['The reviewer did not approve this. The lead accepted it: rev reason'] });
    store.setLeadAcceptance(i1.id, { commit: 'e'.repeat(40), reason: 'rev reason', leadId: lead.id, conflictBase: 'f'.repeat(40) });
    const reassignTransport = new RealGitTransport((turn) => {
      if (turn.handle === 'lead') {
        return { actions: [{ type: 'assign', key: 'x', to: 'tester', title: 'X v2', detail: 'Reassigned X' }] };
      }
      return undefined;
    });
    const reassignEngine = makeEngine(reassignTransport);
    // Clear stored lead session so the fresh transport creates a clean session.
    store.saveSession(lead.id, { serverId: lead.serverId, cwd: repo, sessionId: (await reassignTransport.start(lead.serverId, repo, 'You are @lead')).sessionId, told: {} });
    reassignEngine.say(store.team(teamId)!, 'Reassign X to tester', { taskId: t2.id });
    await until(reassignEngine, () => store.item(i1.id)?.assigneeId === tester.id);
    expect(store.leadAcceptance(i1.id)).toBeUndefined();
    expect(store.item(i1.id)?.unverified).toEqual([]);
  });

  it('drops the old lead decision when the author commits on top of the accepted commit without merging the conflicting branch', async () => {
    const acceptReason = 'Accepted earlier commit.';
    let reviewerCalls = 0;
    let postUnmergedReview = '';

    const transport = new RealGitTransport((turn) => {
      if (isAccept(turn)) return approve;
      if (turn.handle === 'lead') {
        if (isReport(turn)) return report;
        if (turn.prompt.includes('have not agreed')) return { actions: [{ type: 'accept', key: 'b', text: acceptReason }] };
        return {
          actions: [
            { type: 'assign', key: 'a', to: 'dev', title: 'A', detail: 'Edit common', review: false },
            { type: 'assign', key: 'b', to: 'tester', title: 'B', detail: 'Edit common & disputed', review: true },
          ],
        };
      }
      if (turn.handle === 'reviewer') {
        reviewerCalls++;
        if (reviewerCalls <= 3) return { actions: [{ type: 'reject', reasons: [`Dispute ${reviewerCalls}`] }] };
        postUnmergedReview = turn.prompt;
        return approve;
      }
      if (turn.handle === 'tester' && turn.prompt.includes('conflicted')) {
        // Did NOT merge the integration branch at all; committed an unrelated change directly on top of accepted commit.
        if (reviewerCalls === 3) {
          commitFile(workByKey('b').directory, 'unrelated.txt', 'ignored conflict\n');
          return done('Added unrelated file without merging.');
        }
        // On subsequent real conflict after normal review, resolve properly so task settles.
        const dir = workByKey('b').directory;
        runSh(dir, `git merge --no-edit ${summary().branch}`);
        commitFile(dir, 'common.txt', 'finally resolved\n');
        return done('Resolved conflict.');
      }
      if (turn.handle === 'tester' && turn.prompt.includes('returned [b]')) {
        commitFile(workByKey('b').directory, 'disputed.txt', `v${reviewerCalls}\n`);
        return done(`Try ${reviewerCalls}`);
      }
      return undefined;
    });

    const engine = makeEngine(transport);
    engine.say(store.team(teamId)!, 'Test commit without merge');
    await until(engine, () => store.deliveries('running').filter((d) => d.purpose === 'work').length === 2);
    commitFile(workByKey('a').directory, 'common.txt', 'A\n');
    transport.finish('dev', done('A'));
    await until(engine, () => itemByKey('a').status === 'done');
    commitFile(workByKey('b').directory, 'common.txt', 'B\n');
    commitFile(workByKey('b').directory, 'disputed.txt', 'disputed\n');
    transport.finish('tester', done('B'));

    await until(engine, () => Boolean(postUnmergedReview));
    expect(postUnmergedReview).not.toContain('Lead decision on');
    expect(postUnmergedReview).not.toContain(acceptReason);
    expect(store.leadAcceptance(itemByKey('b').id)).toBeUndefined();
    await settle(engine);
  });

  it('keeps ordinary conflicts without a lead decision unchanged', async () => {
    let ordinaryConflictPrompt = '';
    let ordinaryPostReview = '';
    let reviewCount = 0;
    const ordTransport = new RealGitTransport((turn) => {
      if (isAccept(turn)) return approve;
      if (turn.handle === 'lead') {
        if (isReport(turn)) return report;
        return {
          actions: [
            { type: 'assign', key: 'a', to: 'dev', title: 'A', detail: 'Edit common', review: false },
            { type: 'assign', key: 'b', to: 'tester', title: 'B', detail: 'Edit common', review: true },
          ],
        };
      }
      if (turn.handle === 'reviewer') {
        reviewCount++;
        if (reviewCount === 2) ordinaryPostReview = turn.prompt;
        return approve;
      }
      if (turn.handle === 'tester' && turn.prompt.includes('conflicted')) {
        ordinaryConflictPrompt = turn.prompt;
        const dir = workByKey('b').directory;
        runSh(dir, `git merge --no-edit ${summary().branch}`);
        commitFile(dir, 'common.txt', 'ordinary resolved\n');
        return done('Resolved ordinary conflict.');
      }
      return undefined;
    });
    const ordEngine = makeEngine(ordTransport);
    ordEngine.say(store.team(teamId)!, 'Ordinary conflict');
    await until(ordEngine, () => store.deliveries('running').filter((d) => d.purpose === 'work').length === 2);
    commitFile(workByKey('a').directory, 'common.txt', 'A\n');
    ordTransport.finish('dev', done('A'));
    await until(ordEngine, () => itemByKey('a').status === 'done');
    commitFile(workByKey('b').directory, 'common.txt', 'B\n');
    ordTransport.finish('tester', done('B'));
    await settle(ordEngine);

    expect(ordinaryConflictPrompt).toContain('Report done for a new review.');
    expect(ordinaryConflictPrompt).not.toContain('already accepted');
    expect(ordinaryPostReview).not.toContain('Lead decision on');
    expect(ordinaryPostReview).toContain('Change: git diff ');
  });

  it('supports older Git without merge-tree --write-tree and scopes cross-machine review patches', async () => {
    const reviewer = store.members(teamId).find((m) => m.handle === 'reviewer')!;
    store.updateMember(reviewer.id, { serverId: 's2' }); // Different machine!
    const oldMergeTreeErr = { stdout: '', stderr: 'fatal: unknown rev --write-tree\n', exitCode: 128, timedOut: false, truncated: false };
    let legacyCalls = 0;
    let remoteReviewPrompt = '';
    const legTransport = new RealGitTransport((turn) => {
      if (isAccept(turn)) return approve;
      if (turn.handle === 'lead') {
        if (isReport(turn)) return report;
        if (turn.prompt.includes('have not agreed')) return { actions: [{ type: 'accept', key: 'b', text: 'Legacy git accept' }] };
        return {
          actions: [
            { type: 'assign', key: 'a', to: 'dev', title: 'A', detail: 'Edit common', review: false },
            { type: 'assign', key: 'b', to: 'tester', title: 'B', detail: 'Edit common & disputed', review: true },
          ],
        };
      }
      if (turn.handle === 'reviewer') {
        legacyCalls++;
        if (legacyCalls <= 3) return { actions: [{ type: 'reject', reasons: [`Legacy dispute ${legacyCalls}`] }] };
        remoteReviewPrompt = turn.prompt;
        return approve;
      }
      if (turn.handle === 'tester' && turn.prompt.includes('conflicted')) {
        const dir = workByKey('b').directory;
        runSh(dir, `git merge --no-edit ${summary().branch}`);
        commitFile(dir, 'common.txt', 'legacy resolved\n');
        return done('Resolved under older git.');
      }
      if (turn.handle === 'tester' && turn.prompt.includes('returned [b]')) {
        commitFile(workByKey('b').directory, 'disputed.txt', `legacy-${legacyCalls}\n`);
        return done(`Legacy try ${legacyCalls}`);
      }
      return undefined;
    });
    const origShell = legTransport.shell.bind(legTransport);
    legTransport.shell = async (serverId, sessionId, command) => command.includes('git_here merge-tree --write-tree')
      ? oldMergeTreeErr
      : origShell(serverId, sessionId, command);

    const legEngine = makeEngine(legTransport);
    legEngine.say(store.team(teamId)!, 'Legacy git cross-machine conflict');
    await until(legEngine, () => store.deliveries('running').filter((d) => d.purpose === 'work').length === 2);
    commitFile(workByKey('a').directory, 'common.txt', 'A2\n');
    legTransport.finish('dev', done('A2'));
    await until(legEngine, () => itemByKey('a').status === 'done');
    commitFile(workByKey('b').directory, 'common.txt', 'B2\n');
    commitFile(workByKey('b').directory, 'disputed.txt', 'disputed2\n');
    legTransport.finish('tester', done('B2'));

    await settle(legEngine);
    expect(remoteReviewPrompt).toContain('Reason: Legacy git accept');
    expect(remoteReviewPrompt).toContain('Review ONLY the merge conflict resolution (common.txt)');
    expect(remoteReviewPrompt).toContain('conflict-resolution patch is attached');
    // Attached patch must include common.txt and exclude disputed.txt!
    expect(remoteReviewPrompt).toContain('diff --git a/common.txt b/common.txt');
    expect(remoteReviewPrompt).not.toContain('diff --git a/disputed.txt b/disputed.txt');
  });

  it.each([
    { gitMode: 'modern' as const, keepSide: 'theirs' as const },
    { gitMode: 'modern' as const, keepSide: 'ours' as const },
    { gitMode: 'legacy' as const, keepSide: 'theirs' as const },
    { gitMode: 'legacy' as const, keepSide: 'ours' as const },
  ])('shows a non-empty conflict-resolution patch when resolving verbatim to $keepSide ($gitMode git)', async ({ gitMode, keepSide }) => {
    const reviewer = store.members(teamId).find((m) => m.handle === 'reviewer')!;
    store.updateMember(reviewer.id, { serverId: 's2' }); // Cross-machine reviewer exercises remotePatch.
    const oldMergeTreeErr = { stdout: '', stderr: 'fatal: unknown rev --write-tree\n', exitCode: 128, timedOut: false, truncated: false };
    let calls = 0;
    let remoteReviewPrompt = '';
    const transport = new RealGitTransport((turn) => {
      if (isAccept(turn)) return approve;
      if (turn.handle === 'lead') {
        if (isReport(turn)) return report;
        if (turn.prompt.includes('have not agreed')) return { actions: [{ type: 'accept', key: 'b', text: `Keep decision (${gitMode}/${keepSide})` }] };
        return {
          actions: [
            { type: 'assign', key: 'a', to: 'dev', title: 'A', detail: 'Edit common', review: false },
            { type: 'assign', key: 'b', to: 'tester', title: 'B', detail: 'Edit common & disputed', review: true },
          ],
        };
      }
      if (turn.handle === 'reviewer') {
        calls++;
        if (calls <= 3) return { actions: [{ type: 'reject', reasons: [`Dispute ${calls}`] }] };
        remoteReviewPrompt = turn.prompt;
        return approve;
      }
      if (turn.handle === 'tester' && turn.prompt.includes('conflicted')) {
        const dir = workByKey('b').directory;
        runSh(dir, `git merge --no-edit ${summary().branch}`);
        // Resolve verbatim to either the integration branch ('from A') or the accepted branch ('from B').
        commitFile(dir, 'common.txt', keepSide === 'theirs' ? 'from A\n' : 'from B\n', `Resolve using ${keepSide}`);
        return done(`Resolved keeping ${keepSide}.`);
      }
      if (turn.handle === 'tester' && turn.prompt.includes('returned [b]')) {
        commitFile(workByKey('b').directory, 'disputed.txt', `try-${calls}\n`);
        return done(`Try ${calls}`);
      }
      return undefined;
    });
    if (gitMode === 'legacy') {
      const origShell = transport.shell.bind(transport);
      transport.shell = async (serverId, sessionId, command) => command.includes('git_here merge-tree --write-tree')
        ? oldMergeTreeErr
        : origShell(serverId, sessionId, command);
    }

    const engine = makeEngine(transport);
    engine.say(store.team(teamId)!, `Verbatim ${keepSide} under ${gitMode} git`);
    await until(engine, () => store.deliveries('running').filter((d) => d.purpose === 'work').length === 2);
    commitFile(workByKey('a').directory, 'common.txt', 'from A\n');
    transport.finish('dev', done('A'));
    await until(engine, () => itemByKey('a').status === 'done');
    commitFile(workByKey('b').directory, 'common.txt', 'from B\n');
    commitFile(workByKey('b').directory, 'disputed.txt', 'disputed\n');
    transport.finish('tester', done('B'));

    await settle(engine);
    expect(remoteReviewPrompt).toContain('diff --git a/common.txt b/common.txt');
    // The conflict-tree diff shows the discarded side being removed so the reviewer sees the choice clearly.
    expect(remoteReviewPrompt).toContain(keepSide === 'theirs' ? '-from B' : '-from A');
    expect(remoteReviewPrompt).not.toContain('diff --git a/disputed.txt b/disputed.txt');
    expect(remoteReviewPrompt).not.toContain('Changes outside the conflict were also detected');
  });

  it.each(['modern', 'legacy'] as const)('detects extra edits inside an auto-merged file touched by both sides (%s git)', async (gitMode) => {
    commitFile(repo, 'both.txt', 'l1\nl2\nl3\nl4\nl5\n');
    const reviewer = store.members(teamId).find((m) => m.handle === 'reviewer')!;
    store.updateMember(reviewer.id, { serverId: 's2' });
    const oldMergeTreeErr = { stdout: '', stderr: 'fatal: unknown rev --write-tree\n', exitCode: 128, timedOut: false, truncated: false };
    let calls = 0;
    let remoteReviewPrompt = '';

    const transport = new RealGitTransport((turn) => {
      if (isAccept(turn)) return approve;
      if (turn.handle === 'lead') {
        if (isReport(turn)) return report;
        if (turn.prompt.includes('have not agreed')) return { actions: [{ type: 'accept', key: 'b', text: 'Accepted B' }] };
        return {
          actions: [
            { type: 'assign', key: 'a', to: 'dev', title: 'A', detail: 'Edit common & both bottom', review: false },
            { type: 'assign', key: 'b', to: 'tester', title: 'B', detail: 'Edit common, disputed & both top', review: true },
          ],
        };
      }
      if (turn.handle === 'reviewer') {
        calls++;
        if (calls <= 3) return { actions: [{ type: 'reject', reasons: [`Dispute ${calls}`] }] };
        remoteReviewPrompt = turn.prompt;
        return approve;
      }
      if (turn.handle === 'tester' && turn.prompt.includes('conflicted')) {
        const dir = workByKey('b').directory;
        runSh(dir, `git merge --no-edit ${summary().branch}`);
        writeFileSync(join(dir, 'common.txt'), 'resolved\n');
        // Sneak an extra edit into the middle line of auto-merged both.txt!
        writeFileSync(join(dir, 'both.txt'), 'A1\nl2\nSNEAKY_MIDDLE\nl4\nB5\n');
        git(dir, 'add', 'common.txt', 'both.txt');
        git(dir, 'commit', '-m', 'Resolve common and edit both middle line');
        return done('Resolved conflict.');
      }
      if (turn.handle === 'tester' && turn.prompt.includes('returned [b]')) {
        commitFile(workByKey('b').directory, 'disputed.txt', `v${calls}\n`);
        return done(`Try ${calls}`);
      }
      return undefined;
    });
    if (gitMode === 'legacy') {
      const origShell = transport.shell.bind(transport);
      transport.shell = async (serverId, sessionId, command) => command.includes('git_here merge-tree --write-tree')
        ? oldMergeTreeErr
        : origShell(serverId, sessionId, command);
    }

    const engine = makeEngine(transport);
    engine.say(store.team(teamId)!, `Auto-merged extra edit (${gitMode})`);
    await until(engine, () => store.deliveries('running').filter((d) => d.purpose === 'work').length === 2);
    writeFileSync(join(workByKey('a').directory, 'common.txt'), 'from A\n');
    writeFileSync(join(workByKey('a').directory, 'both.txt'), 'l1\nl2\nl3\nl4\nB5\n');
    git(workByKey('a').directory, 'add', 'common.txt', 'both.txt');
    git(workByKey('a').directory, 'commit', '-m', 'A changes');
    transport.finish('dev', done('A'));
    await until(engine, () => itemByKey('a').status === 'done');

    writeFileSync(join(workByKey('b').directory, 'common.txt'), 'from B\n');
    writeFileSync(join(workByKey('b').directory, 'disputed.txt'), 'disputed\n');
    writeFileSync(join(workByKey('b').directory, 'both.txt'), 'A1\nl2\nl3\nl4\nl5\n');
    git(workByKey('b').directory, 'add', 'common.txt', 'disputed.txt', 'both.txt');
    git(workByKey('b').directory, 'commit', '-m', 'B changes');
    transport.finish('tester', done('B'));

    await settle(engine);
    expect(remoteReviewPrompt).toContain('Review ONLY the merge conflict resolution (common.txt)');
    expect(remoteReviewPrompt).toContain('Changes outside the conflict were also detected (both.txt)');
    expect(remoteReviewPrompt).toContain('diff --git a/common.txt b/common.txt');
    expect(remoteReviewPrompt).toContain('diff --git a/both.txt b/both.txt');
    expect(remoteReviewPrompt).toContain('+SNEAKY_MIDDLE');
    expect(remoteReviewPrompt).not.toContain('diff --git a/disputed.txt b/disputed.txt');
  });

  it.each(['modern', 'legacy'] as const)('handles non-ASCII Chinese conflict filenames consistently (%s git)', async (gitMode) => {
    const zhFile = '冲突.txt';
    commitFile(repo, zhFile, 'base\n');
    const reviewer = store.members(teamId).find((m) => m.handle === 'reviewer')!;
    store.updateMember(reviewer.id, { serverId: 's2' });
    const oldMergeTreeErr = { stdout: '', stderr: 'fatal: unknown rev --write-tree\n', exitCode: 128, timedOut: false, truncated: false };
    let calls = 0;
    let remoteReviewPrompt = '';

    const transport = new RealGitTransport((turn) => {
      if (isAccept(turn)) return approve;
      if (turn.handle === 'lead') {
        if (isReport(turn)) return report;
        if (turn.prompt.includes('have not agreed')) return { actions: [{ type: 'accept', key: 'b', text: 'Chinese filename accept' }] };
        return {
          actions: [
            { type: 'assign', key: 'a', to: 'dev', title: 'A', detail: 'Edit 冲突.txt', review: false },
            { type: 'assign', key: 'b', to: 'tester', title: 'B', detail: 'Edit 冲突.txt & disputed', review: true },
          ],
        };
      }
      if (turn.handle === 'reviewer') {
        calls++;
        if (calls <= 3) return { actions: [{ type: 'reject', reasons: [`Dispute ${calls}`] }] };
        remoteReviewPrompt = turn.prompt;
        return approve;
      }
      if (turn.handle === 'tester' && turn.prompt.includes('conflicted')) {
        const dir = workByKey('b').directory;
        runSh(dir, `git merge --no-edit ${summary().branch}`);
        commitFile(dir, zhFile, 'resolved zh\n');
        return done('Resolved 冲突.txt.');
      }
      if (turn.handle === 'tester' && turn.prompt.includes('returned [b]')) {
        commitFile(workByKey('b').directory, 'disputed.txt', `zh-${calls}\n`);
        return done(`Try ${calls}`);
      }
      return undefined;
    });
    if (gitMode === 'legacy') {
      const origShell = transport.shell.bind(transport);
      transport.shell = async (serverId, sessionId, command) => command.includes('git_here merge-tree --write-tree')
        ? oldMergeTreeErr
        : origShell(serverId, sessionId, command);
    }

    const engine = makeEngine(transport);
    engine.say(store.team(teamId)!, `Chinese filename conflict (${gitMode})`);
    await until(engine, () => store.deliveries('running').filter((d) => d.purpose === 'work').length === 2);
    commitFile(workByKey('a').directory, zhFile, 'from A\n');
    transport.finish('dev', done('A'));
    await until(engine, () => itemByKey('a').status === 'done');
    commitFile(workByKey('b').directory, zhFile, 'from B\n');
    commitFile(workByKey('b').directory, 'disputed.txt', 'disputed\n');
    transport.finish('tester', done('B'));

    await settle(engine);
    expect(remoteReviewPrompt).toContain(`Review ONLY the merge conflict resolution (${zhFile})`);
    expect(remoteReviewPrompt).not.toContain('Changes outside the conflict were also detected');
    expect(remoteReviewPrompt).toContain(`diff --git a/${zhFile} b/${zhFile}`);
    expect(remoteReviewPrompt).not.toContain('diff --git a/disputed.txt b/disputed.txt');
    expect(readFileSync(join(summary().directory, zhFile), 'utf8')).toBe('resolved zh\n');
  });

  it.each([
    { gitMode: 'modern' as const, deleter: 'a' as const, withExtra: false, remote: true },
    { gitMode: 'legacy' as const, deleter: 'a' as const, withExtra: false, remote: true },
    { gitMode: 'modern' as const, deleter: 'b' as const, withExtra: false, remote: true },
    { gitMode: 'legacy' as const, deleter: 'b' as const, withExtra: false, remote: true },
    { gitMode: 'modern' as const, deleter: 'a' as const, withExtra: true, remote: true },
    { gitMode: 'legacy' as const, deleter: 'a' as const, withExtra: true, remote: true },
    { gitMode: 'modern' as const, deleter: 'a' as const, withExtra: true, remote: false },
  ])('includes modify/delete conflicts kept as modified ($gitMode git, deleter=$deleter, extra=$withExtra, remote=$remote)', async ({ gitMode, deleter, withExtra, remote }) => {
    if (remote) {
      const reviewer = store.members(teamId).find((m) => m.handle === 'reviewer')!;
      store.updateMember(reviewer.id, { serverId: 's2' });
    }
    const oldMergeTreeErr = { stdout: '', stderr: 'fatal: unknown rev --write-tree\n', exitCode: 128, timedOut: false, truncated: false };
    let calls = 0;
    let reviewPrompt = '';

    const transport = new RealGitTransport((turn) => {
      if (isAccept(turn)) return approve;
      if (turn.handle === 'lead') {
        if (isReport(turn)) return report;
        if (turn.prompt.includes('have not agreed')) return { actions: [{ type: 'accept', key: 'b', text: 'Modify/delete accepted' }] };
        return {
          actions: [
            { type: 'assign', key: 'a', to: 'dev', title: 'A', detail: 'Update A', review: false },
            { type: 'assign', key: 'b', to: 'tester', title: 'B', detail: 'Update B', review: true },
          ],
        };
      }
      if (turn.handle === 'reviewer') {
        calls++;
        if (calls <= 3) return { actions: [{ type: 'reject', reasons: [`Dispute ${calls}`] }] };
        reviewPrompt = turn.prompt;
        return approve;
      }
      if (turn.handle === 'tester' && turn.prompt.includes('conflicted')) {
        const dir = workByKey('b').directory;
        const merge = runSh(dir, `git merge --no-edit ${summary().branch}`);
        expect(merge.exitCode).toBe(1);
        // Resolve modify/delete conflict by keeping the modified side verbatim!
        git(dir, 'add', 'common.txt');
        if (withExtra) {
          writeFileSync(join(dir, 'extra.txt'), 'extra edit alongside modify-delete\n');
          git(dir, 'add', 'extra.txt');
        }
        git(dir, 'commit', '-m', 'Keep modified common.txt');
        return done('Kept modified common.txt.');
      }
      if (turn.handle === 'tester' && turn.prompt.includes('returned [b]')) {
        commitFile(workByKey('b').directory, 'disputed.txt', `md-${calls}\n`);
        return done(`Try ${calls}`);
      }
      return undefined;
    });
    if (gitMode === 'legacy') {
      const origShell = transport.shell.bind(transport);
      transport.shell = async (serverId, sessionId, command) => command.includes('git_here merge-tree --write-tree')
        ? oldMergeTreeErr
        : origShell(serverId, sessionId, command);
    }

    const engine = makeEngine(transport);
    engine.say(store.team(teamId)!, `Modify/delete conflict (${gitMode}, deleter=${deleter})`);
    await until(engine, () => store.deliveries('running').filter((d) => d.purpose === 'work').length === 2);

    if (deleter === 'a') {
      git(workByKey('a').directory, 'rm', 'common.txt');
      git(workByKey('a').directory, 'commit', '-m', 'Delete common.txt in A');
    } else {
      commitFile(workByKey('a').directory, 'common.txt', 'from A\n');
    }
    transport.finish('dev', done('A'));
    await until(engine, () => itemByKey('a').status === 'done');

    if (deleter === 'b') {
      git(workByKey('b').directory, 'rm', 'common.txt');
      writeFileSync(join(workByKey('b').directory, 'disputed.txt'), 'disputed\n');
      git(workByKey('b').directory, 'add', 'disputed.txt');
      git(workByKey('b').directory, 'commit', '-m', 'Delete common.txt in B');
    } else {
      writeFileSync(join(workByKey('b').directory, 'common.txt'), 'from B\n');
      writeFileSync(join(workByKey('b').directory, 'disputed.txt'), 'disputed\n');
      git(workByKey('b').directory, 'add', 'common.txt', 'disputed.txt');
      git(workByKey('b').directory, 'commit', '-m', 'Modify common.txt in B');
    }
    transport.finish('tester', done('B'));

    await settle(engine);
    expect(reviewPrompt).toContain('Review ONLY the merge conflict resolution (common.txt)');
    if (withExtra) {
      expect(reviewPrompt).toContain('Changes outside the conflict were also detected (extra.txt)');
    } else {
      expect(reviewPrompt).not.toContain('Changes outside the conflict were also detected');
    }
    if (remote) {
      expect(reviewPrompt).toContain('diff --git a/common.txt b/common.txt');
      expect(reviewPrompt).toContain(deleter === 'a' ? '+from B' : '+from A');
      if (withExtra) expect(reviewPrompt).toContain('diff --git a/extra.txt b/extra.txt');
      expect(reviewPrompt).not.toContain('diff --git a/disputed.txt b/disputed.txt');
    } else {
      expect(reviewPrompt).toContain('Conflict files matching the merge tree (common.txt)');
      expect(reviewPrompt).toContain(" -- 'common.txt'");
    }
    expect(readFileSync(join(summary().directory, 'common.txt'), 'utf8')).toBe(deleter === 'a' ? 'from B\n' : 'from A\n');
  });

  it('upgrades an existing database without team_lead_acceptances cleanly', () => {
    const existingDb = openSqlite(':memory:');
    try {
      const initialStore = createTeamStore(existingDb);
      const t = initialStore.createTeam('Existing', 'Upgrade test', [
        { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 's1', cwd: repo },
      ]);
      const existingTask = initialStore.createTask(t.id, 'Existing task', 20);
      const existingItem = initialStore.addItem(existingTask.id, {
        key: 'k', title: 'K', detail: 'D', assigneeId: initialStore.members(t.id)[0].id, after: [], review: true, files: true,
      });

      // Simulate an older database before team_lead_acceptances existed.
      existingDb.exec('DROP TABLE team_lead_acceptances');
      expect(existingDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='team_lead_acceptances'").get()).toBeFalsy();

      // Re-opening store upgrades schema seamlessly without losing existing rows.
      const upgraded = createTeamStore(existingDb);
      expect(upgraded.item(existingItem.id)?.key).toBe('k');
      expect(upgraded.leadAcceptance(existingItem.id)).toBeUndefined();
      upgraded.setLeadAcceptance(existingItem.id, {
        commit: 'a'.repeat(40),
        reason: 'Persisted after upgrade',
        leadId: initialStore.members(t.id)[0].id,
        conflictBase: 'b'.repeat(40),
        conflictFiles: ['engine.ts'],
      });
      expect(upgraded.leadAcceptance(existingItem.id)).toEqual({
        commit: 'a'.repeat(40),
        reason: 'Persisted after upgrade',
        leadId: initialStore.members(t.id)[0].id,
        conflictBase: 'b'.repeat(40),
        conflictFiles: ['engine.ts'],
      });
    } finally {
      existingDb.close();
    }
  });
});
