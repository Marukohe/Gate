import { mkdtempSync, rmSync } from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../db.js';
import { HttpError } from '../http-error.js';
import { INPUT_BODY_LIMIT } from '../images.js';
import { teamRoutes } from '../routes/teams.js';
import { openSqlite, type GateSqlite } from '../sqlite.js';
import { TeamEngine } from '../teams/engine.js';
import { buildPrompt, parseReply } from '../teams/protocol.js';
import { findRolePreset, HIRE_GUIDE, LEGACY_ROLE_PRESETS, resolveHire, ROLE_TITLE_MAX, TEAM_ROLE_PRESETS } from '../teams/roles.js';
import { createTeamStore, type TeamStore } from '../teams/store.js';
import type { TeamTransport } from '../teams/transport.js';
import type { GitWorktree, GitWorktrees, Item, MonitorServer, TeamDetail, TeamMember, TeamMemberInput, TeamRole, TeamRolePreset, TeamSummary } from '../types.js';

const server = (id: string, tool: string): MonitorServer =>
  ({ id, name: 'Linux', host: 'h', port: 22, username: 'u', state: 'connected', sessions: [], hasFilters: false, hasMore: false, tool, toolName: tool });

interface Turn { handle: string; prompt: string; sessionId: string; cwd: string; fresh: boolean }
type Reply = object | string | undefined;

class FakeTransport implements TeamTransport {
  list: MonitorServer[] = [server('claude', 'claude'), server('codex', 'codex')];
  turns: Turn[] = [];
  sessions = new Map<string, { cwd: string; serverId: string; items: Item[]; busy: boolean; handle: string }>();
  private readonly trees = new Map<string, GitWorktree[]>();
  head = 'a'.repeat(40);
  constructor(private script: (turn: Turn) => Reply) {}
  async servers() { return this.list; }
  private turn(sessionId: string, prompt: string, fresh: boolean) {
    const session = this.sessions.get(sessionId)!;
    session.handle = /You are @(\S+),/.exec(prompt)?.[1] ?? session.handle;
    const turn: Turn = { handle: session.handle, prompt, sessionId, cwd: session.cwd, fresh };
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
    this.turn(sessionId, prompt, true);
    return { sessionId };
  }
  async send(_serverId: string, sessionId: string, prompt: string) {
    this.turn(sessionId, prompt, false);
  }
  async read(_serverId: string, sessionId: string) {
    const session = this.sessions.get(sessionId)!;
    return { busy: session.busy, asking: false, turnId: session.busy ? 't' : null, items: session.items, cwd: session.cwd };
  }
  private accountTrees(serverId: string) {
    const host = this.list.find(({ id }) => id === serverId)?.host ?? serverId;
    if (!this.trees.has(host)) this.trees.set(host, []);
    return this.trees.get(host)!;
  }
  async shell(serverId: string, _sessionId: string, command: string) {
    if (command.includes('--no-pager')) return { stdout: 'THE PATCH', stderr: '', exitCode: 0, timedOut: false, truncated: false };
    if (command.includes('cksum')) return { stdout: 'same', stderr: '', exitCode: 0, timedOut: false, truncated: false };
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
      if (command.includes('base=$(git_here merge-base')) return response(`${this.head}\n${worktree.head}\n`);
      return response(worktree.head ?? '');
    }
    return { stdout: `${this.head}\n`, stderr: '', exitCode: 0, timedOut: false, truncated: false };
  }
  async worktrees(serverId: string, cwd: string): Promise<GitWorktrees | null> {
    const trees = this.accountTrees(serverId);
    const root = trees.find(({ path }) => cwd === path || cwd.startsWith(path + '/'))?.path ?? '/repo';
    return {
      root,
      truncated: false,
      worktrees: [{ path: '/repo', branch: 'main', head: this.head, bare: false, locked: false, prunable: false }, ...trees.map((t) => ({ ...t }))],
    };
  }
  async addWorktree(serverId: string, _cwd: string, branch: string, directory: string, base?: { head: string; branch: string | null }) {
    const entry: GitWorktree = { path: directory, branch, head: base?.head ?? this.head, bare: false, locked: false, prunable: false };
    this.accountTrees(serverId).push(entry);
  }
  async interrupt() {}
  async rename() {}
}

async function runUntilQuiet(engine: TeamEngine, steps = 40) {
  for (let i = 0; i < steps; i++) {
    await engine.tick();
  }
}

describe('team role presets', () => {
  it('defines the 15 presets in order mapped onto the unchanged 4 workflow roles and retires mobile-developer from selectable lists', () => {
    const allowedRoles = new Set<TeamRole>(['lead', 'developer', 'reviewer', 'tester']);
    expect(TEAM_ROLE_PRESETS).toHaveLength(15);
    expect(new Set(TEAM_ROLE_PRESETS.map((p) => p.id)).size).toBe(15);
    expect(TEAM_ROLE_PRESETS.some((p) => p.id === 'mobile-developer' || p.id === 'desktop-developer')).toBe(false);
    expect(HIRE_GUIDE).not.toContain('mobile-developer');
    expect(HIRE_GUIDE).not.toContain('desktop-developer');
    expect(HIRE_GUIDE).toContain('ios-developer, android-developer, macos-developer, windows-developer');
    expect(HIRE_GUIDE).toContain('Only hire windows-developer when');
    expect(HIRE_GUIDE).toContain('default to macos-developer');

    const byTitle = new Map(TEAM_ROLE_PRESETS.map((p) => [p.title, p]));
    expect([...byTitle.keys()]).toEqual([
      'Lead',
      'Developer',
      'Frontend developer',
      'Backend developer',
      'iOS developer',
      'Android developer',
      'macOS developer',
      'Windows developer',
      'UX designer',
      'Marketing',
      'Technical writer',
      'Researcher',
      'Reviewer',
      'Tester',
      'Release engineer',
    ]);

    for (const preset of TEAM_ROLE_PRESETS) {
      expect(allowedRoles.has(preset.role)).toBe(true);
      expect(preset.title.length).toBeLessThanOrEqual(ROLE_TITLE_MAX);
      expect(preset.group.trim().length).toBeGreaterThan(0);
      expect(preset.duty.trim().length).toBeGreaterThan(0);
      expect(preset.description.trim().length).toBeGreaterThan(0);
      expect(/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(preset.handle)).toBe(true);
    }

    expect(byTitle.get('Lead')!.role).toBe('lead');
    expect(byTitle.get('Reviewer')!.role).toBe('reviewer');
    expect(byTitle.get('Tester')!.role).toBe('tester');
    for (const title of [
      'Developer', 'Frontend developer', 'Backend developer',
      'iOS developer', 'Android developer', 'macOS developer', 'Windows developer',
      'UX designer', 'Marketing', 'Technical writer', 'Researcher', 'Release engineer',
    ]) {
      expect(byTitle.get(title)!.role).toBe('developer');
    }

    const ios = byTitle.get('iOS developer')!;
    expect(ios).toMatchObject({ id: 'ios-developer', group: 'Engineering', handle: 'ios', role: 'developer' });
    expect(ios.duty).toMatch(/iOS/i);
    expect(ios.duty).toMatch(/Swift/i);
    expect(ios.duty).toMatch(/Mac|Simulator/i);

    const android = byTitle.get('Android developer')!;
    expect(android).toMatchObject({ id: 'android-developer', group: 'Engineering', handle: 'android', role: 'developer' });
    expect(android.duty).toMatch(/Android/i);
    expect(android.duty).toMatch(/Kotlin/i);
    expect(android.duty).toMatch(/emulator|device/i);

    const macos = byTitle.get('macOS developer')!;
    expect(macos).toMatchObject({ id: 'macos-developer', group: 'Engineering', handle: 'macos', role: 'developer' });
    expect(macos.duty).toMatch(/macOS/i);
    expect(macos.duty).toMatch(/Swift|AppKit/i);
    expect(macos.duty).toMatch(/Mac/i);

    const windows = byTitle.get('Windows developer')!;
    expect(windows).toMatchObject({ id: 'windows-developer', group: 'Engineering', handle: 'windows', role: 'developer' });
    expect(windows.duty).toMatch(/Windows/i);
    expect(windows.duty).toMatch(/C#|WinUI|WPF/i);
    expect(windows.duty).toMatch(/Windows machine/i);

    const marketing = byTitle.get('Marketing')!;
    expect(marketing.duty).toMatch(/website/i);
    expect(marketing.duty).toMatch(/release material/i);
    expect(marketing.duty).toMatch(/real|implemented/i);
    expect(marketing.duty).toMatch(/ask the user before publishing/i);

    const release = byTitle.get('Release engineer')!;
    expect(release.duty).toMatch(/ask the user before releasing, pushing, or deploying/i);

    const researcher = byTitle.get('Researcher')!;
    expect(researcher.duty).toMatch(/without editing project files by default/i);

    expect(findRolePreset('ios-developer')?.title).toBe('iOS developer');
    expect(findRolePreset('android-developer')?.title).toBe('Android developer');
    expect(findRolePreset('macos-developer')?.title).toBe('macOS developer');
    expect(findRolePreset('windows-developer')?.title).toBe('Windows developer');
    expect(findRolePreset('desktop-developer')).toBeUndefined();
    expect(findRolePreset('ux-designer')?.title).toBe('UX designer');
    expect(findRolePreset('UX Designer')?.id).toBe('ux-designer');
    expect(findRolePreset('ux_designer')?.id).toBe('ux-designer');
    // Retired mobile-developer stays resolvable with unchanged title and duty for legacy callers.
    const legacyMobile = findRolePreset('mobile-developer');
    expect(legacyMobile).toEqual(LEGACY_ROLE_PRESETS[0]);
    expect(legacyMobile).toMatchObject({
      id: 'mobile-developer',
      title: 'Mobile developer',
      role: 'developer',
      handle: 'mobile',
      duty: 'Build native mobile interfaces, client networking, and simulator or device checks',
    });
    expect(findRolePreset('Mobile developer')).toEqual(legacyMobile);
    expect(findRolePreset('unknown')).toBeUndefined();
  });

  it('resolves hires for new platform presets and still accepts legacy mobile-developer without altering its title or duty', () => {
    const lead: TeamMember = { id: 'm1', teamId: 't1', handle: 'lead', role: 'lead', title: 'Lead', duty: 'Lead', serverId: 'claude', cwd: '/repo', paused: false };
    const dev: TeamMember = { id: 'm2', teamId: 't1', handle: 'dev', role: 'developer', duty: 'Code', serverId: 'codex', cwd: '/repo', paused: false };
    const members = [lead, dev];

    expect(resolveHire({ preset: 'ios-developer' }, members, members, lead)).toMatchObject({
      handle: 'ios', role: 'developer', title: 'iOS developer', permanent: true,
    });
    expect(resolveHire({ preset: 'android-developer' }, members, members, lead)).toMatchObject({
      handle: 'android', role: 'developer', title: 'Android developer', permanent: true,
    });
    expect(resolveHire({ preset: 'macos-developer' }, members, members, lead)).toMatchObject({
      handle: 'macos', role: 'developer', title: 'macOS developer', permanent: true,
    });
    expect(resolveHire({ preset: 'windows-developer' }, members, members, lead)).toMatchObject({
      handle: 'windows', role: 'developer', title: 'Windows developer', permanent: true,
    });
    expect(resolveHire({ preset: 'mobile-developer' }, members, members, lead)).toMatchObject({
      handle: 'mobile',
      role: 'developer',
      title: 'Mobile developer',
      duty: 'Build native mobile interfaces, client networking, and simulator or device checks',
      permanent: true,
    });
  });
});

describe('team roles HTTP API and persistence', () => {
  let db: GateSqlite, store: TeamStore;
  let http: HttpServer, origin: string;
  let transport: FakeTransport, engine: TeamEngine;
  const changed = vi.fn();

  beforeEach(async () => {
    db = openSqlite(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    store = createTeamStore(db);
    transport = new FakeTransport(() => ({ say: 'Ok.', actions: [] }));
    engine = new TeamEngine(store, transport, () => {}, { pollInterval: 0, settleTime: 0 });
    const app = express();
    app.use(express.json({ limit: INPUT_BODY_LIMIT }));
    app.use(teamRoutes({ teams: store, recentDirectories: () => [] } as unknown as Database, engine, transport, changed.mockClear()));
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

  const jsonReq = (method: string, path: string, body?: object) =>
    fetch(origin + path, { method, headers: { 'Content-Type': 'application/json' }, ...(body !== undefined && { body: JSON.stringify(body) }) });

  it('exposes presets via GET /teams/roles and GET /teams and includes title and duty in TeamSummary.members', async () => {
    const rolesRes = await fetch(`${origin}/teams/roles`);
    expect(rolesRes.status).toBe(200);
    const rolesBody = await rolesRes.json() as { roles: TeamRolePreset[] };
    expect(rolesBody.roles).toEqual(TEAM_ROLE_PRESETS);

    const createRes = await jsonReq('POST', '/teams', {
      name: 'Launch',
      goal: 'Ship Gate 2.0',
      members: [
        { handle: 'lead', role: 'lead', title: 'Lead', duty: 'Plan and report', serverId: 'claude', cwd: '/repo' },
        { handle: 'designer', role: 'developer', title: 'UX designer', duty: 'Design clear flows', serverId: 'claude', cwd: '/repo' },
        { handle: 'promo', role: 'developer', title: '  宣发与官网  ', duty: 'Build product site', serverId: 'codex', cwd: '/repo' },
        { handle: 'dev', role: 'developer', duty: 'Implement backend', serverId: 'codex', cwd: '/repo' },
      ],
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as { id: string };

    const listRes = await fetch(`${origin}/teams`);
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json() as { teams: TeamSummary[]; roles: TeamRolePreset[] };
    expect(listBody.roles).toEqual(TEAM_ROLE_PRESETS);
    const summary = listBody.teams.find((t) => t.id === created.id)!;
    expect(summary.members).toEqual([
      { id: expect.any(String), handle: 'lead', role: 'lead', title: 'Lead', duty: 'Plan and report', order: 0 },
      { id: expect.any(String), handle: 'designer', role: 'developer', title: 'UX designer', duty: 'Design clear flows', order: 1 },
      { id: expect.any(String), handle: 'promo', role: 'developer', title: '宣发与官网', duty: 'Build product site', order: 2 },
      { id: expect.any(String), handle: 'dev', role: 'developer', duty: 'Implement backend', order: 3 },
    ]);
    expect('title' in summary.members![3]).toBe(false);
  });

  it('validates role title bounds and preserves existing titles when legacy clients omit title on PUT', async () => {
    const baseMembers: TeamMemberInput[] = [
      { handle: 'lead', role: 'lead', duty: 'Lead', serverId: 'claude', cwd: '/repo' },
      { handle: 'designer', role: 'developer', title: 'UX designer', duty: 'Design UI', serverId: 'claude', cwd: '/repo' },
    ];
    expect((await jsonReq('POST', '/teams', {
      name: 'TooLong',
      goal: 'Goal',
      members: [baseMembers[0], { ...baseMembers[1], title: 'x'.repeat(ROLE_TITLE_MAX + 1) }],
    })).status).toBe(400);
    expect((await jsonReq('POST', '/teams', {
      name: 'Multiline',
      goal: 'Goal',
      members: [baseMembers[0], { ...baseMembers[1], title: 'UX\ndesigner' }],
    })).status).toBe(400);
    expect((await jsonReq('POST', '/teams', {
      name: 'NonString',
      goal: 'Goal',
      members: [baseMembers[0], { ...baseMembers[1], title: 123 as unknown as string }],
    })).status).toBe(400);

    const exact40 = 'a'.repeat(ROLE_TITLE_MAX);
    const created = await (await jsonReq('POST', '/teams', {
      name: 'Product',
      goal: 'Build',
      members: [baseMembers[0], { ...baseMembers[1], title: exact40 }],
    })).json() as { id: string };

    const initialRes = await fetch(`${origin}/teams/${created.id}`, { headers: { 'X-Gate-Team-Version': '0' } });
    const initial = await initialRes.json() as TeamDetail & { version: string };
    const [lead, designer] = initial.members;
    expect(designer.title).toBe(exact40);

    // Legacy client saves without sending `title`: existing title MUST NOT be cleared.
    const legacyPut = await jsonReq('PUT', `/teams/${created.id}`, {
      members: [
        { id: lead.id, handle: lead.handle, role: lead.role, duty: lead.duty, serverId: lead.serverId, cwd: lead.cwd },
        { id: designer.id, handle: designer.handle, role: designer.role, duty: 'Design UI and copy', serverId: designer.serverId, cwd: designer.cwd },
      ],
    });
    expect(legacyPut.status).toBe(200);
    const afterLegacy = await (await fetch(`${origin}/teams/${created.id}`, { headers: { 'X-Gate-Team-Version': initial.version } })).json() as {
      delta: boolean; version: string; members?: TeamMember[];
    };
    expect(afterLegacy.delta).toBe(true);
    expect(afterLegacy.members?.find((m) => m.id === designer.id)).toMatchObject({ title: exact40, duty: 'Design UI and copy' });

    // New client explicitly updates title, then clears it with empty string and null.
    const updatePut = await jsonReq('PUT', `/teams/${created.id}`, {
      members: [
        { id: lead.id, handle: lead.handle, role: lead.role, title: 'Lead', duty: lead.duty, serverId: lead.serverId, cwd: lead.cwd },
        { id: designer.id, handle: designer.handle, role: designer.role, title: 'Marketing', duty: 'Launch site', serverId: designer.serverId, cwd: designer.cwd },
      ],
    });
    expect(updatePut.status).toBe(200);
    const afterUpdate = await (await fetch(`${origin}/teams/${created.id}`, { headers: { 'X-Gate-Team-Version': afterLegacy.version } })).json() as {
      delta: boolean; version: string; members?: TeamMember[];
    };
    expect(afterUpdate.members?.find((m) => m.id === designer.id)?.title).toBe('Marketing');

    const clearPut = await jsonReq('PUT', `/teams/${created.id}`, {
      members: [
        { id: lead.id, handle: lead.handle, role: lead.role, title: null, duty: lead.duty, serverId: lead.serverId, cwd: lead.cwd },
        { id: designer.id, handle: designer.handle, role: designer.role, title: '', duty: 'Launch site', serverId: designer.serverId, cwd: designer.cwd },
      ],
    });
    expect(clearPut.status).toBe(200);
    const detail = await (await fetch(`${origin}/teams/${created.id}`)).json() as TeamDetail;
    expect(detail.members.every((m) => !('title' in m))).toBe(true);
  });

  it('keeps existing Mobile developer members and legacy client submissions valid without altering stored data', async () => {
    const legacyDuty = 'Build native mobile interfaces, client networking, and simulator or device checks';
    const createdRes = await jsonReq('POST', '/teams', {
      name: 'LegacyMobile',
      goal: 'Maintain mobile app',
      members: [
        { handle: 'lead', role: 'lead', title: 'Lead', duty: 'Coordinate', serverId: 'claude', cwd: '/repo' },
        { handle: 'mobile', role: 'developer', title: 'Mobile developer', duty: legacyDuty, serverId: 'codex', cwd: '/repo' },
      ],
    });
    expect(createdRes.status).toBe(201);
    const created = await createdRes.json() as { id: string };

    const detail = await (await fetch(`${origin}/teams/${created.id}`)).json() as TeamDetail;
    const mobile = detail.members.find((m) => m.handle === 'mobile')!;
    expect(mobile).toMatchObject({ role: 'developer', title: 'Mobile developer', duty: legacyDuty });

    // Legacy client saving the team keeps Mobile developer title and duty intact.
    const putRes = await jsonReq('PUT', `/teams/${created.id}`, {
      members: [
        { id: detail.members[0].id, handle: 'lead', role: 'lead', title: 'Lead', duty: 'Coordinate', serverId: 'claude', cwd: '/repo' },
        { id: mobile.id, handle: 'mobile', role: 'developer', title: 'Mobile developer', duty: legacyDuty, serverId: 'codex', cwd: '/repo' },
      ],
    });
    expect(putRes.status).toBe(200);
    const afterPut = await (await fetch(`${origin}/teams/${created.id}`)).json() as TeamDetail;
    expect(afterPut.members.find((m) => m.id === mobile.id)).toMatchObject({
      role: 'developer', title: 'Mobile developer', duty: legacyDuty,
    });

    // Presets returned by the API omit mobile-developer and list the 4 new platform roles in order.
    const rolesBody = await (await fetch(`${origin}/teams/roles`)).json() as { roles: TeamRolePreset[] };
    expect(rolesBody.roles.some((r) => r.id === 'mobile-developer' || r.id === 'desktop-developer')).toBe(false);
    expect(rolesBody.roles.slice(2, 8).map((r) => r.id)).toEqual([
      'frontend-developer', 'backend-developer', 'ios-developer', 'android-developer', 'macos-developer', 'windows-developer',
    ]);
  });

  it('upgrades an old database without a team_members.title column and leaves existing titles unset', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gate-team-roles-'));
    try {
      const file = join(dir, 'legacy.sqlite');
      const raw = openSqlite(file);
      raw.exec(`
        CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL, handbook TEXT NOT NULL DEFAULT '', paused INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL);
        CREATE TABLE team_members (
          id TEXT PRIMARY KEY, teamId TEXT NOT NULL, handle TEXT NOT NULL, role TEXT NOT NULL, duty TEXT NOT NULL,
          serverId TEXT NOT NULL, cwd TEXT NOT NULL, model TEXT, effort TEXT, paused INTEGER NOT NULL DEFAULT 0,
          taskId TEXT, sessionId TEXT, removed INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO teams (id, name, goal, handbook, paused, createdAt) VALUES ('t1', 'Legacy', 'Keep old rows', '', 0, 1);
        INSERT INTO team_members (id, teamId, handle, role, duty, serverId, cwd) VALUES ('m1', 't1', 'lead', 'lead', 'Plan', 'claude', '/repo');
        INSERT INTO team_members (id, teamId, handle, role, duty, serverId, cwd) VALUES ('m2', 't1', 'dev', 'developer', 'Code', 'codex', '/repo');
      `);
      raw.close();

      const upgraded = openSqlite(file);
      try {
        const upgradedStore = createTeamStore(upgraded);
        const col = upgraded.prepare("SELECT name FROM pragma_table_info('team_members') WHERE name = 'title'").get();
        expect(col).toBeTruthy();

        const existing = upgradedStore.members('t1');
        expect(existing).toHaveLength(2);
        expect(existing.every((m) => !('title' in m))).toBe(true);

        const added = upgradedStore.addMember('t1', {
          handle: 'designer', role: 'developer', title: 'UX designer', duty: 'Design UI', serverId: 'claude', cwd: '/repo',
        });
        expect(added.title).toBe('UX designer');
        expect(upgradedStore.member('m2')?.title).toBeUndefined();
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('team roles in prompts, hire, and workflow', () => {
  let db: GateSqlite, store: TeamStore;

  beforeEach(() => {
    db = openSqlite(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    store = createTeamStore(db);
  });

  afterEach(() => {
    db.close();
  });

  it('includes member title and duty in member intro and lead roster and sends only changed titles on later turns', () => {
    const team = store.createTeam('Gate', 'Build Gate', [
      { handle: 'lead', role: 'lead', title: 'Lead', duty: 'Coordinate work', serverId: 'claude', cwd: '/repo' },
      { handle: 'maya', role: 'developer', title: 'UX designer', duty: 'Design flows and mockups', serverId: 'claude', cwd: '/repo' },
      { handle: 'sam', role: 'developer', title: 'Marketing', duty: 'Build promo website', serverId: 'codex', cwd: '/repo' },
      { handle: 'rev', role: 'reviewer', duty: 'Review changes', serverId: 'codex', cwd: '/repo' },
    ]);
    const members = store.members(team.id);
    const [lead, maya] = members;
    const task = store.createTask(team.id, 'Redesign onboarding', 40);
    const delivery = store.addDelivery({ teamId: team.id, taskId: task.id, memberId: maya.id, purpose: 'work', event: 'Design onboarding' });

    const designerPrompt = buildPrompt({
      handbook: store.handbook.inbox(maya, delivery),
      team, task, member: maya, members, items: [], doubts: [], delivery, directory: '/repo', branch: null,
      told: {}, settings: '', messages: [], taskMessages: [], taskNumber: () => task.number, machine: () => 'server', otherTasks: [],
    });
    expect(designerPrompt.prompt).toContain('You are @maya, the UX designer (developer) of this team. Duty: Design flows and mockups.');
    expect(designerPrompt.prompt).toContain('- @lead (Lead, server:/repo): Coordinate work');
    expect(designerPrompt.prompt).toContain('- @maya (UX designer, developer, server:/repo): Design flows and mockups');
    expect(designerPrompt.prompt).toContain('- @sam (Marketing, developer, server:/repo): Build promo website');
    expect(designerPrompt.prompt).toContain('- @rev (reviewer, server:/repo): Review changes');

    const leadDelivery = store.addDelivery({ teamId: team.id, taskId: task.id, memberId: lead.id, purpose: 'lead', event: 'Plan' });
    const leadPrompt = buildPrompt({
      handbook: store.handbook.inbox(lead, leadDelivery),
      team, task, member: lead, members, items: [], doubts: [], delivery: leadDelivery, directory: '/repo', branch: null,
      told: {}, settings: '', messages: [], taskMessages: [], taskNumber: () => task.number, machine: () => 'server', otherTasks: [],
    });
    expect(leadPrompt.prompt).toContain('You are @lead, the Lead of this team. Duty: Coordinate work.');
    expect(leadPrompt.prompt).toContain('"preset":"ux-designer|marketing|reviewer|tester|..."');
    expect(leadPrompt.prompt).toContain('ios-developer, android-developer, macos-developer, windows-developer');
    expect(leadPrompt.prompt).toContain('Only hire windows-developer when');
    expect(leadPrompt.prompt).toContain('default to macos-developer');

    store.updateMember(maya.id, { title: 'Product designer' });
    const updatedMembers = store.members(team.id);
    const nextPrompt = buildPrompt({
      handbook: store.handbook.inbox(updatedMembers[0], leadDelivery),
      team, task, member: updatedMembers[0], members: updatedMembers, items: [], doubts: [], delivery: leadDelivery, directory: '/repo', branch: null,
      told: leadPrompt.told, settings: '', messages: [], taskMessages: [], taskNumber: () => task.number, machine: () => 'server', otherTasks: [],
    });
    expect(nextPrompt.prompt).toContain('Member changes:');
    expect(nextPrompt.prompt).not.toContain('@sam (Marketing');
    expect(nextPrompt.prompt).toContain('- Updated @maya (Product designer, developer, server:/repo): Design flows and mockups');
  });

  it('supports preset, custom title, and legacy hire actions while keeping permanent approval and rejecting lead hire', async () => {
    const team = store.createTeam('Site', 'Launch product', [
      { handle: 'lead', role: 'lead', title: 'Lead', duty: 'Coordinate', serverId: 'claude', cwd: '/repo' },
      { handle: 'dev', role: 'developer', duty: 'Code', serverId: 'claude', cwd: '/repo' },
    ]);

    let step = 0;
    const transport = new FakeTransport((turn) => {
      if (turn.handle === 'lead') {
        step++;
        if (step === 1) {
          return {
            say: 'Let us bring in specialists.',
            actions: [
              { type: 'plan', title: 'Launch site', understanding: 'Build and review a promo page' },
              { type: 'hire', preset: 'marketing', duty: 'Build the promo website and ask before publishing' },
              { type: 'hire', preset: 'ux-designer', title: 'Brand designer', duty: 'Create visual layout' },
              { type: 'hire', preset: 'reviewer', duty: 'Review web copy and code' },
              { type: 'hire', role: 'tester', duty: 'Test links and layout' },
              { type: 'hire', role: 'developer', duty: 'Legacy helper' },
              { type: 'hire', preset: 'lead', duty: 'Should be ignored' },
              { type: 'hire', role: 'lead', duty: 'Also ignored' },
            ],
          };
        }
        return { say: 'All set.', actions: [{ type: 'finish' }] };
      }
      return { say: 'Ready.', actions: [] };
    });

    const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 0, settleTime: 0 });
    engine.say(team, 'We need a promo website');
    await runUntilQuiet(engine);

    const parsed = parseReply('```gate-team\n{"say":"Hi","actions":[{"type":"hire","preset":"ux-designer","title":"Visual designer","duty":"Design"}]}\n```', 'lead');
    expect('actions' in parsed && parsed.actions[0]).toMatchObject({ type: 'hire', preset: 'ux-designer', title: 'Visual designer', duty: 'Design' });

    // Reviewer (preset) and tester (legacy) join immediately as task helpers.
    const activeAfterTurn1 = store.members(team.id);
    const rev = activeAfterTurn1.find((m) => m.handle === 'reviewer');
    const tester = activeAfterTurn1.find((m) => m.handle === 'tester');
    expect(rev).toMatchObject({ role: 'reviewer', title: 'Reviewer' });
    expect(rev?.taskId).toBeTruthy();
    expect(tester).toMatchObject({ role: 'tester' });
    expect(tester?.title).toBeUndefined();
    expect(tester?.taskId).toBeTruthy();
    expect(activeAfterTurn1.filter((m) => m.role === 'lead')).toHaveLength(1);

    // Marketing, UX designer (with custom title), and legacy developer all require user approval as permanent hires.
    const questions = store.openQuestions(team.id);
    expect(questions).toHaveLength(3);
    const marketingQ = questions.find((q) => q.payload.hire?.handle === 'marketing')!;
    const designerQ = questions.find((q) => q.payload.hire?.handle === 'designer')!;
    const legacyDevQ = questions.find((q) => q.payload.hire?.handle === 'developer')!;
    expect(marketingQ.text).toContain('@marketing (Marketing)');
    expect(marketingQ.payload.hire).toMatchObject({ role: 'developer', title: 'Marketing' });
    expect(designerQ.text).toContain('@designer (Brand designer)');
    expect(designerQ.payload.hire).toMatchObject({ role: 'developer', title: 'Brand designer' });
    expect(legacyDevQ.text).toContain('@developer (developer)');
    expect(legacyDevQ.payload.hire).toMatchObject({ role: 'developer' });
    expect(legacyDevQ.payload.hire?.title).toBeUndefined();

    // Approve marketing and designer; decline legacy developer.
    engine.answer(marketingQ.id, 'Approve');
    engine.answer(designerQ.id, 'Approve');
    engine.answer(legacyDevQ.id, 'Decline');
    await runUntilQuiet(engine);

    const membersAfterApproval = store.members(team.id);
    const marketing = membersAfterApproval.find((m) => m.handle === 'marketing');
    const designer = membersAfterApproval.find((m) => m.handle === 'designer');
    expect(marketing).toMatchObject({ role: 'developer', title: 'Marketing' });
    expect(marketing?.taskId).toBeUndefined();
    expect(designer).toMatchObject({ role: 'developer', title: 'Brand designer' });
    expect(designer?.taskId).toBeUndefined();
    expect(membersAfterApproval.find((m) => m.handle === 'developer')).toBeUndefined();

    const sysMessages = store.messages(team.id, 100).filter((m) => m.kind === 'system').map((m) => m.text);
    expect(sysMessages.some((t) => t.includes('@marketing joined the team as Marketing'))).toBe(true);
    expect(sysMessages.some((t) => t.includes('@designer joined the team as Brand designer'))).toBe(true);
    expect(sysMessages.some((t) => t.includes('@reviewer joined for this task as Reviewer'))).toBe(true);
    expect(sysMessages.some((t) => t.includes('@tester joined for this task as tester'))).toBe(true);
  });

  it('keeps assignment, review, and final check workflow unchanged for specialized developer-backed titles', async () => {
    const team = store.createTeam('DesignTeam', 'Improve UX', [
      { handle: 'lead', role: 'lead', title: 'Lead', duty: 'Plan and report', serverId: 'claude', cwd: '/repo' },
      { handle: 'maya', role: 'developer', title: 'UX designer', duty: 'Design and implement UI', serverId: 'claude', cwd: '/repo' },
      { handle: 'rev', role: 'reviewer', title: 'Reviewer', duty: 'Review changes', serverId: 'codex', cwd: '/repo' },
      { handle: 'qa', role: 'tester', title: 'Tester', duty: 'Final check', serverId: 'codex', cwd: '/repo' },
    ]);

    const seen: string[] = [];
    let leadTurns = 0;
    const transport = new FakeTransport((turn) => {
      seen.push(turn.handle);
      if (turn.handle === 'lead') {
        leadTurns++;
        if (leadTurns === 1) {
          return {
            say: 'Assigning the UI work to our UX designer.',
            actions: [
              { type: 'plan', title: 'New signup form', understanding: 'Redesign signup form' },
              // Address by role title to verify TeamEngine.find() matches titles cleanly.
              { type: 'assign', key: 'ui', to: 'UX designer', title: 'Redesign signup', detail: 'Update layout and tests' },
            ],
          };
        }
        return { say: 'Signup form redesigned and verified.', actions: [{ type: 'report', text: 'Done.' }] };
      }
      if (turn.handle === 'maya') {
        return { say: 'Finished redesign.', actions: [{ type: 'done', summary: 'Updated signup layout', evidence: ['tests passed'], unverified: [] }] };
      }
      if (turn.handle === 'rev') {
        return { say: 'Looks clean.', actions: [{ type: 'approve', evidence: ['reviewed diff'], unverified: [] }] };
      }
      if (turn.handle === 'qa') {
        return { say: 'Verified end to end.', actions: [{ type: 'approve', evidence: ['ran smoke check'], unverified: [] }] };
      }
      return { say: 'Ok.', actions: [] };
    });

    const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 0, settleTime: 0 });
    engine.say(team, 'Please redesign the signup form');
    await runUntilQuiet(engine);

    expect(seen).toEqual(['lead', 'maya', 'rev', 'qa', 'lead']);
    const [task] = store.tasks(team.id);
    expect(task?.phase).toBe('done');
    const [item] = store.items(task.id);
    expect(item.status).toBe('done');
    expect(item.review).toBe(true);
    expect(store.member(item.assigneeId)?.title).toBe('UX designer');
  });

  it('keeps workflow role priority over custom titles when addressing to:developer and never redirects to a reviewer titled Developer', async () => {
    const team = store.createTeam('PriorityTeam', 'Build safely', [
      { handle: 'lead', role: 'lead', title: 'Lead', duty: 'Plan and report', serverId: 'claude', cwd: '/repo' },
      // Reviewer intentionally listed BEFORE developer and given custom title "Developer".
      { handle: 'rev', role: 'reviewer', title: 'Developer', duty: 'Review code', serverId: 'codex', cwd: '/repo' },
      { handle: 'dev', role: 'developer', duty: 'Implement features', serverId: 'claude', cwd: '/repo' },
      { handle: 'qa', role: 'tester', duty: 'Final check', serverId: 'codex', cwd: '/repo' },
    ]);
    const [, rev, dev] = store.members(team.id);

    let phase: 'normal' | 'paused-dev' = 'normal';
    let leadTurns = 0;
    let pausedLeadTurns = 0;
    const seen: string[] = [];
    const transport = new FakeTransport((turn) => {
      if (phase === 'paused-dev') {
        if (turn.handle === 'lead') {
          pausedLeadTurns++;
          if (pausedLeadTurns === 1) {
            return {
              say: 'Trying to assign.',
              actions: [
                { type: 'plan', title: 'Second task', understanding: 'Check fallback' },
                { type: 'assign', key: 'second', to: 'developer', title: 'Second', detail: 'Should not go to reviewer' },
              ],
            };
          }
          return { say: 'No developer available.', actions: [{ type: 'finish' }] };
        }
        return { say: 'Ok.', actions: [] };
      }
      seen.push(turn.handle);
      if (turn.handle === 'lead') {
        leadTurns++;
        if (leadTurns === 1) {
          return {
            say: 'Assigning to developer.',
            actions: [
              { type: 'plan', title: 'Add flag', understanding: 'Implement flag' },
              { type: 'assign', key: 'flag', to: 'developer', title: 'Add flag', detail: 'Write code and tests' },
            ],
          };
        }
        return { say: 'Flag added.', actions: [{ type: 'report', text: 'Done.' }] };
      }
      if (turn.handle === 'dev') return { say: 'Implemented.', actions: [{ type: 'done', summary: 'Added flag', evidence: ['tests pass'], unverified: [] }] };
      if (turn.handle === 'rev') return { say: 'Reviewed.', actions: [{ type: 'approve', evidence: ['diff ok'], unverified: [] }] };
      if (turn.handle === 'qa') return { say: 'Checked.', actions: [{ type: 'approve', evidence: ['smoke ok'], unverified: [] }] };
      return { say: 'Ok.', actions: [] };
    });

    const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 0, settleTime: 0 });
    engine.say(team, 'Add a feature flag');
    await runUntilQuiet(engine);

    const [task] = store.tasks(team.id);
    const [item] = store.items(task.id);
    expect(item.assigneeId).toBe(dev.id);
    expect(item.assigneeId).not.toBe(rev.id);
    expect(item.review).toBe(true);
    expect(seen).toEqual(['lead', 'dev', 'rev', 'qa', 'lead']);
    expect(task.phase).toBe('done');

    // Even when no unpaused developer exists, to:developer must NOT match a reviewer whose custom title is "Developer".
    store.updateMember(dev.id, { paused: true });
    phase = 'paused-dev';
    engine.say(team, 'Do another dev task');
    await runUntilQuiet(engine);

    const task2 = store.tasks(team.id)[1];
    expect(store.items(task2.id)).toHaveLength(0);
    expect(pausedLeadTurns).toBe(2); // Nudged because no available developer existed.
  });

  it('reserves distinct handles for simultaneous permanent hires and resolves approval-window handle conflicts without dropping hires', async () => {
    const team = store.createTeam('ScaleTeam', 'Expand team', [
      { handle: 'lead', role: 'lead', title: 'Lead', duty: 'Coordinate', serverId: 'claude', cwd: '/repo' },
      { handle: 'dev', role: 'developer', duty: 'Code', serverId: 'claude', cwd: '/repo' },
    ]);

    let leadStep = 0;
    const leadPrompts: string[] = [];
    const transport = new FakeTransport((turn) => {
      if (turn.handle === 'lead') {
        leadPrompts.push(turn.prompt);
        leadStep++;
        if (leadStep === 1) {
          return {
            say: 'Proposing two UX designers.',
            actions: [
              { type: 'plan', title: 'Design hiring', understanding: 'Add two designers' },
              { type: 'hire', preset: 'ux-designer', duty: 'Website design' },
              { type: 'hire', preset: 'ux-designer', duty: 'Mobile design' },
            ],
          };
        }
        if (leadStep === 3) {
          return {
            say: 'Now proposing two marketers.',
            actions: [
              { type: 'hire', preset: 'marketing', duty: 'Product site' },
              { type: 'hire', preset: 'marketing', duty: 'Launch notes' },
            ],
          };
        }
        return { say: 'Noted.', actions: [] };
      }
      return { say: 'Ready.', actions: [] };
    });

    const engine = new TeamEngine(store, transport, () => {}, { pollInterval: 0, settleTime: 0 });
    engine.say(team, 'We need both web and mobile UX designers');
    await runUntilQuiet(engine);

    // Both pending ux-designer proposals must have distinct reserved handles.
    const designQs = store.openQuestions(team.id);
    expect(designQs).toHaveLength(2);
    expect(designQs.map((q) => q.payload.hire?.handle)).toEqual(['designer', 'designer-2']);

    // Approve both sequentially -> both join the permanent roster.
    engine.answer(designQs[0].id, 'Approve');
    engine.answer(designQs[1].id, 'Approve');
    await runUntilQuiet(engine);

    const designers = store.members(team.id).filter((m) => m.title === 'UX designer');
    expect(designers).toHaveLength(2);
    expect(designers.map((m) => ({ handle: m.handle, duty: m.duty, role: m.role }))).toEqual([
      { handle: 'designer', duty: 'Website design', role: 'developer' },
      { handle: 'designer-2', duty: 'Mobile design', role: 'developer' },
    ]);

    // Trigger two simultaneous marketing proposals, then create a handle conflict during the approval window.
    const marketingQs = store.openQuestions(team.id);
    expect(marketingQs).toHaveLength(2);
    expect(marketingQs.map((q) => q.payload.hire?.handle)).toEqual(['marketing', 'marketing-2']);

    // Someone manually adds @marketing before the user approves either proposal.
    store.addMember(team.id, {
      handle: 'marketing', role: 'developer', title: 'Marketing', duty: 'Manual hire', serverId: 'claude', cwd: '/repo',
    });

    // Approving the first proposal must NOT drop it and must NOT steal @marketing-2 from the second open proposal.
    engine.answer(marketingQs[0].id, 'Approve');
    engine.answer(marketingQs[1].id, 'Approve');
    await runUntilQuiet(engine);

    const marketers = store.members(team.id).filter((m) => m.title === 'Marketing');
    expect(marketers.map((m) => ({ handle: m.handle, duty: m.duty }))).toEqual([
      { handle: 'marketing', duty: 'Manual hire' },
      { handle: 'marketing-3', duty: 'Product site' },
      { handle: 'marketing-2', duty: 'Launch notes' },
    ]);

    const sysTexts = store.messages(team.id, 100).filter((m) => m.kind === 'system').map((m) => m.text);
    expect(sysTexts.some((t) => t.includes('@marketing-3 joined the team as Marketing (proposed as @marketing): Product site'))).toBe(true);
    expect(leadPrompts.some((p) => p.includes('joined as @marketing-3 because @marketing was already taken'))).toBe(true);
  });

  it('enforces desktop macOS default, explicit Windows targeting, and iOS-only restrictions during lead hires', async () => {
    // 1. Desktop request without Windows: lead hiring windows-developer is redirected to macOS developer with macOS in duty.
    const desktopTeam = store.createTeam('NotesDesktop', '开发笔记桌面端', [
      { handle: 'lead', role: 'lead', title: 'Lead', duty: 'Coordinate', serverId: 'claude', cwd: '/demo/notes' },
      { handle: 'dev', role: 'developer', duty: 'Code', serverId: 'claude', cwd: '/demo/notes' },
    ]);
    let desktopStep = 0;
    const desktopEngine = new TeamEngine(store, new FakeTransport((turn) => {
      if (turn.handle === 'lead') {
        desktopStep++;
        if (desktopStep === 1) {
          return {
            say: 'Proposing desktop developer.',
            actions: [
              { type: 'plan', title: '桌面端', understanding: '开发笔记桌面端' },
              { type: 'hire', preset: 'windows-developer', duty: '开发笔记桌面端界面' },
            ],
          };
        }
        return { say: 'Done.', actions: [{ type: 'finish' }] };
      }
      return { say: 'Ok.', actions: [] };
    }), () => {}, { pollInterval: 0, settleTime: 0 });
    desktopEngine.say(desktopTeam, '开发笔记桌面端');
    await runUntilQuiet(desktopEngine);

    const desktopQs = store.openQuestions(desktopTeam.id);
    expect(desktopQs).toHaveLength(1);
    expect(desktopQs[0].payload.hire).toMatchObject({
      handle: 'macos',
      role: 'developer',
      title: 'macOS developer',
      duty: '开发笔记桌面端界面（macOS）',
    });

    // 2. Explicit Windows request preserves Windows developer hire.
    const winTeam = store.createTeam('NotesWin', '开发笔记桌面端', [
      { handle: 'lead', role: 'lead', title: 'Lead', duty: 'Coordinate', serverId: 'claude', cwd: '/demo/notes' },
      { handle: 'dev', role: 'developer', duty: 'Code', serverId: 'claude', cwd: '/demo/notes' },
    ]);
    let winStep = 0;
    const winEngine = new TeamEngine(store, new FakeTransport((turn) => {
      if (turn.handle === 'lead') {
        winStep++;
        if (winStep === 1) {
          return {
            say: 'Proposing Windows developer.',
            actions: [
              { type: 'plan', title: 'Windows 版', understanding: '开发笔记 Windows 版' },
              { type: 'hire', preset: 'windows-developer', duty: '开发 Windows 桌面端' },
            ],
          };
        }
        return { say: 'Done.', actions: [{ type: 'finish' }] };
      }
      return { say: 'Ok.', actions: [] };
    }), () => {}, { pollInterval: 0, settleTime: 0 });
    winEngine.say(winTeam, '开发笔记 Windows 版');
    await runUntilQuiet(winEngine);

    const winQs = store.openQuestions(winTeam.id);
    expect(winQs).toHaveLength(1);
    expect(winQs[0].payload.hire).toMatchObject({
      handle: 'windows',
      role: 'developer',
      title: 'Windows developer',
      duty: '开发 Windows 桌面端',
    });

    // 3. iOS-only request blocks android-developer and windows-developer hires and maps legacy mobile-developer to iOS developer.
    const iosTeam = store.createTeam('NotesIOS', '开发笔记 iOS 版', [
      { handle: 'lead', role: 'lead', title: 'Lead', duty: 'Coordinate', serverId: 'claude', cwd: '/demo/notes' },
      { handle: 'dev', role: 'developer', duty: 'Code', serverId: 'claude', cwd: '/demo/notes' },
    ]);
    let iosStep = 0;
    const iosEngine = new TeamEngine(store, new FakeTransport((turn) => {
      if (turn.handle === 'lead') {
        iosStep++;
        if (iosStep === 1) {
          return {
            say: 'Trying platform hires.',
            actions: [
              { type: 'plan', title: 'iOS 版', understanding: '开发笔记 iOS 版' },
              { type: 'hire', preset: 'android-developer', duty: 'Android' },
              { type: 'hire', preset: 'windows-developer', duty: 'Windows' },
              { type: 'hire', preset: 'mobile-developer', duty: '开发 iOS 界面' },
            ],
          };
        }
        return { say: 'Done.', actions: [{ type: 'finish' }] };
      }
      return { say: 'Ok.', actions: [] };
    }), () => {}, { pollInterval: 0, settleTime: 0 });
    iosEngine.say(iosTeam, '开发笔记 iOS 版');
    await runUntilQuiet(iosEngine);

    const iosQs = store.openQuestions(iosTeam.id);
    expect(iosQs).toHaveLength(1);
    expect(iosQs[0].payload.hire).toMatchObject({
      handle: 'ios',
      role: 'developer',
      title: 'iOS developer',
      duty: '开发 iOS 界面',
    });

    // 4. Explicit negation ("只做 macOS，不做 Windows") rejects windows-developer hire (both by preset and custom title).
    const noWinTeam = store.createTeam('NotesMacOnly', '开发笔记桌面端，只做 macOS，不做 Windows', [
      { handle: 'lead', role: 'lead', title: 'Lead', duty: 'Coordinate', serverId: 'claude', cwd: '/demo/notes' },
      { handle: 'dev', role: 'developer', duty: 'Code', serverId: 'claude', cwd: '/demo/notes' },
    ]);
    let noWinStep = 0;
    const noWinEngine = new TeamEngine(store, new FakeTransport((turn) => {
      if (turn.handle === 'lead') {
        noWinStep++;
        if (noWinStep === 1) {
          return {
            say: 'Trying excluded Windows hires.',
            actions: [
              { type: 'plan', title: 'macOS 版', understanding: '开发笔记桌面端，只做 macOS，不做 Windows' },
              { type: 'hire', preset: 'windows-developer', duty: '开发 Windows 桌面端' },
              { type: 'hire', preset: 'developer', title: 'Windows developer', duty: '开发 Windows 客户端' },
              { type: 'hire', role: 'developer', title: 'Windows 开发', duty: '开发 Windows 客户端' },
            ],
          };
        }
        return { say: 'Done.', actions: [{ type: 'finish' }] };
      }
      return { say: 'Ok.', actions: [] };
    }), () => {}, { pollInterval: 0, settleTime: 0 });
    noWinEngine.say(noWinTeam, '开发笔记桌面端，只做 macOS，不做 Windows');
    await runUntilQuiet(noWinEngine);
    expect(store.openQuestions(noWinTeam.id)).toHaveLength(0);

    // 5. Custom title on preset:developer or role:developer cannot sneak Windows developer or retired Mobile developer through.
    const bypassTeam = store.createTeam('NotesBypass', '开发笔记桌面端', [
      { handle: 'lead', role: 'lead', title: 'Lead', duty: 'Coordinate', serverId: 'claude', cwd: '/demo/notes' },
      { handle: 'dev', role: 'developer', duty: 'Code', serverId: 'claude', cwd: '/demo/notes' },
    ]);
    let bypassStep = 0;
    const bypassEngine = new TeamEngine(store, new FakeTransport((turn) => {
      if (turn.handle === 'lead') {
        bypassStep++;
        if (bypassStep === 1) {
          return {
            say: 'Proposing developers with custom titles.',
            actions: [
              { type: 'plan', title: '桌面端', understanding: '开发笔记桌面端' },
              { type: 'hire', preset: 'developer', title: 'Windows developer', duty: '开发 Windows 桌面端' },
              { type: 'hire', role: 'developer', title: 'Mobile developer', duty: '维护跨端工具' },
            ],
          };
        }
        return { say: 'Done.', actions: [{ type: 'finish' }] };
      }
      return { say: 'Ok.', actions: [] };
    }), () => {}, { pollInterval: 0, settleTime: 0 });
    bypassEngine.say(bypassTeam, '开发笔记桌面端');
    await runUntilQuiet(bypassEngine);

    const bypassQs = store.openQuestions(bypassTeam.id);
    expect(bypassQs).toHaveLength(2);
    expect(bypassQs.map((q) => q.payload.hire)).toEqual([
      expect.objectContaining({ handle: 'macos', role: 'developer', title: 'macOS developer', duty: '开发 macOS 桌面端' }),
      expect.objectContaining({ handle: 'developer', role: 'developer', title: 'Developer', duty: '维护跨端工具' }),
    ]);
  });
});
