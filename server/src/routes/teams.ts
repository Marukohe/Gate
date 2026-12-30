import { randomUUID } from 'node:crypto';
import compression from 'compression';
import { Router, type RequestHandler } from 'express';
import { SessionDirectoryRequired } from '../agents/backend.js';
import type { Database } from '../db.js';
import { HttpError } from '../http-error.js';
import { decodeImageInputs } from '../images.js';
import { parseBacklogEntryId, startBacklogEntry } from '../teams/backlog.js';
import type { TeamEngine } from '../teams/engine.js';
import { userHandbookRecords } from '../teams/handbook.js';
import { adjustProjects, proposeTeam } from '../teams/propose.js';
import { ProposalJobs } from '../teams/proposal-jobs.js';
import { visibleSessions } from '../visibility.js';
import { parseRoleTitle, TEAM_ROLE_PRESETS } from '../teams/roles.js';
import type { TeamTransport } from '../teams/transport.js';
import type {
  FullTeamItem, ProposedMember, TeamDelta, TeamHandbookConflict, TeamItem, TeamList, TeamMemberInput, TeamRead, TeamRole, TeamSummary, TeamUpdate,
} from '../types.js';
import { fastHash, filePath, sendCachedJson, text } from './helpers.js';

const roles: TeamRole[] = ['lead', 'developer', 'reviewer', 'tester'];
const MAX_MEMBERS = 20;
const PAGE = 200;
const VERSION = 'X-Gate-Team-Version';
// Keep small fingerprints only. The activity includes live progress that can
// change without a database write, and members include their current sessions.
interface TeamVersion {
  id: string; plan: boolean; seq: number; team: string; members: Record<string, string>; activity: string; backlog: string; waitingSessions: string;
}
const fingerprint = (value: unknown) => fastHash(JSON.stringify(value));

function planItem({ detail: _detail, summary: _summary, evidence: _evidence, unverified: _unverified, ...row }: FullTeamItem): TeamItem {
  return row;
}

function memberInput(value: unknown, allowLeadSession = false): TeamMemberInput {
  const source = (value ?? {}) as Record<string, unknown>;
  const handle = text(source.handle, 'member name', 40).replace(/^@/, '');
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(handle) || ['user', 'gate'].includes(handle.toLowerCase())) {
    throw new Error('Member names use letters, numbers, dashes and underscores.');
  }
  const role = roles.find((entry) => entry === source.role);
  if (!role) throw new Error('Choose a role for every member.');
  const sessionId = allowLeadSession ? source.sessionId : undefined;
  if (sessionId !== undefined) {
    if (role !== 'lead') throw new HttpError(400, 'Only the lead can bring a conversation into a new team.');
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 300 || sessionId.includes('\0')) {
      throw new HttpError(400, 'Choose an existing conversation for the lead.');
    }
  }
  const cwd = filePath(source.cwd);
  if (!cwd.startsWith('/')) throw new Error('Use an absolute working directory');
  const hasTitle = 'title' in source && source.title !== undefined;
  return {
    id: source.id === undefined ? undefined : text(source.id, 'member ID', 100),
    handle, role, ...(sessionId && { sessionId }), ...(hasTitle && { title: parseRoleTitle(source.title) }),
    cwd, duty: typeof source.duty === 'string' ? source.duty.trim().slice(0, 500) : '',
    serverId: text(source.serverId, 'tool connection', 300),
    model: source.model ? text(source.model, 'model', 200) : undefined, effort: source.effort ? text(source.effort, 'reasoning effort', 50) : undefined,
  };
}
function draftMembers(value: unknown, max: number): ProposedMember[] {
  if (!Array.isArray(value) || value.length > max) throw new Error('Invalid proposal members.');
  const members = value.map(row => {
    // A draft may still need a directory or a connection. Creating a team remains strict.
    const member = memberInput({ ...row, cwd: row?.cwd === '' ? '/' : row?.cwd,
      serverId: row?.serverId === '' ? 'pending' : row?.serverId }, true);
    return { ...member, cwd: row.cwd, serverId: row.serverId === '' ? '' : member.serverId, keep: row.keep === true,
      ...(typeof row.reason === 'string' && { reason: row.reason.slice(0, 500) }),
      ...(typeof row.projectKey === 'string' && { projectKey: row.projectKey }) };
  });
  if (new Set(members.map(m => m.handle.toLowerCase())).size !== members.length ||
      members.filter(m => m.role === 'lead').length > 1 || (members.length === max && !members.some(m => m.role === 'lead'))) {
    throw new Error('Keep distinct members and leave room for one lead.');
  }
  return members;
}

function memberList(value: unknown, creating = false) {
  if (!Array.isArray(value) || value.length < 2 || value.length > MAX_MEMBERS) throw new Error('A team needs between 2 and 20 members.');
  const members = value.map(row => memberInput(row, creating));
  if (new Set(members.map(({ handle }) => handle.toLowerCase())).size !== members.length) throw new Error('Every member needs a different name.');
  if (members.filter(({ role }) => role === 'lead').length !== 1) throw new Error('A team needs exactly one lead.');
  return members;
}

export function teamRoutes(db: Database, engine: TeamEngine, transport: TeamTransport, changed: (teamId: string) => void) {
  const router = Router();
  const store = db.teams;
  const changes = store.trackChanges();
  const epoch = randomUUID();
  const versions = new Map<string, TeamVersion>();
  // A second browser opening the same team can reuse its encoded first page.
  let firstPage: { version: string; json: string; etag: string; gzip?: Buffer } | undefined;
  const team = (id: string) => {
    const found = store.team(id);
    if (!found) throw new HttpError(404, 'Team not found.');
    return found;
  };
  router.use('/teams', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get('/teams', (_req, res) => {
    const rosters = store.summaryMembers();
    const open = store.openTasks();
    const running = store.deliveries('sending', 'running');
    const waiting = store.waitingSessions();
    const teams: TeamSummary[] = store.teams().map((entry) => {
      const roster = rosters.get(entry.id) ?? [];
      const members = roster.flatMap(({ id, handle, role, title, duty, removed, taskId }, order) =>
        removed || taskId ? [] : [{ id, handle, role, ...(title ? { title } : {}), ...(duty ? { duty } : {}), order }]);
      const latest = store.latestForUser(entry.id);
      const last = store.lastDirectMessage(entry.id);
      if (last && last.from !== 'user' && last.from !== 'gate') last.handle = roster.find(m => m.id === last.from)?.handle;
      const waitingSessions = waiting.get(entry.id);
      return { ...entry, members,
        ...(latest && { latest: { id: latest.id, kind: latest.kind as 'question' | 'report', text: latest.text.slice(0, 300) } }),
        ...(last && { last }),
        ...(waitingSessions?.length && { waitingSessions }),
        activeTasks: open.filter(t => t.teamId === entry.id).length,
        running: running.filter(d => d.teamId === entry.id).length,
        needsUser: store.openQuestions(entry.id).length + (waitingSessions?.length ?? 0) };
    });
    res.json({ teams, sessions: store.activeSessions(), images: true, backlog: true, leadSession: true, presetDuty: true, roles: TEAM_ROLE_PRESETS } satisfies TeamList);
  });
  router.get('/teams/roles', (_req, res) => {
    res.json({ roles: TEAM_ROLE_PRESETS });
  });
  const servers = async () => (await transport.servers()).map(server => {
    if (!db.getServer(server.id)) return server; // Remote monitors already apply their own visibility rules.
    const { settings, archivedIds } = db.cachedVisibility(server.id);
    return { ...server, sessions: visibleSessions(server.sessions, settings, archivedIds) };
  });
  const jobs = new ProposalJobs({ servers, suggest: transport.suggest?.bind(transport) });
  router.post('/teams/proposals', (req, res) => {
    const goal = text(req.body?.goal, 'team goal', 4000);
    const serverId = req.body.serverId === undefined ? undefined : text(req.body.serverId, 'tool connection', 300);
    res.status(202).json(jobs.start(goal, serverId, draftMembers(req.body.keep ?? [], 6)));
  });
  router.route('/teams/proposals/:job').get((req, res) => {
    const job = jobs.get(req.params.job);
    if (!job) throw new HttpError(404, 'Suggestion expired.');
    res.set('Cache-Control', 'no-store').json(job);
  }).delete((req, res) => {
    const job = jobs.get(req.params.job, true);
    if (!job) throw new HttpError(404, 'Suggestion expired.');
    res.json(job);
  });
  // This endpoint is also used by older clients and checkbox changes. Never start an AI turn here.
  router.post('/teams/proposal', async (req, res) => {
    const goal = text(req.body?.goal, 'team goal', 4000);
    const { projects, previousProjects, members } = req.body;
    const proposal = proposeTeam(await servers(), goal, Array.isArray(projects) ? projects : undefined);
    const result = Array.isArray(projects) && Array.isArray(previousProjects) && Array.isArray(members)
      ? adjustProjects(proposal, goal, previousProjects, draftMembers(members, MAX_MEMBERS)) : proposal;
    // The returned draft must still fit on the next checkbox change, including space for a lead.
    const needsLead = !result.members.some(m => m.role === 'lead');
    if (result.members.length + Number(needsLead) > MAX_MEMBERS) {
      throw new HttpError(400, 'A team can have at most 20 members including the lead. Deselect a repository or remove a member first.');
    }
    res.json(result);
  });
  async function createTeam(name: string, goal: string, members: TeamMemberInput[]) {
    const { serverId, cwd, sessionId } = members.find(m => m.role === 'lead')!;
    if (!sessionId) return store.createTeam(name, goal, members);
    const conflict = () => new HttpError(409, 'This conversation already belongs to a team.');
    const checkAvailable = () => {
      if (store.sessionTaken(serverId, sessionId) || store.sessionOwners().get(serverId)?.has(sessionId)) throw conflict();
    };
    checkAvailable();
    const state = await transport.read(serverId, sessionId).catch(error => {
      // On this endpoint 409 means the conversation was already claimed.
      if (error instanceof SessionDirectoryRequired) throw new HttpError(400, error.message);
      throw error;
    });
    // A Gateway can own teams of its own. Only its monitor carries those marks.
    if (serverId.includes('~')) {
      const server = (await transport.servers()).find(s => s.id === serverId);
      const session = server?.sessions.find(s => s.id === sessionId);
      if (!session || server?.state !== 'connected') throw new HttpError(400, 'Could not verify the conversation on the linked Gate.');
      if (session.teamId) throw conflict();
    }
    if (state.cwd !== cwd) throw new HttpError(400, 'Choose the same working directory as the conversation.');
    if (state.canInput === false) throw new HttpError(400, 'This conversation cannot receive messages.');
    // No native calls inside the transaction. Another request may have bound the
    // session while its details were being read.
    return store.transaction(() => {
      checkAvailable();
      // The parent may still have an old alias from before account migration.
      const displayName = state.remote ? undefined : db.sessionDisplayName(serverId, sessionId);
      const sessionName = displayName ?? (state.name || 'Untitled session');
      const team = store.createTeam(name, goal, members);
      const member = store.members(team.id).find(m => m.role === 'lead')!;
      store.saveSession(member.id, { serverId, cwd, sessionId, told: { adopted: true, leadSession: true } });
      store.addMessage({ teamId: team.id, from: member.id, kind: 'system',
        text: `@${member.handle} continues “${sessionName}” as the team lead.`,
        payload: { leadSession: true, routine: true, serverId, sessionId, sessionName } });
      return team;
    });
  }
  router.post('/teams', async (req, res) => {
    const name = text(req.body?.name, 'team name', 80);
    const goal = text(req.body?.goal, 'team goal', 4000);
    const members = memberList(req.body?.members, true);
    const created = await createTeam(name, goal, members);
    changed(created.id);
    res.status(201).json(created);
  });
  router.get('/teams/:id', compression({ level: 1, threshold: '4kb' }), (req, res) => {
    const found = team(String(req.params.id));
    const before = Number(req.query.before) || undefined;
    const members = store.members(found.id, true);
    const activity = engine.activity(found.id);
    const waitingSessions = store.teamWaitingSessions(found.id);
    const backlog = store.backlog.open(found.id);
    const cursor = req.get(VERSION);
    const plan = !!cursor && req.get('X-Gate-Team-View') === 'plan';
    const since = !before && cursor;
    let version: string | undefined;
    if (since) {
      const previous = versions.get(since);
      const current: TeamVersion = {
        id: found.id, plan, seq: changes.sequence(), team: fingerprint(found), activity: fingerprint(activity), backlog: fingerprint(backlog),
        waitingSessions: fingerprint(waitingSessions),
        members: Object.fromEntries(members.map(m => [m.id, fingerprint(m)])),
      };
      version = fingerprint([epoch, current]);
      versions.delete(version);
      versions.set(version, current);
      if (versions.size > 512) versions.delete(versions.keys().next().value!);
      if (previous?.id === found.id && previous.plan === plan && current.seq - previous.seq <= changes.limit) {
        const rows = current.seq === previous.seq ? undefined : changes.since(found.id, previous.seq);
        const delta: TeamDelta = { delta: true, version, messages: rows?.messages ?? [] };
        if (rows?.tasks.length) delta.tasks = rows.tasks;
        if (rows?.items.length) delta.items = plan ? rows.items.map(planItem) : rows.items;
        if (current.team !== previous.team) delta.team = found;
        if (current.activity !== previous.activity) delta.activity = activity;
        if (current.waitingSessions !== previous.waitingSessions) delta.waitingSessions = waitingSessions;
        if (current.backlog !== previous.backlog) delta.backlog = backlog;
        const changedMembers = members.filter(m => current.members[m.id] !== previous.members[m.id]);
        if (changedMembers.length) delta.members = changedMembers;
        res.json(delta);
        return;
      }
      if (firstPage?.version === version) return sendCachedJson(req, res, firstPage);
    }
    const messages = store.messages(found.id, PAGE + 1, before);
    const hasMore = messages.length > PAGE;
    const tasks = store.tasks(found.id);
    const items = store.teamItems(found.id);
    const detail = { team: found, members, tasks, items: plan ? items.map(planItem) : items,
      messages: hasMore ? messages.slice(1) : messages, questions: store.openQuestions(found.id),
      ...(waitingSessions.length && { waitingSessions }), backlog, activity, hasMore,
      ...(version && { version }) } satisfies TeamRead;
    if (!version) { res.json(detail); return; }
    const entry = { version, json: JSON.stringify(detail), etag: `W/"${version}"` };
    if (entry.json.length <= 2_000_000) firstPage = entry;
    sendCachedJson(req, res, entry);
  });
  router.get('/teams/:id/items/:item', compression({ level: 1, threshold: '4kb' }), (req, res) => {
    const found = team(String(req.params.id));
    const item = store.item(String(req.params.item));
    if (!item || store.task(item.taskId)?.teamId !== found.id) throw new HttpError(404, 'Assignment not found.');
    res.json(item);
  });
  const updateTeam = (requireOriginal: boolean): RequestHandler => (req, res) => {
    const id = String(req.params.id);
    const { name, goal, handbook, handbookBefore, paused, members }: TeamUpdate = req.body ?? {};
    const conflict = store.transaction((): TeamHandbookConflict | undefined => {
      const found = team(id);
      if ((requireOriginal || handbookBefore !== undefined) && typeof handbookBefore !== 'string') {
        throw new HttpError(400, 'Expected the original handbook text.');
      }
      if (handbookBefore !== undefined && handbookBefore !== found.handbook) {
        return { error: 'The handbook changed. No changes were saved.', handbook: found.handbook };
      }
      const list = members === undefined ? undefined : memberList(members);
      // Keep the editor's existing bound, but never silently cut a user's text.
      if (typeof handbook === 'string' && handbook.length > Math.max(20_000, found.handbook.length)) {
        throw new HttpError(400, 'Handbook exceeds the editor limit of 20,000 characters.');
      }
      store.updateTeam(found.id, {
        ...(name !== undefined && { name: text(name, 'team name', 80) }), ...(goal !== undefined && { goal: text(goal, 'team goal', 4000) }),
        ...(typeof handbook === 'string' && { handbook }), ...(typeof paused === 'boolean' && { paused }),
      });
      if (typeof handbook === 'string' && handbook !== found.handbook) {
        for (const note of userHandbookRecords(found.handbook, handbook)) {
          store.addMessage({ teamId: found.id, from: 'gate', kind: 'system', text: note, payload: { routine: true } });
        }
      }
      if (!list) return;
      const current = store.members(found.id).filter(({ taskId }) => !taskId);
      for (const entry of current) if (!list.some(({ id }) => id === entry.id)) store.updateMember(entry.id, { removed: true });
      for (const { id, ...value } of list) {
        if (id && current.some((entry) => entry.id === id)) store.updateMember(id, { ...value, model: value.model, effort: value.effort });
        else store.addMember(found.id, value);
      }
    });
    if (conflict) { res.status(409).json(conflict); return; }
    changed(id);
    if (paused === false) void engine.tick().catch(() => {});
    res.json(store.team(id));
  };
  router.put('/teams/:id', updateTeam(false));
  // A distinct forwarding path makes older peers reject the write instead
  // of silently ignoring handbookBefore and overwriting the current text.
  router.put('/teams/:id/checked', updateTeam(true));
  router.delete('/teams/:id', async (req, res) => {
    const found = team(req.params.id);
    if (engine.activity(found.id).some(({ state }) => state === 'running')) throw new Error('Stop the open tasks before deleting this team.');
    store.deleteTeam(found.id);
    engine.forgetTeam(found.id);
    changed(found.id);
    res.sendStatus(204);
  });
  const optionalText = (value: unknown, name: string, max: number) =>
    value === undefined || value === null || (typeof value === 'string' && !value.trim()) ? '' : text(value, name, max);
  router.get('/teams/:id/images/:image', (req, res) => {
    const found = team(req.params.id);
    const image = store.image(found.id, req.params.image);
    if (!image) throw new HttpError(404, 'Image not found.');
    res.set('Content-Type', image.type);
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, max-age=31536000, immutable');
    res.send(image.data);
  });
  router.post('/teams/:id/messages', (req, res) => {
    const found = team(req.params.id);
    const images = decodeImageInputs(req.body?.images);
    const message = optionalText(req.body?.text, 'message', 20_000);
    if (!message && !images.length) throw new Error('Invalid message');
    const result = engine.say(found, message, {
      taskId: req.body?.taskId ? text(req.body.taskId, 'task ID', 100) : undefined,
      memberIds: Array.isArray(req.body?.memberIds) ? req.body.memberIds.slice(0, 50).map((value: unknown) => text(value, 'member ID', 100)) : undefined,
      images,
    });
    void engine.tick().catch(() => {});
    res.status(201).json(result);
  });
  router.post('/teams/:id/messages/:message/answer', (req, res) => {
    const found = team(req.params.id);
    if (store.message(Number(req.params.message))?.teamId !== found.id) throw new Error('Message not found.');
    const images = decodeImageInputs(req.body?.images);
    const answer = optionalText(req.body?.text, 'answer', 20_000);
    if (!answer && !images.length) throw new Error('Invalid answer');
    engine.answer(Number(req.params.message), answer, images);
    void engine.tick().catch(() => {});
    res.sendStatus(204);
  });
  router.post('/teams/:id/backlog/:entry/start', (req, res) => {
    const found = team(req.params.id);
    const entryId = parseBacklogEntryId(req.params.entry);
    const { created, ...body } = startBacklogEntry(
      store,
      (target, messageText) => engine.say(target, messageText, { publish: false }),
      found,
      entryId,
    );
    if (created) {
      changed(found.id);
      void engine.tick().catch(() => {});
    }
    res.status(created ? 201 : 200).json(body);
  });
  router.post('/teams/:id/backlog/:entry/dismiss', (req, res) => {
    const found = team(req.params.id);
    const entryId = parseBacklogEntryId(req.params.entry);
    store.backlog.dismiss(found.id, entryId);
    changed(found.id);
    res.sendStatus(204);
  });
  router.post('/teams/:id/backlog/:entry/reopen', (req, res) => {
    const found = team(req.params.id);
    const entryId = parseBacklogEntryId(req.params.entry);
    store.backlog.reopen(found.id, entryId);
    changed(found.id);
    res.sendStatus(204);
  });
  router.post('/teams/:id/tasks/:task/stop', async (req, res) => {
    if (store.task(req.params.task)?.teamId !== team(req.params.id).id) throw new Error('Task not found.');
    await engine.cancel(req.params.task);
    res.sendStatus(204);
  });
  router.get('/teams/:id/members/:member/progress', (req, res) => {
    const found = team(req.params.id);
    const member = store.member(req.params.member);
    if (!member || member.teamId !== found.id) throw new HttpError(404, 'Member not found.');
    res.json(engine.memberProgress(found.id, member.id));
  });
  router.put('/teams/:id/members/:member', (req, res) => {
    const found = team(req.params.id);
    if (store.member(req.params.member)?.teamId !== found.id || typeof req.body?.paused !== 'boolean') throw new Error('Member not found.');
    store.updateMember(req.params.member, { paused: req.body.paused });
    changed(found.id);
    if (!req.body.paused) void engine.tick().catch(() => {});
    res.sendStatus(204);
  });
  router.post('/teams/:id/members/:member/new-session', (req, res) => {
    const found = team(req.params.id);
    if (store.member(req.params.member)?.teamId !== found.id) throw new Error('Member not found.');
    engine.renew(req.params.member);
    changed(found.id);
    res.sendStatus(204);
  });
  router.put('/teams/:id/members/:member/session', async (req, res) => {
    const found = team(req.params.id);
    const member = store.member(req.params.member);
    if (member?.teamId !== found.id || member.removed) throw new Error('Member not found.');
    await engine.adopt(member.id, text(req.body?.sessionId, 'session ID', 300));
    changed(found.id);
    res.sendStatus(204);
  });
  return router;
}
