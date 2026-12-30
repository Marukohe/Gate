import { posix } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AccountTeamObserver, AccountYieldHook, ActiveTeamWork } from '../account/manager.js';
import type { DecodedImage } from '../images.js';
import type { Item, MonitorServer, Team, TeamActivity, TeamActivityDoing, FullTeamItem as TeamItem, TeamMember, TeamMemberProgress, TeamMessage, TeamMessageKind, TeamMessagePayload, TeamRole, TeamTask, TeamWorkspace } from '../types.js';
import { DOING_HOLD_MS, inferActivityDoing, isToolRunning, stabilizeDoing } from '../agents/activity.js';
import { applyBacklogActions } from './backlog.js';
import { COMPACT_NOTE, TeamCompactor } from './compact.js';
import { imageCountLabel, planTurnImages } from './images.js';
import { memberRosterDuty, resolveHire, uniqueHandle } from './roles.js';
import { buildPrompt, deliveryTag, hasReplyFence, parseReply, replyBlock, reportToAmend, type TeamAction, type TeamReply } from './protocol.js';
import { checkScope, type Delivery, type MemberWork, type TeamStore } from './store.js';
import { COMPACT_PREFIX } from '../agents/claude/history.js';
import { endpointOf, locksWorktreeContainer, sessionAsking, type TeamTransport, type TurnState } from './transport.js';
import { IntegrationGit, integrationKey, type ConflictResolutionCheck } from './integration.js';
import { restoreWorkspace, sessionFor, TeamCleanup } from './cleanup.js';
import { hiddenTaskWorktree, withWorktreeContainerLock, worktreeContainerOf } from '../worktree-container.js';

const TURN_LIMIT = 40;
const REVIEW_ROUNDS = 3;
const LEAD_DECISIONS = 3;
const FINAL_FAILURE_LIMIT = 6;
const RECHECK_HINT = 'Assign what is needed under new keys, or use say alone to request a fresh independent check. You cannot waive this final check.';
const INCOMPLETE_CHECK_HINT = 'The check may have run. Investigate or assign fixes under new keys. Do not report or repeat the check without the user’s approval.';
const LEAD_ACCEPTED = 'The reviewer did not approve this. The lead accepted it: ';
const POLL_INTERVAL = 3_000;
const ENDPOINT_RETRY = 30_000;
// Tools can take a moment to show an accepted message or its reply in native history.
const SETTLE_TIME = 60_000;
const HISTORY_PAGES = 40;
// Enough for most reviews without crowding out the reviewer's context.
const PATCH_LIMIT = 100_000;
const QUIET_NOTICE = 45 * 60_000;
const ANSWER_HINT = 'Reply in "say"; the member continues with your answer. Change the plan if that is the better way.';

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const short = (text: string, max: number) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
const byUser = ({ kind, text }: Item) => kind === 'user' && !text.startsWith(COMPACT_PREFIX);
// A merge_into can move an older user message into the task, so a high-water mark is insufficient.
const userRequests = (messages: TeamMessage[]) => JSON.stringify(messages.filter(m => m.from === 'user').map(m => m.id));
const teamPrompt = ({ kind, text }: Item) => kind === 'user' && text.startsWith('[team message ');
const said = (items: Item[]) => items.filter(({ kind, text }) => kind === 'assistant' && text.trim()).map(({ text }) => text).join('\n\n');
const MAX_PROGRESS_SAYS = 3;
const MAX_PROGRESS_SAY_CHARS = 200;
const MAX_OBSERVED_ASSISTANTS = 40;

interface ObservedAssistant {
  id: string;
  kind: 'assistant';
  text: string;
}

function scanGateTeamLines(text: string, openFence: number | null): { text: string; openFence: number | null } {
  const kept: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (openFence !== null) {
      const close = line.match(/^[ \t]*(`{3,})[ \t]*$/);
      if (close && close[1].length >= openFence) openFence = null;
      continue;
    }
    const open = line.match(/^[ \t]*(`{3,})gate-team\b/);
    if (open) {
      openFence = open[1].length;
      continue;
    }
    const inline = line.match(/(`{3,})gate-team\b/);
    if (inline && inline.index !== undefined) {
      const before = line.slice(0, inline.index).trimEnd();
      if (before) kept.push(before);
      openFence = inline[1].length;
      continue;
    }
    kept.push(line);
  }
  return { text: kept.join('\n'), openFence };
}

export function stripGateTeamBlocks(text: string): string {
  return scanGateTeamLines(text, null).text;
}

function truncateCodePoints(text: string, max: number): string {
  const chars = [...text];
  if (chars.length <= max) return text;
  return `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

export function extractRecentSays(items: Pick<Item, 'kind' | 'text'>[]): string[] {
  let openFence: number | null = null;
  const says: string[] = [];
  for (const item of items) {
    if (item.kind !== 'assistant') continue;
    const scanned = scanGateTeamLines(item.text, openFence);
    openFence = scanned.openFence;
    const cleaned = scanned.text.replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    says.push(truncateCodePoints(cleaned, MAX_PROGRESS_SAY_CHARS));
  }
  return says.slice(-MAX_PROGRESS_SAYS).reverse();
}

function mergeAssistantItems(prev: ObservedAssistant[], current: ObservedAssistant[]): ObservedAssistant[] {
  if (!current.length) return prev;
  if (!prev.length) return current.slice(-MAX_OBSERVED_ASSISTANTS);
  const firstOverlap = current.findIndex((item) => item.id && prev.some((entry) => entry.id === item.id));
  let merged: ObservedAssistant[];
  if (firstOverlap >= 0) {
    const anchorId = current[firstOverlap].id;
    const prevIndex = prev.findLastIndex((entry) => entry.id === anchorId);
    const currentIds = new Set(current.map((item) => item.id).filter(Boolean));
    const prefix = prev.slice(0, prevIndex).filter((entry) => !entry.id || !currentIds.has(entry.id));
    merged = [...prefix, ...current];
  } else {
    merged = [...prev, ...current];
  }
  return merged.slice(-MAX_OBSERVED_ASSISTANTS);
}

function hasCompleteReplyBlock(items: Pick<ObservedAssistant, 'text'>[]): boolean {
  const joined = items.filter(({ text }) => text.trim()).map(({ text }) => text).join('\n\n').replace(/\r\n/g, '\n');
  return replyBlock(joined) !== undefined;
}

function sliceTurnItems(
  items: Item[],
  busy: boolean,
  priorAssistants: ObservedAssistant[],
): { items: Item[]; endedByUser: boolean } {
  const nextTeam = items.findIndex(teamPrompt);
  const window = nextTeam < 0 ? items : items.slice(0, nextTeam);
  const result: Item[] = [];
  const seenAssistants: ObservedAssistant[] = [];
  for (let i = 0; i < window.length; i++) {
    const item = window[i];
    if (byUser(item)) {
      const assistantsSoFar = priorAssistants.length ? mergeAssistantItems(priorAssistants, seenAssistants) : seenAssistants;
      if (hasCompleteReplyBlock(assistantsSoFar)) {
        return { items: result, endedByUser: true };
      }
      if (!busy) {
        const afterText = said(window.slice(i + 1));
        if (!afterText.includes('```gate-team')) {
          return { items: result, endedByUser: true };
        }
      }
      result.push(item);
      continue;
    }
    if (item.kind === 'assistant') {
      seenAssistants.push({ id: item.id, kind: 'assistant', text: item.text });
    }
    result.push(item);
  }
  return { items: result, endedByUser: false };
}

const isMissingSessionError = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  if (/server not found|gate connection not found/i.test(message)) return false;
  return /\bnot found\b|\b404\b|no such|does not exist|no rollout found|thread not loaded|\bis archived\b|no longer available/i.test(message);
};

// The member's machine or tool is away. The turn has not started, so it can wait.
export class Unavailable extends Error {}

interface Inspection { head: string | null; dirty: boolean; base?: string }
interface Checkout { root: string; head: string; branch: string; status: string; content?: string; logSize: number }
// forward: the branch moved to the merged commit itself, without a merge commit.
interface Merge { before: string; after: string; forward: boolean }
interface Watch {
  next: number; idleSince?: number; note?: string; changedAt: number; stamp: string; lastStamp?: string; quiet?: boolean; asked?: boolean;
  sawPrompt?: boolean; endedByUser?: boolean;
  doing?: TeamActivityDoing; pendingDoing?: TeamActivityDoing; pendingDoingSince?: number;
}
interface MemberProgressRecord {
  teamId: string;
  deliveryId: string;
  items?: ObservedAssistant[];
  says?: string[];
  changedAt?: number;
}

export class TeamEngine {
  private readonly inFlight = new Map<string, Delivery>();
  private readonly compactedDeliveries = new Set<string>();
  private readonly watches = new Map<string, Watch>();
  private readonly progressCache = new Map<string, MemberProgressRecord>();
  private readonly endpoints = new Map<string, string>();
  private readonly missingEndpoints = new Map<string, number>();
  private readonly machines = new Map<string, string>();
  private readonly busySessions = new Map<string, Set<string>>();
  private readonly serverStates = new Map<string, Pick<MonitorServer, 'state' | 'name' | 'error'>>();
  private readonly imageSupport = new Map<string, boolean>();
  private readonly checkouts = new Map<string, Checkout>();
  private readonly gitBusy = new Set<string>();
  private readonly mergeRetry = new Map<string, number>();
  private readonly cleanup: TeamCleanup;
  private readonly compactor: TeamCompactor;
  private lastLookup = 0;
  private nextQuestionCheck = 0;
  private serverLookup?: Promise<MonitorServer[]>;
  private sending = 0;

  constructor(private readonly store: TeamStore, private readonly transport: TeamTransport, private readonly publish: (teamId: string) => void,
    private readonly options: { pollInterval?: number; settleTime?: number; doingHoldMs?: number; compactTokens?: number; accountUpdateYield?: AccountYieldHook } = {}) {
    this.cleanup = new TeamCleanup(store, transport, publish, id =>
      [...this.inFlight.values()].some(d => d.taskId === id));
    this.compactor = new TeamCompactor(options.compactTokens);
    // A message in flight during a restart may or may not have reached its tool.
    for (const delivery of store.deliveries('sending')) {
      if (delivery.superseded) this.stuck(delivery, 'Gate restarted before the superseded final check was acknowledged.', 'uncertain');
      else if (delivery.sessionId) store.updateDelivery(delivery.id, { status: 'running' });
      else this.stuck(delivery, 'Gate restarted while it was starting this turn.');
    }
  }

  get busy() { return this.sending > 0 || this.compactor.busy || this.gitBusy.size > 0 || !!this.cleanup.removing; }

  // Starts due work and returns when that work settles. Overlapping calls never handle the same delivery twice.
  async tick(now = Date.now()) {
    if (!this.inFlight.size && !this.store.hasTeams()) return;
    const errors: unknown[] = [];
    const track = (promise: Promise<void>) => promise.catch((error: unknown) => { errors.push(error); });
    const active = this.store.deliveries('running', 'recheck');
    const work = active.filter(({ id }) => !this.inFlight.has(id) && (this.watches.get(id)?.next ?? 0) <= now)
      .map((delivery) => track(this.exclusive(delivery, () =>
        delivery.status === 'recheck' ? this.recheck(delivery, now) : this.poll(delivery))));
    try {
      await this.learnEndpoints(undefined, now);
      for (const delivery of this.startable(now)) work.push(track(this.exclusive(delivery, () => this.start(delivery))));
      if (now >= this.nextQuestionCheck) work.push(track(this.checkSessionQuestions(now)));
      for (const entry of this.mergeable(now)) work.push(track(this.integrate(entry)));
      work.push(track(this.cleanup.tick(now)));
    } catch (error) {
      errors.push(error);
    }
    await Promise.all(work);
    if (errors.length) throw errors[0];
  }

  private async exclusive(delivery: Delivery, work: () => Promise<boolean | void>) {
    const isRecheck = delivery.status === 'recheck';
    const hadActive = delivery.status === 'sending' || delivery.status === 'running';
    this.inFlight.set(delivery.id, delivery);
    let wake = false;
    try { wake = (await work()) === true; } finally { this.inFlight.delete(delivery.id); }
    const latest = this.store.delivery(delivery.id);
    const stillActive = latest?.status === 'sending' || latest?.status === 'running';
    const didCompact = this.compactedDeliveries.delete(delivery.id);
    if (!isRecheck && !stillActive && (hadActive || didCompact)) {
      const sid = latest?.serverId ?? delivery.serverId ?? this.store.member(delivery.memberId)?.serverId;
      if (sid) this.options.accountUpdateYield?.notifyIdle(sid);
    }
    if (wake) queueMicrotask(() => void this.tick().catch(() => {}));
  }

  // An answer can arrive immediately after restart, before we know which testers
  // are on each machine. Rebuild the whole round from the current plan after lookup.
  private async recheck(delivery: Delivery, now: number) {
    const { id, taskId, teamId } = delivery;
    await this.learnEndpoints(teamId, now);
    if (this.store.delivery(id)?.status !== 'recheck') return;
    const task = this.store.task(taskId);
    const probe = delivery.purpose === 'report' && delivery.itemId;
    const known = new Set(this.endpoints.values());
    if (!probe && task?.phase === 'working' && task.workspaces.some(({ endpoint }) => !known.has(endpoint))) return;
    // Before reusing a review, verify the final tree after all dependencies (including packaging).
    // The durable recheck owns no session. Re-read the plan after the asynchronous Git call.
    const work = probe ? this.store.itemWork(probe) : undefined;
    const approval = work && delivery.replyTo ? this.store.message(delivery.replyTo) : undefined;
    const matches = work && approval?.payload.commit && this.endpoints.get(work.serverId) === work.workspace.endpoint &&
      await new IntegrationGit(this.transport, work).matchesReview(approval.payload.commit).catch(() => false);
    if (this.store.delivery(id)?.status !== 'recheck') return;
    this.store.transaction(() => {
      this.store.updateDelivery(id, { status: 'dropped' });
      if (probe && !matches && this.store.smallReview(probe)?.approval === delivery.replyTo) this.store.setSmall(probe, false);
      const current = this.store.task(taskId);
      if (current?.phase === 'working') this.advance(current, matches ? delivery : undefined);
    });
    this.publish(teamId);
  }

  private async learnEndpoints(teamId?: string, now = Date.now()) {
    const active = teamId ? [] : this.store.deliveries('queued', 'sending', 'running');
    const teams = new Set(teamId ? [teamId] : active.map((delivery) => delivery.teamId));
    const servers = new Set([
      ...active.map(({ memberId }) => this.store.member(memberId)?.serverId),
      ...[...teams].flatMap((id) => this.store.members(id).map(({ serverId }) => serverId)),
    ].filter((id): id is string => !!id));
    const missing = [...servers].filter((id) => !this.endpoints.has(id) && (this.missingEndpoints.get(id) ?? 0) <= now);
    // A long turn can outlive the availability snapshot taken when it started.
    // Share discovery across simultaneous completions and rate-limit queued checks.
    if (!missing.length && !(Date.now() - this.lastLookup >= POLL_INTERVAL &&
        (teamId || active.some(d => d.status === 'queued' && d.checkMessage)))) return;
    await this.lookupServers().catch(() => []);
    for (const id of missing) {
      if (!this.endpoints.has(id)) this.missingEndpoints.set(id, now + ENDPOINT_RETRY);
    }
  }

  private async isSessionArchived(serverId: string, sessionId: string, remote = true) {
    if (!this.transport.isArchived) return false;
    try {
      return Boolean(await this.transport.isArchived(serverId, sessionId, remote));
    } catch {
      return false;
    }
  }

  // A user can chat directly with a member even while the team is paused.
  // Check one shared monitor snapshot without resuming any native sessions.
  private async checkSessionQuestions(now: number) {
    const interval = this.options.pollInterval ?? POLL_INTERVAL;
    this.nextQuestionCheck = now + interval;
    // Give a starting turn's detail read precedence over its monitor snapshot.
    const starting = new Set([...this.inFlight.values()].map(d => d.memberId));
    const bindings = this.store.unobservedSessions().filter(b => !starting.has(b.memberId));
    if (!bindings.length) return;
    const servers = await this.transport.servers(interval).catch(() => undefined);
    if (!servers) return;
    const byId = new Map(servers.map(s => [s.id, s]));
    for (const member of bindings) {
      const server = byId.get(member.serverId);
      // Preserve waits while a machine or tool is temporarily disconnected or still loading.
      if (!server || server.state !== 'connected') continue;
      const session = server.sessions.find(s => s.id === member.sessionId);
      if (session) {
        if (session.state === 'unknown' || session.compacting) continue;
        // Remote monitors already exclude archived sessions; only local snapshots need an archive check here.
        const archived = sessionAsking(session) && await this.isSessionArchived(server.id, session.id, false);
        const asking = !archived && sessionAsking(session);
        if (asking === Boolean(member.waiting)) continue;
        const teamId = this.store.observeSessionQuestion(member.memberId, server.id, session.id, asking);
        if (teamId) this.publish(teamId);
        continue;
      }
      if (!member.waiting) continue;
      // Filtered or truncated lists (or older peers without hasFilters=false) can omit a live hidden session.
      // Confirm with archive visibility and a direct session read before clearing the wait.
      if (server.hasFilters !== false || server.hasMore) {
        const archived = await this.isSessionArchived(server.id, member.sessionId, true);
        if (!archived) {
          let stillAsking = false;
          try {
            stillAsking = (await this.transport.read(server.id, member.sessionId)).asking;
          } catch (error) {
            if (!isMissingSessionError(error)) continue;
          }
          if (stillAsking) continue;
        }
      }
      const teamId = this.store.observeSessionQuestion(member.memberId, server.id, member.sessionId, false);
      if (teamId) this.publish(teamId);
    }
  }

  private lookupServers() {
    this.lastLookup = Date.now();
    this.serverLookup ??= this.transport.servers().then((servers) => {
      this.serverStates.clear();
      this.busySessions.clear();
      for (const server of servers) this.remember(server);
      return servers;
    }).finally(() => { this.serverLookup = undefined; });
    return this.serverLookup;
  }

  private sameMachine(a: string, b: string) {
    if (a === b) return true;
    const ea = this.endpoints.get(a), eb = this.endpoints.get(b);
    return !!ea && ea === eb;
  }

  private remember(server: MonitorServer) {
    const endpoint = endpointOf(server);
    this.endpoints.set(server.id, endpoint);
    this.missingEndpoints.delete(server.id);
    this.machines.set(server.id, server.name);
    this.busySessions.set(server.id, new Set(server.sessions.filter(s => s.state === 'running' || s.state === 'waiting').map(s => s.id)));
    this.serverStates.set(server.id, { state: server.state, name: server.name, error: server.error });
    if (server.supportsImages !== undefined) this.imageSupport.set(server.id, server.supportsImages);
  }

  private startable(now: number) {
    for (const delivery of this.store.deliveries('queued')) {
      if (!this.dropRemovedTurn(delivery)) this.moveQueuedCheck(delivery);
    }
    const allQueued = this.store.deliveries('queued');
    for (const delivery of allQueued) {
      if (!delivery.priority || this.inFlight.has(delivery.id)) continue;
      const team = this.store.team(delivery.teamId), member = this.store.member(delivery.memberId);
      if (team && member && !team.paused && !member.paused) this.compactor.preempt(delivery.memberId);
    }
    const starting = allQueued.filter(({ id }) => this.inFlight.has(id));
    // A cancelled send still holds the member until its acknowledgement and interrupt settle.
    // A recheck only reads machine or Git information and never owns the member's session.
    const cancelling = [...this.inFlight.values()].filter(({ id, purpose, status }) =>
      status !== 'recheck' && (purpose === 'accept' || purpose === 'work' || purpose === 'review' || purpose === 'report') && this.store.delivery(id)?.status === 'dropped');
    const active = [...this.store.deliveries('sending', 'running'), ...starting, ...cancelling];
    const blockedUserMembers = new Set<string>();
    const chosen: Delivery[] = [];
    const defer = (delivery: Delivery) => { if (delivery.priority) blockedUserMembers.add(delivery.memberId); };
    for (const delivery of allQueued) {
      if (this.inFlight.has(delivery.id)) continue;
      if (this.cleanup.removing === delivery.taskId) { defer(delivery); continue; }
      const team = this.store.team(delivery.teamId);
      const member = this.store.member(delivery.memberId);
      if (!team || !member || team.paused || member.paused) { defer(delivery); continue; }
      const task = this.store.task(delivery.taskId);
      // Stopping drops all existing deliveries. Later questions may be answered without reopening the task.
      if (!task || (task.phase === 'cancelled' && delivery.purpose !== 'lead' && delivery.purpose !== 'chat')) {
        this.store.updateDelivery(delivery.id, { status: 'dropped' });
        continue;
      }
      // Keep a member's user-triggered turns strictly in order: never let a later turn overtake a blocked earlier one.
      if (blockedUserMembers.has(delivery.memberId)) continue;
      if (this.shouldYieldForUpdate(member.serverId, delivery)) { defer(delivery); continue; }
      if ((this.watches.get(delivery.id)?.next ?? 0) > now) { defer(delivery); continue; }
      if (this.reportHeld(delivery)) { defer(delivery); continue; }
      if (delivery.purpose === 'accept' && this.store.pendingCheckDecision(member.id)) { defer(delivery); continue; }
      const busy = [...active, ...chosen].filter(({ teamId }) => teamId === delivery.teamId);
      // A member has one session in the team, so turns wait for each other.
      if (busy.some((other) => other.memberId === member.id)) { defer(delivery); continue; }
      // Turns that build or change files take turns in a shared workspace.
      if (this.exclusiveUse(delivery) && busy.some((other) => other.taskId === delivery.taskId && this.exclusiveUse(other) &&
        this.sharesFiles(task, other, member) && !this.separateWork(task, delivery, other, member))) { defer(delivery); continue; }
      if (delivery.purpose === 'work' && !this.readOnly(delivery) &&
          this.store.items(task.id).some((item) => item.id !== delivery.itemId && item.assigneeId === member.id && item.files &&
            (['review', 'merging', 'conflict'].includes(item.status) ||
              (item.status === 'working' && (this.store.itemWork(item.id) || item.base))))) { defer(delivery); continue; }
      const pendingTurns = [...starting, ...chosen].filter(({ taskId }) => taskId === task.id).length;
      if (task.turns + pendingTurns >= task.turnLimit) {
        if (task.turns >= task.turnLimit && !this.store.openMessages(task.id, 'question').some(({ payload }) => payload.budget)) {
          this.post(task, 'gate', 'question', `This task has used ${task.turns} turns. Should the team continue?`,
            { to: 'user', payload: { open: true, budget: true, options: ['Continue', 'Stop the task'] } });
        }
        defer(delivery);
        continue;
      }
      chosen.push(delivery);
    }
    return chosen;
  }

  // Only a persisted, singly addressed user message grants permission to start work.
  private directRequest(delivery: Delivery, member: TeamMember) {
    if (delivery.purpose !== 'chat' || delivery.itemId || !delivery.replyTo || member.role === 'lead' ||
        (member.taskId && member.taskId !== delivery.taskId)) return;
    const source = this.store.message(delivery.replyTo);
    if (source?.kind === 'message' && source.from === 'user' && source.teamId === delivery.teamId &&
        source.taskId === delivery.taskId && source.to === member.id && !source.payload.asked) return source;
  }

  // A direct chat may add work, including after a clarification or a retry. Hold an existing
  // report until the answer is known, even if the lead already started composing it.
  private reportHeld(delivery: Delivery) {
    if (delivery.purpose !== 'report') return false;
    return this.store.deliveries('queued', 'sending', 'running').some((other) =>
      other.taskId === delivery.taskId && (other.purpose === 'chat' || other.superseded)) ||
      this.store.openMessages(delivery.taskId, 'question').length > 0;
  }

  private dropRemovedTurn(delivery: Delivery) {
    const member = this.store.member(delivery.memberId);
    if (!member?.removed || this.store.delivery(delivery.id)?.status !== 'queued') return false;
    const task = this.store.task(delivery.taskId)!;
    const reason = `@${member.handle} was removed from the team.`;
    if ((delivery.purpose === 'accept' && task.phase === 'accepting') || this.directRequest(delivery, member)) {
      this.stuck(delivery, reason);
      return true;
    }
    this.store.transaction(() => {
      this.store.updateDelivery(delivery.id, { status: 'dropped' });
      this.watches.delete(delivery.id);
      const source = delivery.replyTo && this.store.message(delivery.replyTo);
      if (source && source.kind === 'ask') this.resume(task, source, member.id, reason);
      this.advance(task);
    });
    this.publish(task.teamId);
    return true;
  }

  private exclusiveUse(delivery: Delivery) { return delivery.purpose === 'accept' || (delivery.purpose === 'work' && !this.readOnly(delivery)); }
  private separateWork(task: TeamTask, delivery: Delivery, other: Delivery, member: TeamMember) {
    if (delivery.purpose !== 'work' || other.purpose !== 'work') return false;
    const otherMember = this.store.member(other.memberId);
    const workspace = this.workspaceOf(task, member) ?? (otherMember && this.workspaceOf(task, otherMember));
    return !!workspace?.branch && ![delivery, other].some(({ itemId }) =>
      itemId && this.store.item(itemId)?.base && !this.store.itemWork(itemId));
  }
  private readOnly({ purpose, itemId }: Delivery) { return purpose === 'work' && !!itemId && this.store.item(itemId)?.files === false; }
  private sharesFiles(task: TeamTask, other: Delivery, member: TeamMember) {
    const owner = this.store.member(other.memberId);
    const mine = this.endpoints.get(member.serverId), theirs = owner && this.endpoints.get(owner.serverId);
    if (mine && theirs && mine !== theirs) return false;
    // Until the other turn has its workspace, assume it is the same one. Waiting is always safe.
    const workspace = owner && task.workspaces.find((entry) => entry.endpoint === theirs && this.inside(owner.cwd, entry.root));
    return !workspace || other.purpose === 'accept' || this.inside(member.cwd, workspace.root);
  }

  // --- User input -------------------------------------------------------------------------------------------------

  say(team: Team, text: string, options: { taskId?: string; memberIds?: string[]; images?: DecodedImage[]; publish?: boolean } = {}) {
    const task = options.taskId ? this.store.task(options.taskId) : undefined;
    if (options.taskId && task?.teamId !== team.id) throw new Error('Task not found.');
    const members = this.activeMembers(team.id, task?.id);
    const lead = this.lead(members);
    const targets = options.memberIds?.length ? members.filter(({ id }) => options.memberIds!.includes(id)) : [lead];
    if (options.memberIds?.some((id) => !targets.some((target) => target.id === id))) throw new Error('Member not found.');
    const images = options.images ?? [];
    const display = text || (images.length ? `(attached ${imageCountLabel(images.length)})` : '');
    const several = targets.length > 1 ? targets.map(({ handle }) => `@${handle}`).join(', ') : '';
    const { message, taskId } = this.store.transaction(() => {
      const current = task ?? this.store.createTask(team.id, text, TURN_LIMIT, images.length ? imageCountLabel(images.length) : '');
      const message = this.post(current, 'user', 'message', text, several ? { payload: { asked: targets.map(({ id }) => ({ id })) } } : { to: targets[0].id }, images);
      for (const target of targets) if (target.id !== lead.id) {
        this.deliver(current, target, 'chat', `The user wrote to ${several ? `${several}. Answer for yourself` : 'you directly'}:\n"""\n${display}\n"""`, { replyTo: message.id, priority: 1 });
      }
      if (several) {
        this.deliver(current, lead, 'lead', `The user wrote to ${several}:\n"""\n${display}\n"""\nThe others got the message and answer for themselves; do not ask them again. ` +
          (targets.includes(lead) ? 'Answer for yourself and finish. Assign work only if the message asks for work.'
            : 'Arrange any requested work. For a question, use finish with empty "say" and let the addressed members answer.'), { replyTo: message.id, priority: 1 });
      } else if (targets.includes(lead)) {
        const others = this.otherTasks(current);
        if (task) this.addToTask(current, lead, text, message.id, images.length);
        else this.deliver(current, lead, 'lead', `This is a new request.${others.length ? ' If it continues one of the other tasks, use merge_into with that task number and nothing else.' : ''} State your understanding and start.`,
        { replyTo: message.id, priority: 1 });
      }
      return { message, taskId: current.id };
    });
    if (options.publish !== false) this.publish(team.id);
    return { message, taskId };
  }

  // Group replies can answer a lead's clarification, but cannot waive a failed final check.
  private addToTask(task: TeamTask, lead: TeamMember, text: string, replyTo?: number, imageCount = 0) {
    const display = text || (imageCount ? `(attached ${imageCountLabel(imageCount)})` : '');
    const notes: string[] = [];
    for (const question of this.store.openMessages(task.id, 'question')) {
      if (question.from !== lead.id || question.payload.hire) {
        notes.push(`Still waiting for the user's answer: ${short(question.text, 500)}`);
        if (this.disputed(question)) notes.push('Only choosing "Accept the result" on that question waives the failed check.');
        continue;
      }
      this.settle(question, text ? short(text, 300) : '');
      notes.push(`This was open when they wrote, so read their message as the answer: ${short(question.text, 1000)}`);
      if (replyTo && question.payload.replyTo) {
        const message = this.store.message(replyTo);
        if (message) this.store.updateMessage(replyTo, { payload: { ...message.payload, replyTo: question.payload.replyTo } });
      }
    }
    this.deliver(task, lead, 'lead', [`The user added to this task:\n"""\n${display}\n"""`, ...notes, 'Adjust the plan if needed.'].join('\n'), { replyTo, priority: 1 });
  }
  // Repeatedly failed final checks keep the lead's next turn back until the user decides.
  private disputed({ payload }: TeamMessage) {
    const held = payload.deliveryId ? this.store.delivery(payload.deliveryId) : undefined;
    return held?.status === 'dropped' && held.purpose === 'lead';
  }

  answer(messageId: number, text: string, images: DecodedImage[] = []) {
    const message = this.store.message(messageId);
    const task = message?.taskId ? this.store.task(message.taskId) : undefined;
    if (!message || !task || message.kind !== 'question' || !message.payload.open) throw new Error('This question is already settled.');
    const { payload } = message;
    const delivery = payload.deliveryId ? this.store.delivery(payload.deliveryId) : undefined;
    // Older databases may retain a retry question even after the task has moved on.
    const obsolete = delivery && this.obsoleteFinalTurn(task, delivery);
    if (delivery && obsolete && !this.uncertainCheck(message, delivery)) {
      this.store.transaction(() => {
        this.retireFinalFailure(message, delivery);
        this.advance(task);
      });
      this.publish(task.teamId);
      throw new Error('This question is already settled.');
    }
    const display = text || (images.length ? `(attached ${imageCountLabel(images.length)})` : '');
    let toInterrupt: Delivery[] = [];
    let stoppedServers = new Set<string>();
    this.store.transaction(() => {
      this.settle(message, text);
      const answer = this.post(task, 'user', 'answer', text, { to: message.from, itemId: message.itemId, payload: { replyTo: message.id } }, images);
      const chosen = payload.options?.indexOf(text) ?? -1;
      if (payload.budget) {
        if (chosen === 1) stoppedServers = this.cancelTask(task); else this.store.updateTask(task.id, { turnLimit: task.turns + TURN_LIMIT });
      } else if (payload.hire) {
        const joined = chosen === 0 ? this.hire(task, payload.hire, true) : undefined;
        const renamed = joined && joined.handle !== payload.hire.handle
          ? ` (joined as @${joined.handle} because @${payload.hire.handle} was already taken)`
          : '';
        this.deliver(task, this.lead(this.activeMembers(task.teamId, task.id)), 'lead',
          `The user answered your hiring proposal for @${payload.hire.handle}: ${display}${renamed}`, { priority: 1 });
      } else if (payload.mergeId) {
        const work = this.store.work(payload.mergeId);
        if (work?.merge) {
          if (text === 'Try again') this.store.updateWork(work.id, { merge: { ...work.merge, paused: false } });
          else this.deliver(task, this.lead(this.activeMembers(task.teamId, task.id)), 'lead',
            `Integration is waiting on [${this.store.item(work.itemId)?.key}]: ${message.text}\nThe user decided: ${display}\nReassign the item or drop it from the plan.`,
            { replyTo: message.id, priority: 1 });
        }
      } else if (payload.deliveryId) {
        const lead = this.lead(this.activeMembers(task.teamId, task.id));
        const member = delivery && this.store.member(delivery.memberId);
        const item = delivery?.itemId ? this.store.item(delivery.itemId) : undefined;
        const source = delivery?.replyTo ? this.store.message(delivery.replyTo) : undefined;
        const asked = delivery?.purpose === 'chat' && source?.kind === 'ask' ? source : undefined;
        const retry = chosen === 0 && text === 'Try again';
        if (delivery && obsolete) {
          // A peer rejected or work was added. Never send the old handoff again.
          // An explicit retry releases the current plan for a fresh check in advance().
          this.store.updateDelivery(delivery.id, { status: retry && task.phase === 'working' ? 'recheck' : 'dropped' });
          if (!retry && task.phase === 'working') {
            if (!this.unfinished(task).length) this.store.updateTask(task.id, { phase: 'accepting' });
            this.deliver(task, lead, 'lead', `${message.text}\nThe user decided: ${display}\n${INCOMPLETE_CHECK_HINT}`, { priority: 1 });
          }
        } else if (retry && delivery && member && !member.removed) {
          // A retry of the held lead turn authorizes a fresh round after that turn.
          // The original failed delivery can still be retried directly as before.
          if (task.phase === 'accepting' && this.disputed(message)) this.store.updateTask(task.id, { phase: 'working' });
          this.deliver(task, member, delivery.purpose, delivery.event, { itemId: delivery.itemId, replyTo: delivery.replyTo, checkEndpoint: delivery.checkEndpoint, priority: 1 });
        } else if (retry && delivery?.purpose === 'accept' && member?.removed) {
          this.stuck(delivery, `@${member.handle} was removed from the team.`);
        } else if (chosen === 2 && item?.status === 'working') {
          this.integrateApproved(item, ['The reviewer did not approve this. The user accepted it.']);
        } else if (this.disputed(message) && !this.unfinished(task).length) {
          // Only the user can overrule the final check, so the lead may report now.
          const accepted = chosen === 2 && text === 'Accept the result';
          if (accepted) this.store.updateTask(task.id, { phase: 'reporting' });
          this.deliver(task, lead, 'lead', accepted ? 'The user accepted the result although the final check failed. Report it, and name what the check found.'
            : `${message.text}\nThe user decided: ${display}\nAssign fixes under new keys. Only the user can accept a failed check.`, { priority: 1 });
        } else if (delivery?.purpose === 'accept' && task.phase === 'accepting') {
          toInterrupt = this.dropFinalTurns(task.id, delivery.id);
          // Old failure questions and uncertain sends both leave the check incomplete.
          // Stay in accepting: working would retry on idle, reporting would waive the check.
          this.deliver(task, lead, 'lead', `@${member?.handle ?? 'A member'} could not finish the acceptance check: ${message.text}\nThe user decided: ${display}\n${INCOMPLETE_CHECK_HINT}`, { priority: 1 });
        } else if (asked?.payload.open) {
          this.failedAnswer(task, lead, asked, delivery!.memberId, `${message.text}\nThe user decided: ${display}`, 1);
        } else {
          this.deliver(task, lead, 'lead', `@${member?.handle ?? 'A member'} could not finish a turn: ${message.text}\nThe user decided: ${display}\nAdjust the plan.`, { itemId: delivery?.itemId, priority: 1 });
        }
      } else {
        const asker = this.store.member(message.from) ?? this.lead(this.activeMembers(task.teamId, task.id));
        const item = message.itemId ? this.store.item(message.itemId) : undefined;
        const purpose = asker.role === 'lead' ? 'lead' : item && item.assigneeId === asker.id && ['working', 'conflict'].includes(item.status) ? 'work' : 'chat';
        this.deliver(task, asker, purpose, `You asked the user: ${message.text}\nThe user answered: ${display}`,
          { itemId: message.itemId, replyTo: purpose === 'chat' ? payload.replyTo ?? answer.id : message.id, priority: 1 });
      }
      this.advance(this.store.task(task.id)!);
    });
    this.publish(task.teamId);
    if (toInterrupt.length) {
      for (const d of toInterrupt) {
        const sid = d.serverId ?? this.store.member(d.memberId)?.serverId;
        if (sid) stoppedServers.add(sid);
      }
      void this.interruptDeliveries(toInterrupt).finally(() => {
        for (const sid of stoppedServers) this.options.accountUpdateYield?.notifyIdle(sid);
      });
    } else {
      for (const sid of stoppedServers) this.options.accountUpdateYield?.notifyIdle(sid);
    }
  }

  async cancel(taskId: string) {
    const task = this.store.task(taskId);
    if (!task || ((task.phase === 'cancelled' || task.phase === 'done') && !this.pending(task).length)) return;
    const running = this.store.deliveries('running').filter((delivery) => delivery.taskId === taskId);
    const stoppedServers = this.store.transaction(() => this.cancelTask(task));
    this.publish(task.teamId);
    await this.interruptDeliveries(running);
    this.nextQuestionCheck = 0;
    for (const sid of stoppedServers) this.options.accountUpdateYield?.notifyIdle(sid);
  }
  private interruptDeliveries(deliveries: Delivery[]) {
    return Promise.allSettled(deliveries.map(async (delivery) => {
      if (delivery.purpose === 'review' || delivery.purpose === 'report') return this.interruptCancelledSend(delivery);
      const { serverId, sessionId } = delivery;
      if (!serverId || !sessionId) return;
      const { turnId, asking } = await this.transport.read(serverId, sessionId);
      if (!asking) this.sessionQuestion(delivery, false);
      if (turnId) await this.transport.interrupt(serverId, sessionId, turnId);
    }));
  }
  private cancelTask(task: TeamTask) {
    const stoppedServers = new Set<string>();
    for (const delivery of this.store.deliveries('queued', 'sending', 'running', 'recheck')) {
      if (delivery.taskId !== task.id) continue;
      if (delivery.status === 'sending' || delivery.status === 'running') {
        const sid = delivery.serverId ?? this.store.member(delivery.memberId)?.serverId;
        if (sid) stoppedServers.add(sid);
      }
      this.store.updateDelivery(delivery.id, { status: 'dropped' });
    }
    for (const item of this.store.items(task.id)) if (item.status !== 'done') this.store.updateItem(item.id, { status: 'dropped' });
    for (const work of this.store.taskWork(task.id)) if (work.active) this.store.updateWork(work.id, { active: false,
      merge: work.merge && { ...work.merge, paused: false } });
    this.store.updateTask(task.id, { phase: 'cancelled', finishedAt: Date.now() });
    for (const kind of ['question', 'doubt', 'ask'] as const) for (const message of this.store.openMessages(task.id, kind)) {
      // Stopping the task cannot confirm whether the tool is still running.
      const failed = message.payload.deliveryId && this.store.delivery(message.payload.deliveryId);
      if (failed && this.uncertainCheck(message, failed)) continue;
      this.settle(message, 'Task stopped');
    }
    this.closeBlocked(task.id);
    this.post(task, 'gate', 'system', 'The task was stopped. Finished work stays on its branch.', { payload: { workspaces: task.workspaces } });
    return stoppedServers;
  }

  // Gives a member a new session, for example when the native one was deleted.
  renew(memberId: string) {
    this.settled(memberId);
    this.store.forgetSession(memberId);
    this.progressCache.delete(memberId);
  }

  // Lets a session the user already works in take a member's place, with everything it knows.
  async adopt(memberId: string, sessionId: string) {
    const { serverId, cwd } = this.store.member(memberId)!;
    const taken = () => { if (this.store.sessionTaken(serverId, sessionId, memberId)) throw new Error('This session already belongs to another member.'); };
    taken();
    const state = await this.transport.read(serverId, sessionId);
    if (state.cwd !== cwd) throw new Error(`This session works in ${state.cwd ?? 'an unknown directory'}. Give the member the same directory first.`);
    this.settled(memberId);
    taken();
    this.store.saveSession(memberId, { serverId, cwd, sessionId, told: { adopted: true } });
    this.progressCache.delete(memberId);
    this.nextQuestionCheck = 0;
  }

  forgetTeam(teamId: string) {
    for (const [memberId, record] of this.progressCache) {
      if (record.teamId === teamId) this.progressCache.delete(memberId);
    }
  }

  memberProgress(teamId: string, memberId: string): TeamMemberProgress {
    const active = this.store.deliveries('sending', 'running')
      .find((delivery) => delivery.teamId === teamId && delivery.memberId === memberId)
      ?? this.store.deliveries('queued')
        .find((delivery) => delivery.teamId === teamId && delivery.memberId === memberId && !!this.compactor.activity(delivery.id));
    const record = this.progressCache.get(memberId);
    if (active) {
      if (!record || record.deliveryId !== active.id) return {};
      return {
        ...(record.says !== undefined && { says: [...record.says] }),
        ...(record.changedAt !== undefined && { changedAt: record.changedAt }),
      };
    }
    if (!record || record.teamId !== teamId) return {};
    return {
      ...(record.says !== undefined && { says: [...record.says] }),
      ...(record.changedAt !== undefined && { changedAt: record.changedAt }),
    };
  }
  private settled(memberId: string) {
    if ([...this.inFlight.values()].some((delivery) => delivery.memberId === memberId) ||
        this.store.deliveries('sending', 'running').some((delivery) => delivery.memberId === memberId)) {
      throw new Error('Wait until the member has finished its turn.');
    }
  }

  activity(teamId: string): TeamActivity[] {
    const team = this.store.team(teamId);
    const deliveries = this.store.deliveries('queued', 'sending', 'running').filter((delivery) => delivery.teamId === teamId);
    const active = deliveries.filter((entry) => entry.status !== 'queued' || !!this.compactor.activity(entry.id));
    const activeByMember = new Map<string, Delivery>();
    for (const entry of active) activeByMember.set(entry.memberId, entry);
    const queuedByMember = new Map<string, Delivery[]>();
    for (const entry of deliveries) {
      if (entry.status !== 'queued' || this.compactor.activity(entry.id)) continue;
      const list = queuedByMember.get(entry.memberId) ?? [];
      list.push(entry);
      queuedByMember.set(entry.memberId, list);
    }
    return deliveries.map((delivery) => {
      const compact = this.compactor.activity(delivery.id);
      const running = delivery.status !== 'queued' || !!compact;
      const watch = this.watches.get(delivery.id);
      return {
        memberId: delivery.memberId, taskId: delivery.taskId, itemId: delivery.itemId, state: running ? 'running' : 'queued',
        note: compact ? COMPACT_NOTE
          : watch?.asked ? 'is waiting for an answer inside the session'
          : running ? watch?.note
          : this.waitingNote(delivery, team, activeByMember.get(delivery.memberId), queuedByMember.get(delivery.memberId) ?? [], active),
        ...(running && { doing: compact ? 'compacting' : (watch?.doing ?? 'thinking') }),
        startedAt: compact?.startedAt ?? delivery.startedAt,
        serverId: delivery.serverId ?? this.store.member(delivery.memberId)?.serverId ?? '', sessionId: compact?.sessionId ?? delivery.sessionId,
      };
    });
  }

  private shouldYieldForUpdate(serverId: string, delivery: Pick<Delivery, 'priority'>) {
    const mode = this.options.accountUpdateYield?.mode(serverId);
    return mode === 'updating' || (mode === 'draining' && !delivery.priority);
  }

  accountUpdateObserver(): AccountTeamObserver {
    return {
      hasActiveWork: (serverIds) => {
        const active = [
          ...this.store.deliveries('sending', 'running'),
          ...[...this.inFlight.values()].filter((d) => d.status !== 'recheck'),
        ];
        return active.some((d) => {
          const sid = d.serverId ?? this.store.member(d.memberId)?.serverId;
          return !!sid && serverIds.has(sid);
        });
      },
      isCompacting: (serverId) => this.store.deliveries('queued').some((d) =>
        !!this.compactor.activity(d.id) && (d.serverId ?? this.store.member(d.memberId)?.serverId) === serverId),
      activeSessions: (serverIds) => {
        const sessions = new Map<string, Set<string>>();
        for (const d of this.store.deliveries('sending', 'running')) {
          if (!d.serverId || !d.sessionId || !serverIds.has(d.serverId)) continue;
          let set = sessions.get(d.serverId);
          if (!set) { set = new Set(); sessions.set(d.serverId, set); }
          set.add(d.sessionId);
        }
        return sessions;
      },
      activeWork: (serverIds) => {
        const byId = new Map<string, ActiveTeamWork>();
        const add = (d: Delivery, startedAt = d.startedAt) => {
          const sid = d.serverId ?? this.store.member(d.memberId)?.serverId;
          if (!sid || !serverIds.has(sid) || byId.has(d.id)) return;
          byId.set(d.id, {
            deliveryId: d.id,
            serverId: sid,
            sessionId: d.sessionId,
            memberHandle: this.store.member(d.memberId)?.handle ?? 'member',
            startedAt,
          });
        };
        for (const d of this.store.deliveries('sending', 'running')) add(d);
        for (const d of this.inFlight.values()) if (d.status !== 'recheck') add(d);
        for (const d of this.store.deliveries('queued')) {
          const compact = this.compactor.activity(d.id);
          if (compact) add(d, compact.startedAt);
        }
        return [...byId.values()];
      },
      onYieldChanged: (serverIds, resumed) => {
        const affectedTeams = new Set<string>();
        for (const d of this.store.deliveries('queued', 'sending', 'running')) {
          const sid = d.serverId ?? this.store.member(d.memberId)?.serverId;
          if (sid && serverIds.has(sid)) affectedTeams.add(d.teamId);
        }
        for (const teamId of affectedTeams) this.publish(teamId);
        if (resumed && affectedTeams.size) queueMicrotask(() => void this.tick().catch(() => {}));
      },
    };
  }

  private waitingNote(delivery: Delivery, team: Team | undefined, running: Delivery | undefined, memberQueue: Delivery[], active: Delivery[]) {
    const watchNote = this.watches.get(delivery.id)?.note;
    const member = this.store.member(delivery.memberId);
    const yielding = !!member && this.shouldYieldForUpdate(member.serverId, delivery);
    if (!delivery.priority) {
      if (watchNote) return watchNote;
      if (!team?.paused && !member?.paused && !running && yielding) return 'is waiting for an account Gate update';
      return undefined;
    }
    const ahead = memberQueue.indexOf(delivery);
    const aheadText = ahead > 0 ? `${ahead} ${ahead === 1 ? 'message' : 'messages'} ahead` : '';
    const withAhead = (reason: string) => aheadText ? `${reason} (${aheadText})` : reason;
    if (team?.paused) return aheadText ? `is paused with the team (${aheadText})` : 'is waiting because the team is paused';
    if (member?.paused) return aheadText ? `is paused (${aheadText})` : 'is paused and will read your message once resumed';
    if (running) {
      const currentTask = this.store.task(running.taskId);
      const label = currentTask ? `#${currentTask.number}` : 'another turn';
      return aheadText ? `is finishing ${label} (${aheadText})` : `is finishing ${label} and will read your message next`;
    }
    const headWatch = watchNote ?? (memberQueue[0] ? this.watches.get(memberQueue[0].id)?.note : undefined);
    if (headWatch) return withAhead(headWatch);
    if (yielding) return withAhead('is waiting for an account Gate update');
    const server = member ? this.serverStates.get(member.serverId) : undefined;
    if (server && server.state !== 'connected') return withAhead(this.offlineNote(server));
    if (aheadText) return `has ${aheadText}`;
    if (this.cleanup.removing === delivery.taskId) return 'is waiting for workspace cleanup to finish';
    const task = this.store.task(delivery.taskId);
    if (task && task.turns >= task.turnLimit) return 'is waiting for approval to continue past the turn limit';
    if (task && member && this.exclusiveUse(delivery) && active.some((other) => other.taskId === delivery.taskId &&
      this.exclusiveUse(other) && this.sharesFiles(task, other, member) && !this.separateWork(task, delivery, other, member))) {
      return 'is waiting for the shared workspace';
    }
    return undefined;
  }

  private offlineNote(server: Pick<MonitorServer, 'name' | 'error'>) {
    return `is offline: waiting for ${server.name} to connect${server.error ? `: ${short(server.error, 200)}` : ''}`;
  }

  // --- Turns ------------------------------------------------------------------------------------------------------

  private async start(delivery: Delivery) {
    const team = this.store.team(delivery.teamId)!;
    const member = this.store.member(delivery.memberId)!;
    let task = this.store.task(delivery.taskId)!;
    let asking = false;
    try {
      const saved = this.store.session(member.id);
      // A member that moved to another tool or directory needs a new session.
      const existing = saved?.serverId === member.serverId && saved.cwd === member.cwd ? saved : undefined;
      // The user may be talking to this session. Wait instead of steering their turn.
      const endpoint = await this.endpoint(member.serverId);
      if (delivery.purpose === 'accept' && task.workspaces.length) {
        // A continuation after a clarification has no replyTo. Follow its original
        // handoff, never the member's current connection, to recover the target.
        const handoff = !delivery.checkEndpoint && !delivery.replyTo
          ? this.checks(task, this.currentCheck(task), 'handoff').find(m => m.to === member.id) : undefined;
        const target = delivery.checkEndpoint ?? (handoff && this.store.checkEndpoint(handoff.id));
        if (!target || !task.workspaces.some(w => w.endpoint === target)) {
          throw new Error('Cannot determine the original machine for this final check.');
        }
        if (endpoint !== target) throw new Error('The assigned checker is no longer on the machine that needs checking.');
      }
      const existingState = existing ? await this.transport.read(existing.serverId, existing.sessionId) : undefined;
      const waitForSession = async (state: TurnState) => {
        if (!existing) return;
        // This session can already be awaiting input before a queued team turn starts.
        // Share the exact archive rule with checkSessionQuestions so queued retries never flap.
        const archived = state.asking && await this.isSessionArchived(existing.serverId, existing.sessionId, true);
        asking = state.asking && !archived;
        if (this.store.delivery(delivery.id)?.status === 'queued') {
          this.sessionQuestion({ ...delivery, serverId: existing.serverId, sessionId: existing.sessionId }, asking);
        }
        if (!state.busy) return;
        this.busySessions.get(member.serverId)?.add(existing.sessionId);
        throw new Unavailable(existing.told.leadSession
          ? 'finishes its current work first'
          : 'is waiting for its session to become idle');
      };
      if (existingState) await waitForSession(existingState);
      if (this.dropRemovedTurn(delivery) || this.store.delivery(delivery.id)?.status !== 'queued') return;
      let told = existing?.told ?? {};
      if (existing && this.transport.compact) {
        const userWaiting = () => this.store.deliveries('queued').some((d) => d.id !== delivery.id && d.memberId === member.id && !!d.priority);
        const compacted = await this.compactor.maybeCompact({
          delivery, memberId: member.id, existing, state: existingState, hasQueuedUserTurn: userWaiting(),
          compact: (signal) => {
            this.compactedDeliveries.add(delivery.id);
            return this.transport.compact!(existing.serverId, existing.sessionId, { signal });
          },
          publish: () => this.publish(team.id),
        });
        if (compacted.compacted) {
          const current = this.store.session(member.id);
          if (current?.serverId !== existing.serverId || current.sessionId !== existing.sessionId) return;
          told = compacted.told;
          this.store.saveSession(member.id, { ...current, told });
        }
        if (this.dropRemovedTurn(delivery) || this.store.delivery(delivery.id)?.status !== 'queued' ||
            this.store.member(member.id)?.paused || this.store.team(team.id)?.paused ||
            this.shouldYieldForUpdate(member.serverId, delivery)) return;
        if (!delivery.priority && userWaiting()) return true;
        if (compacted.ran) {
          await waitForSession(await this.transport.read(existing.serverId, existing.sessionId));
          if (this.dropRemovedTurn(delivery) || this.store.delivery(delivery.id)?.status !== 'queued' ||
              this.store.member(member.id)?.paused || this.store.team(team.id)?.paused ||
              this.shouldYieldForUpdate(member.serverId, delivery)) return;
          if (!delivery.priority && userWaiting()) return true;
        }
      }
      const place = await this.workspace(task, member, delivery, endpoint);
      task = this.store.task(task.id)!;
      if (this.dropRemovedTurn(delivery) || this.store.delivery(delivery.id)?.status !== 'queued') return;
      const patch = await this.remotePatch(task, member, delivery);
      // A native summary after the last team prompt invalidates what the session remembers.
      // Keep the delivery cursors and adopted-session flag when requesting a fresh introduction.
      const history = existingState?.items ?? [];
      const nativeCompacted = history.findLastIndex(i => i.kind === 'user' && i.text.startsWith(COMPACT_PREFIX)) > history.findLastIndex(teamPrompt);
      if (nativeCompacted) told = { ...told, turns: 0 };
      const settings = JSON.stringify([member.model ?? '', member.effort ?? '']);
      const taskMessages = this.store.taskMessages(task.id);
      const allImageIds = taskMessages.flatMap(({ payload }) => payload.images?.map(({ id }) => id) ?? []);
      const supportsImages = (existingState?.supportsImages ?? this.imageSupport.get(member.serverId)) !== false;
      const imagePlan = allImageIds.length
        ? planTurnImages({ task, member, delivery, told, taskMessages, supportsImages, sizes: this.store.imageSizes(team.id, allImageIds) })
        : undefined;
      const selectedIds = imagePlan?.selected.map(({ id }) => id) ?? [];
      const dataUrls = selectedIds.length ? this.store.imageDataUrls(team.id, selectedIds) : undefined;
      const attachedImages = selectedIds.map((id) => dataUrls?.get(id)).filter((url): url is string => !!url);
      const handbook = this.store.handbook.inbox(this.store.member(member.id)!, delivery);
      const smallReview = delivery.purpose === 'review' && delivery.itemId && this.store.smallReview(delivery.itemId);
      const direct = this.directRequest(delivery, member);
      const otherTasks = member.role === 'lead' ? this.otherTasks(task)
        : direct && !member.taskId && task.phase === 'planning' && taskMessages.find(m => m.from === 'user')?.id === direct.id
          ? this.store.tasks(team.id).filter(t => t.id !== task.id && t.phase !== 'cancelled') : [];
      const { prompt, told: next } = buildPrompt({ smallReview: !!smallReview, handbook, team: this.store.team(team.id)!, task, member, machine: (id) => this.machines.get(id) ?? 'another machine', patch, members: this.activeMembers(team.id, task.id),
        directRequest: !!direct,
        directStarts: member.role === 'lead' ? this.store.directStarts(team.id, Math.max(told.message ?? 0, told.lastDirectStart ?? 0)) : undefined,
        backlog: member.role === 'lead' ? this.store.backlog.open(team.id) : undefined,
        items: this.store.items(task.id), taskMessages, told, settings,
        messages: delivery.purpose === 'accept' || delivery.purpose === 'review'
          ? this.store.noticesAfter(team.id, told.lastNotice ?? told.message ?? 0, member.id)
          : member.role === 'lead' ? this.store.messagesAfter(team.id, told.message ?? 0, 60)
          : this.store.addressedAfter(team.id, told.message ?? 0, member),
        imageNote: imagePlan?.note, sentImages: attachedImages.length ? selectedIds : undefined, notedImages: imagePlan?.notedImages,
        taskNumber: (id) => id ? this.store.task(id)?.number : undefined, doubts: this.store.openMessages(task.id, 'doubt'), delivery, ...place, otherTasks });
      if (this.dropRemovedTurn(delivery) || this.store.member(member.id)?.paused || this.store.team(team.id)?.paused ||
          this.reportHeld(delivery) || this.shouldYieldForUpdate(member.serverId, delivery) || !this.store.claim(delivery.id)) return;
      // Clear the previous turn's cached progress as soon as a new turn starts so canceling
      // or failing before the first attributed poll cannot resurrect the older turn's remarks.
      this.progressCache.delete(member.id);
      if (smallReview && delivery.itemId) this.store.startSmallReview(delivery.itemId, userRequests(taskMessages));
      this.store.updateTask(task.id, { turns: this.store.task(task.id)!.turns + 1 });
      this.sending++;
      try {
        let turnId: string | undefined;
        if (existing) {
          const { serverId, sessionId } = existing;
          this.store.updateDelivery(delivery.id, { serverId, sessionId, startedAt: Date.now() });
          const options = { ...(told.settings === settings ? {} : { model: member.model, effort: member.effort }), ...(attachedImages.length ? { images: attachedImages } : {}) };
          const result = await this.transport.send(serverId, sessionId, prompt, options);
          turnId = result?.turnId;
          const current = this.store.delivery(delivery.id);
          if (current?.status === 'sending' && !current.superseded) {
            this.store.saveSession(member.id, { ...existing, told: { ...next, ...(told.adopted && { adopted: true }) } });
          }
        } else {
          const result = await this.transport.start(member.serverId, member.cwd, prompt, { model: member.model, effort: member.effort, ...(attachedImages.length ? { images: attachedImages } : {}) });
          const { sessionId, error } = result;
          const current = this.store.delivery(delivery.id);
          const dropped = current?.status !== 'sending' || current.superseded;
          this.store.saveSession(member.id, { serverId: member.serverId, cwd: member.cwd, sessionId, told: error || dropped ? {} : next });
          this.store.updateDelivery(delivery.id, { serverId: member.serverId, sessionId, startedAt: Date.now() });
          if (error) throw new Error(error);
          turnId = result.turnId;
        }
        const submitted = this.store.delivery(delivery.id);
        if (submitted?.status === 'dropped' || submitted?.superseded) {
          await this.interruptCancelledSend(submitted, turnId).catch(() => {});
          if (submitted.superseded) this.finishSupersededCheck(submitted);
          this.publish(team.id);
          return;
        }
        this.store.handbook.acknowledge(handbook);
        if (imagePlan?.unsupported.length) {
          this.notice(task, `@${member.handle} cannot view images with its current tool, so Gate sent only the text.`);
        }
      } finally { this.sending--; }
      this.watches.delete(delivery.id);
      if (delivery.purpose === 'work' && place.branch) await this.checkout(this.store.delivery(delivery.id)!).then((state) => { this.checkouts.set(delivery.id, state); }, () => {});
      if (this.store.delivery(delivery.id)?.status === 'sending') this.store.updateDelivery(delivery.id, { status: 'running' });
      this.publish(team.id);
    } catch (error) {
      const current = this.store.delivery(delivery.id);
      if (this.dropRemovedTurn(delivery) || !current || current.status === 'dropped' ||
          (current.superseded && current.status !== 'sending')) return;
      if (error instanceof Unavailable) {
        if (current.superseded) {
          this.finishSupersededCheck(current);
          this.publish(team.id);
          return;
        }
        const now = Date.now();
        const backoff = (this.options.pollInterval ?? POLL_INTERVAL) * (delivery.priority ? 1 : 4);
        this.watches.set(delivery.id, { next: now + backoff, asked: asking, changedAt: now, stamp: '', note: error.message });
        this.publish(team.id);
      } else this.stuck(current, (error as Error).message);
    }
  }

  // The lead may already have requested a fresh check while this send was in flight.
  private finishSupersededCheck({ id, taskId }: Delivery) {
    if (this.store.delivery(id)?.status !== 'sending') return;
    this.store.transaction(() => {
      this.store.updateDelivery(id, { status: 'dropped' });
      const task = this.store.task(taskId);
      if (task) this.advance(task);
    });
  }

  private async interruptCancelledSend({ id, serverId, sessionId }: Delivery, turnId?: string) {
    if (!serverId || !sessionId) return;
    if (!turnId) {
      // Older Gate peers omit the acknowledgement ID. Stop only a turn whose prompt is still the latest input.
      const state = await this.transport.read(serverId, sessionId);
      if (state.items.findLast(byUser)?.text.startsWith(deliveryTag(id))) turnId = state.turnId ?? undefined;
    }
    if (turnId) await this.transport.interrupt(serverId, sessionId, turnId);
  }

  // Sessions open in the user's checkout while the work belongs in the task's worktree. Notice when that goes wrong.
  private async checkout(delivery: Delivery) {
    const task = this.store.task(delivery.taskId), member = this.store.member(delivery.memberId);
    const work = delivery.itemId && this.store.itemWork(delivery.itemId);
    const root = (work && work.checkoutRoot) || (task && member && this.workspaceOf(task, member)?.root);
    if (!root) throw new Error('No checkout to compare.');
    // Remember the byte position, not just the commit: a reset can revisit the old HEAD before a merge.
    const script = `cd ${quote(root)} || exit 1
git rev-parse HEAD || exit 1
git symbolic-ref -q HEAD || echo detached
changes=$(git status --porcelain) && printf '%s' "$changes" | cksum || echo unknown
# The status names changed files without their content. Untracked files can be large: compare their size and time.
untracked() {
  if stat -c %s / >/dev/null 2>&1; then format='-c%s %y %n'; else format='-f%z %Fm %N'; fi
  git ls-files -z --others --exclude-standard | xargs -0 sh -c 'format=$1; shift; [ $# = 0 ] || stat "$format" -- "$@"' sh "$format"
}
content() { git diff --full-index --no-ext-diff --no-textconv --no-color "$@"; }
(cd "$(git rev-parse --show-toplevel)" && content --cached && content && untracked || echo "unreadable $$") 2>/dev/null | cksum
log=$(git rev-parse --git-path logs/HEAD) && [ -f "$log" ] && wc -c < "$log" || :`;
    const result = await this.transport.shell(delivery.serverId!, delivery.sessionId!, `exec /bin/sh -c ${quote(script)}`);
    if (result.exitCode !== 0 || result.truncated || result.timedOut || result.error) throw new Error('Could not read the checkout.');
    const [head, branch, status, content, size] = result.stdout.trimEnd().split('\n');
    return { root, head, branch, status, content, logSize: Number(size) };
  }

  private async checkoutChanged(delivery: Delivery, before: Checkout, after: Checkout) {
    if (before.root !== after.root || before.branch !== after.branch || before.status !== after.status) return true;
    if (before.head === after.head) return false;
    if (before.content !== after.content || !before.branch?.startsWith('refs/heads/') || !before.status || before.status === 'unknown' ||
        !Number.isSafeInteger(before.logSize) || !Number.isSafeInteger(after.logSize) || after.logSize <= before.logSize) return true;

    // Only suppress a notice for a complete chain of merges in this worktree's HEAD log.
    const script = `cd ${quote(after.root)} && log=$(git rev-parse --git-path logs/HEAD) &&
[ -f "$log" ] && tail -c +${before.logSize + 1} "$log"`;
    const result = await this.transport.shell(delivery.serverId!, delivery.sessionId!, `exec /bin/sh -c ${quote(script)}`);
    if (result.exitCode !== 0 || result.truncated || result.timedOut || result.error ||
        !result.stdout.endsWith('\n') || Buffer.byteLength(result.stdout) !== after.logSize - before.logSize) return true;
    let head = before.head;
    const merges: Merge[] = [];
    for (const line of result.stdout.slice(0, -1).split('\n')) {
      // Git also logs a merge that the user finished by hand, after a conflict, as "commit (merge)".
      const entry = /^([0-9a-f]+) ([0-9a-f]+) [^\t]+\t(?:merge [^:]+: (.*)|commit \(merge\): .*)$/.exec(line);
      if (!entry || entry[1] !== head) return true;
      head = entry[2];
      // A plain fast-forward never needed a check. With a message the user meant to merge a result, so find out which.
      if (entry[3] !== 'Fast-forward') merges.push({ before: entry[1], after: head, forward: !!entry[3]?.startsWith('Fast-forward ') });
    }
    return head !== after.head || (merges.length > 0 && !await this.mergedTasks(delivery, after.root, merges));
  }

  // Whether every merge brought in a checked result of this team. The log and the branch names alone prove nothing:
  // the merged commit must lie on the task branch that Gate made in this repository and descend from where it started.
  private async mergedTasks(delivery: Delivery, root: string, merges: Merge[]) {
    const git = async (script: string) => {
      const result = await this.transport.shell(delivery.serverId!, delivery.sessionId!,
        `exec /bin/sh -c ${quote(`cd ${quote(root)} || exit 1\nexport GIT_NO_REPLACE_OBJECTS=1\n${script}`)}`);
      if (result.exitCode !== 0 || result.truncated || result.timedOut || result.error) throw new Error('Could not check the merges.');
      return result.stdout.split('\n').filter(Boolean);
    };
    const sourceOf = ({ after, forward }: Merge) => forward ? after : `${after}^2`;
    const refs = new Set(await git(`git for-each-ref --format='%(refname)' ${merges.map((merge) => `--contains=${sourceOf(merge)}`).join(' ')} refs/heads/team/`));
    const candidates = this.store.tasks(delivery.teamId).filter((task) => this.passed(task)).flatMap(({ workspaces }) => workspaces)
      .filter(({ serverId, branch, base }) => branch && base && refs.has(`refs/heads/${branch}`) && this.sameMachine(serverId, delivery.serverId!));
    if (!candidates.length) return false;
    // A linked worktree of the same repository shares its branches.
    const lines = await git(`shared() { (cd "$1" 2>/dev/null && cd "$(git rev-parse --git-common-dir)" && pwd -P); }
here=$(shared .) || exit 1
from() {
  [ "$(shared "$1")" = "$here" ] && git merge-base --is-ancestor "$3" "$source" &&
    git rev-list --first-parent "refs/heads/$2" "^$3" | grep -Fqx "$source"
}
${merges.map((merge) => `source=$(git rev-parse --verify '${sourceOf(merge)}') || exit 1
${merge.forward ? `git merge-base --is-ancestor ${merge.before} "$source" || exit 1`
    : `[ "$(git rev-list --parents -n 1 ${merge.after})" = "${merge.after} ${merge.before} $source" ] || exit 1`}
${candidates.map(({ root, branch, base }) => `from ${quote(root)} ${quote(branch!)} ${quote(base!)}`).join(' || ')} || exit 1`).join('\n')}
echo checked`);
    return lines.at(-1) === 'checked';
  }

  // Older versions marked a stopped task done after a follow-up question. Only a report shows that it was finished.
  private passed({ id, phase }: TeamTask) {
    return phase === 'reporting' || (phase === 'done' && this.store.taskMessages(id).findLast((message) =>
      message.kind === 'report' || (message.from === 'gate' && message.kind === 'system' && message.payload.workspaces))?.kind === 'report');
  }

  // Reviewers do not log in to other machines, so Gate brings them the change.
  private async remotePatch(task: TeamTask, reviewer: TeamMember, delivery: Delivery) {
    const item = delivery.purpose === 'review' && delivery.itemId ? this.store.item(delivery.itemId) : undefined;
    const author = item?.commit ? this.store.member(item.assigneeId) : undefined;
    if (!item || !author || this.sameMachine(author.serverId, reviewer.serverId)) return undefined;
    const work = this.store.itemWork(item.id);
    const workspace = work ?? this.workspaceOf(task, author);
    const source = work?.sessionId ? { serverId: work.serverId, sessionId: work.sessionId } : this.store.session(author.id);
    if (!workspace || !source) throw new Error("Could not locate the author's worktree or session for the cross-machine review.");
    const accepted = this.store.leadAcceptance(item.id);
    const conflictReview = accepted?.conflictBase ? accepted : undefined;
    const focus = conflictReview ? [...new Set([...(conflictReview.conflictFiles ?? []), ...(conflictReview.extraFiles ?? [])])] : [];
    const focusArgs = focus.length ? ' -- ' + focus.map(quote).join(' ') : '';
    const unchanged = conflictReview?.unchangedConflictFiles ?? [];
    const gitPrefix = `git -C ${quote(workspace.directory)} -c core.quotepath=false --no-pager`;
    let command: string;
    if (conflictReview?.conflictTree && !unchanged.length) {
      command = `${gitPrefix} diff ${quote(conflictReview.conflictTree)} ${quote(item.commit!)}`;
    } else if (conflictReview?.conflictTree) {
      const missingArgs = ' -- ' + unchanged.map(quote).join(' ');
      const parts = [
        'set -e',
        `dt=$(${gitPrefix} diff ${quote(conflictReview.conflictTree)} ${quote(item.commit!)})`,
        'if [ -n "$dt" ]; then printf \'%s\\n\' "$dt"; fi',
        `d1=$(${gitPrefix} diff ${quote(conflictReview.commit)} ${quote(item.commit!)}${missingArgs})`,
        `if [ -n "$d1" ]; then printf '=== Conflict files matching merge tree — diff against accepted commit %s ===\\n%s\\n' ${quote(conflictReview.commit.slice(0, 10))} "$d1"; fi`,
        ...(item.base ? [
          `d2=$(${gitPrefix} diff ${quote(item.base)} ${quote(item.commit!)}${missingArgs})`,
          `if [ -n "$d2" ]; then printf '=== Conflict files matching merge tree — diff against integration branch %s ===\\n%s\\n' ${quote(item.base.slice(0, 10))} "$d2"; fi`,
        ] : []),
      ];
      command = `exec /bin/sh -c ${quote(parts.join('\n'))}`;
    } else if (conflictReview) {
      const parts = [
        'set -e',
        `d1=$(${gitPrefix} diff ${quote(conflictReview.commit)} ${quote(item.commit!)}${focusArgs})`,
        `if [ -n "$d1" ]; then printf '=== Diff against accepted commit %s ===\\n%s\\n' ${quote(conflictReview.commit.slice(0, 10))} "$d1"; fi`,
        ...(item.base ? [
          `d2=$(${gitPrefix} diff ${quote(item.base)} ${quote(item.commit!)}${focusArgs})`,
          `if [ -n "$d2" ]; then printf '=== Diff against integration branch %s ===\\n%s\\n' ${quote(item.base.slice(0, 10))} "$d2"; fi`,
        ] : []),
      ];
      command = `exec /bin/sh -c ${quote(parts.join('\n'))}`;
    } else {
      const range = item.base ? `diff ${quote(item.base)} ${quote(item.commit!)}` : `show ${quote(item.commit!)}`;
      command = `${gitPrefix} ${range}`;
    }
    const result = await this.transport.shell(source.serverId, source.sessionId, command).catch(async (error) => {
      await this.endpoint(source.serverId);
      throw error;
    });
    if (result.error) await this.endpoint(source.serverId);
    if (result.exitCode !== 0 || result.error || result.timedOut) {
      const reason = result.stderr.trim() || result.error || (result.timedOut ? 'The command timed out.' : '');
      throw new Error(`Could not read the change from ${this.machines.get(source.serverId) ?? 'the other machine'}.${reason ? ` ${short(reason, 500)}` : ''}`);
    }
    return { text: result.stdout.slice(0, PATCH_LIMIT), cut: result.stdout.length > PATCH_LIMIT || result.truncated };
  }

  private async poll(delivery: Delivery) {
    const now = Date.now();
    const watch: Watch = this.watches.get(delivery.id) ?? { next: 0, changedAt: now, stamp: '' };
    this.watches.set(delivery.id, watch);
    watch.next = now + (this.options.pollInterval ?? POLL_INTERVAL);
    let state: TurnState;
    // An unreachable machine does not end the turn that runs there.
    try { state = await this.transport.read(delivery.serverId!, delivery.sessionId!); } catch (error) {
      if (this.store.delivery(delivery.id)?.status !== 'running') { this.watches.delete(delivery.id); return; }
      if (isMissingSessionError(error)) {
        const wasAsking = watch.asked;
        watch.asked = false;
        const published = this.sessionQuestion(delivery, false);
        if (wasAsking && !published) this.publish(delivery.teamId);
      }
      return;
    }
    if (this.store.delivery(delivery.id)?.status !== 'running') { this.watches.delete(delivery.id); return; }
    // A follow-up holds the report, but the lead's tool can still need an answer.
    const archived = state.asking && await this.isSessionArchived(delivery.serverId!, delivery.sessionId!, true);
    const asking = state.asking && !archived;
    if (asking !== watch.asked) {
      const wasAsking = watch.asked;
      watch.asked = asking;
      const published = this.sessionQuestion(delivery, asking);
      if (wasAsking && !published) this.publish(delivery.teamId);
    }
    if (this.reportHeld(delivery)) return;
    const tag = deliveryTag(delivery.id);
    const sent = state.items.findLastIndex((item) => teamPrompt(item) && item.text.startsWith(tag));
    const tagged = sent < 0 ? undefined : state.items.slice(sent + 1);
    // A live tail is useful for progress even after the prompt scrolls out of the latest page.
    // A visible prompt for a different delivery makes that tail unsafe to attribute.
    const tail = state.items.some(teamPrompt) ? [] : state.items;
    if (tagged !== undefined) watch.sawPrompt = true;
    const cached = this.progressCache.get(delivery.memberId);
    const priorAssistants = cached?.deliveryId === delivery.id ? (cached.items ?? []) : [];
    if (state.busy) {
      const hasTurnItems = tagged !== undefined
        || (!!watch.sawPrompt && !watch.endedByUser && !hasCompleteReplyBlock(priorAssistants) && !state.items.some(teamPrompt));
      const rawItems = tagged ?? tail;
      const sliced = hasTurnItems ? sliceTurnItems(rawItems, true, tagged !== undefined ? [] : priorAssistants) : undefined;
      if (sliced?.endedByUser) watch.endedByUser = true;
      this.observe(delivery, watch, state, sliced ? sliced.items : rawItems, now, hasTurnItems, tagged !== undefined);
      watch.idleSince = undefined;
      return;
    }
    let items = tagged;
    try { items ??= await this.olderDeliveryItems(delivery, state); } catch { return; }
    if (this.store.delivery(delivery.id)?.status !== 'running') { this.watches.delete(delivery.id); return; }
    if (this.reportHeld(delivery)) return;
    const sliced = items ? sliceTurnItems(items, false, []) : undefined;
    if (sliced?.endedByUser) watch.endedByUser = true;
    this.observe(delivery, watch, state, sliced ? sliced.items : [], now, items !== undefined, items !== undefined);
    watch.idleSince ??= now;
    const settling = now - watch.idleSince < (this.options.settleTime ?? SETTLE_TIME);
    if (!items) {
      if (!settling) {
        const latestReply = said(state.items.slice(state.items.findLastIndex(byUser) + 1));
        if (replyBlock(latestReply) !== undefined) {
          this.stuck(delivery, "Could not find this turn's prompt, but the latest page contains a reply block. The turn may already have finished. Open the session to check before continuing.", 'inspect');
        } else this.stuck(delivery, "Could not find this turn's prompt in session history.", 'uncertain');
      }
      return;
    }
    // A later team prompt belongs to a separate delivery, even if its reply has a block.
    const nextTeam = items.findIndex(teamPrompt);
    const window = nextTeam < 0 ? items : items.slice(0, nextTeam);
    const next = window.findIndex(byUser);
    const own = next < 0 ? window : window.slice(0, next);
    // The user may write into the session during a turn. The member can still finish it afterwards.
    const beforeNext = said(own);
    const afterSteer = next >= 0 && !beforeNext.includes('```gate-team') ? said(window.slice(next + 1)) : '';
    const reply = afterSteer.includes('```gate-team') ? [beforeNext, afterSteer].filter(Boolean).join('\n\n') : beforeNext;
    if (!reply) {
      if (settling) return;
      const notice = own.findLast(({ kind, text }) => kind === 'notice' && text.trim())?.text;
      this.stuck(delivery, notice ? short(notice, 500) : 'The turn ended without a reply.');
      return;
    }
    // Replies can arrive in parts. Accept one without a block only after another idle read.
    const parsed = parseReply(reply, delivery.purpose);
    if ('problem' in parsed && watch.idleSince === now && (this.options.pollInterval ?? POLL_INTERVAL) > 0) return;
    await this.finish(delivery, parsed, reply);
    this.label(delivery, state.name);
  }

  private async olderDeliveryItems(delivery: Delivery, state: TurnState): Promise<Item[] | undefined> {
    const tag = deliveryTag(delivery.id);
    const visited = new Set<string>();
    let page = state;
    const newer: Item[][] = [];
    for (let pages = 1; pages < HISTORY_PAGES; pages++) {
      const cursor = page.nextCursor;
      if (!cursor || visited.has(cursor)) return undefined;
      visited.add(cursor);
      newer.push(page.items.filter(({ kind }) => kind !== 'tool'));
      page = await this.transport.read(delivery.serverId!, delivery.sessionId!, cursor);
      const sent = page.items.findLastIndex((item) => teamPrompt(item) && item.text.startsWith(tag));
      if (sent >= 0) return [...page.items.slice(sent + 1), ...newer.reverse().flat()];
    }
  }

  // Name the session once it exists in native history. The user can rename it afterwards.
  private label({ id, serverId, sessionId, teamId, memberId }: Delivery, current = '') {
    const team = this.store.team(teamId);
    if (!team || this.store.session(memberId)?.told.adopted || this.store.turnsIn(serverId!, sessionId!).some((other) => other.id !== id)) return;
    const name = short(`${team.name} @${this.handle(memberId)}`, 100);
    if (current !== name) void this.transport.rename(serverId!, sessionId!, name).catch(() => {});
  }

  private observe(delivery: Delivery, watch: Watch, state: TurnState, items: Item[], now: number, hasTurnItems = true, hasExactStart = true) {
    const last = items.findLast(({ kind }) => kind === 'tool' || kind === 'assistant');
    const note = last ? short((last.kind === 'tool' ? last.title || last.text : last.text).replace(/```gate-team[\s\S]*/, '').replace(/\s+/g, ' ').trim(), 140) : undefined;
    const lastStamp = `${items.length}:${last?.id}:${last?.status ?? ''}:${last?.text.length}`;
    const toolStamp = items
      .filter(({ kind, status }) => kind === 'tool' && isToolRunning(status))
      .map(({ id, status, text }) => `${id}:${status ?? ''}:${text.length}`)
      .join(',');
    const stamp = toolStamp ? `${lastStamp}|${toolStamp}` : lastStamp;
    const progressed = stamp !== watch.stamp;
    const lastProgressed = lastStamp !== watch.lastStamp;
    const rawDoing = inferActivityDoing(items, lastProgressed);
    const stabilized = stabilizeDoing(
      { doing: watch.doing, pending: watch.pendingDoing, pendingSince: watch.pendingDoingSince },
      rawDoing,
      now,
      this.options.doingHoldMs ?? DOING_HOLD_MS,
    );
    const doingChanged = stabilized.doing !== watch.doing;
    watch.doing = stabilized.doing;
    watch.pendingDoing = stabilized.pending;
    watch.pendingDoingSince = stabilized.pendingSince;
    if (progressed) {
      const changed = note !== watch.note || doingChanged;
      Object.assign(watch, { stamp, lastStamp, note, changedAt: now, quiet: false });
      if (changed) this.publish(delivery.teamId);
    } else {
      if (doingChanged) this.publish(delivery.teamId);
      if (state.busy && !watch.quiet && now - watch.changedAt > QUIET_NOTICE) {
        watch.quiet = true;
        this.gateNotice(delivery, `@${this.handle(delivery.memberId)} has shown no progress for ${Math.round(QUIET_NOTICE / 60_000)} minutes. Open the session to check.`);
      }
    }
    if (hasTurnItems) {
      const previous = this.progressCache.get(delivery.memberId);
      const sameDelivery = previous?.deliveryId === delivery.id;
      const pageAssistants: ObservedAssistant[] = items
        .filter(({ kind }) => kind === 'assistant')
        .map(({ id, text }) => ({ id, kind: 'assistant', text }));
      const observed = hasExactStart
        ? pageAssistants.slice(-MAX_OBSERVED_ASSISTANTS)
        : mergeAssistantItems(sameDelivery ? (previous.items ?? []) : [], pageAssistants);
      this.progressCache.set(delivery.memberId, {
        teamId: delivery.teamId,
        deliveryId: delivery.id,
        items: observed,
        says: extractRecentSays(observed),
        changedAt: watch.changedAt,
      });
    }
  }
  private sessionQuestion(delivery: Delivery, asking: boolean) {
    if (!delivery.serverId || !delivery.sessionId) return false;
    const teamId = this.store.observeSessionQuestion(delivery.memberId, delivery.serverId, delivery.sessionId, asking, delivery);
    if (!teamId) return false;
    this.publish(teamId);
    return true;
  }
  private gateNotice(delivery: Delivery, text: string) {
    const task = this.store.task(delivery.taskId);
    if (task) this.post(task, 'gate', 'system', text, { to: 'user', itemId: delivery.itemId, delivery });
    this.publish(delivery.teamId);
  }

  // A missing prompt or lost send acknowledgement is never evidence that it is safe to retry.
  private stuck(delivery: Delivery, reason: string, outcome: 'ended' | 'uncertain' | 'inspect' = 'ended') {
    const cancelled = this.store.transaction(() => this.failTurn(delivery, reason, outcome));
    if (cancelled?.length) void this.interruptDeliveries(cancelled);
    this.publish(delivery.teamId);
  }

  private failTurn(delivery: Delivery, reason: string, outcome: 'ended' | 'uncertain' | 'inspect') {
    this.watches.delete(delivery.id);
    const task = this.store.task(delivery.taskId);
    if (task && this.obsoleteFinalTurn(task, delivery) && !(delivery.superseded && delivery.status === 'sending')) {
      this.store.updateDelivery(delivery.id, { status: 'dropped' });
      return;
    }
    this.store.updateDelivery(delivery.id, { status: 'failed' });
    if (!task || (task.phase === 'cancelled' && delivery.purpose !== 'lead' && delivery.purpose !== 'chat')) return;
    const lead = this.lead(this.activeMembers(task.teamId, task.id));
    const text = `@${this.handle(delivery.memberId)} could not finish this turn: ${reason}`;
    const ended = delivery.status !== 'sending' && outcome === 'ended';
    if (delivery.memberId !== lead.id && ended) {
      if (delivery.purpose === 'accept') return this.failedCheck(task, delivery, text);
      const source = delivery.replyTo ? this.store.message(delivery.replyTo) : undefined;
      if (source?.kind === 'ask' && source.payload.open) {
        this.failedAnswer(task, lead, source, delivery.memberId, reason);
        return;
      }
      const item = delivery.itemId && this.store.item(delivery.itemId);
      this.refer(task, text, item ? `Reassign or revise [${item.key}] with the same key, or drop it.`
        : `Handle the request or arrange the work. Original message: ${source?.text ?? task.request}`, delivery.itemId);
      return;
    }
    const options = outcome !== 'inspect' && !this.store.member(delivery.memberId)?.removed ? ['Try again', 'Let the lead decide'] : ['Let the lead decide'];
    this.post(task, 'gate', 'question', text, {
      to: 'user', itemId: delivery.itemId, delivery, payload: { open: true, deliveryId: delivery.id, options,
        ...(delivery.purpose === 'accept' && { checkOutcome: ended ? 'ended' : 'uncertain' }) } });
  }

  private async inspect(delivery: Delivery, workspace?: TeamWorkspace): Promise<Inspection | undefined> {
    if (!workspace?.branch) return undefined;
    const directory = quote(workspace.directory);
    const result = await this.transport.shell(delivery.serverId!, delivery.sessionId!,
      `git -C ${directory} rev-parse HEAD && git -C ${directory} status --porcelain | head -c 2000`);
    if (result.exitCode !== 0) return undefined;
    const [head, ...changes] = result.stdout.split('\n');
    return { head: head.trim() || null, dirty: changes.some((line) => line.trim()) };
  }

  private async finish(delivery: Delivery, parsed: TeamReply | { problem: string }, raw: string) {
    await this.learnEndpoints(delivery.teamId);
    const task = this.store.task(delivery.taskId)!;
    const member = this.store.member(delivery.memberId)!;
    let inspected: Inspection | undefined;
    let conflictCheck: ConflictResolutionCheck | undefined;
    const work = delivery.purpose === 'work' && delivery.itemId ? this.store.itemWork(delivery.itemId) : undefined;
    const superseded = () => {
      const item = delivery.itemId && this.store.item(delivery.itemId);
      return delivery.purpose === 'work' && item && item.status === 'waiting' && item.assigneeId === member.id;
    };
    if (delivery.purpose === 'work' && !this.readOnly(delivery) && !superseded()) {
      if (work && work.memberId === member.id) {
        try {
          const git = new IntegrationGit(this.transport, { ...work, sessionId: delivery.sessionId });
          inspected = await git.inspect();
          const accepted = this.store.leadAcceptance(work.itemId);
          if (accepted?.conflictBase && !inspected.dirty && inspected.head && inspected.base && inspected.head !== inspected.base) {
            conflictCheck = await git.inspectConflictResolution(
              accepted.commit,
              accepted.conflictBase,
              inspected.head,
              inspected.base,
            ).catch(() => ({ valid: false, conflictFiles: [], extraFiles: [], unchangedConflictFiles: [] }));
          }
        } catch (error) {
          if (!superseded()) {
            if (this.store.delivery(delivery.id)?.status === 'running') this.stuck(delivery, (error as Error).message);
            return;
          }
        }
      } else inspected = await this.inspect(delivery, this.workspaceOf(task, member)).catch(() => undefined);
    }
    const before = this.checkouts.get(delivery.id);
    this.checkouts.delete(delivery.id);
    const after = before && await this.checkout(delivery).catch(() => undefined);
    const moved = before && after && await this.checkoutChanged(delivery, before, after).catch(() => true) ? after.root : undefined;
    if (this.store.delivery(delivery.id)?.status !== 'running' || this.reportHeld(delivery)) return;
    this.watches.delete(delivery.id);
    if (delivery.serverId && delivery.sessionId) this.busySessions.get(delivery.serverId)?.delete(delivery.sessionId);
    let cancelled: Delivery[] = [];
    this.store.transaction(() => {
      this.store.updateDelivery(delivery.id, { status: 'done' });
      if (work && work.memberId === member.id) this.store.updateWork(work.id, { sessionId: delivery.sessionId });
      if (moved) this.post(task, 'gate', 'system', `Your own checkout in ${moved} changed while @${member.handle} was working. Check it if you did not change it yourself.`, { itemId: delivery.itemId, delivery });
      if (superseded()) {
        const reply = 'problem' in parsed ? { say: short(raw, 1500), actions: [] } : parsed;
        this.apply(task, member, delivery, reply, undefined, true);
      } else if ('problem' in parsed) {
        if (delivery.purpose === 'chat' && !(this.directRequest(delivery, member) && hasReplyFence(raw))) {
          cancelled = this.apply(task, member, delivery, { say: short(raw, 1500), actions: [] }, inspected);
        } else this.nudge(task, member, delivery, parsed.problem, delivery.purpose === 'chat' ? '' : raw);
      } else cancelled = this.apply(task, member, delivery, parsed, inspected, false, conflictCheck);
      this.advance(this.store.task(task.id)!, delivery);
    });
    this.publish(delivery.teamId);
    if (cancelled.length) await this.interruptDeliveries(cancelled);
  }

  // Ask for a correction once. A second failure goes to the user so that nobody loops.
  private nudge(task: TeamTask, member: TeamMember, delivery: Delivery, problem: string, raw = '') {
    if (delivery.nudged) { this.stuck(delivery, `${problem}${raw ? ` It wrote: ${short(raw.replace(/\s+/g, ' '), 400)}` : ''}`); return; }
    this.deliver(task, member, delivery.purpose, `${problem} Your last turn is not complete yet. Continue if work is left, then reply again.`,
      { itemId: delivery.itemId, replyTo: delivery.replyTo, checkEndpoint: delivery.checkEndpoint, nudged: true, priority: delivery.priority });
  }

  // --- Replies ----------------------------------------------------------------------------------------------------

  private apply(task: TeamTask, member: TeamMember, delivery: Delivery, reply: TeamReply, inspected?: Inspection, superseded = false, conflictCheck?: ConflictResolutionCheck) {
    const say = (kind: TeamMessageKind, text: string, options: Parameters<TeamEngine['post']>[4] = {}) =>
      this.post(task, member.id, kind, text, { itemId: delivery.itemId, delivery, ...options });
    const item = delivery.itemId ? this.store.item(delivery.itemId) : undefined;

    const leadTurn = delivery.purpose === 'lead' || delivery.purpose === 'report';
    const handbook = leadTurn ? this.store.handbook.prepare(this.store.team(task.teamId)!, member, this.store.session(member.id)?.told ?? {},
      reply.actions, text => say('system', text, { payload: { routine: true } })) : undefined;
    if (typeof handbook === 'string') { this.nudge(task, member, delivery, handbook); return []; }

    const starts = reply.actions.filter(({ type }) => type === 'start');
    if (starts.length) {
      const source = this.directRequest(delivery, member);
      const { title, detail, files } = starts[0];
      if (member.removed) {
        this.stuck(delivery, `@${member.handle} was removed before starting work.`);
        return [];
      }
      if (!source || starts.length !== 1 || !title || !detail || files === undefined || reply.actions.some(({ type }) => type === 'ask_user')) {
        this.nudge(task, member, delivery, source
          ? 'Use one start with title, detail and a boolean files, or ask_user separately.'
          : 'Only a user message addressed to you alone permits start. Answer in "say".');
        return [];
      }
      // A clarification or a retried delivery can refer to the same request. Keep one durable plan per user message.
      if (this.store.taskMessages(task.id).some((entry) => entry.kind === 'plan' && entry.payload.replyTo === source.id)) return [];
      const number = starts[0].task;
      if (task.phase === 'cancelled') {
        this.nudge(task, member, delivery, 'This task was stopped. Do not start work.');
        return [];
      }
      if (number !== undefined && number !== task.number) {
        const target = member.taskId ? 'A temporary member can only work on their own task.'
          : this.mergeTarget(task, number, source);
        if (typeof target === 'string') {
          this.nudge(task, member, delivery, `${target} Correct the task number or omit "task" to start here.`);
          return [];
        }
        this.store.foldTask(task, target);
        task = target;
      }
      const keys = new Set(this.store.items(task.id).map(({ key }) => key));
      let key = `direct-${source.id}`;
      for (let n = 2; keys.has(key); n++) key = `direct-${source.id}-${n}`;
      const created = this.store.addItem(task.id, { key, title, detail, files, review: files, after: [], assigneeId: member.id });
      if (files && starts[0].small) this.store.setSmall(created.id, true);
      say('plan', reply.say || title, { itemId: created.id, payload: { items: [created.id], replyTo: source.id } });
      this.store.updateTask(task.id, { phase: 'working', finishedAt: undefined });
    }

    // Actions everybody can use alongside their main one.
    const members = this.activeMembers(task.teamId, task.id);
    const currentMember = members.find((entry) => entry.id === member.id);
    const canCloseBacklog = !superseded && !!currentMember && !currentMember.removed && !currentMember.taskId && currentMember.role === 'lead';
    applyBacklogActions(this.store.backlog, task, currentMember ?? member, reply.actions, canCloseBacklog);
    let askedUser = false;
    for (const action of reply.actions) {
      if (action.type === 'suggest' && action.text) this.store.handbook.suggest(task, member, action.text);
      if (action.type === 'doubt' && action.text) say('doubt', action.text, { payload: { open: true } });
      if (action.type === 'notify' && action.text) {
        const target = this.find(members, action.to, member.id);
        // The recipient reads it with their next turn; a notice alone does not start one.
        say('notify', action.text, { to: target?.id });
      }
      if (superseded) continue;
      if (action.type === 'resolve') this.resolveDoubt(task, member, action, say);
      if (action.type === 'ask_user' && action.text) {
        askedUser = true;
        say('question', action.text, { to: 'user', payload: { open: true, options: action.options,
          replyTo: delivery.purpose === 'chat' ? delivery.replyTo : this.finalDecision(task, delivery)?.id } });
      }
    }
    if (superseded) {
      const summary = reply.actions.find(({ type }) => type === 'done')?.summary;
      const text = reply.say || summary;
      if (text) say('message', text, summary && summary !== text ? { payload: { summary } } : {});
      return [];
    }
    if (leadTurn) return this.applyLead(task, member, delivery, reply, members, say, handbook);

    const main = reply.actions.find(({ type }) => ['done', 'approve', 'reject', 'ask', 'blocked'].includes(type));
    if (delivery.purpose === 'chat') {
      if (starts.length) {
        const interrupted = this.dropFinalTurns(task.id);
        // finish() advances the original delivery's task. Queue redirected work in
        // the same transaction, after its plan and any accompanying doubts exist.
        if (task.id !== delivery.taskId) this.advance(this.store.task(task.id)!);
        return interrupted;
      }
      const source = delivery.replyTo && this.store.message(delivery.replyTo);
      if (source && source.kind === 'ask' && source.payload.open && askedUser) {
        if (reply.say) say('message', reply.say);
      } else if (reply.say) this.answerTo(task, member, delivery, reply.say, say);
      else if (source && source.kind === 'ask' && source.payload.open) {
        this.nudge(task, member, delivery, `Answer the teammate's question in "say": ${source.text}`);
      }
      return [];
    }
    if (!main) {
      if (askedUser) return [];
      if (reply.say) say('message', reply.say);
      this.nudge(task, member, delivery, `Your reply had none of the actions that finish this turn (${delivery.purpose === 'work' ? 'done, ask, ask_user or blocked' : 'approve or reject'}).`);
      return [];
    }
    const asks = reply.actions.filter(({ type }) => type === 'ask');
    if (asks.length) {
      for (const { recipients, text } of asks) {
        const targets = this.recipients(members, recipients, member).targets;
        this.ask(task, member, targets.length ? targets : [this.lead(members)], text || reply.say, delivery, say);
      }
      return [];
    }
    if (main.type === 'blocked') {
      const lead = this.lead(members);
      const reason = main.text || reply.say;
      const message = say('notify', reason, { to: lead.id, itemId: item?.id, payload: { blocked: true, open: true } });
      this.deliver(task, lead, 'lead', `@${member.handle} is blocked on [${item?.key ?? 'the acceptance check'}]: ${reason}\n${ANSWER_HINT}`, { replyTo: message.id, itemId: item?.id });
      return [];
    }
    if (delivery.purpose === 'accept') return this.applyAcceptance(task, member, delivery, reply, main, say);
    if (!item) return [];
    if (delivery.purpose === 'review') this.applyReview(task, item, member, reply, main, say);
    else this.applyDone(task, item, member, delivery, reply, main, inspected, conflictCheck, say);
    return [];
  }

  private resolveDoubt(task: TeamTask, member: TeamMember, action: TeamAction, say: (kind: TeamMessageKind, text: string, options?: { payload?: TeamMessagePayload; to?: string }) => TeamMessage) {
    const doubt = this.store.openMessages(task.id, 'doubt').find(({ id }) => id === action.doubt);
    if (!doubt) return;
    if (doubt.from === member.id) {
      this.post(task, 'gate', 'system', `@${member.handle} raised this doubt, so somebody else has to settle it.`, { payload: { replyTo: doubt.id } });
      return;
    }
    const text = action.text || 'Settled.';
    this.settle(doubt, text);
    say('resolved', text, { to: doubt.from, payload: { replyTo: doubt.id } });
  }

  private answerTo(task: TeamTask, member: TeamMember, delivery: Delivery, text: string,
    say: (kind: TeamMessageKind, text: string, options?: { payload?: TeamMessagePayload; to?: string; itemId?: string }) => TeamMessage) {
    const source = delivery.replyTo ? this.store.message(delivery.replyTo) : undefined;
    // Keep the intent of the original question even if the lead assigned work in the meantime.
    say('answer', text, { to: source?.from, itemId: source?.itemId,
      payload: { replyTo: source?.id, ...(source?.payload.forUser && { forUser: true }) } });
    if (source) this.resume(task, source, member.id, `@${member.handle} answered: ${text}`);
  }
  private recipients(members: TeamMember[], names: string[], self: TeamMember) {
    const others = members.filter(({ id }) => id !== self.id);
    const targets = new Map<string, TeamMember>(), unknown: string[] = [];
    for (const name of names) {
      const found = name.toLowerCase() === 'all' ? others.filter(({ paused }) => !paused) : others.filter(({ id }) => id === this.find(members, name, self.id)?.id);
      if (!found.length) unknown.push(name);
      for (const entry of found) targets.set(entry.id, entry);
    }
    return { targets: [...targets.values()], unknown };
  }
  private ask(task: TeamTask, asker: TeamMember, targets: TeamMember[], question: string, delivery: Delivery,
    say: (kind: TeamMessageKind, text: string, options?: { payload?: TeamMessagePayload; to?: string }) => TeamMessage, forUser = false) {
    const message = say('ask', question, { to: targets.length === 1 ? targets[0].id : undefined,
      payload: { open: true, turn: delivery.id, replyTo: this.finalDecision(task, delivery)?.id,
        asked: targets.map(({ id }) => ({ id })), ...(forUser && { forUser: true }) } });
    for (const target of targets) if (target.role === 'lead') this.deliver(task, target, 'lead', `@${asker.handle} asks you: ${question}\n${ANSWER_HINT}`, { replyTo: message.id, itemId: message.itemId });
    else this.deliver(task, target, 'chat', `@${asker.handle} asks ${targets.length > 1 ? `${targets.map(({ handle }) => `@${handle}`).join(', ')}. Answer for yourself` : 'you'}: ${question}`, { replyTo: message.id });
  }
  private failedAnswer(task: TeamTask, lead: TeamMember, source: TeamMessage, memberId: string, reason: string, priority = 0) {
    const failed = `@${this.handle(memberId)} could not answer: ${reason}`;
    if (source.from === lead.id) return this.resume(task, source, memberId, failed, priority);
    // The lead answers in the member's place. If already addressed, wait for that answer.
    const asked = source.payload.asked ?? [{ id: memberId }];
    if (asked.some(entry => entry.id === lead.id)) return this.resume(task, source, memberId, failed, priority);
    this.store.updateMessage(source.id, { payload: { ...source.payload, asked: asked.map(entry =>
      entry.id === memberId ? { ...entry, id: lead.id } : entry) } });
    this.deliver(task, lead, 'lead', `@${this.handle(source.from)} asked: ${source.text}\n${failed}\n${ANSWER_HINT}`, { replyTo: source.id, itemId: source.itemId, priority });
  }

  // Continue the turn that ended with a question.
  private resume(task: TeamTask, source: TeamMessage, from: string, event: string, priority = 0) {
    const asker = this.store.member(source.from);
    if (!asker || !['ask', 'notify'].includes(source.kind)) return;
    if (source.payload.turn) {
      if (!source.payload.open) return;
      const asked = (source.payload.asked ?? [{ id: source.to! }]).map((entry) => entry.id === from ? { ...entry, answer: event } : entry);
      this.store.updateMessage(source.id, { payload: { ...source.payload, asked, open: asked.some(({ answer }) => !answer) } });
      // Waking the member for every single answer would cost a turn each and invite guesses about the rest.
      const asks = this.store.taskMessages(task.id).filter(({ kind, payload }) => kind === 'ask' && payload.turn === source.payload.turn);
      if (asks.some(({ payload }) => payload.open)) return;
      event = asks.flatMap(({ payload }) => payload.asked?.map(({ answer }) => answer) ?? []).filter(Boolean).join('\n\n');
    }
    const item = source.itemId ? this.store.item(source.itemId) : undefined;
    if (asker.removed) return;
    let resumed = false;
    if (asker.role === 'lead') { this.deliver(task, asker, 'lead', event, { replyTo: source.payload.replyTo, priority }); resumed = true; }
    else if (item && ['working', 'conflict'].includes(item.status) && item.assigneeId === asker.id) { this.deliver(task, asker, 'work', event, { itemId: item.id, priority }); resumed = true; }
    else if (item?.status === 'review' && item.reviewerId === asker.id) { this.deliver(task, asker, 'review', event, { itemId: item.id, priority }); resumed = true; }
    else if (task.phase === 'accepting') { this.deliver(task, asker, 'accept', event, { priority }); resumed = true; }
    if (resumed && source.kind === 'notify' && source.payload.blocked && source.payload.open) {
      this.store.updateMessage(source.id, { payload: { ...source.payload, open: false } });
      if (source.itemId) this.closeBlocked(task.id, source.itemId);
    }
  }

  // Gate's ordinary messages persist each handoff alongside the delivery. A review decision
  // stays open through clarifying questions, but never survives a change of assignment.
  private decisions(task: TeamTask, itemId?: string) {
    return this.store.taskMessages(task.id).filter(m => m.from === 'gate' && m.kind === 'message' &&
      m.itemId === itemId && m.payload.round && (itemId ? !m.payload.acceptance : m.payload.acceptance));
  }

  // Keep the immediate user message as the delivery source for images. Clarifications
  // point back to the same decision, even across multiple questions or a restart.
  private finalDecision(task: TeamTask, delivery: Delivery) {
    if (!task.acceptRounds || delivery.purpose !== 'lead' || !delivery.replyTo) return;
    const source = this.store.message(delivery.replyTo);
    const note = source?.payload.replyTo && (source.from === 'user' || source.kind === 'question')
      ? this.store.message(source.payload.replyTo) : source;
    if (note?.taskId === task.id && note.from === 'gate' && note.kind === 'message' &&
        note.payload.acceptance && note.payload.open && note.payload.round === task.acceptRounds) return note;
  }

  private decisionHistory(decisions: TeamMessage[]) {
    const previous = decisions.flatMap(m => m.payload.answer ? [`Round ${m.payload.round}: ${m.payload.answer}`] : []);
    return previous.length ? '\nPrevious lead decisions:\n' + previous.join('\n') : '';
  }

  private refer(task: TeamTask, text: string, instructions: string, itemId?: string, payload: TeamMessagePayload = {}) {
    const lead = this.lead(this.activeMembers(task.teamId, task.id));
    const note = this.post(task, 'gate', 'message', `${text} @${lead.handle} will decide how to proceed.`, { itemId, to: lead.id, payload });
    this.deliver(task, lead, 'lead', `${text}\n${instructions}`, { itemId, replyTo: note.id });
  }

  private integrateApproved(item: TeamItem, notes: string[]) {
    this.closeBlocked(item.taskId, item.id);
    const work = this.store.itemWork(item.id);
    this.store.updateItem(item.id, { status: work && item.commit ? 'merging' : 'done', unverified: [...item.unverified, ...notes] });
    if (work && item.commit) this.store.updateWork(work.id, { merge: { commit: item.commit } });
  }

  // A member can redirect only the request that created this task. The lead can
  // also consolidate finished steps, but only once all required checks passed.
  private mergeTarget(task: TeamTask, number?: number, direct?: TeamMessage): TeamTask | string {
    const target = this.store.tasks(task.teamId).find(t => t.number === number);
    if (!target) return `Task #${number ?? '?'} does not exist in this team.`;
    if (target.id === task.id) return 'Choose a different task to merge into.';
    if (target.phase === 'cancelled') return `Task #${number} was stopped.`;
    if (this.pending(task).length) return 'Other turns are still pending on this task.';
    const messages = this.store.taskMessages(task.id);
    if (direct && messages.some(m => m.from === 'user' && m.kind === 'message' && m.id !== direct.id)) {
      return 'Keep work in the task the user selected.';
    }
    if (messages.some(m => m.payload.open)) return 'Resolve the open questions or doubts on this task first.';
    if (messages.some(m => m.kind === 'report')) return 'This task already has a report.';
    const items = this.store.items(task.id);
    if (task.workspaces.length || this.store.taskWork(task.id).length || items.some(i => i.files || i.commit)) {
      return 'This task has file work and needs its own checks and report.';
    }
    if (!items.length && task.phase === 'planning') return target;
    if (!direct && items.length && items.every(i => i.status === 'done') &&
        (task.phase === 'reporting' || (task.phase === 'working' && !task.acceptRounds && items.every(i => !i.review)))) return target;
    return 'Only a new request or completed read-only work ready to report can be merged.';
  }

  private applyLead(task: TeamTask, lead: TeamMember, delivery: Delivery, reply: TeamReply, members: TeamMember[],
    say: (kind: TeamMessageKind, text: string, options?: Parameters<TeamEngine['post']>[4]) => TeamMessage,
    saveHandbook?: () => void): Delivery[] {
    const retry = (problem: string) => this.nudge(task, lead, delivery, saveHandbook
      ? problem + ' No handbook changes or decisions were saved. Include any intended handbook actions again using the current numbers.'
      : problem);
    const source = delivery.replyTo ? this.store.message(delivery.replyTo) : undefined;
    const merge = reply.actions.find(({ type }) => type === 'merge_into');
    if (merge) {
      const target = this.mergeTarget(task, merge.task);
      if (typeof target === 'string') { retry(target); return []; }
      saveHandbook?.();
      this.store.foldTask(task, target);
      // A completed supplement needs no second response or completion event.
      // A check in progress must cover the additional request as well.
      if (task.phase !== 'planning') {
        if (target.phase === 'done' || target.phase === 'working') return [];
        const interrupted = target.phase === 'planning' ? [] : this.dropFinalTurns(target.id);
        this.store.updateTask(target.id, { phase: 'working' });
        this.advance(this.store.task(target.id)!);
        return interrupted;
      }
      this.post(target, lead.id, 'message', reply.say || `This belongs to #${target.number}.`, { delivery });
      this.addToTask(target, lead, task.request, source?.id, source?.payload.images?.length ?? 0);
      return [];
    }
    const approvals = reply.actions.filter(action => action.type === 'accept');
    for (const action of approvals) {
      const item = this.store.items(task.id).find(entry => entry.key === action.key);
      const decision = item && this.decisions(task, item.id).at(-1);
      if (!action.text || !item?.review || task.phase !== 'working' || item.status !== 'working' ||
          lead.role !== 'lead' || item.assigneeId === lead.id || item.rounds < REVIEW_ROUNDS ||
          !decision?.payload.open || decision.payload.round !== item.rounds ||
          reply.actions.some(other => other !== action && other.key === action.key)) {
        retry('accept requires a reason and a pending review dispute on another member’s unchanged assignment. You cannot accept a final check.');
        return [];
      }
    }
    const plan = reply.actions.find(({ type }) => type === 'plan');
    if (plan) this.store.updateTask(task.id, { ...(plan.title && { title: plan.title }), ...(plan.understanding && { understanding: plan.understanding }) });
    for (const action of reply.actions) {
      if (action.type === 'hire') this.applyHire(task, lead, action, say);
      if (action.type === 'drop' || action.type === 'accept') {
        const item = this.store.items(task.id).find(({ key, status }) => key === action.key && status !== 'done');
        if (!item) continue;
        const decision = this.decisions(task, item.id).at(-1);
        if (action.type === 'drop') {
          if (decision?.payload.open) this.settle(decision, reply.say || 'Dropped');
          this.closeBlocked(task.id, item.id);
          this.dropItemWork(item);
          this.store.clearLeadAcceptance(item.id);
          this.store.updateItem(item.id, { status: 'dropped' });
        } else {
          const reason = LEAD_ACCEPTED + action.text;
          this.settle(decision!, reason);
          this.store.setSmall(item.id, false);
          if (item.commit) {
            this.store.setLeadAcceptance(item.id, {
              commit: item.commit,
              reason: action.text!,
              leadId: lead.id,
              summary: item.summary,
            });
          }
          this.integrateApproved(item, [reason]);
          say('message', `[${item.key}] ${reason}`, { itemId: item.id });
        }
      }
    }
    const assigned = this.assign(task, lead, reply.actions.filter(({ type }) => type === 'assign'));
    if (assigned.items.length) {
      const changes = assigned.items.map(id => this.store.item(id)!);
      const describe = (item: TeamItem) => `[${item.key}] @${this.handle(item.assigneeId)}: ${item.title}${item.detail !== item.title ? ' — ' + item.detail : ''}`;
      for (const item of changes) {
        if (item.rounds < REVIEW_ROUNDS) continue;
        const decision = this.decisions(task, item.id).at(-1);
        if (decision?.payload.open) this.settle(decision, [reply.say, describe(item)].filter(Boolean).join(' '));
      }
      const final = task.acceptRounds ? this.decisions(task).at(-1) : undefined;
      if (final?.payload.open) this.settle(final, [reply.say, ...changes.map(describe)].filter(Boolean).join(' '));
    }
    // A lead may request a fresh independent check without changing the item count.
    // A report or finish action does not authorize bypassing a failed check.
    if (reply.say && !reply.actions.some(({ type }) => type !== 'later')) {
      const decision = this.finalDecision(task, delivery);
      if (decision) this.settle(decision, reply.say);
    }
    if (assigned.items.length && (task.phase === 'accepting' || task.phase === 'reporting' || task.acceptRounds)) {
      assigned.interrupted.push(...this.dropFinalTurns(task.id));
    }
    const asks = reply.actions.filter(({ type, text }) => type === 'ask' && text);
    // The same question to several members is one message in the group.
    const questions = new Map<string, string[]>();
    for (const { recipients, text } of asks) questions.set(text!, [...questions.get(text!) ?? [], ...recipients]);
    const addressed = [...questions].map(([text, names]) => ({ text, names, ...this.recipients(members, names, lead) }));
    const problems = [...assigned.problems, ...addressed.flatMap(({ names, unknown }) => names.length ? unknown.map((name) => `There is no available member "${name}" to ask.`) : ['Every question needs "to".'])];
    // A supplement keeps the original question alive. When the lead is one of
    // the recipients, require their answer too, even if they updated the plan.
    const askedItem = source?.kind === 'ask' && source.payload.open && source.itemId ? this.store.item(source.itemId) : undefined;
    const supplementedAsk = askedItem && assigned.items.includes(askedItem.id) && askedItem.assigneeId === source?.from &&
      ['working', 'conflict'].includes(askedItem.status);
    if (source && supplementedAsk && !reply.say) problems.push(`Answer the teammate's question in "say": ${source.text}`);
    if (problems.length) {
      // The valid part of a plan stays; the lead repairs the rest.
      retry(problems.join(' '));
    }
    if (assigned.items.length) {
      say('plan', reply.say || plan?.understanding || 'Plan updated.', { payload: { items: assigned.items, ...(reply.say && { understanding: plan?.understanding }) } });
      if (task.phase !== 'working') {
        this.store.updateTask(task.id, { phase: 'working', finishedAt: undefined });
        task = { ...task, phase: 'working', finishedAt: undefined };
      }
    }
    const items = this.store.items(task.id);
    const hasItems = items.some(({ status }) => status !== 'dropped');
    if (task.phase === 'working' && !hasItems) {
      this.store.updateTask(task.id, { phase: 'planning' });
      task = { ...task, phase: 'planning' };
    }
    const answersMember = source && this.store.member(source.from) && ['ask', 'notify'].includes(source.kind);
    const reported = reply.actions.find(({ type }) => type === 'report');
    const pending = asks.length || reply.actions.some(({ type }) => type === 'ask_user') || problems.length ||
      this.store.openMessages(task.id, 'question').length || this.pending(task).some(d => d.superseded);
    const report = !assigned.items.length && !pending && (
      (task.phase === 'reporting' && (!!reported || !this.pending(task).length)) ||
      (task.phase === 'planning' && !hasItems && !!reported)
    );
    if (reply.say && !assigned.items.length && !report) {
      if (answersMember) this.answerTo(task, lead, delivery, reply.say, say);
      else say('message', reply.say);
    } else if (reply.say && answersMember) {
      const item = source.itemId ? this.store.item(source.itemId) : undefined;
      if (item && (!assigned.items.includes(item.id) || supplementedAsk)) {
        this.resume(task, source, lead.id, `@${lead.handle} answered: ${reply.say}`);
      }
    }
    // Even a dropped assignment means this was a work task.
    for (const { targets, text } of addressed) if (targets.length) this.ask(task, lead, targets, text, delivery, say, items.length === 0);
    if (problems.length) return assigned.interrupted;
    // Nothing assigned and nothing pending: the request needed only an answer.
    if (!report && task.phase === 'planning' && !hasItems && !pending) {
      if (reply.actions.some(({ type }) => type === 'finish') || delivery.nudged) {
        this.closeBlocked(task.id);
        this.store.updateTask(task.id, { phase: 'done', finishedAt: Date.now() });
      } else if (!this.pending(task).length) {
        retry('You did not assign anything. Assign the work, or use finish if your answer was enough.');
        return assigned.interrupted;
      }
    }
    saveHandbook?.();
    if (report) this.report(task, lead, reported?.text || reply.say, delivery);
    return assigned.interrupted;
  }

  private assign(task: TeamTask, lead: TeamMember, actions: TeamAction[]) {
    const problems: string[] = [];
    const items: string[] = [];
    const interrupted: Delivery[] = [];
    const members = this.activeMembers(task.teamId, task.id);
    const known = new Set([...this.store.items(task.id).map(({ key }) => key), ...actions.map(({ key }) => key)]);
    for (const action of actions) {
      const target = this.find(members, action.to, lead.id);
      const existing = this.store.items(task.id).find(({ key }) => key === action.key);
      if (action.add) {
        if (!existing || !members.some(m => m.id === existing.assigneeId) || existing.status === 'done' || existing.status === 'dropped' ||
            (action.to && target?.id !== existing.assigneeId) || (action.title && action.title !== existing.title)) {
          problems.push(`Use "add" only on an unfinished assignment with the same owner and title ("${action.key}").`);
          continue;
        }
        // A partial plan can be sent back for correction. Repeating its successful addition is a no-op.
        if (existing.detail.endsWith('\n\n' + action.add)) continue;
        // A queued continuation (answer, rejection, conflict, etc.) reads the latest detail
        // at send time. Keep its event and priority. An unanswered question will enqueue
        // that continuation when the user replies, so don't wake the author early either.
        const detail = existing.detail + '\n\n' + action.add;
        const hadAcceptance = !!this.store.leadAcceptance(existing.id);
        const continuing = !hadAcceptance && ['working', 'conflict'].includes(existing.status) && (
          this.store.deliveries('queued').some(d => d.itemId === existing.id && d.purpose === 'work' && d.memberId === existing.assigneeId) ||
          this.store.openMessages(task.id, 'question').some(q => q.itemId === existing.id) ||
          this.store.openMessages(task.id, 'ask').some(q => q.itemId === existing.id && q.from === existing.assigneeId)
        );
        this.store.clearLeadAcceptance(existing.id);
        const cleanedUnverified = existing.unverified.filter(note => !note.startsWith(LEAD_ACCEPTED));
        const unverifiedPatch = cleanedUnverified.length !== existing.unverified.length ? { unverified: cleanedUnverified } : {};
        if (continuing) this.store.updateItem(existing.id, { detail, ...unverifiedPatch });
        else {
          this.closeBlocked(task.id, existing.id);
          interrupted.push(...this.amendItemWork(existing, this.store.itemWork(existing.id) ?? undefined, true));
          this.store.updateItem(existing.id, { detail, status: 'waiting', reviewerId: undefined, ...unverifiedPatch });
        }
        if (this.store.smallReview(existing.id)) this.store.setSmall(existing.id, true);
        if (!items.includes(existing.id)) items.push(existing.id);
        continue;
      }
      if (!action.key || !action.title) { problems.push('Every assignment needs a key and a title.'); continue; }
      if (!target) { problems.push(`There is no available member "${action.to ?? ''}" for "${action.key}".`); continue; }
      const missing = action.after.filter((key) => !known.has(key) || key === action.key);
      if (missing.length) { problems.push(`"${action.key}" waits for unknown items: ${missing.join(', ')}.`); continue; }
      if (existing?.status === 'done') { problems.push(`"${action.key}" is already finished. Use a new key for further work.`); continue; }
      const continuing = existing?.assigneeId === target.id && existing.status !== 'dropped';
      const work = existing && this.store.itemWork(existing.id);
      const files = continuing && (work || existing.base) ? existing.files : action.files ?? (continuing ? existing.files : true);
      const small = files && action.small === true;
      const values = { title: action.title, detail: action.detail ?? action.title, assigneeId: target.id, after: action.after, files,
        review: small || (action.review ?? (continuing ? existing.review : files && target.role === 'developer')) };
      if (existing) {
        this.closeBlocked(task.id, existing.id);
        this.store.clearLeadAcceptance(existing.id);
        const cleanedUnverified = existing.unverified.filter(note => !note.startsWith(LEAD_ACCEPTED));
        const unverifiedPatch = cleanedUnverified.length !== existing.unverified.length ? { unverified: cleanedUnverified } : {};
        if (continuing) interrupted.push(...this.amendItemWork(existing, work || undefined));
        else this.dropItemWork(existing);
        const retained = !continuing && work ? ` Previous work is on branch ${work.branch} in ${work.directory}${existing.commit ? ` at ${existing.commit}` : ''}.` : '';
        this.store.updateItem(existing.id, { ...values, detail: values.detail + retained, status: 'waiting',
          reviewerId: undefined, ...unverifiedPatch, ...(!continuing && work && { base: undefined, commit: undefined }) });
        items.push(existing.id);
      } else items.push(this.store.addItem(task.id, { key: action.key, ...values }).id);
      if (small || existing) this.store.setSmall(items.at(-1)!, small);
    }
    // A cycle would wait forever.
    const all = this.store.items(task.id).filter(({ status }) => status !== 'dropped');
    const settled = new Set(all.filter(({ status }) => status === 'done').map(({ key }) => key));
    for (let changed = true; changed;) {
      changed = false;
      for (const item of all) if (!settled.has(item.key) && item.after.every((key) => settled.has(key) || !all.some((entry) => entry.key === key))) { settled.add(item.key); changed = true; }
    }
    const cycle = all.filter(({ key }) => !settled.has(key));
    if (cycle.length) {
      problems.push(`These items wait for each other, so their order was removed: ${cycle.map(({ key }) => key).join(', ')}.`);
      for (const item of cycle) this.store.updateItem(item.id, { after: [] });
    }
    return { items, problems, interrupted };
  }

  private amendItemWork(item: TeamItem, work?: MemberWork, supplement = false) {
    if (work?.merge) this.store.updateWork(work.id, { merge: { ...work.merge, paused: false } });
    for (const question of this.store.openMessages(item.taskId, 'question')) {
      if (question.itemId === item.id && (!supplement || question.from === 'gate')) this.settle(question, 'Assignment requirements updated');
    }
    const interrupted: Delivery[] = [];
    for (const delivery of this.store.deliveries('queued', 'sending', 'running')) {
      if (delivery.itemId !== item.id || (delivery.purpose !== 'work' && delivery.purpose !== 'review')) continue;
      if (delivery.purpose === 'work' && delivery.status !== 'queued') continue;
      if (delivery.status === 'running') interrupted.push(delivery);
      this.store.updateDelivery(delivery.id, { status: 'dropped' });
    }
    return interrupted;
  }
  private dropItemWork(item: TeamItem) {
    const work = this.store.itemWork(item.id);
    if (work) {
      this.store.updateWork(work.id, { active: false, merge: work.merge && { ...work.merge, paused: false } });
      for (const question of this.store.openMessages(item.taskId, 'question')) {
        if (question.payload.mergeId === work.id) this.settle(question, 'Assignment changed');
      }
    }
    for (const delivery of this.store.deliveries('queued', 'sending', 'running')) {
      if (delivery.itemId !== item.id || (!work && delivery.status !== 'queued')) continue;
      this.store.updateDelivery(delivery.id, { status: 'dropped' });
    }
  }

  private applyDone(task: TeamTask, item: TeamItem, member: TeamMember, delivery: Delivery, reply: TeamReply, action: TeamAction,
    inspected: Inspection | undefined, conflictCheck: ConflictResolutionCheck | undefined,
    say: (kind: TeamMessageKind, text: string, options?: Parameters<TeamEngine['post']>[4]) => TeamMessage) {
    // The lead may have moved the item to somebody else during this turn.
    if (!['working', 'conflict'].includes(item.status) || item.assigneeId !== member.id) { if (reply.say) say('message', reply.say); return; }
    const work = this.store.itemWork(item.id);
    if (work && inspected?.dirty && delivery.nudged) {
      this.stuck(delivery, 'The member worktree still has uncommitted changes. Commit or move them before trying again.');
      return;
    }
    if (inspected?.dirty && !delivery.nudged) {
      this.nudge(task, member, delivery, 'Gate found uncommitted changes in the working directory. Commit them, or remove what does not belong.');
      return;
    }
    const base = inspected?.base ?? item.base;
    const commit = inspected?.head && inspected.head !== base ? inspected.head : undefined;
    const accepted = this.store.leadAcceptance(item.id);
    let keepAccepted = !accepted;
    if (accepted) {
      if (accepted.conflictBase && work && commit && conflictCheck?.valid) {
        keepAccepted = true;
        this.store.setLeadAcceptance(item.id, {
          ...accepted,
          conflictFiles: conflictCheck.conflictFiles.length ? conflictCheck.conflictFiles : accepted.conflictFiles,
          conflictTree: conflictCheck.conflictTree,
          extraFiles: conflictCheck.extraFiles,
          unchangedConflictFiles: conflictCheck.unchangedConflictFiles,
        });
      } else {
        this.store.clearLeadAcceptance(item.id);
      }
    }
    const unverified = [
      ...(keepAccepted ? item.unverified.filter(note => note.startsWith(LEAD_ACCEPTED)) : []),
      ...action.unverified,
      ...(inspected?.dirty ? ['Uncommitted changes remain in the working directory.'] : []),
    ];
    const summary = action.summary || reply.say;
    this.closeBlocked(task.id, item.id);
    this.store.updateItem(item.id, { summary, base, commit, evidence: action.evidence, unverified });
    // Keep a named reviewer across rounds. An automatic assignment only lasts for one review,
    // even if the original handoff moved, or the reviewer paused to ask a question.
    const pinned = item.review && item.reviewerId && !this.store.autoReview(item.id)
      ? this.activeMembers(task.teamId, task.id).find(m => m.id === item.reviewerId && m.id !== member.id) : undefined;
    const reviewer = item.review ? pinned ?? this.candidates(task, this.store.deliveries('queued', 'sending', 'running'), member)[0]?.member : undefined;
    const done = say('done', reply.say || summary, { to: reviewer?.id, payload: { evidence: action.evidence, unverified, commit, ...(reply.say && summary !== reply.say && { summary }) } });
    if (!reviewer) {
      if (item.review) {
        this.store.updateItem(item.id, { status: 'review', reviewerId: undefined });
        this.refer(task, `Nobody else is available to review [${item.key}].`,
          'Hire a temporary reviewer or change the assignment. The work is waiting for review.', item.id);
        return;
      }
      // Without a branch or a readable one, Gate cannot rule out changes.
      const files = item.files && (!inspected || !!commit || inspected.dirty);
      this.store.updateItem(item.id, { status: work && commit ? 'merging' : 'done', files });
      if (work && commit) this.store.updateWork(work.id, { merge: { commit } });
      return;
    }
    this.store.updateItem(item.id, { status: 'review', reviewerId: reviewer.id, autoReview: !pinned });
    this.deliver(task, reviewer, 'review', this.reviewEvent(task, { ...item, base }, member, reviewer, summary, commit, action.evidence),
      { itemId: item.id, checkMessage: pinned ? undefined : done.id });
  }
  private reviewEvent(task: TeamTask, item: TeamItem, author: TeamMember, reviewer: TeamMember, summary: string, commit: string | undefined, evidence: string[]) {
    const workspace = this.store.itemWork(item.id) ?? this.workspaceOf(task, author);
    const accepted = this.store.leadAcceptance(item.id);
    const conflictReview = accepted?.conflictBase ? accepted : undefined;
    const focus = conflictReview ? [...new Set([...(conflictReview.conflictFiles ?? []), ...(conflictReview.extraFiles ?? [])])] : [];
    const leadNote = conflictReview ? [
      `Lead decision on [${item.key}]: @${this.handle(conflictReview.leadId)} already accepted commit ${conflictReview.commit.slice(0, 10)}${conflictReview.summary ? ` (${conflictReview.summary})` : ''} over earlier review objections.`,
      `Reason: ${conflictReview.reason}`,
      `Review scope: Review ONLY the merge conflict resolution${conflictReview.conflictFiles?.length ? ` (${conflictReview.conflictFiles.join(', ')})` : ''}. Do NOT reject for the already-accepted disputed part or re-litigate the lead's decision. New problems introduced while resolving the conflict may still be rejected normally.`,
      conflictReview.extraFiles?.length
        ? `Changes outside the conflict were also detected (${conflictReview.extraFiles.join(', ')}). Review those outside-conflict changes normally and reject if they have problems.`
        : 'If you notice any changes outside the conflict, review those extra changes normally.',
    ].join('\n') : '';
    const unchanged = conflictReview?.unchangedConflictFiles ?? [];
    const missingArgs = unchanged.length ? ` -- ${unchanged.map(quote).join(' ')}` : '';
    const change = commit && workspace
      ? this.sameMachine(author.serverId, reviewer.serverId)
        ? conflictReview?.conflictTree
          ? [
              `Change (conflict resolution${conflictReview.extraFiles?.length ? ' and outside-conflict edits' : ''}): git diff ${conflictReview.conflictTree} ${commit} in ${workspace.directory}`,
              ...(unchanged.length ? [
                `Conflict files matching the merge tree (${unchanged.join(', ')}) — compare against both sides:\n` +
                `  git diff ${conflictReview.commit}..${commit}${missingArgs} in ${workspace.directory}\n` +
                `  git diff ${item.base ?? `${commit}~1`}..${commit}${missingArgs} in ${workspace.directory}`,
              ] : []),
              `Full branch diff (for context): git diff ${item.base ?? `${commit}~1`}..${commit} in ${workspace.directory}`,
            ].join('\n')
          : conflictReview
            ? `Change (conflict resolution vs accepted commit): git diff ${conflictReview.commit}..${commit}${focus.length ? ` -- ${focus.map(quote).join(' ')}` : ''} in ${workspace.directory}\n` +
              `Change (conflict resolution vs integration branch): git diff ${item.base ?? `${commit}~1`}..${commit}${focus.length ? ` -- ${focus.map(quote).join(' ')}` : ''} in ${workspace.directory}`
            : `Change: git diff ${item.base ?? `${commit}~1`}..${commit} in ${workspace.directory}`
        : conflictReview
          ? `Change: conflict resolution on commit ${commit.slice(0, 10)} (building on accepted commit ${conflictReview.commit.slice(0, 10)}) on ${this.machines.get(author.serverId) ?? 'another machine'}. You are on a different machine, so the conflict-resolution patch is attached. Ask @${author.handle} to run what you cannot, and list it under unverified.`
          : `Change: commit ${commit.slice(0, 10)} on ${this.machines.get(author.serverId) ?? 'another machine'}. You are on a different machine, so the patch is attached. Ask @${author.handle} to run what you cannot, and list it under unverified.`
      : 'There is no commit for this item. Check the described result directly.';
    const roundNote = item.rounds
      ? conflictReview
        ? `This is round ${item.rounds + 1} of the conflict-resolution review. Check that the earlier conflict-resolution problems are fixed.`
        : `This is round ${item.rounds + 1}. Check that the earlier problems are fixed.`
      : '';
    return [`Review [${item.key}] ${item.title} by @${author.handle}.`, `Assignment: ${item.detail}`, `Reported: ${summary}`,
      evidence.length ? `Reported checks:\n${evidence.map((entry) => `- ${entry}`).join('\n')}` : 'No checks were reported.',
      leadNote, change, roundNote].filter(Boolean).join('\n\n');
  }

  private applyReview(task: TeamTask, item: TeamItem, member: TeamMember, reply: TeamReply, action: TeamAction,
    say: (kind: TeamMessageKind, text: string, options?: Parameters<TeamEngine['post']>[4]) => TeamMessage) {
    if (item.status !== 'review' || item.reviewerId !== member.id) { if (reply.say) say('message', reply.say); return; }
    this.closeBlocked(task.id, item.id);
    const assignee = this.store.member(item.assigneeId);
    if (action.type === 'approve') {
      const small = this.store.smallReview(item.id);
      const reason = small && action.finalCheck;
      const text = (reply.say || 'Approved.') + (reason ? '\nSeparate final check requested: ' + reason : '');
      const approval = say('approve', text,
        { to: item.assigneeId, payload: { evidence: action.evidence, unverified: action.unverified, commit: item.commit } });
      if (small && !reason && !this.store.openMessages(task.id, 'doubt').length) this.store.approveSmall(item.id, approval.id);
      this.integrateApproved(item, action.unverified);
      return;
    }
    const rounds = item.rounds + 1;
    const reasons = action.reasons.length ? action.reasons : [reply.say];
    say('reject', reply.say || 'Changes needed.', { to: item.assigneeId, payload: { reasons, round: rounds } });
    this.store.updateItem(item.id, { status: 'working', rounds });
    const event = `@${member.handle} returned [${item.key}] ${item.title}:\n${reasons.map((entry) => `- ${entry}`).join('\n')}\nFix it, or explain in "say" why a point is wrong, then report done again.`;
    if (rounds >= REVIEW_ROUNDS) {
      const lead = this.lead(this.activeMembers(task.teamId, task.id));
      const previous = this.decisions(task, item.id);
      const history = this.store.taskMessages(task.id).filter(m => m.itemId === item.id);
      const author = history.findLast(m => m.kind === 'done' && m.from === item.assigneeId);
      const reviews = history.filter(m => m.kind === 'reject' && !m.payload.acceptance).map(m =>
        `Round ${m.payload.round}, @${this.handle(m.from)}: ${m.text}\n${m.payload.reasons?.join('\n') ?? ''}`);
      const dispute = `@${assignee?.handle} and @${member.handle} have not agreed on [${item.key}] after ${rounds} rounds.`;
      const details = [author?.text, author?.payload.summary ?? item.summary, ...reviews].filter(Boolean).join('\n');
      if (item.assigneeId !== lead.id && previous.length < LEAD_DECISIONS) {
        this.refer(task, dispute, `The author and reviewers said:\n${details}\nRevise or reassign the same key, drop it, or accept the current change with ${JSON.stringify({ type: 'accept', key: item.key, text: 'your reason' })}.`,
          item.id, { round: rounds, open: true });
        return;
      }
      const held = this.store.addDelivery({ teamId: task.teamId, taskId: task.id, itemId: item.id, memberId: item.assigneeId, purpose: 'work', event });
      this.store.updateDelivery(held.id, { status: 'dropped' });
      this.post(task, 'gate', 'question', dispute + '\n' + details + this.decisionHistory(previous),
        { to: 'user', itemId: item.id, payload: { open: true, deliveryId: held.id, options: ['Try again', 'Let the lead decide', 'Accept the change'] } });
      return;
    }
    if (assignee) this.deliver(task, assignee, 'work', event, { itemId: item.id });
  }

  private currentCheck(task: TeamTask) {
    // A review that served as the final check has no separate handoff.
    return Math.max(0, ...this.store.taskMessages(task.id).map(({ kind, itemId, payload }) =>
      (kind === 'handoff' || (kind === 'approve' && itemId)) && payload.acceptance ? payload.check ?? 0 : 0));
  }
  private checkOf(task: TeamTask, delivery: Delivery) {
    return (delivery.replyTo ? this.store.message(delivery.replyTo)?.payload.check : undefined) ?? this.currentCheck(task);
  }
  private obsoleteFinalTurn(task: TeamTask, delivery: Delivery) {
    if (delivery.purpose === 'report') return delivery.status === 'dropped' || task.phase !== 'reporting';
    return delivery.purpose === 'accept' && (delivery.superseded || delivery.status === 'dropped' || task.phase !== 'accepting' ||
      this.checkOf(task, delivery) !== this.currentCheck(task));
  }
  private uncertainCheck(question: TeamMessage, delivery: Delivery) {
    return delivery.purpose === 'accept' && question.payload.checkOutcome !== 'ended';
  }
  private retireFinalFailure(question: TeamMessage, delivery: Delivery) {
    this.store.updateDelivery(delivery.id, { status: 'dropped' });
    this.settle(question, 'This turn is no longer needed.');
  }
  private dropFinalTurns(taskId: string, excludeId?: string) {
    this.closeBlocked(taskId, undefined, true);
    const records = this.store.taskMessages(taskId);
    const previous = records.findLast(m => m.kind === 'report' || (m.kind === 'approve' && m.payload.acceptance));
    if (previous?.kind === 'approve' && previous.itemId) this.revokeSmallCheck(previous);
    const running: Delivery[] = [];
    for (const other of this.store.deliveries('queued', 'sending', 'running')) {
      if (other.taskId !== taskId || (other.purpose !== 'accept' && other.purpose !== 'report') || other.id === excludeId) continue;
      if (other.purpose === 'accept' && other.status === 'sending') {
        // A session ID is not an acknowledgement. Keep the send pending even across a restart.
        this.store.updateDelivery(other.id, { superseded: true });
        continue;
      }
      if (other.status === 'running') running.push(other);
      this.store.updateDelivery(other.id, { status: 'dropped' });
      this.watches.delete(other.id);
    }
    // A failed turn is waiting on its question, not in the active delivery queue.
    for (const question of this.store.openMessages(taskId, 'question')) {
      const id = question.payload.deliveryId;
      if (!id || id === excludeId) continue;
      const failed = this.store.delivery(id);
      if (failed && this.uncertainCheck(question, failed)) continue;
      if (failed?.taskId === taskId && failed.status === 'failed' && (failed.purpose === 'accept' || failed.purpose === 'report')) {
        this.retireFinalFailure(question, failed);
      } else if (this.disputed(question)) {
        // New work supersedes the result. It must pass a new check, even if the old question is still on screen.
        this.settle(question, 'New work requires a fresh final check.');
      }
    }
    return running;
  }

  private applyAcceptance(task: TeamTask, member: TeamMember, delivery: Delivery, reply: TeamReply, action: TeamAction,
    say: (kind: TeamMessageKind, text: string, options?: Parameters<TeamEngine['post']>[4]) => TeamMessage) {
    const current = this.currentCheck(task);
    const check = this.checkOf(task, delivery);
    if (task.phase !== 'accepting' || check !== current) { if (reply.say) say('message', reply.say); return []; }
    const lead = this.lead(this.activeMembers(task.teamId, task.id));
    if (action.type === 'approve') {
      const handoffs = this.checks(task, check, 'handoff');
      const total = handoffs[0]?.payload.checks ?? handoffs.length;
      say('approve', reply.say || 'The result matches the request.', {
        payload: { acceptance: true, check, ...(total && { checks: total }), evidence: action.evidence, unverified: action.unverified },
      });
      return [];
    }
    const rounds = task.acceptRounds + 1;
    const reasons = action.reasons.length ? action.reasons : [reply.say];
    say('reject', reply.say || 'The result does not match the request yet.', { to: lead.id, payload: { acceptance: true, reasons, round: rounds } });
    return this.failedCheck(task, delivery, `The acceptance check by @${member.handle} failed:\n${reasons.map((entry) => `- ${entry}`).join('\n')}`);
  }

  private failedCheck(task: TeamTask, delivery: Delivery, reason: string) {
    const cancelled = this.dropFinalTurns(task.id, delivery.id);
    const lead = this.lead(this.activeMembers(task.teamId, task.id));
    const rounds = task.acceptRounds + 1;
    this.store.updateTask(task.id, { phase: 'working', acceptRounds: rounds });
    if (rounds >= FINAL_FAILURE_LIMIT) {
      this.askAboutFinalCheck(task, lead, `The result failed the acceptance check ${rounds} times. ${reason}`);
    } else this.refer(task, reason, RECHECK_HINT, undefined, { acceptance: true, round: rounds, open: true });
    return cancelled;
  }

  private askAboutFinalCheck(task: TeamTask, lead: TeamMember, reason: string) {
    // Keep the same held delivery as older questions, including their retry and override choices.
    const previous = this.decisions(task);
    const outstanding = previous.at(-1);
    if (outstanding?.payload.open) this.settle(outstanding, 'The lead could not decide.');
    const held = this.store.addDelivery({ teamId: task.teamId, taskId: task.id, memberId: lead.id, purpose: 'lead',
      event: reason + '\nThe user chose Try again. Gate will run a fresh check when work is finished. Assign any fixes under new keys. You cannot waive this final check.' });
    this.store.updateDelivery(held.id, { status: 'dropped' });
    this.post(task, 'gate', 'question', reason + this.decisionHistory(previous),
      { to: 'user', payload: { open: true, deliveryId: held.id, options: ['Try again', 'Let the lead decide', 'Accept the result'] } });
  }

  private checks(task: TeamTask, check: number, kind: 'approve' | 'handoff') {
    return this.store.taskMessages(task.id).filter((entry) => entry.kind === kind && entry.payload.acceptance && entry.payload.check === check);
  }

  private report(task: TeamTask, lead: TeamMember, text: string, delivery: Delivery) {
    const items = this.store.items(task.id).filter(({ status }) => status === 'done');
    const messages = this.store.taskMessages(task.id);
    const lastReport = messages.findLast(({ kind }) => kind === 'report')?.id ?? 0;
    const sinceReport = (entry: TeamMessage) => entry.id > lastReport;
    const check = this.currentCheck(task);
    const handoffs = check ? this.checks(task, check, 'handoff').filter(sinceReport) : [];
    const approvals = check ? this.checks(task, check, 'approve').filter(sinceReport) : [];
    // No handoff exists when a machine has no eligible checker. The settled Gate
    // question still records the authorization and why the check could not run.
    const waiver = messages.findLast(m => m.id > (handoffs.at(-1)?.id ?? lastReport) && m.kind === 'question' &&
      m.payload.answer === 'Accept the result' && this.disputed(m));
    const combined = !waiver && !handoffs.length && approvals.length === 1 && approvals[0].itemId;
    if (combined && (this.smallApproval(task)?.id !== approvals[0].id || this.store.openMessages(task.id, 'doubt').length)) {
      // A new request or doubt reached the team while the lead was writing the report.
      this.revokeSmallCheck(approvals[0]);
      this.store.updateTask(task.id, { phase: 'working' });
      return;
    }
    const checks = !waiver && (combined || (handoffs.length && approvals.length >= handoffs.length)) ? approvals : [];
    const open = [...new Set(items.flatMap((entry) => entry.unverified))];
    const overruled = !checks.length && (handoffs.length > 0 || messages.some(entry => sinceReport(entry) && entry.kind === 'reject' && entry.payload.acceptance));
    const unverified = checks.length ? [...new Set([...checks.flatMap(({ payload }) => payload.unverified ?? []),
      ...open.filter(note => note.startsWith(LEAD_ACCEPTED)),
      ...items.flatMap(item => combined && item.id !== combined ? item.unverified : [])])]
      : [...(overruled ? ['The final check did not pass.'] : []),
        ...(waiver ? [`The user accepted the result without a successful final check. ${waiver.text}`] : []), ...open];
    const earlier = open.filter((entry) => !unverified.includes(entry));
    // The lead can finish before a separately addressed member identifies the
    // task. Keep the original notification ID, but include the new check results.
    const previous = reportToAmend(messages);
    const result = text || previous?.text || 'The task is finished.';
    const payload = { items: items.map(({ id }) => id), evidence: checks.flatMap(({ payload }) => payload.evidence ?? []),
      unverified, earlier, workspaces: task.workspaces };
    if (previous) {
      this.store.updateMessage(previous.id, { text: result, payload, serverId: delivery.serverId, sessionId: delivery.sessionId });
    } else {
      this.post(task, lead.id, 'report', result, { to: 'user', delivery, payload });
    }
    this.closeBlocked(task.id);
    this.store.updateTask(task.id, { phase: 'done', finishedAt: Date.now() }, { amendingReport: !!previous });
  }

  // --- Progress ---------------------------------------------------------------------------------------------------

  // Gate moves the plan forward. Members only report what they did.
  private advance(task: TeamTask, last?: Delivery) {
    if (task.phase === 'working') this.progress(task, last);
    // Nobody is working and nobody was asked: a member forgot to act on an answer.
    const phase = this.store.task(task.id)!.phase;
    if (phase === 'done' || phase === 'cancelled' || this.pending(task).length || this.store.taskWork(task.id).some(({ merge }) => merge && !merge.paused) ||
        this.store.openMessages(task.id, 'question').length) return;
    // Wait for pending turns before requesting a report. A chat may have added work
    // while the final check was finishing, or may simply have answered a question.
    if (phase === 'accepting') {
      const check = this.currentCheck(task);
      const expected = this.checks(task, check, 'handoff').length;
      if (expected && this.checks(task, check, 'approve').length >= expected) {
        this.requestReport(task);
        return;
      }
      // No check is running and at least one result is missing. A lead's answer
      // cannot stand in for either the missing approval or permission to retry.
      const lead = this.lead(this.activeMembers(task.teamId, task.id));
      if (last?.nudged && last.purpose === 'lead') {
        this.askAboutFinalCheck(task, lead, 'The final check is incomplete and may have run. Check the session before choosing Try again.');
      } else {
        this.deliver(task, lead, 'lead', `Nobody is working on this task now. ${INCOMPLETE_CHECK_HINT}`, { nudged: true });
      }
      return;
    }
    // A member answered the user directly and nothing else was requested.
    if (phase === 'planning' && last?.purpose === 'chat' && last.replyTo && this.store.message(last.replyTo)?.from === 'user' &&
      !this.store.items(task.id).length && !this.store.openMessages(task.id, 'doubt').length) {
      this.closeBlocked(task.id);
      this.store.updateTask(task.id, { phase: 'done', finishedAt: Date.now() });
      return;
    }
    const unfinished = this.unfinished(task);
    const open = unfinished.map(({ key }) => key);
    const removed = unfinished.flatMap(({ key, status, reviewerId, assigneeId }) => {
      const owner = this.store.member(status === 'review' && reviewerId ? reviewerId : assigneeId);
      return owner?.removed ? [`[${key}] (@${owner.handle} was removed)`] : [];
    });
    const lead = this.lead(this.activeMembers(task.teamId, task.id));
    const final = !unfinished.length && task.acceptRounds ? this.decisions(task).at(-1) : undefined;
    if (last?.nudged && (last.purpose === 'lead' || last.purpose === 'report')) {
      if (final?.payload.open) {
        this.askAboutFinalCheck(task, lead, `The task has stopped moving after a failed final check. ${final.text}`);
        return;
      }
      const paused = this.store.taskWork(task.id).find(work => work.active && work.merge?.paused);
      if (paused) {
        const reason = this.store.taskMessages(task.id).findLast(m => m.payload.mergeId === paused.id)?.text;
        this.post(task, 'gate', 'question', reason || 'Integration paused. Retry?', {
          to: 'user', itemId: paused.itemId, payload: { open: true, mergeId: paused.id, options: ['Try again', 'Let the lead decide'] },
        });
        return;
      }
      this.post(task, 'gate', 'question', `The task has stopped moving${open.length ? ` with unfinished items: ${open.join(', ')}` : ''}. What should the team do?`,
        { to: 'user', payload: { open: true, blocked: true, options: ['Continue with your best judgement'] } });
      return;
    }
    if (final?.payload.open) {
      this.deliver(task, lead, 'lead', `Nobody is working on this task now. ${RECHECK_HINT}`, { replyTo: final.id, nudged: true });
      return;
    }
    this.deliver(task, lead, 'lead', `Nobody is working on this task now.${removed.length ? ` Needs a new member: ${removed.join(', ')}.` : ''}` +
      (open.length ? ` Unfinished: ${open.join(', ')}. Assign an item again with the same key to restart it, or drop it.` : ' Assign what is missing, ask the user, or report.'), { nudged: true });
  }
  private revokeSmallCheck(approval: TeamMessage) {
    if (!approval.itemId) return;
    // Keep the review and its evidence, but it no longer covers the whole task.
    this.store.setSmall(approval.itemId, false);
    this.store.updateMessage(approval.id, { payload: { ...approval.payload, acceptance: undefined, check: undefined, checks: undefined } });
  }

  private requestReport(task: TeamTask) {
    this.store.updateTask(task.id, { phase: 'reporting' });
    this.deliver(task, this.lead(this.activeMembers(task.teamId, task.id)), 'report',
      `The acceptance check passed. Tell the user the result with {"type":"report","text":"what they have now"}. ` +
      'Gate adds the branches, the checks and the list of what was not verified.');
  }

  private smallApproval(task: TeamTask) {
    const edits = this.store.items(task.id).filter(item => item.files || item.commit);
    const item = edits[0];
    if (edits.length !== 1 || !item.commit || item.status !== 'done' || !item.review || task.acceptRounds ||
        task.workspaces.length !== 1 || !this.store.itemWork(item.id)) return;
    const review = this.store.smallReview(item.id);
    if (!review?.approval || review.requests !== userRequests(this.store.taskMessages(task.id))) return;
    const approval = this.store.message(Number(review.approval));
    if (approval?.kind !== 'approve' || approval.itemId !== item.id || approval.payload.commit !== item.commit ||
        approval.from !== item.reviewerId || approval.from === item.assigneeId ||
        this.store.taskWork(task.id).some(work => work.itemId !== item.id || work.memberId === approval.from)) return;
    return approval;
  }

  private progress(task: TeamTask, last?: Delivery) {
    const items = this.store.items(task.id).filter(({ status }) => status !== 'dropped');
    const members = this.store.members(task.teamId, true);
    for (const item of items) {
      const before = item.after.map((key) => items.find((entry) => entry.key === key)).filter((entry): entry is TeamItem => !!entry);
      if (item.status !== 'waiting' || before.some(({ status }) => status !== 'done')) continue;
      const assignee = members.find(({ id }) => id === item.assigneeId);
      if (!assignee || assignee.removed) continue;
      const work = this.store.itemWork(item.id);
      if (work?.merge || this.store.deliveries('sending', 'running').some(({ itemId, purpose }) => itemId === item.id && purpose === 'work')) continue;
      if (item.files && items.some((other) => other.id !== item.id &&
          other.assigneeId === item.assigneeId && other.files && ['working', 'review', 'merging', 'conflict'].includes(other.status))) continue;
      this.closeBlocked(task.id, item.id);
      this.store.updateItem(item.id, { status: 'working' });
      item.status = 'working';
      const last = before.at(-1);
      if (last) {
        this.post(task, last.assigneeId === assignee.id ? 'gate' : last.assigneeId, 'handoff', `[${last.key}] is ready. Next: ${item.title}`, { to: assignee.id, itemId: item.id });
      }
      const request = this.store.directPlan(task, item)?.payload.replyTo;
      // Resolve requirements and prerequisite results at send time, against the actual session.
      this.deliver(task, assignee, 'work', work?.ready
        ? `Continue your assignment [${item.key}] ${item.title} in the same branch and worktree. Keep your existing changes and apply the updated requirements.`
        : `Your assignment [${item.key}] ${item.title}`, { itemId: item.id, replyTo: request });
    }
    const current = this.store.items(task.id).filter(({ status }) => status !== 'dropped');
    if (!current.length || current.some(({ status }) => status !== 'done')) return;
    const doubts = this.store.openMessages(task.id, 'doubt');
    const lead = this.lead(this.activeMembers(task.teamId, task.id));
    if (this.pending(task).length || this.store.taskWork(task.id).some(({ merge }) => merge) || this.store.openMessages(task.id, 'question').length) return;
    // An unanswered rejection must not automatically check the same result again.
    if (task.acceptRounds && this.decisions(task).at(-1)?.payload.open) return;
    if (doubts.length) {
      const own = doubts.filter(({ from }) => from === lead.id);
      if (own.length === doubts.length) {
        // Nobody else may be left to settle the lead's own doubt, so the user decides.
        for (const doubt of own) {
          this.settle(doubt, 'Passed to the user');
          this.post(task, 'gate', 'question', `@${lead.handle} doubts: ${doubt.text}\nHow should the team settle this?`, { to: 'user', payload: { open: true, options: ['Accept it as it is'] } });
        }
      } else this.deliver(task, lead, 'lead', 'All items are finished, but doubts are still open. Settle each one with resolve, or assign the work that settles it.');
      return;
    }
    const approval = this.smallApproval(task);
    if (approval && !approval.payload.acceptance) {
      if (last?.status !== 'recheck' || last.purpose !== 'report' || last.replyTo !== approval.id) {
        const probe = this.store.addDelivery({ teamId: task.teamId, taskId: task.id, memberId: lead.id,
          purpose: 'report', itemId: approval.itemId, replyTo: approval.id, event: 'Verify the reviewed tree' });
        this.store.updateDelivery(probe.id, { status: 'recheck' });
        return;
      }
      // Upgrade the existing group result in place. There is no second checker or handoff.
      this.store.updateMessage(approval.id, { payload: { ...approval.payload, acceptance: true, check: this.currentCheck(task) + 1, checks: 1 } });
      this.requestReport(task);
      return;
    }
    if (current.some(({ files, review }) => files || review)) { this.accept(task, current, last); return; }
    this.store.updateTask(task.id, { phase: 'reporting' });
    this.deliver(task, lead, 'report', `All items are finished. No files were changed, so there is no final check. Results:\n${this.results(current)}\n` +
      'Answer the user with {"type":"report","text":"..."}. If this only completed part of another task, use {"type":"merge_into","task":3} with its number instead. This attaches the finished work without another report or restarting a finished task.');
  }
  private unfinished(task: TeamTask) { return this.store.items(task.id).filter(({ status }) => status !== 'done' && status !== 'dropped'); }
  private pending(task: TeamTask) { return this.store.deliveries('queued', 'sending', 'running', 'recheck').filter((delivery) => delivery.taskId === task.id); }

  private results(items: TeamItem[]) {
    return items.map((entry) => `- [${entry.key}] ${entry.title} by @${this.handle(entry.assigneeId)}` +
      (entry.commit ? ` (commit ${entry.commit.slice(0, 10)})` : entry.summary ? `:\n${entry.summary}` : '')).join('\n');
  }

  // Include work already reserved by an overlapping tick (still queued), but never
  // count a recheck: it only reads machine or Git information. A visible native turn
  // can occupy the same session even when Gate didn't schedule it.
  private load(member: TeamMember, turns: Delivery[]) {
    const jobs = turns.filter(turn => turn.memberId === member.id);
    const session = this.store.session(member.id);
    const native = session?.serverId === member.serverId && session.cwd === member.cwd &&
      this.busySessions.get(member.serverId)?.has(session.sessionId);
    return jobs.length + (native && !jobs.some(job => job.status !== 'queued') ? 1 : 0);
  }

  private candidates(task: TeamTask, turns: Delivery[], author?: TeamMember) {
    const roles: TeamRole[] = author ? ['reviewer', 'tester', 'developer', 'lead'] : ['tester', 'reviewer', 'developer', 'lead'];
    const near = (member: TeamMember) => author
      ? Number(this.sameMachine(member.serverId, author.serverId)) * 2 + Number(member.serverId !== author.serverId) : 0;
    return this.activeMembers(task.teamId, task.id)
      .filter(m => !m.paused && m.id !== author?.id && this.serverStates.get(m.serverId)?.state === 'connected' &&
        !this.store.pendingCheckDecision(m.id))
      .map(member => ({ member, load: this.load(member, turns) }))
      .sort((a, b) => a.load - b.load || roles.indexOf(a.member.role) - roles.indexOf(b.member.role) || near(b.member) - near(a.member));
  }

  private finalCandidates(task: TeamTask, items: TeamItem[], turns: Delivery[]) {
    const involved = new Set(items.flatMap(({ assigneeId, reviewerId }) => [assigneeId, reviewerId]));
    const builders = new Set(items.map(({ assigneeId }) => assigneeId));
    // An item may have changed hands, or been dropped after someone worked on it.
    for (const { id, built } of this.store.participants(task.id)) {
      involved.add(id);
      if (built) builders.add(id);
    }
    return this.candidates(task, turns).filter(({ member }) => !builders.has(member.id))
      .map(candidate => ({ ...candidate, independent: candidate.member.role !== 'lead' && !involved.has(candidate.member.id) }))
      .sort((a, b) => Number(b.independent) - Number(a.independent));
  }

  private moveQueuedCheck(delivery: Delivery) {
    if (!delivery.checkMessage || delivery.superseded || delivery.priority || delivery.nudged ||
        this.inFlight.has(delivery.id) || this.store.team(delivery.teamId)?.paused) return;
    const current = this.store.member(delivery.memberId);
    if (!current || current.removed || this.store.pendingCheckDecision(current.id)) return;
    const turns = this.store.deliveries('queued', 'sending', 'running');
    const position = turns.findIndex(d => d.id === delivery.id);
    if (position < 0) return;
    // Later jobs don't hold this check up. An earlier queued job can already be starting.
    const ahead = turns.filter((d, i) => i < position || d.status !== 'queued' || this.inFlight.has(d.id));
    if (!current.paused && this.serverStates.get(current.serverId)?.state === 'connected' &&
        (!delivery.checkEndpoint || this.endpoints.get(current.serverId) === delivery.checkEndpoint) &&
        !this.load(current, ahead)) return;
    const task = this.store.task(delivery.taskId)!;
    const source = this.store.message(delivery.checkMessage);
    if (!source || source.to !== current.id || source.taskId !== task.id) return;
    let next: TeamMember | undefined;
    let event = delivery.event;
    if (delivery.purpose === 'accept') {
      if (!source.payload.acceptance || this.obsoleteFinalTurn(task, delivery)) return;
      const endpoint = delivery.checkEndpoint;
      const candidates = this.finalCandidates(task, this.store.items(task.id).filter(i => i.status !== 'dropped'), turns);
      next = candidates.find(({ member, independent, load }) => independent && !load && member.id !== current.id &&
        (!task.workspaces.length || (endpoint && this.endpoints.get(member.serverId) === endpoint)))?.member;
    } else if (delivery.purpose === 'review' && delivery.itemId) {
      const item = this.store.item(delivery.itemId);
      if (item?.status !== 'review' || item.reviewerId !== current.id) return;
      const author = this.store.member(item.assigneeId)!;
      next = this.candidates(task, turns, author).find(({ member, load }) => !load && member.id !== current.id)?.member;
      if (next) event = this.reviewEvent(task, item, author, next, item.summary ?? '', item.commit, item.evidence);
    }
    if (!next) return;
    // No await between the inFlight guard and the transaction. Keep one delivery,
    // one handoff and one check number. Clearing the pointer survives a restart.
    this.store.transaction(() => {
      this.store.updateDelivery(delivery.id, { memberId: next.id, event, checkMessage: undefined });
      this.store.updateMessage(source.id, { recipient: next.id });
      if (delivery.itemId) this.store.updateItem(delivery.itemId, { reviewerId: next.id, autoReview: true });
      const label = delivery.purpose === 'accept' ? 'final check' : 'review';
      this.post(task, 'gate', 'system', `@${next.handle} will take over the queued ${label} from @${current.handle}.`);
    });
    this.watches.delete(delivery.id);
    this.publish(task.teamId);
  }

  private accept(task: TeamTask, items: TeamItem[], last?: Delivery) {
    const candidates = this.finalCandidates(task, items, this.store.deliveries('queued', 'sending', 'running'));
    const checks = [];
    for (const endpoint of new Set(task.workspaces.length ? task.workspaces.map(w => w.endpoint) : [undefined])) {
      const places = task.workspaces.filter(w => w.endpoint === endpoint);
      const candidate = candidates.find(({ member }) => !endpoint || this.endpoints.get(member.serverId) === endpoint);
      if (!candidate) {
        const reason = `Nobody else is available to check ${places.map(w => w.directory).join(', ') || 'the result'}.`;
        const lead = this.lead(this.activeMembers(task.teamId, task.id));
        if (last?.purpose === 'lead' && last.nudged) this.askAboutFinalCheck(task, lead, reason);
        else this.deliver(task, lead, 'lead', reason + ' Arrange a checker on that machine. The final check is still required.', { nudged: true });
        return;
      }
      checks.push({ acceptor: candidate.member, independent: candidate.independent, endpoint });
    }
    this.closeBlocked(task.id, undefined, true);
    this.store.updateTask(task.id, { phase: 'accepting' });
    const check = this.currentCheck(task) + 1;
    const total = checks.length;
    for (const { acceptor, independent, endpoint } of checks) {
      if (!independent) {
        this.notice(task, `No uninvolved member is available here, so @${acceptor.handle} checks the result after taking part in it.`);
      }
      const handoff = this.post(task, 'gate', 'handoff', 'All items are finished. Check the result against the original request.', { to: acceptor.id, payload: { acceptance: true, check, checks: total } });
      this.deliver(task, acceptor, 'accept', [
        `The team says the task is finished. Check it against the user's words above.`, `Finished work:\n${this.results(items)}`,
        checkScope(task.workspaces, endpoint),
      ].filter(Boolean).join('\n\n'), { replyTo: handoff.id, checkMessage: handoff.id, checkEndpoint: endpoint });
    }
  }

  // Open tasks and recent results a new message may refer to.
  private otherTasks(task: TeamTask) {
    const others = this.store.tasks(task.teamId).filter(({ id, phase }) => id !== task.id && phase !== 'cancelled');
    return [...others.filter(({ phase }) => phase !== 'done'), ...others.filter(({ phase }) => phase === 'done').slice(-5).map((entry) => ({ ...entry,
      result: short(this.store.taskMessages(entry.id).findLast(({ kind }) => kind === 'report')?.text.replace(/\s+/g, ' ') ?? '', 300) }))];
  }

  // --- Members and places ----------------------------------------------------------------------------------------

  private activeMembers(teamId: string, taskId?: string) {
    return this.store.members(teamId).filter((member) => !member.taskId || member.taskId === taskId);
  }
  private lead(members: TeamMember[]) {
    const lead = members.find(({ role }) => role === 'lead') ?? members[0];
    if (!lead) throw new Error('The team has no lead.');
    return lead;
  }
  // Members may be addressed by name, workflow role, or non-colliding display title.
  private find(members: TeamMember[], name: string | undefined, self: string) {
    if (!name) return undefined;
    const wanted = name.toLowerCase();
    return members.find(({ handle }) => handle.toLowerCase() === wanted)
      ?? members.find(({ id, role, paused }) => role === wanted && id !== self && !paused)
      ?? (!(['lead', 'developer', 'reviewer', 'tester'] as const).includes(wanted as TeamRole)
        ? members.find(({ id, title, paused }) => title?.toLowerCase() === wanted && id !== self && !paused)
        : undefined);
  }
  private handle(id: string) { return this.store.member(id)?.handle ?? 'former member'; }

  private pendingHireHandles(teamId: string) {
    return this.store.openQuestions(teamId)
      .map(({ payload }) => payload.hire?.handle)
      .filter((name): name is string => !!name);
  }

  private applyHire(task: TeamTask, lead: TeamMember, action: TeamAction, say: (kind: TeamMessageKind, text: string, options?: { payload?: TeamMessagePayload; to?: string }) => TeamMessage) {
    const draft = resolveHire(
      action,
      this.store.members(task.teamId, true),
      this.activeMembers(task.teamId, task.id),
      lead,
      this.pendingHireHandles(task.teamId),
    );
    if (!draft) return;
    const { permanent, ...hire } = draft;
    if (permanent) {
      say('question', `I propose a new permanent member @${hire.handle} (${hire.title ?? hire.role}): ${memberRosterDuty(hire)}`, { to: 'user', payload: { open: true, hire, options: ['Approve', 'Decline'] } });
    } else this.hire(task, hire, false);
  }
  private hire(task: TeamTask, value: { handle: string; role: TeamRole; title?: string; duty: string; serverId: string; cwd: string }, permanent: boolean) {
    const existing = this.store.members(task.teamId, true).map(({ handle }) => handle);
    const taken = existing.some((name) => name.toLowerCase() === value.handle.toLowerCase())
      ? [...existing, ...this.pendingHireHandles(task.teamId)]
      : existing;
    const handle = uniqueHandle(value.handle, taken);
    const created = this.store.addMember(task.teamId, { ...value, handle }, permanent ? undefined : task.id);
    if (created.role === 'reviewer') {
      for (const item of this.store.items(task.id)) {
        if (item.status !== 'review' || item.reviewerId) continue;
        const author = this.store.member(item.assigneeId);
        if (author) {
          this.store.updateItem(item.id, { reviewerId: created.id });
          this.deliver(task, created, 'review', this.reviewEvent(task, item, author, created, item.summary ?? '', item.commit, item.evidence), { itemId: item.id });
        }
      }
    }
    const note = handle !== value.handle ? ` (proposed as @${value.handle})` : '';
    this.post(task, 'gate', 'system', `@${handle} joined ${permanent ? 'the team' : 'for this task'} as ${value.title ?? value.role}${note}: ${memberRosterDuty(value)}`, { payload: { routine: true } });
    return created;
  }

  private inside(path: string, root: string) { return path === root || path.startsWith(root.endsWith('/') ? root : `${root}/`); }
  private async endpoint(serverId: string) {
    const server = (await this.lookupServers().catch(() => [])).find(({ id }) => id === serverId);
    if (!server) throw new Unavailable('is offline: waiting for its server or tool to connect');
    if (server.state !== 'connected') throw new Unavailable(this.offlineNote(server));
    return endpointOf(server);
  }
  private workspaceOf(task: TeamTask, member: TeamMember, endpoint = this.endpoints.get(member.serverId)) {
    const known = this.store.taskWork(task.id).findLast((entry) => entry.memberId === member.id &&
      entry.workspace.endpoint === endpoint && this.inside(member.cwd, entry.checkoutRoot));
    return known?.workspace ?? task.workspaces.find((entry) =>
      (entry.serverId === member.serverId || (!!endpoint && entry.endpoint === endpoint)) && this.inside(member.cwd, entry.root));
  }

  private mergeable(now: number) {
    const reserved = new Set(this.gitBusy);
    const selected: MemberWork[] = [];
    // Reconcile an issued write before any new job can advance its integration branch.
    const jobs = this.store.merges().sort((a, b) => Number(!!b.merge?.target) - Number(!!a.merge?.target));
    for (const work of jobs) {
      const key = integrationKey(work.workspace);
      if (reserved.has(key)) continue;
      const task = this.store.task(work.taskId)!;
      const waiting = work.merge!.paused || (this.mergeRetry.get(work.id) ?? 0) > now;
      if (work.merge!.target || !waiting) reserved.add(key);
      if (waiting || (work.active && this.store.team(task.teamId)?.paused)) continue;
      if (work.active && this.legacyWorkUses(task, work.workspace)) continue;
      selected.push(work);
    }
    return selected;
  }

  private legacyWorkUses(task: TeamTask, workspace: TeamWorkspace) {
    if (!workspace.branch) return false;
    const contains = (memberId: string) => {
      const member = this.store.member(memberId);
      return member && this.workspaceOf(task, member)?.directory === workspace.directory;
    };
    return this.unfinished(task).some((item) => item.files && item.base && !this.store.itemWork(item.id) && contains(item.assigneeId)) ||
      this.store.deliveries('running', 'sending').some((delivery) => delivery.taskId === task.id && delivery.purpose === 'work' &&
        delivery.itemId && !this.store.itemWork(delivery.itemId) && !this.readOnly(delivery) && contains(delivery.memberId));
  }

  private async integrate(work: MemberWork) {
    const key = integrationKey(work.workspace);
    this.gitBusy.add(key);
    const job = work.merge!;
    const task = this.store.task(work.taskId)!;
    const item = this.store.item(work.itemId)!;
    const active = () => this.store.work(work.id)?.active && this.store.item(item.id)?.status === 'merging' &&
      this.store.task(task.id)?.phase !== 'cancelled';
    const git = new IntegrationGit(this.transport, work);
    try {
      if (!active() && !job.target) { this.integrationFinished(work, false); return; }
      if (await this.endpoint(work.serverId) !== work.workspace.endpoint) {
        throw new Error('The integration worktree is on a different account than the current tool connection.');
      }
      let head = await git.head();
      let { before, target } = job;
      if (!target && active()) {
        before = head;
        const prepared = await git.prepare(before, job.commit, `Merge team task #${task.number} [${item.key}]`);
        if (!active()) { this.integrationFinished(work, false); return; }
        if (prepared.conflict !== undefined) {
          const accepted = this.store.leadAcceptance(item.id);
          this.store.transaction(() => {
            this.store.updateWork(work.id, { merge: undefined });
            this.store.updateItem(item.id, { status: 'conflict', reviewerId: undefined, ...(accepted ? { rounds: 0 } : {}) });
            if (accepted) {
              this.store.setLeadAcceptance(item.id, {
                ...accepted,
                commit: job.commit,
                conflictBase: before,
                conflictFiles: prepared.conflictFiles,
                conflictTree: prepared.conflictTree,
                extraFiles: undefined,
                unchangedConflictFiles: undefined,
              });
            }
            this.post(task, 'gate', 'system', `Integration conflict for [${item.key}]. @${this.handle(work.memberId)} will resolve it on ${work.branch}.`,
              { itemId: item.id });
            const author = this.store.member(work.memberId);
            if (author && !author.removed) {
              const prompt = accepted
                ? `Integration of [${item.key}] conflicted. In your worktree ${work.directory} on branch ${work.branch}, ` +
                  `merge ${work.workspace.branch}, resolve the conflicts, test and commit. Report done to review the conflict resolution.\n` +
                  `Note: @${this.handle(accepted.leadId)} already accepted your disputed change (${job.commit.slice(0, 10)}) with reason: ${accepted.reason}\n` +
                  `Only resolve the merge conflict; do not rework the already-accepted disputed part. Keep ${job.commit.slice(0, 10)} as an ancestor (use git merge, not rebase or reset). Any changes outside the conflict will be reviewed normally.\n` +
                  `${prepared.conflict}`
                : `Integration of [${item.key}] conflicted. In your worktree ${work.directory} on branch ${work.branch}, ` +
                  `merge ${work.workspace.branch}, resolve the conflicts, test and commit. Report done for a new review.\n${prepared.conflict}`;
              this.deliver(task, author, 'work', prompt, { itemId: item.id });
            } else this.advance(task);
          });
          this.publish(task.teamId);
          return;
        }
        target = prepared.target!;
        // Write the intended ref update before running the Git command. An acknowledged write is not needed to recover it.
        this.store.updateWork(work.id, { merge: { ...job, before, target } });
      }
      if (!before || !target) { this.integrationFinished(work, false); return; }
      if (head !== before && head !== target) throw new Error('The integration branch moved since this merge was recorded. Check the checkout before retrying.');
      if (active() && head !== target) {
        await git.publish(before, target);
        head = target;
      }
      if (!active() && head === target && target !== before) await git.rollback(target, before);
      this.integrationFinished(work, !!active());
    } catch (error) {
      let reason = (error as Error).message;
      let unavailable = error instanceof Unavailable;
      if (!unavailable) {
        try { await this.endpoint(work.serverId); } catch (failure) {
          unavailable = true;
          reason = (failure as Error).message;
        }
      }
      if (unavailable) { this.mergeRetry.set(work.id, Date.now() + POLL_INTERVAL * 4); return; }
      const current = this.store.work(work.id)?.merge;
      if (!current) return;
      this.store.transaction(() => {
        this.store.updateWork(work.id, { merge: { ...current, paused: true } });
        const text = `Integration of [${item.key}] paused in ${work.workspace.directory}: ${reason}`;
        if (active()) this.refer(task, text, 'Reassign or revise the item using the same key, drop it, or ask the user if their intervention is needed.', item.id, { mergeId: work.id });
        else this.post(task, 'gate', 'question', text, {
          to: 'user', itemId: item.id, payload: { open: true, mergeId: work.id, options: ['Try again'] },
        });
      });
      this.publish(task.teamId);
    } finally {
      this.gitBusy.delete(key);
    }
  }

  private integrationFinished(work: MemberWork, merged: boolean) {
    const task = this.store.task(work.taskId)!;
    this.mergeRetry.delete(work.id);
    this.store.transaction(() => {
      this.store.updateWork(work.id, { merge: undefined });
      if (merged) {
        this.store.clearLeadAcceptance(work.itemId);
        this.store.updateItem(work.itemId, { status: 'done' });
      }
      this.advance(task);
    });
    this.publish(task.teamId);
  }

  private addWorktree(endpoint: string, serverId: string, cwd: string, branch: string, directory: string,
    base: { head: string; branch: string | null }, sessionId?: string) {
    const run = () => this.transport.addWorktree(serverId, cwd, branch, directory, base, sessionId);
    return locksWorktreeContainer(this.transport)
      ? run()
      : withWorktreeContainerLock(endpoint, worktreeContainerOf(directory), run);
  }

  private async restore(task: TeamTask, workspace: TeamWorkspace, member: TeamMember) {
    const key = integrationKey(workspace);
    if (this.gitBusy.has(key)) throw new Unavailable('is waiting for the integration worktree');
    this.gitBusy.add(key);
    try {
      let serverId = member.serverId;
      // A newly assigned tool may have no session yet. Only fall back to the old tool on the same account.
      if (serverId !== workspace.serverId && this.store.session(member.id)?.serverId !== serverId && !this.store.taskSession(task.id, serverId)) {
        if (await this.endpoint(workspace.serverId) !== workspace.endpoint) throw new Error('The original tool changed machine.');
        serverId = workspace.serverId;
      }
      await restoreWorkspace(this.store, this.transport, task, workspace, serverId);
    } finally { this.gitBusy.delete(key); }
  }

  // The task worktree is the integration checkout. The session still opens in the member's configured directory.
  private async workspace(task: TeamTask, member: TeamMember, delivery: Delivery, endpoint: string):
    Promise<{ directory: string; branch: string | null; integrationDirectory?: string }> {
    let found = this.workspaceOf(task, member, endpoint);
    // A follow-up question doesn't need to recreate a finished task's worktrees.
    if (task.phase === 'done' && (delivery.purpose === 'chat' || delivery.purpose === 'lead')) {
      return { directory: member.cwd, branch: null };
    }
    // Read-only work and final checks can need retained branches even without any new edits.
    const required = delivery.purpose === 'accept' ? task.workspaces : found && this.readOnly(delivery) ? [found] : [];
    for (const entry of required) {
      if (!entry.branch || entry.endpoint !== endpoint) continue;
      const listed = await this.transport.worktrees(member.serverId, entry.root);
      if (!listed || listed.truncated) throw new Error('Could not verify the task worktree.');
      const checkout = listed.worktrees.find(w => w.path === entry.directory);
      if (!checkout) await this.restore(task, entry, member);
      else if (checkout.branch !== entry.branch) throw new Error('The integration directory is on an unexpected branch.');
    }
    const item = delivery.itemId ? this.store.item(delivery.itemId) : undefined;
    const work = item && this.store.itemWork(item.id);
    if (delivery.purpose === 'work' && work) {
      if (endpoint !== work.workspace.endpoint || !this.inside(member.cwd, work.checkoutRoot)) {
        throw new Error('The member changed machine or checkout. Reassign the work before continuing.');
      }
      found = work.workspace;
    }
    if (delivery.purpose === 'review' && work && this.sameMachine(member.serverId, work.serverId)) {
      return { directory: work.directory, branch: work.branch, integrationDirectory: work.workspace.directory };
    }
    if (delivery.purpose === 'review' && work) return { directory: member.cwd, branch: null };
    if (!found && (delivery.purpose !== 'work' || this.readOnly(delivery))) return { directory: member.cwd, branch: null };
    let checkoutRoot = work?.checkoutRoot ?? found?.root ?? member.cwd;
    const discovering = !found || (delivery.purpose === 'work' && item?.files && !work && !item.base);
    const repository = discovering ? await this.transport.worktrees(member.serverId, member.cwd) : undefined;
    if (repository) {
      checkoutRoot = this.inside(member.cwd, repository.root) ? repository.root : member.cwd;
      const current = this.store.task(task.id)!;
      found = current.workspaces.find((entry) => entry.endpoint === endpoint && entry.branch &&
        (entry.root === checkoutRoot || repository.worktrees.some(({ path }) => path === entry.directory || path === entry.root)));
      if (found && !repository.worktrees.some(({ path }) => path === found!.directory)) {
        if (repository.truncated) throw new Error('Could not verify the complete worktree list.');
        await this.restore(task, found, member);
      }
    } else if (discovering && found?.branch) found = undefined;
    if (!found) {
      if (repository) {
        const current = repository.worktrees.find(({ path }) => path === repository.root);
        if (!current?.head) throw new Error(`Create a first commit in ${repository.root} so that the team can work on its own branch.`);
        const suffix = `${task.number}-${task.id.slice(0, 4)}`;
        const branch = `team/${suffix}`;
        const directory = hiddenTaskWorktree(repository.root, suffix);
        // A retry finds the worktree that an unconfirmed attempt already created.
        const retained = repository.worktrees.find(({ path }) => path === directory);
        if (retained && retained.branch !== branch) throw new Error('The integration directory is on an unexpected branch.');
        if (!retained) {
          const base = { head: current.head, branch: current.branch };
          await this.addWorktree(endpoint, member.serverId, member.cwd, branch, directory, base, sessionFor(this.store, task, member.serverId));
        }
        found = { serverId: member.serverId, endpoint, root: repository.root, directory, branch, base: current.head };
        this.post(task, 'gate', 'system', `Created branch ${branch} in ${directory}, starting from ${current.branch ?? 'commit'} ${current.head.slice(0, 10)}. Your checkout stays as it is; its uncommitted changes are not included.`, { payload: { routine: true } });
      } else found = { serverId: member.serverId, endpoint, root: member.cwd, directory: member.cwd, branch: null, base: null };
      const fresh = this.store.task(task.id)!;
      // Match later lookups by the saved directory when it is a link to the repository.
      if (!this.inside(member.cwd, found.root)) found.root = member.cwd;
      this.store.updateTask(task.id, { workspaces: [...fresh.workspaces, found] });
    }
    if (delivery.purpose === 'work' && item?.files && found.branch && (work || !item.base)) {
      return this.memberWorkspace(found, checkoutRoot, member, item, delivery);
    }
    if (delivery.purpose === 'work' && item?.files && !item.base && found.branch) {
      const listed = await this.transport.worktrees(member.serverId, found.directory);
      this.store.updateItem(item.id, { base: listed?.worktrees.find(({ path }) => path === found.directory)?.head ?? found.base ?? undefined });
    }
    return { directory: posix.join(found.directory, member.cwd.slice(checkoutRoot.length)), branch: found.branch };
  }

  private async memberWorkspace(workspace: TeamWorkspace, checkoutRoot: string, member: TeamMember, item: TeamItem, delivery: Delivery) {
    let work = this.store.itemWork(item.id);
    const key = integrationKey(workspace);
    if (!work?.ready) {
      if (this.gitBusy.has(key) || this.store.taskWork(item.taskId).some((entry) =>
        !entry.active && entry.merge?.target && integrationKey(entry.workspace) === key)) {
        throw new Unavailable('is waiting for the integration worktree');
      }
      this.gitBusy.add(key);
      try {
        const repository = await this.transport.worktrees(member.serverId, workspace.directory);
        const summary = repository?.worktrees.find(({ path }) => path === workspace.directory);
        if (summary?.branch !== workspace.branch || !summary?.head) throw new Error('The integration worktree is missing or on an unexpected branch.');
        if (this.store.delivery(delivery.id)?.status !== 'queued') throw new Unavailable('The assignment has changed');
        const allWork = this.store.taskWork(item.taskId);
        const pastWork = allWork.filter((entry) =>
          entry.memberId === member.id && integrationKey(entry.workspace) === key);
        if (!work) {
          const id = randomUUID();
          const task = this.store.task(item.taskId)!;
          const stem = `team-work/${task.number}-${task.id.slice(0, 4)}-${item.id.slice(0, 8)}`;
          let branch = stem;
          for (let suffix = 2; allWork.some((entry) => entry.branch === branch) ||
            repository!.worktrees.some((entry) => entry.branch === branch); suffix++) branch = `${stem}-${suffix}`;
          const memberStem = `${workspace.directory}-${member.id.slice(0, 8)}`;
          let directory = pastWork.at(-1)?.directory ?? memberStem;
          for (let suffix = 2; !pastWork.length && (allWork.some((entry) => entry.directory === directory) ||
            repository!.worktrees.some((entry) => entry.path === directory)); suffix++) directory = `${memberStem}-${suffix}`;
          work = this.store.addWork({ id, taskId: item.taskId, itemId: item.id, memberId: member.id, workspace,
            serverId: member.serverId, checkoutRoot, directory, branch, base: summary.head });
        }
        const previous = repository!.worktrees.find(({ path }) => path === work!.directory);
        if (previous && (!previous.branch || (!pastWork.some(({ branch }) => branch === previous.branch) && previous.branch !== work.branch))) {
          throw new Error('The member worktree belongs to an unexpected branch. Check it before trying again.');
        }
        if (previous?.branch === work.branch) {
          if (previous.head !== work.base) {
            throw new Error('The reserved work branch changed. Check it before trying again.');
          }
        } else {
          // Refresh the base until the assignment branch is checked out. Thereafter retries keep that starting point.
          if (work.base !== summary.head) {
            this.store.updateWork(work.id, { base: summary.head });
            work.base = summary.head;
          }
          if (previous?.branch) {
            const saved = this.store.session(member.id);
            const sessionId = (saved?.serverId === member.serverId ? saved.sessionId : undefined) ??
              pastWork.findLast((entry) => entry.serverId === member.serverId && entry.sessionId)?.sessionId;
            if (!sessionId) throw new Error('The member session is unavailable for reusing this worktree.');
            await new IntegrationGit(this.transport, { ...work, serverId: member.serverId, sessionId }).checkout(previous.branch);
          } else {
            const target = work;
            await this.addWorktree(workspace.endpoint, member.serverId, workspace.directory, target.branch, target.directory,
              { head: target.base, branch: workspace.branch }, sessionFor(this.store, this.store.task(item.taskId)!, member.serverId));
          }
        }
        if (this.store.work(work.id)?.active) {
          this.store.updateWork(work.id, { ready: true });
          this.store.updateItem(item.id, { base: work.base });
        }
      } catch (error) {
        const occupied = error instanceof Error && /a branch named '([^']+)' already exists/i.exec(error.message)?.[1];
        if (!work || occupied !== work.branch) throw error;
        this.store.updateWork(work.id, { active: false });
        throw new Unavailable('is choosing a different assignment branch name');
      } finally {
        this.gitBusy.delete(key);
      }
    }
    return { directory: posix.join(work.directory, member.cwd.slice(work.checkoutRoot.length)), branch: work.branch,
      integrationDirectory: workspace.directory };
  }

  // --- Records ----------------------------------------------------------------------------------------------------

  private deliver(task: TeamTask, member: TeamMember, purpose: Delivery['purpose'], event: string,
    options: Pick<Partial<Delivery>, 'itemId' | 'replyTo' | 'nudged' | 'priority' | 'checkMessage' | 'checkEndpoint'> = {}) {
    this.store.addDelivery({ teamId: task.teamId, taskId: task.id, memberId: member.id, purpose, event, ...options });
  }
  // Repeated checks of one task meet the same conditions. Say it once.
  private notice(task: TeamTask, text: string) {
    if (!this.store.taskMessages(task.id).some((entry) => entry.kind === 'system' && entry.text === text)) this.post(task, 'gate', 'system', text);
  }
  private closeBlocked(taskId: string, itemId?: string, onlyTaskLevel = false) {
    for (const message of this.store.openMessages(taskId, 'notify')) {
      if (!message.payload.blocked) continue;
      if (onlyTaskLevel ? message.itemId !== undefined : itemId !== undefined && message.itemId !== itemId) continue;
      this.store.updateMessage(message.id, { payload: { ...message.payload, open: false } });
    }
  }
  private settle(message: TeamMessage, answer: string) { this.store.updateMessage(message.id, { payload: { ...message.payload, open: false, answer } }); }
  private post(task: TeamTask, from: string, kind: TeamMessageKind, text: string,
    options: { to?: string; itemId?: string; payload?: TeamMessagePayload; delivery?: Delivery } = {}, images?: DecodedImage[]) {
    return this.store.addMessage({ teamId: task.teamId, taskId: task.id, itemId: options.itemId, from, to: options.to, kind, text,
      payload: options.payload, serverId: options.delivery?.serverId, sessionId: options.delivery?.sessionId }, images);
  }
}
