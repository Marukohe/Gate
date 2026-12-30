import { mkdtempSync, rmSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { createDb, type Database } from '../db.js';
import { httpStatus } from '../http-error.js';
import { teamRoutes } from '../routes/teams.js';
import { openSqlite } from '../sqlite.js';
import { BACKLOG_PROMPT_LIMIT, formatLeadBacklog } from '../teams/backlog.js';
import { TeamEngine } from '../teams/engine.js';
import { buildPrompt, parseReply } from '../teams/protocol.js';
import type { TeamTransport } from '../teams/transport.js';
import type { Item, MonitorServer, TeamDetail, TeamDelta, TeamMemberInput } from '../types.js';

const server = (id: string, tool: string): MonitorServer =>
  ({ id, name: 'Linux', host: 'h', port: 22, username: 'u', state: 'connected', sessions: [], hasFilters: false, hasMore: false, tool, toolName: tool });

interface Turn { handle: string; prompt: string; sessionId: string }
type Reply = object | string | undefined;

class FakeTransport implements TeamTransport {
  list: MonitorServer[] = [server('claude', 'claude'), server('codex', 'codex')];
  turns: Turn[] = [];
  sessions = new Map<string, { cwd: string; serverId: string; items: Item[]; busy: boolean; handle: string }>();
  constructor(private script: (turn: Turn) => Reply) {}
  async servers() { return this.list; }
  private turn(sessionId: string, prompt: string) {
    const session = this.sessions.get(sessionId)!;
    session.handle = /You are @(\S+),/.exec(prompt)?.[1] ?? session.handle;
    const turn: Turn = { handle: session.handle, prompt, sessionId };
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
    this.sessions.set(sessionId, { cwd, serverId, items: [], busy: false, handle: '' });
    this.turn(sessionId, prompt);
    return { sessionId };
  }
  async send(_serverId: string, sessionId: string, prompt: string) {
    this.turn(sessionId, prompt);
  }
  async read(_serverId: string, sessionId: string) {
    const session = this.sessions.get(sessionId)!;
    return { busy: session.busy, asking: false, turnId: session.busy ? 't' : null, items: session.items, cwd: session.cwd };
  }
  complete(sessionId: string, reply: object | string) {
    const session = this.sessions.get(sessionId)!;
    session.busy = false;
    session.items.push({
      id: `a${session.items.length}`,
      kind: 'assistant',
      text: typeof reply === 'string' ? reply : `Notes.\n\n\`\`\`gate-team\n${JSON.stringify(reply)}\n\`\`\``,
    });
  }
  async interrupt() {}
  async rename() {}
  async shell() { return { stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }; }
  async worktrees() { return null; }
  async addWorktree() {}
}

const roster: TeamMemberInput[] = [
  { handle: 'lead', role: 'lead', duty: 'Coordinate', serverId: 'claude', cwd: '/repo' },
  { handle: 'dev', role: 'developer', duty: 'Implement', serverId: 'codex', cwd: '/repo' },
  { handle: 'rev', role: 'reviewer', duty: 'Review', serverId: 'claude', cwd: '/repo' },
];

const dirs: string[] = [];
const dbs: Database[] = [];
const servers: HttpServer[] = [];

function tempDb(file?: string) {
  const dir = file ? undefined : mkdtempSync(join(tmpdir(), 'gate-backlog-'));
  if (dir) dirs.push(dir);
  const path = file ?? join(dir!, 'gate.db');
  const db = createDb(path);
  dbs.push(db);
  return { db, path };
}

async function startApi(db: Database, engine: TeamEngine, transport: TeamTransport, published: string[] = []) {
  const app = express();
  app.use(express.json());
  app.use('/api', teamRoutes(db, engine, transport, (teamId) => published.push(teamId)));
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(httpStatus(error)).json({ error: error.message });
  });
  const http = await new Promise<HttpServer>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push(http);
  const { port } = http.address() as { port: number };
  return `http://127.0.0.1:${port}`;
}

async function runTicks(engine: TeamEngine, limit = 12) {
  for (let i = 0; i < limit; i++) await engine.tick();
}

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (dbs.length) dbs.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('team backlog protocol & prompt formatting', () => {
  it('accepts later actions across every turn purpose and parses entry numbers', () => {
    for (const purpose of ['lead', 'report', 'work', 'review', 'accept', 'chat'] as const) {
      const parsed = parseReply(
        '```gate-team\n{"say":"Done.","actions":[{"type":"later","title":"Fix stale cache","text":"Seen in routes/teams.ts"}]}\n```',
        purpose,
      );
      expect('problem' in parsed).toBe(false);
      if ('problem' in parsed) continue;
      expect(parsed.actions).toHaveLength(1);
      expect(parsed.actions[0]).toMatchObject({ type: 'later', title: 'Fix stale cache', text: 'Seen in routes/teams.ts' });
    }
    const close = parseReply(
      '```gate-team\n{"say":"Closing duplicate.","actions":[{"type":"later","entry":"#7","text":"Already fixed in #12"}]}\n```',
      'lead',
    );
    expect('problem' in close).toBe(false);
    if (!('problem' in close)) {
      expect(close.actions[0]).toMatchObject({ type: 'later', entry: 7, text: 'Already fixed in #12' });
    }
  });

  it('explains later rules in guides and caps lead backlog summary with total count', () => {
    const entries = Array.from({ length: BACKLOG_PROMPT_LIMIT + 4 }, (_, i) => ({
      id: i + 1,
      title: `Item ${i + 1}`,
      text: `Details ${i + 1}`,
      by: 'm1',
      taskNumber: 1,
      createdAt: 1000 + i,
    }));
    const section = formatLeadBacklog(entries);
    expect(section).toContain(`showing the ${BACKLOG_PROMPT_LIMIT} most recent of ${entries.length} total`);
    expect(section?.split('\n').slice(1)).toEqual(entries.slice(-BACKLOG_PROMPT_LIMIT).map(
      entry => `- ${entry.title} [entry=${entry.id}]`,
    ));
    expect(section).not.toMatch(/#\d/);
    expect(section).toContain('Only the user can start them');
    expect(section).toContain('Use titles in say, report, ask_user and all user-facing text');
    expect(section).toContain('Users cannot see entry IDs');
    expect(section).toContain('Use them only in {"type":"later","entry":n,"text":"reason"}');
    expect(formatLeadBacklog([])).toBeUndefined();
    expect(formatLeadBacklog([{ ...entries[0], id: 71, title: '真机验证（任务 #8）', taskNumber: 8 }]))
      .toContain('- 真机验证（任务 #8） [entry=71]');

    const { db } = tempDb();
    const team = db.teams.createTeam('Core', 'Build Gate', roster);
    const members = db.teams.members(team.id);
    const task = db.teams.createTask(team.id, 'Ship feature', 20);
    const delivery = db.teams.addDelivery({ teamId: team.id, taskId: task.id, memberId: members[1].id, purpose: 'work', event: 'Work on it.' });
    const { prompt } = buildPrompt({
      team, task, member: members[1], members, items: [], doubts: [], delivery, directory: '/repo', branch: null,
      told: {}, settings: '', messages: [], taskMessages: [], taskNumber: () => 1, machine: () => 'Linux', otherTasks: [],
      handbook: { pending: [], receipts: [], lines: [] },
    });
    expect(prompt).toContain('"type":"later"');
    expect(prompt).toContain('never put issues required for the current task there');
    expect(prompt).toContain('keep unverified items in "unverified"');
  });
});

describe('team backlog engine integration', () => {
  it('records later items without waking anyone or affecting needsUser, deduplicates open titles, and lets only lead close them', async () => {
    const { db } = tempDb();
    const team = db.teams.createTeam('Gate', 'Build Gate', roster);
    const otherTeam = db.teams.createTeam('Other', 'Another team', roster);
    const members = db.teams.members(team.id);
    const dev = members.find((m) => m.handle === 'dev')!;
    const rev = members.find((m) => m.handle === 'rev')!;

    let phase: 'task1' | 'task2' = 'task1';
    let leadTurns = 0;
    const transport = new FakeTransport(({ handle, prompt }) => {
      if (phase === 'task2') {
        if (handle === 'lead' && prompt.includes('This is a new request')) {
          const entry = Number(prompt.match(/Flaky retry timer \[entry=(\d+)\]/)?.[1]);
          return {
            say: 'Closing fixed entry and asking dev.',
            actions: [
              { type: 'plan', title: 'Quick check', understanding: 'Ask dev.' },
              { type: 'later', entry, text: 'Already fixed in #1' },
              { type: 'ask', to: ['dev'], text: 'Is it clean?' },
            ],
          };
        }
        if (handle === 'dev') return { say: 'Yes, clean.', actions: [] };
        return { say: 'All set.', actions: [{ type: 'finish' }] };
      }
      if (handle === 'lead') {
        leadTurns++;
        if (leadTurns === 1) {
          return {
            say: 'Assigning work.',
            actions: [
              { type: 'plan', title: 'Audit logs', understanding: 'Inspect logs only.' },
              { type: 'assign', key: 'audit', to: 'dev', title: 'Audit logs', detail: 'Check logs', files: false, review: true },
            ],
          };
        }
        if (prompt.includes('All items are finished') || prompt.includes('acceptance check passed')) {
          return {
            say: 'Finished auditing.',
            actions: [
              { type: 'report', text: 'Audit complete.' },
              { type: 'later', title: '   Flaky   retry   timer  ', text: 'Duplicate with extra spaces' },
            ],
          };
        }
        return { say: 'Noted.', actions: [{ type: 'finish' }] };
      }
      if (handle === 'dev') {
        return {
          say: 'Done auditing.',
          actions: [
            { type: 'done', summary: 'Logs look fine.', evidence: ['checked'], unverified: [] },
            { type: 'later', title: 'Flaky retry timer', text: 'Observed in cleanup.ts:42 when socket closes early.' },
            { type: 'later', title: 'Unused CSS class', text: 'Dead rule in index.css:10.' },
          ],
        };
      }
      if (handle === 'rev') {
        // Non-lead tries to close entry #1 (must be ignored) and adds a duplicate title (must be deduplicated).
        return {
          say: 'Approved.',
          actions: [
            { type: 'approve', evidence: ['reviewed'], unverified: [] },
            { type: 'later', entry: 1, text: 'Non-lead attempt' },
            { type: 'later', title: 'flaky retry timer', text: 'Duplicate casing' },
          ],
        };
      }
      return { say: 'Ok', actions: [{ type: 'approve', evidence: ['checked'], unverified: [] }] };
    });

    const engine = new TeamEngine(db.teams, transport, () => {});
    const { taskId } = engine.say(team, 'Please audit the logs');
    await runTicks(engine);

    // Task finished normally and needsUser remained 0.
    expect(db.teams.task(taskId)!.phase).toBe('done');
    expect(db.teams.openQuestions(team.id)).toHaveLength(0);
    // No extra deliveries were queued by later actions.
    expect(db.teams.deliveries('queued', 'sending', 'running')).toHaveLength(0);

    // Deduplicated to exactly 2 open items, with original author/taskNumber preserved.
    const open = db.teams.backlog.open(team.id);
    expect(open).toHaveLength(2);
    expect(open[0]).toMatchObject({
      title: 'Flaky retry timer',
      text: 'Observed in cleanup.ts:42 when socket closes early.',
      by: dev.id,
      taskNumber: 1,
    });
    expect(open[1]).toMatchObject({
      title: 'Unused CSS class',
      text: 'Dead rule in index.css:10.',
      by: dev.id,
      taskNumber: 1,
    });
    expect(open[0].by).not.toBe(rev.id);

    // Same title in a different team is allowed independently.
    const otherRes = db.teams.backlog.add({ teamId: otherTeam.id, title: 'Flaky retry timer', text: 'Other repo', memberId: 'm-other' });
    expect(otherRes.created).toBe(true);
    expect(db.teams.backlog.open(otherTeam.id)).toHaveLength(1);

    // Report turn prompt saw the open backlog entries discovered during the task.
    const reportTurn = transport.turns.find((t) => t.handle === 'lead' && t.prompt.includes('Open backlog items'));
    expect(reportTurn?.prompt).toContain(`Flaky retry timer [entry=${open[0].id}]`);
    expect(reportTurn?.prompt).toContain(`Unused CSS class [entry=${open[1].id}]`);
    expect(reportTurn?.prompt).toContain('Use titles in say, report, ask_user');
    expect(transport.turns.filter(t => t.handle !== 'lead').some(t => t.prompt.includes('[entry='))).toBe(false);

    // Next new request on the same lasting lead session: lead sees backlog and closes entry #1; mid-task turn does not repeat backlog.
    const turnsBefore = transport.turns.length;
    phase = 'task2';
    engine.say(team, 'Do a quick check');
    await runTicks(engine);

    const leadPrompts = transport.turns.slice(turnsBefore).filter((t) => t.handle === 'lead').map((t) => t.prompt);
    expect(leadPrompts).toHaveLength(2);
    // New request turn shows backlog.
    expect(leadPrompts[0]).toContain(`Flaky retry timer [entry=${open[0].id}]`);
    expect(leadPrompts[0]).toContain('Use titles in say, report, ask_user');
    // Mid-task continuation turn on the same task does NOT repeat backlog.
    expect(leadPrompts[1]).not.toContain('Open backlog items');

    // Entry #1 was closed by lead to status 'done' with reason, leaving only #2 open.
    const closed = db.teams.backlog.get(team.id, open[0].id)!;
    expect(closed.status).toBe('done');
    expect(closed.closedReason).toBe('Already fixed in #1');
    expect(db.teams.backlog.open(team.id).map((e) => e.id)).toEqual([open[1].id]);
  });
});

describe('team backlog HTTP API, delta caching, persistence, upgrade & cascade', () => {
  it('exposes capability flag, detail/delta updates, idempotent start, dismiss/reopen, and completes entry when started task finishes', async () => {
    const { db } = tempDb();
    const team = db.teams.createTeam('API Team', 'Maintain API', roster);
    const other = db.teams.createTeam('Other Team', 'Other', roster);
    const dev = db.teams.members(team.id).find((m) => m.handle === 'dev')!;

    const transport = new FakeTransport(({ handle }) => {
      if (handle === 'lead') return { say: 'Handled.', actions: [{ type: 'finish' }] };
      return { say: 'Ok', actions: [] };
    });
    const published: string[] = [];
    const engine = new TeamEngine(db.teams, transport, (id) => published.push(id));
    const base = await startApi(db, engine, transport, published);

    // 1. Capability advertisement on GET /api/teams.
    const listRes = await fetch(`${base}/api/teams`);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { backlog?: boolean; images?: boolean; teams: unknown[] };
    expect(listBody.backlog).toBe(true);
    expect(listBody.images).toBe(true);

    // 2. Initial versioned detail read + ETag caching.
    const v0Res = await fetch(`${base}/api/teams/${team.id}`, { headers: { 'X-Gate-Team-Version': '0' } });
    expect(v0Res.status).toBe(200);
    const etag0 = v0Res.headers.get('etag');
    expect(etag0).toBeTruthy();
    const d0 = await v0Res.json() as TeamDetail & { version: string };
    expect(d0.backlog).toEqual([]);

    // Same ETag returns 304 when unchanged.
    const notMod = await fetch(`${base}/api/teams/${team.id}`, {
      headers: { 'X-Gate-Team-Version': '0', 'If-None-Match': etag0! },
    });
    expect(notMod.status).toBe(304);

    // 3. Adding a backlog entry invalidates cached first page and appears in delta.
    const added = db.teams.backlog.add({
      teamId: team.id,
      title: 'Speed up cold start',
      text: 'Defer heavy Prism imports until file view opens.',
      memberId: dev.id,
      taskNumber: 4,
    }).entry;

    const delta1Res = await fetch(`${base}/api/teams/${team.id}`, { headers: { 'X-Gate-Team-Version': d0.version } });
    const delta1 = await delta1Res.json() as TeamDelta;
    expect(delta1.delta).toBe(true);
    expect(delta1.backlog).toEqual([{
      id: added.id,
      title: 'Speed up cold start',
      text: 'Defer heavy Prism imports until file view opens.',
      by: dev.id,
      taskNumber: 4,
      createdAt: added.createdAt,
    }]);

    // Subsequent poll with no backlog change omits delta.backlog.
    const delta2Res = await fetch(`${base}/api/teams/${team.id}`, { headers: { 'X-Gate-Team-Version': delta1.version } });
    const delta2 = await delta2Res.json() as TeamDelta;
    expect(delta2.delta).toBe(true);
    expect(delta2.backlog).toBeUndefined();

    // Fresh open with old ETag gets 200 (cache invalidated) with the new backlog entry.
    const freshRes = await fetch(`${base}/api/teams/${team.id}`, {
      headers: { 'X-Gate-Team-Version': '0', 'If-None-Match': etag0! },
    });
    expect(freshRes.status).toBe(200);
    const freshDetail = await freshRes.json() as TeamDetail;
    expect(freshDetail.backlog).toHaveLength(1);

    // 4. Dismiss & reopen flow (plus validation errors).
    expect((await fetch(`${base}/api/teams/${team.id}/backlog/not-a-number/dismiss`, { method: 'POST' })).status).toBe(400);
    expect((await fetch(`${base}/api/teams/${other.id}/backlog/${added.id}/dismiss`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${base}/api/teams/${team.id}/backlog/${added.id}/dismiss`, { method: 'POST' })).status).toBe(204);
    expect(db.teams.backlog.get(team.id, added.id)!.status).toBe('dismissed');

    // Delta reflects empty open backlog after dismiss.
    const afterDismiss = await (await fetch(`${base}/api/teams/${team.id}`, { headers: { 'X-Gate-Team-Version': delta2.version } })).json() as TeamDelta;
    expect(afterDismiss.backlog).toEqual([]);

    // Cannot start a dismissed entry until reopened.
    expect((await fetch(`${base}/api/teams/${team.id}/backlog/${added.id}/start`, { method: 'POST' })).status).toBe(409);

    // Reopen restores it to open.
    expect((await fetch(`${base}/api/teams/${team.id}/backlog/${added.id}/reopen`, { method: 'POST' })).status).toBe(204);
    expect(db.teams.backlog.get(team.id, added.id)!.status).toBe('open');
    const afterReopen = await (await fetch(`${base}/api/teams/${team.id}`, { headers: { 'X-Gate-Team-Version': afterDismiss.version } })).json() as TeamDelta;
    expect(afterReopen.backlog?.map((e) => e.id)).toEqual([added.id]);

    // Dismissing again allows adding a new open entry with the same title, and then reopening the older dismissed one returns 409.
    const dup = db.teams.backlog.add({ teamId: team.id, title: 'Reopen conflict', text: 'First', memberId: dev.id }).entry;
    expect((await fetch(`${base}/api/teams/${team.id}/backlog/${dup.id}/dismiss`, { method: 'POST' })).status).toBe(204);
    const replacement = db.teams.backlog.add({ teamId: team.id, title: 'reopen   conflict', text: 'Second', memberId: dev.id });
    expect(replacement.created).toBe(true);
    expect((await fetch(`${base}/api/teams/${team.id}/backlog/${dup.id}/reopen`, { method: 'POST' })).status).toBe(409);
    // Lead-closed entry cannot be started (409).
    db.teams.backlog.close(team.id, replacement.entry.id, 'Duplicate');
    expect((await fetch(`${base}/api/teams/${team.id}/backlog/${replacement.entry.id}/start`, { method: 'POST' })).status).toBe(409);

    // 5. Starting creates one task as user, duplicate click does NOT create a second task.
    const start1Res = await fetch(`${base}/api/teams/${team.id}/backlog/${added.id}/start`, { method: 'POST' });
    expect(start1Res.status).toBe(201);
    const start1 = await start1Res.json() as { taskId: string; taskNumber: number; message: { from: string; text: string } };
    expect(start1.taskNumber).toBe(1);
    expect(start1.message.from).toBe('user');
    expect(start1.message.text).toBe('Speed up cold start\n\nDefer heavy Prism imports until file view opens.');
    expect(db.teams.tasks(team.id)).toHaveLength(1);
    expect(db.teams.backlog.get(team.id, added.id)).toMatchObject({ status: 'started', startedTaskId: start1.taskId });

    // Duplicate click returns 200 with the same task and does NOT create another task.
    const start2Res = await fetch(`${base}/api/teams/${team.id}/backlog/${added.id}/start`, { method: 'POST' });
    expect(start2Res.status).toBe(200);
    const start2 = await start2Res.json() as { taskId: string; taskNumber: number };
    expect(start2.taskId).toBe(start1.taskId);
    expect(start2.taskNumber).toBe(1);
    expect(db.teams.tasks(team.id)).toHaveLength(1);

    // Cannot dismiss or reopen a started entry.
    expect((await fetch(`${base}/api/teams/${team.id}/backlog/${added.id}/dismiss`, { method: 'POST' })).status).toBe(409);
    expect((await fetch(`${base}/api/teams/${team.id}/backlog/${added.id}/reopen`, { method: 'POST' })).status).toBe(409);

    // When the started task finishes, the backlog entry transitions to 'done'.
    await runTicks(engine);
    expect(db.teams.task(start1.taskId)!.phase).toBe('done');
    expect(db.teams.backlog.get(team.id, added.id)!.status).toBe('done');

    // Duplicate click even after task finished still returns the same task without creating a new one.
    const start3Res = await fetch(`${base}/api/teams/${team.id}/backlog/${added.id}/start`, { method: 'POST' });
    expect(start3Res.status).toBe(200);
    expect((await start3Res.json() as { taskId: string }).taskId).toBe(start1.taskId);
    expect(db.teams.tasks(team.id)).toHaveLength(1);
  });

  it('persists across restart, upgrades old databases without team_backlog, and cascades on team deletion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-backlog-persist-'));
    dirs.push(dir);
    const dbFile = join(dir, 'gate.db');

    // Simulate an older Gate database that has teams/tasks but no team_backlog table.
    const initial = createDb(dbFile);
    const teamA = initial.teams.createTeam('Alpha', 'Goal A', roster);
    const teamB = initial.teams.createTeam('Beta', 'Goal B', roster);
    const taskA = initial.teams.createTask(teamA.id, 'Legacy task', 20);
    const devA = initial.teams.members(teamA.id)[1];
    const devB = initial.teams.members(teamB.id)[1];
    initial.close();

    const raw = openSqlite(dbFile);
    raw.exec('DROP TABLE team_backlog');
    expect(raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'team_backlog'").get()).toBeFalsy();
    raw.close();

    // Reopen with createDb -> upgrades cleanly and preserves existing data.
    const upgraded = createDb(dbFile);
    expect(upgraded.teams.task(taskA.id)?.title).toBe('Legacy task');
    expect(upgraded.teams.backlog.open(teamA.id)).toEqual([]);

    const e1 = upgraded.teams.backlog.add({ teamId: teamA.id, title: 'Keep across restart', text: 'Details', memberId: devA.id, taskId: taskA.id, taskNumber: taskA.number }).entry;
    const e2 = upgraded.teams.backlog.add({ teamId: teamA.id, title: 'Dismissed item', text: 'Skip', memberId: devA.id }).entry;
    upgraded.teams.backlog.dismiss(teamA.id, e2.id);
    const eB = upgraded.teams.backlog.add({ teamId: teamB.id, title: 'Beta item', text: 'Keep on B', memberId: devB.id }).entry;
    upgraded.close();

    // Reopen again -> entries survive restart with exact states.
    const restarted = createDb(dbFile);
    dbs.push(restarted);
    expect(restarted.teams.backlog.open(teamA.id).map((e) => e.id)).toEqual([e1.id]);
    expect(restarted.teams.backlog.get(teamA.id, e2.id)?.status).toBe('dismissed');
    expect(restarted.teams.backlog.open(teamB.id).map((e) => e.id)).toEqual([eB.id]);

    // Deleting teamA removes all of teamA's backlog rows via cascade without affecting teamB.
    restarted.teams.deleteTeam(teamA.id);
    expect(restarted.teams.backlog.all(teamA.id)).toEqual([]);
    expect(restarted.teams.backlog.open(teamB.id).map((e) => e.id)).toEqual([eB.id]);
  });

  it('rejects invalid entry numbers (including booleans) and missing reasons when closing backlog items', async () => {
    for (const badEntry of [true, false, 0, -1, 1.5, null, 'abc', [1], '1.0']) {
      const parsed = parseReply(
        `\`\`\`gate-team\n${JSON.stringify({ say: 'Closing.', actions: [{ type: 'later', entry: badEntry, text: 'Duplicate' }] })}\n\`\`\``,
        'lead',
      );
      expect('problem' in parsed).toBe(true);
    }
    for (const badText of [undefined, '', '   ', 123]) {
      const action: Record<string, unknown> = { type: 'later', entry: 1 };
      if (badText !== undefined) action.text = badText;
      const parsed = parseReply(
        `\`\`\`gate-team\n${JSON.stringify({ say: 'Closing.', actions: [action] })}\n\`\`\``,
        'lead',
      );
      expect('problem' in parsed).toBe(true);
    }

    const { db } = tempDb();
    const team = db.teams.createTeam('Gate', 'Build Gate', roster);
    const dev = db.teams.members(team.id)[1];
    const entry = db.teams.backlog.add({ teamId: team.id, title: 'Do not close accidentally', text: 'Important', memberId: dev.id }).entry;
    expect(db.teams.backlog.close(team.id, entry.id, '   ')).toBeUndefined();
    expect(db.teams.backlog.close(team.id, 0, 'Duplicate')).toBeUndefined();
    expect(db.teams.backlog.get(team.id, entry.id)?.status).toBe('open');

    // End-to-end: lead replies with boolean entry and then missing reason -> entry stays open and Gate nudges.
    let turns = 0;
    const transport = new FakeTransport(() => {
      turns++;
      if (turns === 1) return { say: 'Closing.', actions: [{ type: 'later', entry: true, text: '重复' }] };
      if (turns === 2) return { say: 'Closing again.', actions: [{ type: 'later', entry: entry.id }] };
      return { say: 'Done.', actions: [{ type: 'finish' }] };
    });
    const engine = new TeamEngine(db.teams, transport, () => {}, { pollInterval: 0, settleTime: 0 });
    engine.say(team, 'Check backlog');
    await runTicks(engine);

    expect(turns).toBe(2); // First reply nudged; second reply also invalid so nudged once -> escalates without closing.
    expect(db.teams.backlog.get(team.id, entry.id)?.status).toBe('open');
  });

  it('prevents a removed or demoted lead from closing backlog entries after team settings replace the lead', async () => {
    const { db } = tempDb();
    const team = db.teams.createTeam('Gate', 'Build Gate', roster);
    const [oldLead, dev, rev] = db.teams.members(team.id);
    const entry = db.teams.backlog.add({ teamId: team.id, title: 'Keep open after lead replacement', text: 'Details', memberId: dev.id }).entry;

    let holdLead = true;
    let leadSession = '';
    const transport = new FakeTransport((turn) => {
      if (holdLead && (turn.handle === 'lead' || turn.handle === 'newlead')) {
        leadSession = turn.sessionId;
        return undefined; // Keep lead's turn running while settings change.
      }
      return { say: 'Closing as current lead.', actions: [{ type: 'later', entry: entry.id, text: 'Resolved by new lead' }, { type: 'finish' }] };
    });
    const engine = new TeamEngine(db.teams, transport, () => {}, { pollInterval: 0, settleTime: 0 });
    const base = await startApi(db, engine, transport);

    engine.say(team, 'Review status');
    await engine.tick();
    expect(leadSession).toBeTruthy();

    // Replace old lead via HTTP PUT /api/teams/:id while old lead's turn is still running.
    const putRes = await fetch(`${base}/api/teams/${team.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        members: [
          { handle: 'newlead', role: 'lead', duty: 'Lead now', serverId: 'claude', cwd: '/repo' },
          { id: dev.id, handle: dev.handle, role: dev.role, duty: dev.duty, serverId: dev.serverId, cwd: dev.cwd },
          { id: rev.id, handle: rev.handle, role: rev.role, duty: rev.duty, serverId: rev.serverId, cwd: rev.cwd },
        ],
      }),
    });
    expect(putRes.status).toBe(200);
    expect(db.teams.member(oldLead.id)?.removed).toBe(true);

    // Old lead finishes its in-flight turn trying to close the backlog entry -> must NOT close.
    transport.complete(leadSession, {
      say: 'Closing entry.',
      actions: [{ type: 'later', entry: entry.id, text: 'Duplicate' }, { type: 'finish' }],
    });
    await runTicks(engine);

    expect(db.teams.backlog.get(team.id, entry.id)?.status).toBe('open');
    const detail = await (await fetch(`${base}/api/teams/${team.id}`)).json() as TeamDetail;
    expect(detail.backlog?.map((item) => item.id)).toEqual([entry.id]);

    // The newly appointed active lead CAN close the entry.
    holdLead = false;
    engine.say(team, 'Close obsolete item');
    await runTicks(engine);
    expect(db.teams.backlog.get(team.id, entry.id)?.status).toBe('done');
    expect(db.teams.backlog.open(team.id)).toEqual([]);

    // Also verify a demoted (still non-removed) former lead cannot close an open entry.
    const entry2 = db.teams.backlog.add({ teamId: team.id, title: 'Keep open after demotion', text: 'Details', memberId: dev.id }).entry;
    const currentLead = db.teams.members(team.id).find((m) => m.role === 'lead')!;
    holdLead = true;
    leadSession = '';
    engine.say(team, 'Check again');
    await engine.tick();
    expect(leadSession).toBeTruthy();

    const demotePut = await fetch(`${base}/api/teams/${team.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        members: [
          { id: currentLead.id, handle: currentLead.handle, role: 'developer', duty: currentLead.duty, serverId: currentLead.serverId, cwd: currentLead.cwd },
          { id: dev.id, handle: dev.handle, role: 'lead', duty: dev.duty, serverId: dev.serverId, cwd: dev.cwd },
          { id: rev.id, handle: rev.handle, role: rev.role, duty: rev.duty, serverId: rev.serverId, cwd: rev.cwd },
        ],
      }),
    });
    expect(demotePut.status).toBe(200);
    expect(db.teams.member(currentLead.id)?.removed).toBeUndefined();
    expect(db.teams.member(currentLead.id)?.role).toBe('developer');

    transport.complete(leadSession, {
      say: 'Closing entry.',
      actions: [{ type: 'later', entry: entry2.id, text: 'Duplicate' }, { type: 'finish' }],
    });
    await runTicks(engine);
    expect(db.teams.backlog.get(team.id, entry2.id)?.status).toBe('open');
  });

  it('lets lead settle a failed final check decision with say + later without stalling or re-waking lead', async () => {
    const { db } = tempDb();
    const team = db.teams.createTeam('Gate', 'Build Gate', [
      ...roster,
      { handle: 'qa', role: 'tester', duty: 'Final check', serverId: 'codex', cwd: '/repo' },
    ]);

    let leadTurns = 0;
    let qaTurns = 0;
    const seen: string[] = [];
    const transport = new FakeTransport(({ handle, prompt }) => {
      seen.push(handle);
      if (handle === 'lead') {
        leadTurns++;
        if (leadTurns === 1) {
          return {
            say: 'Assigning work.',
            actions: [
              { type: 'plan', title: 'Fix bug', understanding: 'Fix and verify' },
              { type: 'assign', key: 'fix', to: 'dev', title: 'Fix bug', detail: 'Apply fix', files: false, review: true },
            ],
          };
        }
        if (prompt.includes('rejected') || prompt.includes('final check')) {
          // Request a fresh check via say AND record an unrelated backlog item via later.
          return {
            say: 'The first check hit a transient flake; please run a fresh check.',
            actions: [{ type: 'later', title: 'Stabilize flaky fixture', text: 'Observed during check #1.' }],
          };
        }
        return { say: 'Verified and complete.', actions: [{ type: 'report', text: 'All checks passed.' }] };
      }
      if (handle === 'dev') {
        return { say: 'Fixed.', actions: [{ type: 'done', summary: 'Applied fix.', evidence: ['unit tests pass'], unverified: [] }] };
      }
      if (handle === 'rev') {
        return { say: 'Approved.', actions: [{ type: 'approve', evidence: ['reviewed'], unverified: [] }] };
      }
      if (handle === 'qa') {
        qaTurns++;
        if (qaTurns === 1) {
          return { say: 'Transient failure.', actions: [{ type: 'reject', reasons: ['Temporary port conflict'] }] };
        }
        return { say: 'Passed on recheck.', actions: [{ type: 'approve', evidence: ['recheck passed'], unverified: [] }] };
      }
      return { say: 'Ok.', actions: [] };
    });

    const engine = new TeamEngine(db.teams, transport, () => {}, { pollInterval: 0, settleTime: 0 });
    const { taskId } = engine.say(team, 'Please fix the bug');
    await runTicks(engine, 25);

    expect(qaTurns).toBe(2);
    expect(leadTurns).toBe(3); // 1: plan, 2: request recheck (+ later), 3: final report (no extra lead wake).
    expect(seen).toEqual(['lead', 'dev', 'rev', 'qa', 'lead', 'qa', 'lead']);
    expect(db.teams.task(taskId)?.phase).toBe('done');
    expect(db.teams.backlog.open(team.id).map((e) => e.title)).toEqual(['Stabilize flaky fixture']);
  });
});
