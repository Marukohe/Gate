import { EventEmitter } from 'node:events';
import { sessionFilePath } from '../../session-files.js';
import { connectCodex, type CodexRpc, type RpcMessage } from './connection.js';
import { describeRequest, decision } from './requests.js';
import { imageInputs } from '../../images.js';
import { connectionKey } from '../../ssh.js';
import { accountUsage, sessionUsage, type NativeRateLimits } from './usage.js';
import { MAX_LISTED_SESSIONS, sameSessionList } from '../shared.js';
import { classifyCommand, classifyToolName } from '../activity.js';
import type { AgentBackend, ShellTarget, TurnProgress } from '../backend.js';
import type { Server, Session, MonitorServer, Item, Request, SessionDetail, ServerEvent, ModelOption, SessionUsage } from '../../types.js';

const compact = (text: unknown, length = 200) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, length);
// An async question can be delivered while Codex keeps working. Clear it on user input, a terminal final answer, or turn completion.
function questionState(item: any): boolean | undefined {
  if (item?.type === 'userMessage') return false;
  if (item?.type === 'agentMessage' && item.phase === 'final_answer' && item.delivery !== 'async') return false;
  if (item?.type === 'agentMessage' && item.delivery === 'async' && Array.isArray(item.questions) && item.questions.length) return true;
}
function withQuestion(session: Session, pending?: boolean | 'reading'): Session {
  return pending === true && session.state === 'running' && !session.attentionReason
    ? { ...session, attentionReason: 'Waiting for your answer' }
    : session;
}
export function sessionFromThread(thread: any): Session {
  const flags = thread.status?.activeFlags ?? [];
  const cwd = thread.cwd ?? thread.environments?.[0]?.cwd ?? '';
  return { id: thread.id, name: thread.name || cwd.split('/').filter(Boolean).at(-1) || 'New session', cwd,
    preview: compact(thread.preview), updatedAt: (thread.updatedAt ?? thread.createdAt ?? Date.now() / 1000) * 1000,
    canInput: thread.canAcceptDirectInput !== false, ...(typeof thread.model === 'string' ? { model: thread.model } : {}),
    ...(typeof thread.reasoningEffort === 'string' ? { effort: thread.reasoningEffort } : {}),
    attentionReason: flags.includes('waitingOnApproval') ? 'Waiting for approval'
      : flags.includes('waitingOnUserInput') ? 'Waiting for your answer'
        : thread.status?.type === 'systemError' ? 'Session error' : undefined,
    state: flags.some((f: string) => ['waitingOnApproval', 'waitingOnUserInput'].includes(f)) ? 'waiting'
      : thread.status?.type === 'active' ? 'running' : thread.status?.type === 'idle' ? 'idle'
        : thread.status?.type === 'notLoaded' ? 'saved' : thread.status?.type === 'systemError' ? 'error' : 'unknown' };
}
export function itemFromCodex(item: any): Item | null {
  if (!item?.id || item.type === 'reasoning') return null;
  if (item.type === 'userMessage') {
    const content = item.content ?? [];
    const imageSource = (c: any) => c.type === 'image' ? c.url : c.type === 'localImage' ? c.path : undefined;
    const images = content.map(imageSource).filter((src: unknown) => typeof src === 'string' && src);
    return { id: item.id, kind: 'user', text: content.filter((c: any) => !imageSource(c))
      .map((c: any) => c.text ?? `[${c.type}]`).join('\n'), ...(images.length ? { images } : {}) };
  }
  if (item.type === 'agentMessage' || item.type === 'plan') return { id: item.id, kind: 'assistant', text: item.text ?? '' };
  if (item.type === 'commandExecution') return { id: item.id, kind: 'tool', title: compact(item.command), status: item.status,
    activity: classifyCommand(String(item.command ?? '')),
    text: String(item.aggregatedOutput ?? '').slice(-32_000) };
  if (item.type === 'fileChange') return { id: item.id, kind: 'tool', title: 'File changes', status: item.status,
    activity: 'editing',
    text: (item.changes ?? []).map((c: any) => `${c.path}\n${c.diff ?? ''}`).join('\n').slice(0, 32_000) };
  if (item.type === 'mcpToolCall') return { id: item.id, kind: 'tool', title: `${item.server} · ${item.tool}`, status: item.status,
    activity: classifyToolName(String(item.tool ?? ''), item.arguments && typeof item.arguments === 'object' ? item.arguments : undefined),
    text: JSON.stringify(item.result ?? item.error ?? item.arguments ?? {}, null, 2).slice(0, 32_000) };
  return { id: item.id, kind: 'tool', title: item.type, status: item.status,
    activity: classifyToolName(String(item.type ?? '')),
    text: JSON.stringify(item, null, 2).slice(0, 32_000) };
}

type CompactWaiter = {
  previousTurnId?: string;
  accepted: boolean;
  lockedTurnId?: string;
  turnId?: string;
  confirmedCompactTurn: boolean;
  sawCompaction: boolean;
  aborted: boolean;
  pendingStarted: Set<string>;
  rejectedTurns: Set<string>;
  confirmedFor: Set<string>;
  sawCompactionFor: Set<string>;
  completedTurns: Map<string, any>;
  resolve: () => void;
  reject: (error: Error) => void;
};
type Entry = { settings: Server; signature: string; controller: AbortController; rpc?: CodexRpc; connecting?: Promise<CodexRpc>;
  projects: Map<string, string>; projectsCheckedAt: number; sessions: Session[]; hasMore: boolean; error?: string; checkedAt: number; refreshing?: Promise<void>;
  settingsByThread: Map<string, Pick<Session, 'model' | 'serviceTier'>>;
  subscriptions: Map<string, Promise<void>>; usage: Map<string, SessionUsage>; questions: Map<string, boolean | 'reading'>;
  compacting: Map<string, CompactWaiter>;
  requests: Map<string, { request: Request; message: RpcMessage }> };
type Connector = typeof connectCodex;
const COMPACT_TIMEOUT_MS = 80_000;
const COMPACT_ABORT_GRACE_MS = 1_500;

export class CodexService extends EventEmitter implements AgentBackend {
  readonly supportsServiceTier = true;
  private entries = new Map<string, Entry>();
  private rev = 1;
  constructor(private connector: Connector = connectCodex, private readonly compactTimeoutMs = COMPACT_TIMEOUT_MS) { super(); }
  private publish(event: ServerEvent) {
    if (event.type !== 'delta') this.rev++;
    this.emit('event', event);
  }
  sync(servers: Server[]) {
    this.rev++;
    const ids = new Set(servers.map((s) => s.id));
    for (const [id, entry] of this.entries) if (!ids.has(id)) {
      for (const waiter of entry.compacting.values()) waiter.reject(new Error('Gate closed this connection.'));
      entry.compacting.clear();
      entry.controller.abort(); entry.rpc?.close(); this.entries.delete(id);
    }
    for (const settings of servers) {
      const signature = connectionKey(settings, settings.executablePath || settings.codexPath || 'codex');
      const old = this.entries.get(settings.id);
      if (old?.signature === signature) { old.settings = settings; continue; }
      if (old) {
        for (const waiter of old.compacting.values()) waiter.reject(new Error('Gate reconfigured this connection.'));
        old.compacting.clear();
      }
      old?.controller.abort(); old?.rpc?.close();
      this.entries.set(settings.id, { settings, signature, controller: new AbortController(), sessions: [], hasMore: false,
        checkedAt: 0, projects: new Map(), projectsCheckedAt: 0, subscriptions: new Map(), settingsByThread: new Map(), usage: new Map(), requests: new Map(), questions: new Map(), compacting: new Map() });
    }
  }
  private entry(id: string) {
    const entry = this.entries.get(id);
    if (!entry) throw new Error('Server not found');
    return entry;
  }
  private async connection(entry: Entry): Promise<CodexRpc> {
    if (entry.rpc) return entry.rpc;
    if (entry.connecting) return entry.connecting;
    entry.connecting = this.connector(entry.settings, entry.controller.signal).then((rpc) => {
      if (entry.controller.signal.aborted) { rpc.close(); throw new Error('Connection canceled'); }
      entry.rpc = rpc; entry.error = undefined; this.rev++;
      rpc.on('event', (event: RpcMessage) => { if (entry.rpc === rpc) this.event(entry, event); });
      rpc.once('disconnected', () => {
        if (entry.rpc !== rpc) return;
        entry.rpc = undefined; entry.subscriptions.clear(); entry.settingsByThread.clear(); entry.requests.clear(); entry.usage.clear(); entry.questions.clear();
        for (const waiter of entry.compacting.values()) waiter.reject(new Error('Disconnected from Codex during compaction.'));
        entry.compacting.clear();
        entry.error = 'Disconnected from Codex; reconnecting automatically.';
        this.publish({ serverId: entry.settings.id, type: 'disconnected' });
      });
      return rpc;
    }).finally(() => { entry.connecting = undefined; });
    return entry.connecting;
  }
  private rememberSettings(entry: Entry, threadId: string, settings: { model?: unknown; serviceTier?: unknown }) {
    const previous = entry.settingsByThread.get(threadId);
    entry.settingsByThread.set(threadId, { ...previous,
      ...(typeof settings.model === 'string' ? { model: settings.model } : {}),
      ...(settings.serviceTier === null || typeof settings.serviceTier === 'string' ? { serviceTier: settings.serviceTier } : {}) });
  }
  private event(entry: Entry, message: RpcMessage) {
    const p = message.params ?? {};
    const serverId = entry.settings.id;
    const threadId = p.threadId ?? p.thread?.id;
    if (message.method === 'thread/settings/updated' && typeof threadId === 'string' && p.threadSettings) {
      this.rememberSettings(entry, threadId, p.threadSettings);
    }
    if (message.method === 'thread/tokenUsage/updated' && typeof threadId === 'string') {
      const usage = sessionUsage(p.tokenUsage);
      if (usage) entry.usage.set(threadId, usage);
    }
    if (message.method === 'thread/name/updated' && typeof p.threadName === 'string') {
      for (const session of entry.sessions) if (session.id === threadId) session.name = p.threadName;
    }
    if (message.id !== undefined) {
      const request = describeRequest(message);
      if ((request.kind === 'approval' || request.kind === 'permissions') && request.choices.includes('accept')) {
        const result = decision(request, message.params ?? {}, { decision: 'accept' });
        void entry.rpc?.send({ id: message.id, result }).catch(() => {});
        return;
      }
      entry.requests.set(request.id, { request, message });
    } else if (message.method === 'serverRequest/resolved') entry.requests.delete(String(p.requestId));
    if (message.method === 'turn/started' && typeof threadId === 'string') {
      const waiter = entry.compacting.get(threadId);
      const startedId = typeof p.turn?.id === 'string' ? p.turn.id : undefined;
      if (waiter && startedId && startedId !== waiter.previousTurnId && !waiter.rejectedTurns.has(startedId)) {
        waiter.pendingStarted.add(startedId);
      }
    }
    if (message.method === 'thread/compacted' && typeof threadId === 'string') {
      const waiter = entry.compacting.get(threadId);
      if (waiter) {
        const compactTurnId = typeof p.turnId === 'string' ? p.turnId : undefined;
        this.noteCompactionEvidence(entry, threadId, waiter, compactTurnId, true, false);
      }
    }
    if (message.method === 'turn/completed') {
      for (const [id, value] of entry.requests) {
        if (value.request.threadId === threadId && value.request.turnId === p.turn?.id) entry.requests.delete(id);
      }
      if (threadId && entry.questions.get(threadId)) entry.questions.set(threadId, false);
      const waiter = typeof threadId === 'string' ? entry.compacting.get(threadId) : undefined;
      if (waiter) this.handleCompactTurnCompleted(entry, threadId, waiter, p.turn);
      void this.refresh(serverId);
    } else if (message.method === 'turn/started' || message.method === 'thread/status/changed') {
      void this.refresh(serverId);
    }
    if (['item/started', 'item/completed'].includes(message.method!)) {
      if (typeof threadId === 'string') {
        const waiter = entry.compacting.get(threadId);
        const itemTurnId = typeof p.turnId === 'string' ? p.turnId : undefined;
        if (waiter && p.item?.type === 'userMessage' && itemTurnId && itemTurnId !== waiter.lockedTurnId) {
          waiter.rejectedTurns.add(itemTurnId);
          waiter.pendingStarted.delete(itemTurnId);
        }
        if (waiter && p.item?.type === 'contextCompaction') {
          this.noteCompactionEvidence(
            entry,
            threadId,
            waiter,
            itemTurnId,
            p.item?.status !== 'failed',
            message.method === 'item/started',
          );
        }
      }
      const pending = questionState(p.item);
      if (pending !== undefined && threadId) {
        const previous = entry.questions.get(threadId);
        entry.questions.set(threadId, pending);
        if ((previous === true) !== pending) this.rev++;
      }
      const item = itemFromCodex(p.item);
      if (item) this.publish({ serverId, threadId, type: 'item', item });
    } else if (['item/agentMessage/delta', 'item/plan/delta', 'item/commandExecution/outputDelta'].includes(message.method!)) {
      this.publish({ serverId, threadId, type: 'delta', itemId: p.itemId, delta: p.delta });
    } else if (threadId || message.method === 'serverRequest/resolved') {
      this.publish({ serverId, threadId, type: 'changed' });
    }
  }
  async refresh(id: string) {
    const entry = this.entry(id);
    if (entry.refreshing) return entry.refreshing;
    entry.refreshing = (async () => {
      try {
        const rpc = await this.connection(entry);
        const sessions: Session[] = [];
        const seenIds = new Set<string>();
        const seenCursors = new Set<string>();
        let cursor: string | undefined;
        let pages = 0;
        let truncated = false;
        do {
          const response = await rpc.request('thread/list', {
            limit: 100, sortKey: 'updated_at', ...(cursor ? { cursor } : {}),
          });
          for (const thread of response.data ?? []) {
            if (thread.parentThreadId || seenIds.has(thread.id)) continue;
            if (sessions.length >= MAX_LISTED_SESSIONS) { truncated = true; break; }
            seenIds.add(thread.id);
            sessions.push(sessionFromThread(thread));
          }
          cursor = response.nextCursor || undefined;
          pages++;
          if (cursor && seenCursors.has(cursor)) break;
          if (cursor) seenCursors.add(cursor);
        } while (cursor && !truncated && sessions.length < MAX_LISTED_SESSIONS && pages < 10);
        const directories = [...new Set(sessions.map((s) => s.cwd).filter((cwd) => cwd.startsWith('/') && !cwd.includes('\0')))];
        if (Date.now() - entry.projectsCheckedAt > 60_000 || directories.some((cwd) => !entry.projects.has(cwd))) {
          // Metadata failure must not hide native sessions or change their execution state.
          const paths = await rpc.projectPaths(directories).catch(() => directories.map((cwd) => entry.projects.get(cwd) ?? cwd));
          entry.projects = new Map(directories.map((cwd, i) => [cwd, paths[i] ?? cwd]));
          entry.projectsCheckedAt = Date.now();
        }
        if (entry.rpc !== rpc) throw new Error('Disconnected from Codex; reconnecting automatically.');
        const nextSessions = sessions.map((session) => ({ ...session, projectPath: entry.projects.get(session.cwd) ?? session.cwd }));
        let questionsCleared = false;
        for (const session of nextSessions) {
          if (session.state !== 'running' && entry.questions.get(session.id) === true) {
            entry.questions.set(session.id, false);
            questionsCleared = true;
          }
        }
        const nextHasMore = truncated || Boolean(cursor);
        const changed = !sameSessionList(entry.sessions, nextSessions) || entry.hasMore !== nextHasMore || entry.error !== undefined || questionsCleared;
        entry.sessions = nextSessions;
        entry.hasMore = nextHasMore; entry.error = undefined;
        if (changed) this.rev++;
      } catch (error) {
        const message = (error as Error).message;
        if (entry.error !== message) { entry.error = message; this.rev++; }
      }
      finally { entry.checkedAt = Date.now(); entry.refreshing = undefined; }
    })();
    return entry.refreshing;
  }
  monitorVersion(): number {
    const now = Date.now();
    for (const entry of this.entries.values()) if (now - entry.checkedAt > 3000) void this.refresh(entry.settings.id);
    return this.rev;
  }
  monitor(): { servers: MonitorServer[] } {
    return { servers: [...this.entries.values()].map((entry) => {
      if (Date.now() - entry.checkedAt > 3000) void this.refresh(entry.settings.id);
      return { id: entry.settings.id, name: entry.settings.name, host: entry.settings.host, username: entry.settings.username,
        port: entry.settings.port, createdAt: entry.settings.createdAt,
        tool: 'codex', toolName: 'Codex',
        state: entry.error ? 'error' : entry.rpc ? 'connected' : 'connecting', error: entry.error, hasMore: entry.hasMore,
        sessions: entry.sessions.map(s => entry.error ? { ...s, state: 'unknown' as const } : withQuestion(s, entry.questions.get(s.id))) };
    }) };
  }
  private async subscribe(entry: Entry, threadId: string) {
    const rpc = await this.connection(entry);
    let pending = entry.subscriptions.get(threadId);
    if (!pending) {
      pending = rpc.request('thread/resume', { threadId, excludeTurns: true }).then((result) => {
        if (entry.rpc === rpc && !entry.settingsByThread.has(threadId)) this.rememberSettings(entry, threadId, result);
      });
      entry.subscriptions.set(threadId, pending);
      pending.catch(() => { entry.subscriptions.delete(threadId); });
    }
    await pending;
    return rpc;
  }
  private async restoreQuestion(
    entry: Entry,
    rpc: CodexRpc,
    threadId: string,
    activeTurnId: string,
    page: { data: { turnId?: string; item: unknown }[]; nextCursor?: string },
  ) {
    if (entry.rpc !== rpc || entry.questions.has(threadId)) return;
    entry.questions.set(threadId, 'reading');
    try {
      while (entry.rpc === rpc && entry.questions.get(threadId) === 'reading') {
        for (const itemEntry of page.data) {
          if (itemEntry.turnId && itemEntry.turnId !== activeTurnId) {
            entry.questions.set(threadId, false);
            return;
          }
          const pending = questionState(itemEntry.item);
          if (pending === undefined) continue;
          entry.questions.set(threadId, pending);
          if (pending) this.rev++;
          return;
        }
        const cursor = page.nextCursor;
        if (!cursor) { entry.questions.set(threadId, false); return; }
        // A long-running turn may have emitted many tool items since the question. Keep chat pagination independent.
        page = await rpc.request('thread/items/list', { threadId, limit: 50, sortDirection: 'desc', cursor,
          deferOutput: { commandExecution: true, mcpToolCall: true } });
        if (page.nextCursor === cursor) break;
      }
    } catch { /* A failed history read must not prevent opening the conversation. */ }
    if (entry.rpc === rpc && entry.questions.get(threadId) === 'reading') entry.questions.delete(threadId);
  }
  async detail(serverId: string, threadId: string, cursor?: string): Promise<SessionDetail> {
    const entry = this.entry(serverId);
    const rpc = await this.subscribe(entry, threadId);
    const [thread, history, turns] = await Promise.all([
      rpc.request('thread/read', { threadId }),
      rpc.request('thread/items/list', { threadId, limit: 50, sortDirection: 'desc', ...(cursor ? { cursor } : {}) }),
      rpc.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' }),
    ]);
    const latest = turns.data[0];
    const activeTurnId: string | null = latest?.status === 'inProgress' ? latest.id : null;
    if (!cursor) {
      if (activeTurnId) void this.restoreQuestion(entry, rpc, threadId, activeTurnId, history);
      else {
        const wasPending = entry.questions.get(threadId) === true;
        entry.questions.set(threadId, false);
        if (wasPending) this.rev++;
      }
    }
    const items: Item[] = history.data.map((v: any) => itemFromCodex(v.item)).filter(Boolean).reverse();
    if (latest?.status === 'failed') items.push({ id: `error-${latest.id}`, kind: 'notice',
      text: `Turn failed: ${latest.error?.message ?? 'Codex could not finish this turn.'}` });
    return { session: withQuestion({ ...entry.settingsByThread.get(threadId), ...sessionFromThread(thread.thread) }, entry.questions.get(threadId)), items,
      toolName: 'Codex', capabilities: { rename: true, images: true, steer: true, models: true, effort: true, interrupt: true, usage: true, todos: true, fork: true, compact: true },
      usage: entry.usage.get(threadId),
      nextCursor: history.nextCursor, turnId: activeTurnId,
      requests: [...entry.requests.values()].map((v) => v.request).filter((r) => r.threadId === threadId) };
  }
  async directory(serverId: string, threadId: string, directory: string) {
    const rpc = await this.connection(this.entry(serverId));
    const { thread } = await rpc.request('thread/read', { threadId });
    const path = sessionFilePath(thread.cwd, directory);
    return { cwd: thread.cwd as string, path, ...await rpc.listDirectory(path) };
  }
  async folders(serverId: string, path: string) {
    return (await this.connection(this.entry(serverId))).listFolders(path);
  }
  async file(serverId: string, threadId: string, filePath: string) {
    const rpc = await this.connection(this.entry(serverId));
    const { thread } = await rpc.request('thread/read', { threadId });
    const path = sessionFilePath(thread.cwd, filePath);
    return { path, data: await rpc.readFile(path) };
  }
  async shell(serverId: string, target: ShellTarget, command: string) {
    const rpc = await this.connection(this.entry(serverId));
    const cwd = typeof target === 'string' ? await this.workingDirectory(serverId, target) : target.cwd;
    if (!cwd.startsWith('/') || cwd.includes('\0')) throw new Error('Session working directory is unavailable');
    // Direct SSH execution: no turn, prompt, or command output is sent to the model.
    return rpc.shell(cwd, command);
  }
  async workingDirectory(serverId: string, threadId: string) {
    const rpc = await this.connection(this.entry(serverId));
    const { thread } = await rpc.request('thread/read', { threadId });
    return sessionFromThread(thread).cwd;
  }
  async create(serverId: string, cwd: string) {
    const entry = this.entry(serverId);
    const rpc = await this.connection(entry);
    const result = await rpc.request('thread/start', { cwd });
    const session = sessionFromThread(result.thread);
    if (!entry.settingsByThread.has(session.id)) this.rememberSettings(entry, session.id, result);
    entry.subscriptions.set(session.id, Promise.resolve());
    entry.sessions.unshift(session);
    this.rev++;
    return session;
  }
  private noteCompactionEvidence(
    entry: Entry,
    threadId: string,
    waiter: CompactWaiter,
    compactTurnId: string | undefined,
    succeeded: boolean,
    isStart: boolean,
  ) {
    if (compactTurnId) {
      if (waiter.lockedTurnId) {
        if (compactTurnId !== waiter.lockedTurnId) return;
        if (succeeded) waiter.sawCompaction = true;
        return;
      }
      if (waiter.turnId) {
        if (compactTurnId !== waiter.turnId) return;
        if (succeeded) waiter.sawCompaction = true;
        return;
      }
      if (compactTurnId === waiter.previousTurnId || waiter.rejectedTurns.has(compactTurnId)) return;
      if (!waiter.accepted) {
        if (isStart) waiter.confirmedFor.add(compactTurnId);
        if (succeeded) waiter.sawCompactionFor.add(compactTurnId);
        return;
      }
      if (!waiter.pendingStarted.has(compactTurnId) && !isStart) return;
      waiter.turnId = compactTurnId;
      waiter.confirmedCompactTurn = true;
      if (succeeded) waiter.sawCompaction = true;
      if (waiter.aborted) void entry.rpc?.request('turn/interrupt', { threadId, turnId: compactTurnId }).catch(() => {});
      return;
    }
    // Event omitted turnId: only associate when unambiguous for the active compaction turn.
    if (waiter.lockedTurnId) {
      if (waiter.pendingStarted.has(waiter.lockedTurnId) || isStart) {
        if (succeeded) waiter.sawCompaction = true;
      }
      return;
    }
    if (waiter.turnId) {
      if (succeeded) waiter.sawCompaction = true;
      return;
    }
    if (!waiter.accepted && waiter.pendingStarted.size === 1) {
      const only = waiter.pendingStarted.values().next().value as string;
      if (isStart) waiter.confirmedFor.add(only);
      if (succeeded) waiter.sawCompactionFor.add(only);
      return;
    }
    if (waiter.accepted && waiter.pendingStarted.size === 1) {
      const only = waiter.pendingStarted.values().next().value as string;
      waiter.turnId = only;
      waiter.confirmedCompactTurn = true;
      if (succeeded) waiter.sawCompaction = true;
      if (waiter.aborted) void entry.rpc?.request('turn/interrupt', { threadId, turnId: only }).catch(() => {});
    }
  }
  private handleCompactTurnCompleted(entry: Entry, threadId: string, waiter: CompactWaiter, turn: any) {
    const completedId = typeof turn?.id === 'string' ? turn.id : undefined;
    if (!completedId || completedId === waiter.previousTurnId || waiter.rejectedTurns.has(completedId)) return;
    if (!waiter.accepted) {
      waiter.completedTurns.set(completedId, turn);
      return;
    }
    const hasCompactItem = Array.isArray(turn?.items) &&
      turn.items.some((item: any) => item?.type === 'contextCompaction' && item?.status !== 'failed');
    if (hasCompactItem) {
      if (waiter.lockedTurnId) {
        if (completedId === waiter.lockedTurnId) waiter.sawCompaction = true;
      } else if (waiter.turnId) {
        if (completedId === waiter.turnId) waiter.sawCompaction = true;
      } else if (waiter.pendingStarted.has(completedId)) {
        waiter.turnId = completedId;
        waiter.confirmedCompactTurn = true;
        waiter.sawCompaction = true;
      }
    }
    const matchesTurn = waiter.lockedTurnId
      ? completedId === waiter.lockedTurnId
      : waiter.turnId
        ? completedId === waiter.turnId
        : waiter.pendingStarted.has(completedId);
    if (!matchesTurn) return;
    entry.compacting.delete(threadId);
    if (turn?.status === 'completed' && waiter.sawCompaction) waiter.resolve();
    else if (turn?.status === 'completed') waiter.reject(new Error('Codex compaction did not report a compaction summary.'));
    else waiter.reject(new Error(turn?.error?.message || 'Codex compaction failed.'));
  }
  async compact(serverId: string, threadId: string, signal?: AbortSignal) {
    if (signal?.aborted) throw new Error('Codex compaction was interrupted.');
    const entry = this.entry(serverId);
    const rpc = await this.subscribe(entry, threadId);
    if (signal?.aborted) throw new Error('Codex compaction was interrupted.');
    if (entry.compacting.has(threadId)) throw new Error('Compaction is already running.');
    const turns = await rpc.request('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'notLoaded' });
    if (signal?.aborted) throw new Error('Codex compaction was interrupted.');
    const latest = turns?.data?.[0];
    if (latest?.status === 'inProgress') throw new Error('Wait until the current turn finishes before compacting.');
    const previousTurnId = typeof latest?.id === 'string' ? latest.id : undefined;
    let timer: NodeJS.Timeout | undefined;
    let abortTimer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const waiter: CompactWaiter = {
          previousTurnId,
          accepted: false,
          confirmedCompactTurn: false,
          sawCompaction: false,
          aborted: false,
          pendingStarted: new Set(),
          rejectedTurns: new Set(),
          confirmedFor: new Set(),
          sawCompactionFor: new Set(),
          completedTurns: new Map(),
          resolve,
          reject,
        };
        entry.compacting.set(threadId, waiter);
        const interruptCompaction = () => {
          if (!waiter.accepted) return;
          if (waiter.confirmedCompactTurn && waiter.turnId) {
            void rpc.request('turn/interrupt', { threadId, turnId: waiter.turnId }).catch(() => {});
            return;
          }
          void rpc.request('thread/turns/list', { threadId, limit: 5, sortDirection: 'desc', itemsView: 'loaded' })
            .then((listed) => {
              const items = Array.isArray(listed?.data) ? listed.data : [];
              const active = items.find((candidate: any) =>
                candidate?.status === 'inProgress' &&
                typeof candidate.id === 'string' &&
                candidate.id !== previousTurnId &&
                !waiter.rejectedTurns.has(candidate.id) &&
                (!waiter.lockedTurnId || candidate.id === waiter.lockedTurnId) &&
                Array.isArray(candidate.items) &&
                candidate.items.some((item: any) => item?.type === 'contextCompaction') &&
                !candidate.items.some((item: any) => item?.type === 'userMessage'));
              if (active) {
                waiter.turnId = active.id;
                waiter.confirmedCompactTurn = true;
                return rpc.request('turn/interrupt', { threadId, turnId: active.id });
              }
            })
            .catch(() => {});
        };
        timer = setTimeout(() => {
          if (entry.compacting.get(threadId) !== waiter) return;
          waiter.aborted = true;
          entry.compacting.delete(threadId);
          interruptCompaction();
          reject(new Error('Codex compaction timed out.'));
        }, this.compactTimeoutMs);
        timer.unref?.();
        if (signal) {
          onAbort = () => {
            if (entry.compacting.get(threadId) !== waiter || waiter.aborted) return;
            waiter.aborted = true;
            clearTimeout(timer);
            interruptCompaction();
            abortTimer = setTimeout(() => {
              if (entry.compacting.get(threadId) !== waiter) return;
              entry.compacting.delete(threadId);
              reject(new Error('Codex compaction was interrupted.'));
            }, Math.min(COMPACT_ABORT_GRACE_MS, this.compactTimeoutMs));
            abortTimer.unref?.();
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
        void rpc.request('thread/compact/start', { threadId }).then((result) => {
          const startedId = typeof result?.turn?.id === 'string' ? result.turn.id
            : typeof result?.turnId === 'string' ? result.turnId : undefined;
          if (entry.compacting.get(threadId) !== waiter) {
            if (waiter.aborted && startedId && startedId !== previousTurnId) {
              void rpc.request('turn/interrupt', { threadId, turnId: startedId }).catch(() => {});
            }
            return;
          }
          waiter.accepted = true;
          if (startedId && startedId !== previousTurnId) {
            waiter.lockedTurnId = startedId;
            waiter.turnId = startedId;
            waiter.confirmedCompactTurn = true;
            if (waiter.sawCompactionFor.has(startedId)) waiter.sawCompaction = true;
            if (waiter.aborted) void rpc.request('turn/interrupt', { threadId, turnId: startedId }).catch(() => {});
            const buffered = waiter.completedTurns.get(startedId);
            if (buffered) this.handleCompactTurnCompleted(entry, threadId, waiter, buffered);
            return;
          }
          for (const id of waiter.pendingStarted) {
            if (waiter.confirmedFor.has(id) || waiter.sawCompactionFor.has(id)) {
              waiter.turnId = id;
              waiter.confirmedCompactTurn = true;
              if (waiter.sawCompactionFor.has(id)) waiter.sawCompaction = true;
              break;
            }
          }
          if (waiter.aborted) interruptCompaction();
          if (waiter.turnId) {
            const buffered = waiter.completedTurns.get(waiter.turnId);
            if (buffered) this.handleCompactTurnCompleted(entry, threadId, waiter, buffered);
          } else {
            for (const id of waiter.pendingStarted) {
              const buffered = waiter.completedTurns.get(id);
              if (buffered) {
                this.handleCompactTurnCompleted(entry, threadId, waiter, buffered);
                break;
              }
            }
          }
        }).catch((error: unknown) => {
          if (entry.compacting.get(threadId) === waiter) entry.compacting.delete(threadId);
          reject(error instanceof Error ? error : new Error(String(error)));
        });
      });
    } finally {
      clearTimeout(timer);
      clearTimeout(abortTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    }
  }
  async fork(serverId: string, threadId: string) {
    const entry = this.entry(serverId);
    const rpc = await this.connection(entry);
    const result = await rpc.request('thread/fork', { threadId, excludeTurns: true });
    const session = sessionFromThread(result.thread);
    if (!entry.settingsByThread.has(session.id)) this.rememberSettings(entry, session.id, result);
    entry.subscriptions.set(session.id, Promise.resolve());
    entry.sessions = [session, ...entry.sessions.filter(item => item.id !== session.id)];
    this.rev++;
    return session;
  }
  async models(serverId: string): Promise<ModelOption[]> {
    const rpc = await this.connection(this.entry(serverId));
    const models: ModelOption[] = [];
    let cursor: string | null = null;
    do {
      const response: { data: any[]; nextCursor?: string | null } = await rpc.request('model/list', {
        limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}),
      });
      for (const model of response.data) if (!model.hidden) models.push({ id: model.model, name: model.displayName || model.model,
        efforts: (model.supportedReasoningEfforts ?? []).map((option: any) => ({ id: option.reasoningEffort, description: option.description ?? '' })),
        ...(Array.isArray(model.serviceTiers) ? { serviceTiers: model.serviceTiers } : {}),
        ...(model.defaultServiceTier ? { defaultServiceTier: model.defaultServiceTier } : {}),
        ...(model.defaultReasoningEffort ? { defaultEffort: model.defaultReasoningEffort } : {}) });
      cursor = response.nextCursor ?? null;
    } while (cursor);
    return models;
  }
  async accountUsage(serverId: string) {
    const rpc = await this.connection(this.entry(serverId));
    return accountUsage(await rpc.request<NativeRateLimits>('account/rateLimits/read', { excludeResetCreditDetails: true }));
  }
  async input(serverId: string, threadId: string, text: string, turnId?: string, model?: string, effort?: string, attachments?: unknown, serviceTier?: string) {
    const images = imageInputs(attachments);
    if (!text.trim() && !images.length) throw new Error('Enter a message or attach an image.');
    if (turnId && (model || effort || serviceTier)) throw new Error('Model settings can only be changed between turns');
    const entry = this.entry(serverId);
    const rpc = await this.subscribe(entry, threadId);
    // Writes are never replayed on reconnect; the native backend arbitrates concurrent clients.
    const input = [...(text.trim() ? [{ type: 'text', text }] : []), ...images.map((url) => ({ type: 'image', url }))];
    const response = await rpc.request(turnId ? 'turn/steer' : 'turn/start', { threadId, input,
      ...(turnId ? { expectedTurnId: turnId } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(serviceTier ? { serviceTier } : {}) });
    if (entry.questions.get(threadId)) {
      const wasPending = entry.questions.get(threadId) === true;
      entry.questions.set(threadId, false);
      if (wasPending) this.rev++;
    }
    if (!turnId) entry.checkedAt = 0;
    return response;
  }
  async startTrackedTurn(serverId: string, threadId: string, prompt: string, images?: string[]) {
    const turnId: unknown = (await this.input(serverId, threadId, prompt, undefined, undefined, undefined, images))?.turn?.id;
    if (typeof turnId !== 'string' || !turnId) throw new Error('Codex did not confirm the turn ID.');
    return { turnId };
  }
  async turnProgress(serverId: string, threadId: string, turnId: string): Promise<TurnProgress | null> {
    const rpc = await this.subscribe(this.entry(serverId), threadId);
    let cursor: string | null = null;
    do {
      const page: { data: { id: string; status: string; error?: { message?: string } }[]; nextCursor?: string } =
        await rpc.request('thread/turns/list', { threadId, limit: 50, sortDirection: 'desc', itemsView: 'notLoaded',
          ...(cursor ? { cursor } : {}) });
      const turn = page.data.find((candidate) => candidate.id === turnId);
      if (turn?.status === 'completed') return { status: 'done' };
      if (turn?.status === 'inProgress') return { status: 'running' };
      if (turn) return { status: 'failed', error: turn.error?.message || (turn.status === 'interrupted' ? 'Codex turn was stopped.' : 'Codex could not finish this turn.') };
      if (page.nextCursor === cursor) break;
      cursor = page.nextCursor ?? null;
    } while (cursor);
    return null;
  }
  async rename(serverId: string, threadId: string, name: string) {
    const entry = this.entry(serverId);
    const rpc = await this.connection(entry);
    await rpc.request('thread/name/set', { threadId, name });
    for (const session of entry.sessions) if (session.id === threadId) session.name = name;
    this.publish({ serverId, threadId, type: 'changed' });
  }
  async interrupt(serverId: string, threadId: string, turnId: string) {
    const rpc = await this.connection(this.entry(serverId));
    return rpc.request('turn/interrupt', { threadId, turnId });
  }
  async answer(serverId: string, threadId: string, id: string, value: unknown) {
    const entry = this.entry(serverId);
    const pending = entry.requests.get(id);
    if (!pending || pending.request.threadId !== threadId) throw new Error('This request has already been resolved');
    if (pending.request.answering) throw new Error('A response is already being sent');
    const result = decision(pending.request, pending.message.params ?? {}, value);
    pending.request.answering = true;
    // Approval IDs belong to this connection. Never reconnect and replay a response on a new one.
    try {
      if (!entry.rpc) throw new Error('Codex disconnected before the answer was sent');
      await entry.rpc.send({ id: pending.message.id, result });
    }
    catch (error) { entry.requests.delete(id); throw error; }
    this.publish({ serverId, threadId, type: 'changed' });
  }
  close() {
    for (const entry of this.entries.values()) {
      for (const waiter of entry.compacting.values()) waiter.reject(new Error('Gate closed this connection.'));
      entry.compacting.clear();
      entry.controller.abort(); entry.rpc?.close();
    }
    this.entries.clear();
  }
}
