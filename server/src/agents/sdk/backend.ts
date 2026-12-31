// Shared backend for tools with an official Agent SDK (Claude Code, Qoder CLI). It runs inside the account Gate
// on the same machine as the native sessions, so the SDK reads their saved history directly.
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Client } from 'ssh2';
import type { AgentBackend, ShellTarget, TurnProgress } from '../backend.js';
import { MAX_LISTED_SESSIONS, recordBounded, sameSessionList } from '../shared.js';
import { interactivePath, mergePath, resolveTool, toolCommand, type Executable } from '../executable.js';
import { imageInputs } from '../../images.js';
import { toolEnvironment } from '../../local.js';
import { listRemoteDirectory, listRemoteFolders, readRemoteFile, sessionFilePath } from '../../session-files.js';
import { connectSsh, connectionKey, execRemote, projectPathsCommand, quote, runShell } from '../../ssh.js';
import type { Item, ModelOption, MonitorServer, Request, Server, ServerEvent, Session, SessionDetail, SessionUsage, SideQuestionResult, SideQuestionTurn, ToolDefinition, AccountUsage } from '../../types.js';
import { isTaskNotificationMessage, Transcript } from './transcript.js';
import type { SessionSettingsStore } from './settings-store.js';

export interface SdkModule {
  [extra: string]: any;
  query(params: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }): SdkQuery;
  listSessions(options?: { limit?: number }): Promise<any[]>;
  getSessionMessages(id: string, options?: { dir?: string; includeSystemMessages?: boolean }): Promise<any[]>;
  forkSession(id: string, options?: { dir?: string }): Promise<{ sessionId: string }>;
  renameSession?(id: string, title: string, options?: { dir?: string }): Promise<void>;
}
export interface SdkQuery extends AsyncIterable<any> {
  interrupt(): Promise<unknown>;
  setModel(model?: string): Promise<void>;
  // Claude Code names its catalog supportedModels; Qoder names it getAvailableModels.
  supportedModels?(): Promise<any[]>;
  getAvailableModels?(options?: { fetchStrategy?: 'live' | 'cache' }): Promise<any[]>;
  getUsageInfo?(): Promise<unknown>;
  accountInfo?(): Promise<unknown>;
  getContextUsage?(): Promise<any>;
  askSideQuestion?(question: string, options?: {
    signal?: AbortSignal;
    history?: readonly { question: string; response: string; fallback_notice?: string }[];
  }): Promise<{ response: string; synthetic?: boolean; refusalFallback?: { originalModel: string; fallbackModel: string; content: string } } | null>;
  close(): void | Promise<void>;
}
export type PermissionResult = { behavior: 'allow'; updatedInput: Record<string, unknown>; permissionScope?: string } | { behavior: 'deny'; message: string };
export type PermissionChoice = { id: string; label: string; result: (input: Record<string, unknown>) => PermissionResult };
export interface SdkFlavor {
  tool: ToolDefinition;
  // Tools supporting native in-place compaction (Claude Code /compact).
  compact?: boolean;
  supportsSideQuestion?: boolean;
  suggestionOptions?: Record<string, unknown>;
  // Executable names saved by earlier adapters for this tool; they resolve to the native CLI instead.
  legacyExecutables?: string[];
  load(): Promise<SdkModule>;
  // Launch settings for the installed native CLI. The SDK's bundled CLI is never used.
  options(sdk: SdkModule, executable: Executable, env: NodeJS.ProcessEnv): Record<string, unknown>;
  // Returns the choices to show, or a result to apply without asking.
  permission(toolName: string, input: Record<string, unknown>, options: any): PermissionChoice[] | PermissionResult;
  accountUsage?(tools: {
    run(args: string[], stdin: string): Promise<string>;
    // A short-lived SDK query that never receives a prompt, for control requests such as quota reads.
    idleQuery<T>(read: (query: SdkQuery) => Promise<T>): Promise<T>;
  }): Promise<AccountUsage>;
  // Live context usage of an open conversation, for tools whose history omits token counts.
  contextUsage?(query: SdkQuery): Promise<Partial<SessionUsage> | undefined>;
  promptError?(message: string): string | undefined;
}

const statusNote = 'Live status covers turns started through Gate. Other terminal clients do not report activity here.';
const idleClose = 10 * 60_000;
const SDK_CACHE_MAX_IDLE = 6;
const SDK_CACHE_IDLE_TTL = 5 * 60_000;
const allowOnce = (input: Record<string, unknown>): PermissionResult => ({ behavior: 'allow', updatedInput: input });
const deny = (message: string): PermissionResult => ({ behavior: 'deny', message });

// An async iterable the SDK reads user messages from. It stays open between turns so one native process serves them.
class Inbox implements AsyncIterable<unknown> {
  private queue: unknown[] = [];
  private wake?: () => void;
  private closed = false;
  push(message: unknown) { this.queue.push(message); this.wake?.(); }
  close() { this.closed = true; this.wake?.(); }
  async *[Symbol.asyncIterator]() {
    while (true) {
      while (this.queue.length) yield this.queue.shift();
      if (this.closed) return;
      await new Promise<void>((resolve) => { this.wake = resolve; });
      this.wake = undefined;
    }
  }
}

const hasToolResult = (message: any) =>
  message?.type === 'user' && Array.isArray(message.message?.content) &&
  message.message.content.some((block: any) => block?.type === 'tool_result');

type Pending = { request: Request; choices: Map<string, PermissionChoice>; input: Record<string, unknown>; resolve: (result: PermissionResult) => void };
type Live = { query: SdkQuery; inbox: Inbox; model?: string; effort?: string; idle?: NodeJS.Timeout; closed: boolean };
type CompactWaiter = { turnId: string; sawBoundary: boolean; failed?: string; resolve: () => void; reject: (error: Error) => void };
type Cache = {
  transcript: Transcript; version: string; loadedAt: number; lastAccessedAt: number; turnId: string | null;
  // A timeout can release the waiter before the native turn actually stops.
  compacting?: boolean;
  userTurn?: boolean; sawAssistant?: boolean; authFailure?: boolean; pendingTaskNotification?: boolean;
  contextWindow?: number; resultTokens?: number; live?: { at: number; usage?: Partial<SessionUsage> }; dirty: boolean; unsent?: boolean;
};
type Entry = {
  settings: Server; signature: string; executable?: Promise<Executable>; sessions: Session[]; cache: Map<string, Cache>;
  loading: Map<string, Promise<Cache>>; live: Map<string, Live>; requests: Map<string, Pending>;
  compacting: Map<string, CompactWaiter>;
  finished: Map<string, { sessionId: string; progress: TurnProgress }>; projects: Map<string, string>;
  models?: { at: number; list: Promise<ModelOption[]> }; aliases: Map<string, string>; checkedAt: number; refreshing?: Promise<void>; hasMore: boolean; error?: string; listed: boolean;
  sideQuestions: number; sideQuestionSupported?: boolean;
};

const COMPACT_TIMEOUT_MS = 80_000;
const COMPACT_ABORT_GRACE_MS = 1_500;

export class SdkBackend extends EventEmitter implements AgentBackend {
  private entries = new Map<string, Entry>();
  readonly supportsUsage: boolean;
  private rev = 1;
  private sdk?: Promise<SdkModule>;
  readonly suggest?: AgentBackend['suggest'];
  constructor(private flavor: SdkFlavor, private settings?: SessionSettingsStore, private readonly compactTimeoutMs = COMPACT_TIMEOUT_MS) {
    super();
    this.supportsUsage = !!flavor.accountUsage;
    const isolated = flavor.suggestionOptions;
    if (isolated) this.suggest = async (id, prompt, cwd, signal, archive) => {
      const launch = await this.launch(this.entry(id)).catch(() => undefined);
      if (!launch) return;
      signal.throwIfAborted();
      const sessionId = randomUUID();
      archive(sessionId);
      const inbox = new Inbox();
      const query = launch.sdk.query({ prompt: inbox, options: { ...launch.options, ...isolated, cwd, sessionId,
        canUseTool: async () => deny('Team suggestions have no tools.') } });
      const cancel = () => { inbox.close(); void Promise.resolve(query.close()).catch(() => {}); };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        inbox.push({ type: 'user', message: { role: 'user', content: prompt }, parent_tool_use_id: null });
        for await (const message of query) {
          if (message.type !== 'result') continue;
          if (message.subtype === 'success' && !message.is_error && typeof message.result === 'string') return message.result;
          break;
        }
        throw new Error('No suggestion returned.');
      } finally {
        signal.removeEventListener('abort', cancel);
        if (!signal.aborted) cancel();
      }
    };
  }

  private module() { return this.sdk ??= this.flavor.load(); }
  private publish(entry: Entry, threadId?: string, item?: Item) {
    if (!item) this.rev++;
    this.emit('event', { serverId: entry.settings.id, threadId, type: item ? 'item' : 'changed', ...(item ? { item } : {}) } satisfies ServerEvent);
  }
  private entry(id: string) { const entry = this.entries.get(id); if (!entry) throw new Error('Server not found'); return entry; }
  private session(entry: Entry, id: string) {
    const session = entry.sessions.find((session) => session.id === id);
    if (!session) throw new Error('Session not found');
    return session;
  }
  private local(entry: Entry) {
    if (entry.settings.authType !== 'local') throw new Error(`${this.flavor.tool.name} runs through the Gate on its SSH account.`);
    return connectSsh(entry.settings, AbortSignal.timeout(10_000));
  }
  private async withLocal<T>(entry: Entry, run: (client: Client) => Promise<T>) {
    const client = await this.local(entry);
    try { return await run(client); } finally { client.end(); }
  }
  private executable(entry: Entry) {
    if (!entry.executable) {
      const configured = entry.settings.executablePath || this.flavor.tool.executable;
      const legacy = this.flavor.legacyExecutables?.includes(configured.split('/').at(-1) ?? '');
      const pending = this.withLocal(entry, async (client) => {
        const executable = await resolveTool(client, legacy ? this.flavor.tool.executable : configured);
        return { ...executable, path: mergePath(executable.path, await interactivePath(client)) };
      });
      entry.executable = pending;
      pending.catch(() => { if (entry.executable === pending) entry.executable = undefined; });
    }
    return entry.executable;
  }
  private async launch(entry: Entry) {
    const [sdk, executable] = await Promise.all([this.module(), this.executable(entry)]);
    const env = toolEnvironment({ PATH: mergePath(executable.file.slice(0, executable.file.lastIndexOf('/')), executable.path) });
    return { sdk, options: this.flavor.options(sdk, executable, env) };
  }

  sync(servers: Server[]) {
    this.rev++;
    const ids = new Set(servers.map((server) => server.id));
    for (const [id, entry] of this.entries) if (!ids.has(id)) { this.closeEntry(entry); this.entries.delete(id); }
    for (const settings of servers) {
      const signature = connectionKey(settings, settings.executablePath || this.flavor.tool.executable);
      const old = this.entries.get(settings.id);
      if (old?.signature === signature) { old.settings = settings; continue; }
      if (old) this.closeEntry(old);
      this.entries.set(settings.id, { settings, signature, sessions: [], cache: new Map(), loading: new Map(), live: new Map(),
        requests: new Map(), compacting: new Map(), finished: new Map(), projects: new Map(), aliases: new Map(), checkedAt: 0, hasMore: false, listed: false, sideQuestions: 0 });
    }
  }
  private closeEntry(entry: Entry) {
    for (const waiter of entry.compacting.values()) waiter.reject(new Error('Gate closed this connection.'));
    entry.compacting.clear();
    for (const pending of entry.requests.values()) pending.resolve(deny('Gate closed this connection.'));
    entry.requests.clear();
    for (const live of entry.live.values()) this.closeLive(live);
    entry.live.clear();
  }
  private closeLive(live: Live) {
    if (live.closed) return;
    live.closed = true;
    clearTimeout(live.idle);
    live.inbox.close();
    void Promise.resolve(live.query.close()).catch(() => {});
  }
  hasActiveWork(id?: string) {
    const entries = id ? [this.entry(id)] : [...this.entries.values()];
    return entries.some((entry) => entry.requests.size > 0 || entry.sideQuestions > 0 || [...entry.cache.values()].some((cache) => cache.turnId));
  }
  signedIn(id: string) {
    const entry = this.entries.get(id);
    if (!entry || this.hasActiveWork(id)) return;
    // Close idle SDK child processes so the next turn picks up newly signed-in credentials or an updated CLI binary.
    for (const live of entry.live.values()) this.closeLive(live);
    entry.live.clear();
    entry.executable = undefined;
    entry.models = undefined;
    entry.sideQuestionSupported = undefined;
  }

  async refresh(id: string) {
    const entry = this.entry(id);
    if (entry.refreshing) return entry.refreshing;
    entry.refreshing = (async () => {
      try {
        if (entry.settings.authType !== 'local') throw new Error(`${this.flavor.tool.name} runs through the Gate on its SSH account.`);
        await this.executable(entry);
        const records = await (await this.module()).listSessions({ limit: MAX_LISTED_SESSIONS + 1 });
        const listed = records.slice(0, MAX_LISTED_SESSIONS).filter((record) => typeof record?.sessionId === 'string');
        const directories = [...new Set(listed.map((record) => record.cwd).filter((cwd): cwd is string => typeof cwd === 'string' && cwd.startsWith('/') && !cwd.includes('\0')))];
        const unknown = directories.filter((cwd) => !entry.projects.has(cwd));
        if (unknown.length) {
          const paths = await this.withLocal(entry, async (client) =>
            (await execRemote(client, `sh -c ${quote(projectPathsCommand(unknown))}`)).split('\0')).catch(() => unknown);
          unknown.forEach((cwd, i) => entry.projects.set(cwd, paths[i]?.startsWith('/') ? paths[i] : cwd));
        }
        const sessions = listed.map((record): Session => {
          const old = entry.sessions.find((session) => session.id === record.sessionId);
          const cache = entry.cache.get(record.sessionId);
          const updatedAt = Number(record.lastModified) || old?.updatedAt || Date.now();
          if (cache && !cache.turnId && updatedAt > cache.loadedAt + 1000) cache.dirty = true;
          const cwd = typeof record.cwd === 'string' ? record.cwd : old?.cwd ?? '';
          const pending = [...entry.requests.values()].some((p) => p.request.threadId === record.sessionId);
          return { ...old, id: record.sessionId, cwd, projectPath: entry.projects.get(cwd) || cwd,
            name: record.customTitle || record.summary || old?.name || cwd.split('/').filter(Boolean).at(-1) || 'Session',
            preview: '', updatedAt, canInput: true,
            state: pending ? 'waiting' : cache?.turnId ? 'running' : old?.state === 'error' ? 'error' : cache ? old?.state ?? 'saved' : 'saved' };
        });
        // A new session appears in the native list only after its first saved message.
        for (const old of entry.sessions) if (!sessions.some((session) => session.id === old.id) && (entry.cache.has(old.id) || entry.live.has(old.id))) sessions.push(old);
        const nextHasMore = records.length > MAX_LISTED_SESSIONS;
        const changed = !sameSessionList(entry.sessions, sessions) || entry.hasMore !== nextHasMore || entry.error !== undefined || !entry.listed;
        entry.sessions = sessions;
        entry.hasMore = nextHasMore; entry.error = undefined; entry.listed = true;
        this.pruneCache(entry);
        if (changed) this.rev++;
      } catch (error) {
        const message = (error as Error).message;
        if (entry.error !== message) { entry.error = message; this.rev++; }
      }
      finally { entry.checkedAt = Date.now(); entry.refreshing = undefined; }
    })();
    return entry.refreshing;
  }
  monitorVersion() {
    for (const entry of this.entries.values()) if (Date.now() - entry.checkedAt > 3000) void this.refresh(entry.settings.id);
    return this.rev;
  }
  monitor(): { servers: MonitorServer[] } {
    return { servers: [...this.entries.values()].map((entry) => {
      if (Date.now() - entry.checkedAt > 3000) void this.refresh(entry.settings.id);
      const { id, name, host, username, port, createdAt } = entry.settings;
      return { id, name, host, username, port, createdAt, tool: this.flavor.tool.id, toolName: this.flavor.tool.name, statusNote,
        state: entry.error ? 'error' : entry.listed ? 'connected' : 'connecting', error: entry.error, hasMore: entry.hasMore,
        ...([...entry.cache.values()].some(cache => cache.compacting) && { compacting: true }),
        sessions: entry.sessions.map((session) => ({ ...session, state: entry.error ? 'unknown' : session.state,
          ...(entry.cache.get(session.id)?.compacting && { compacting: true }) })) };
    }) };
  }

  private pruneCache(entry: Entry) {
    const now = Date.now();
    const idle: [string, number][] = [];
    for (const [id, cache] of entry.cache) {
      if (cache.turnId || cache.unsent || entry.live.has(id) || entry.loading.has(id)) continue;
      if ([...entry.requests.values()].some((pending) => pending.request.threadId === id)) continue;
      if (now - cache.lastAccessedAt > SDK_CACHE_IDLE_TTL) {
        entry.cache.delete(id);
        continue;
      }
      idle.push([id, cache.lastAccessedAt]);
    }
    if (idle.length > SDK_CACHE_MAX_IDLE) {
      idle.sort((a, b) => a[1] - b[1]);
      for (const [id] of idle.slice(0, idle.length - SDK_CACHE_MAX_IDLE)) entry.cache.delete(id);
    }
  }

  private async load(entry: Entry, id: string): Promise<Cache> {
    const cached = entry.cache.get(id);
    if (cached && (!cached.dirty || cached.turnId)) { cached.lastAccessedAt = Date.now(); return cached; }
    if (entry.loading.has(id)) return entry.loading.get(id)!;
    const pending = (async () => {
      if (!entry.sessions.some((session) => session.id === id)) await this.refresh(entry.settings.id);
      const session = this.session(entry, id);
      const messages = await (await this.module()).getSessionMessages(id, session.cwd ? { dir: session.cwd } : {});
      const current = entry.cache.get(id);
      if (current?.turnId) { current.lastAccessedAt = Date.now(); return current; }
      const transcript = new Transcript();
      for (const message of messages) {
        transcript.apply(message);
        if (message?.type === 'assistant' && message.error === 'authentication_failed' && !message.parent_tool_use_id) {
          const text = transcript.get(`${message.uuid}:0`)?.text;
          if (text) transcript.set({ id: `error-${message.uuid}`, kind: 'notice', text: `Turn failed: ${text}`, errorCode: 'signed_out' });
        }
      }
      if (transcript.model && !session.model) session.model = transcript.model;
      const now = Date.now();
      const cache: Cache = { transcript, version: randomUUID(), loadedAt: now, lastAccessedAt: now, turnId: null, dirty: false, contextWindow: current?.contextWindow ?? cached?.contextWindow };
      transcript.onItem = (item: Item) => this.publish(entry, id, item);
      entry.cache.set(id, cache);
      this.pruneCache(entry);
      return cache;
    })();
    entry.loading.set(id, pending);
    try { return await pending; } finally { entry.loading.delete(id); }
  }

  async detail(serverId: string, id: string, cursor?: string): Promise<SessionDetail> {
    const entry = this.entry(serverId);
    const cache = await this.load(entry, id);
    cache.lastAccessedAt = Date.now();
    if (cursor && !/^\d+$/.test(cursor)) throw new Error('Invalid history cursor');
    if (!cursor) await this.refreshLiveUsage(entry, id, cache);
    const items = cache.transcript.items;
    const end = cursor ? Math.min(Number(cursor), items.length) : items.length;
    const start = Math.max(0, end - 50);
    const session = this.session(entry, id);
    if (session.model && !entry.models) void this.models(serverId).catch(() => {});
    // A model or effort chosen through Gate stays in effect; otherwise show what the conversation is actually using.
    const saved = this.settings?.get(serverId, id);
    const model = saved?.model ?? (session.model && entry.aliases.get(session.model));
    const effort = saved?.effort ?? entry.live.get(id)?.effort;
    return { session: { ...session, ...(cache.compacting && { compacting: true }), ...(model ? { model } : {}), ...(effort ? { effort } : {}) }, items: items.slice(start, end), nextCursor: start ? String(start) : null,
      turnId: cache.turnId, requests: [...entry.requests.values()].map((pending) => pending.request).filter((request) => request.threadId === id),
      historyVersion: cache.version, toolName: this.flavor.tool.name, statusNote, usage: this.usage(cache),
      capabilities: { rename: !!(await this.module()).renameSession, images: true, steer: false, models: true, effort: true,
        selectModel: false, interrupt: true, usage: !!this.flavor.accountUsage, todos: true, fork: true,
        ...(this.flavor.compact ? { compact: true } : {}),
        sideQuestion: Boolean(this.flavor.supportsSideQuestion && entry.sideQuestionSupported !== false) } };
  }

  private usage(cache: Cache): SessionUsage | undefined {
    const counted = cache.transcript.usage ?? (cache.resultTokens ? { totalTokens: cache.resultTokens } : undefined);
    const usage = counted || cache.live?.usage ? { ...cache.live?.usage, ...counted } : undefined;
    return usage && cache.contextWindow && usage.contextTokens !== undefined ? { ...usage, contextWindow: cache.contextWindow } : usage;
  }

  // The SDK creates the native session on the first prompt; Gate chooses its ID so drafts can open it immediately.
  async create(serverId: string, cwd: string) {
    const entry = this.entry(serverId);
    if (!cwd.startsWith('/') || cwd.includes('\0')) throw new Error('Use an absolute working directory');
    const session: Session = { id: randomUUID(), name: cwd.split('/').filter(Boolean).at(-1) || 'New session', cwd,
      projectPath: entry.projects.get(cwd) || cwd, preview: '', updatedAt: Date.now(), state: 'idle', canInput: true };
    entry.sessions.unshift(session);
    const now = Date.now();
    const transcript = new Transcript((item) => this.publish(entry, session.id, item));
    entry.cache.set(session.id, { transcript, version: randomUUID(), loadedAt: now, lastAccessedAt: now, turnId: null, dirty: false, unsent: true });
    this.rev++;
    return session;
  }

  async fork(serverId: string, id: string) {
    const entry = this.entry(serverId);
    const source = this.session(entry, id);
    const result = await (await this.module()).forkSession(id, source.cwd ? { dir: source.cwd } : {});
    if (typeof result?.sessionId !== 'string') throw new Error(`${this.flavor.tool.name} did not return the forked session.`);
    const session: Session = { ...source, id: result.sessionId, updatedAt: Date.now(), state: 'saved' };
    const saved = this.settings?.get(serverId, id);
    if (saved) this.settings?.save(serverId, session.id, saved);
    entry.sessions = [session, ...entry.sessions.filter((item) => item.id !== session.id)];
    this.rev++;
    return session;
  }

  async rename(serverId: string, id: string, name: string) {
    const entry = this.entry(serverId);
    const sdk = await this.module();
    if (!sdk.renameSession) throw new Error(`${this.flavor.tool.name} does not support renaming conversations.`);
    const session = this.session(entry, id);
    await sdk.renameSession(id, name, session.cwd ? { dir: session.cwd } : {});
    session.name = name;
    this.publish(entry, id);
  }

  private async idleQuery<T>(entry: Entry, read: (query: SdkQuery) => Promise<T>) {
    const { sdk, options } = await this.launch(entry);
    const idle = new Inbox();
    const query = sdk.query({ prompt: idle, options: { ...options, cwd: process.env.HOME ?? '/' } });
    try { return await read(query); } finally { idle.close(); void Promise.resolve(query.close()).catch(() => {}); }
  }

  // Refresh an open conversation's live context usage at most every ten seconds; failures keep the last value.
  private async refreshLiveUsage(entry: Entry, id: string, cache: Cache) {
    const read = this.flavor.contextUsage;
    const live = entry.live.get(id);
    if (!read || !live || live.closed || (cache.live && Date.now() - cache.live.at < 10_000)) return;
    cache.live = { at: Date.now(), usage: cache.live?.usage };
    const usage = await Promise.race([read(live.query), new Promise<undefined>((resolve) => setTimeout(resolve, 3_000))]).catch(() => undefined);
    if (usage) cache.live = { at: Date.now(), usage };
  }

  async models(serverId: string): Promise<ModelOption[]> {
    const entry = this.entry(serverId);
    if (entry.models && Date.now() - entry.models.at < 10 * 60_000) return entry.models.list;
    const list = this.idleQuery(entry, async (query) => {
        // A fresh Qoder process has an empty model cache until it fetches the live catalog.
        const models = await (query.supportedModels?.() ?? query.getAvailableModels?.({ fetchStrategy: 'live' }) ?? []);
        // Saved sessions record the resolved model ID; map it back to the picker's alias, preferring a named model.
        for (const model of models) {
          if (typeof model?.resolvedModel === 'string' && typeof model.value === 'string' && model.value !== 'default' &&
            !entry.aliases.has(model.resolvedModel)) entry.aliases.set(model.resolvedModel, model.value);
        }
        return models.filter((model: any) => typeof model?.value === 'string').map((model: any): ModelOption => {
          const efforts = [model.supportedEffortLevels, model.efforts].find(Array.isArray) ?? [];
          return { id: model.value, name: model.displayName || model.value,
            efforts: efforts.filter((effort: unknown) => typeof effort === 'string').map((effort: string) => ({ id: effort, description: effort })),
            ...(typeof model.defaultEffort === 'string' ? { defaultEffort: model.defaultEffort } : {}) };
        });
    });
    entry.models = { at: Date.now(), list };
    list.catch(() => { if (entry.models?.list === list) entry.models = undefined; });
    return list;
  }

  private request(entry: Entry, id: string, toolName: string, input: Record<string, unknown>, options: any): Promise<PermissionResult> {
    const cache = entry.cache.get(id);
    const live = entry.live.get(id);
    if (cache && live && !cache.turnId) this.ensureRunningTurn(entry, id, cache, live);
    const questions = toolName === 'AskUserQuestion' && Array.isArray(input.questions) ? input.questions as any[] : undefined;
    let choices: PermissionChoice[] = [];
    if (!questions) {
      const decision = this.flavor.permission(toolName, input, options);
      if (!Array.isArray(decision)) return Promise.resolve(decision);
      choices = decision;
    }
    return new Promise<PermissionResult>((resolve) => {
      const requestId = randomUUID();
      const request: Request = questions
        ? { id: requestId, threadId: id, turnId: cache?.turnId ?? undefined, method: toolName, kind: 'question', title: `${this.flavor.tool.name} needs your answer`,
          detail: '', choices: [], answering: false,
          questions: questions.map((question, index) => ({ id: String(index), text: String(question?.question ?? ''), secret: false, multiple: question?.multiSelect === true,
            options: Array.isArray(question?.options) ? question.options.map((option: any) => String(option?.label ?? option)) : [] })) }
        : { id: requestId, threadId: id, turnId: cache?.turnId ?? undefined, method: toolName, kind: 'approval',
          title: String(options?.title || `Allow ${toolName}?`).slice(0, 200), detail: JSON.stringify(input, null, 2).slice(0, 32_000),
          choices: choices.map((choice) => choice.id), choiceLabels: Object.fromEntries(choices.map((choice) => [choice.id, choice.label])),
          questions: [], answering: false };
      const settle = (result: PermissionResult) => {
        if (!entry.requests.delete(requestId)) return;
        const session = entry.sessions.find((item) => item.id === id);
        if (session) session.state = [...entry.requests.values()].some((p) => p.request.threadId === id) ? 'waiting' : entry.cache.get(id)?.turnId ? 'running' : session.state;
        this.publish(entry, id);
        resolve(result);
      };
      entry.requests.set(requestId, { request, input, choices: new Map(choices.map((choice) => [choice.id, choice])), resolve: settle });
      options?.signal?.addEventListener?.('abort', () => settle(deny('The request was cancelled.')), { once: true });
      const session = entry.sessions.find((item) => item.id === id);
      if (session) session.state = 'waiting';
      this.publish(entry, id);
    });
  }

  private async live(entry: Entry, id: string, model?: string, effort?: string) {
    const existing = entry.live.get(id);
    if (existing && !existing.closed && (!effort || effort === existing.effort)) {
      if (model && model !== existing.model) { await existing.query.setModel(model); existing.model = model; }
      return existing;
    }
    if (existing) { this.closeLive(existing); entry.live.delete(id); }
    const { sdk, options } = await this.launch(entry);
    const session = this.session(entry, id);
    const saved = entry.listed && (await sdk.listSessions({ limit: 200 })).some((record: any) => record.sessionId === id);
    const inbox = new Inbox();
    const query = sdk.query({ prompt: inbox, options: { ...options, cwd: session.cwd, ...(saved ? { resume: id } : { sessionId: id }),
      ...(model ? { model } : {}), ...(effort ? { effort } : {}), settingSources: ['user', 'project', 'local'], permissionMode: 'default',
      canUseTool: (toolName: string, input: Record<string, unknown>, permission: any) => this.request(entry, id, toolName, input, permission) } });
    const live: Live = { query, inbox, model, effort, closed: false };
    entry.live.set(id, live);
    void this.consume(entry, id, live);
    return live;
  }

  private ensureRunningTurn(entry: Entry, id: string, cache: Cache, live: Live) {
    if (cache.turnId || live.closed) return;
    clearTimeout(live.idle);
    live.idle = undefined;
    cache.turnId = randomUUID();
    cache.userTurn = false;
    cache.sawAssistant = false;
    cache.authFailure = false;
    cache.pendingTaskNotification = false;
    cache.dirty = false;
    cache.lastAccessedAt = Date.now();
    const session = entry.sessions.find((item) => item.id === id);
    const waiting = [...entry.requests.values()].some((pending) => pending.request.threadId === id);
    if (session) {
      session.state = waiting ? 'waiting' : 'running';
      session.updatedAt = Date.now();
    }
    this.publish(entry, id);
  }

  private recordResultUsage(cache: Cache, result: any) {
    // Token counts come from the assistant messages themselves; the result adds the model's context window.
    const window = Object.values(result.modelUsage ?? {}).map((usage: any) => Number(usage?.contextWindow)).find((value) => value > 0);
    if (window) cache.contextWindow = window;
    // Tools whose messages carry no usage (Qoder) still report per-turn totals on the result.
    const total = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
      .reduce((sum, key) => sum + (Number(result.usage?.[key]) || 0), 0);
    if (total) cache.resultTokens = (cache.resultTokens ?? 0) + total;
  }

  private async consume(entry: Entry, id: string, live: Live) {
    let failure: string | undefined;
    try {
      for await (const message of live.query) {
        const cache = entry.cache.get(id);
        if (!cache || live.closed) continue;
        if (message?.type === 'system') {
          if (message.subtype === 'init' && typeof message.model === 'string') {
            const session = entry.sessions.find((item) => item.id === id);
            if (session) session.model = message.model;
          } else if (message.subtype === 'session_state_changed' && message.state === 'running') {
            this.ensureRunningTurn(entry, id, cache, live);
          } else if (message.subtype === 'status' && message.compact_result === 'failed') {
            const waiter = entry.compacting.get(id);
            if (waiter) waiter.failed = typeof message.compact_error === 'string' && message.compact_error ? message.compact_error : 'Compaction failed.';
          } else if (message.subtype === 'compact_boundary') {
            // The actual /compact result can itself report zero turns.
            if (cache.compacting) cache.pendingTaskNotification = false;
            const waiter = entry.compacting.get(id);
            if (waiter) {
              const postTokens = Number(message.compact_metadata?.post_tokens);
              if (Number.isFinite(postTokens) && postTokens > 0) cache.transcript.setContextTokens(postTokens);
              waiter.sawBoundary = true;
              this.publish(entry, id);
            }
          }
          continue;
        }
        if (message?.type === 'assistant' || message?.type === 'stream_event' || message?.type === 'tool_progress' || message?.type === 'tool_use_summary') {
          this.ensureRunningTurn(entry, id, cache, live);
          if (message.type === 'assistant') {
            cache.sawAssistant = true;
            if (!message.parent_tool_use_id) cache.authFailure = message.error === 'authentication_failed';
          }
          cache.transcript.apply(message);
          continue;
        }
        if (message?.type === 'user') {
          if ((cache.userTurn || cache.compacting) && !cache.sawAssistant && isTaskNotificationMessage(message)) cache.pendingTaskNotification = true;
          if (hasToolResult(message)) this.ensureRunningTurn(entry, id, cache, live);
          cache.transcript.apply(message);
          continue;
        }
        if (cache.transcript.apply(message)) continue;
        if (message?.type === 'result') {
          // On resume Claude can flush a prior background result before the queued prompt or /compact.
          // Keep maintenance marked until its own result, even while waiting for an interrupt to settle.
          const isTaskNotificationResult = message.origin?.kind === 'task-notification'
            || (Boolean(cache.pendingTaskNotification) && !cache.sawAssistant && message.subtype === 'success' && !message.is_error && message.num_turns === 0);
          if (isTaskNotificationResult && (cache.compacting || (cache.userTurn && !interrupted.has(cache.turnId ?? '')))) {
            cache.pendingTaskNotification = false;
            this.recordResultUsage(cache, message);
            continue;
          }
          this.finishTurn(entry, id, cache, message);
        }
      }
    } catch (error) { failure = (error as Error).message; }
    if (entry.live.get(id) === live) entry.live.delete(id);
    const wasClosed = live.closed;
    this.closeLive(live);
    const cache = entry.cache.get(id);
    if (cache?.turnId && !wasClosed) {
      this.finishTurn(entry, id, cache, { subtype: 'error', errors: [failure ?? `${this.flavor.tool.name} stopped before finishing the turn.`] });
    }
  }

  private finishTurn(entry: Entry, id: string, cache: Cache, result: any) {
    const turnId = cache.turnId;
    if (!turnId) return;
    this.recordResultUsage(cache, result);
    const session = entry.sessions.find((item) => item.id === id);
    const waiter = entry.compacting.get(id);
    const isCompact = waiter?.turnId === turnId;
    if (isCompact) entry.compacting.delete(id);
    const stopped = interrupted.delete(turnId);
    let progress: TurnProgress;
    if (result.subtype === 'success' && !result.is_error) progress = { status: 'done' };
    else if (stopped) progress = { status: 'failed', error: `${this.flavor.tool.name} turn was stopped.` };
    else {
      const raw = (Array.isArray(result.errors) && result.errors.length ? result.errors.join('\n') : result.result) || `${this.flavor.tool.name} did not finish the task.`;
      const message = this.flavor.promptError?.(String(raw)) ?? String(raw).slice(0, 2000);
      progress = { status: 'failed', error: message };
      if (!isCompact) cache.transcript.set({ id: `error-${turnId}`, kind: 'notice', text: `Turn failed: ${message}`,
        ...((cache.authFailure || result.error === 'authentication_failed') && { errorCode: 'signed_out' }) });
    }
    recordBounded(entry.finished, turnId, { sessionId: id, progress });
    cache.turnId = null;
    delete cache.compacting;
    cache.userTurn = false;
    cache.sawAssistant = false;
    cache.authFailure = false;
    cache.pendingTaskNotification = false;
    cache.loadedAt = Date.now();
    for (const pending of entry.requests.values()) if (pending.request.threadId === id) pending.resolve(deny('The turn ended.'));
    if (session) { session.state = progress.status === 'done' || stopped || isCompact ? 'idle' : 'error'; session.updatedAt = Date.now(); }
    const live = entry.live.get(id);
    if (live) { clearTimeout(live.idle); live.idle = setTimeout(() => { if (!entry.cache.get(id)?.turnId && entry.sideQuestions === 0) { this.closeLive(live); entry.live.delete(id); this.pruneCache(entry); } }, idleClose); live.idle.unref?.(); }
    this.publish(entry, id);
    if (isCompact) {
      if (progress.status === 'done' && !waiter.failed && waiter.sawBoundary) waiter.resolve();
      else waiter.reject(new Error(waiter.failed || progress.error || 'Compaction did not complete.'));
    }
  }

  async sideQuestion(serverId: string, id: string, question: string, history?: SideQuestionTurn[], signal?: AbortSignal): Promise<SideQuestionResult> {
    if (!this.flavor.supportsSideQuestion) throw new Error(`${this.flavor.tool.name} does not support side questions.`);
    const prompt = question.trim();
    if (!prompt) throw new Error('Enter a side question.');
    const entry = this.entry(serverId);
    const cache = await this.load(entry, id);
    cache.lastAccessedAt = Date.now();
    if (cache.compacting) throw new Error('Wait for compaction to finish before asking a side question.');
    const existing = entry.live.get(id);
    const saved = this.settings?.get(serverId, id);
    // Reuse an already-open live process without changing model/effort so an active turn is never disrupted.
    const live = existing && !existing.closed
      ? existing
      : await this.live(entry, id, saved?.model, saved?.effort);
    if (typeof live.query.askSideQuestion !== 'function') {
      entry.sideQuestionSupported = false;
      throw new Error(`${this.flavor.tool.name} does not support side questions.`);
    }
    clearTimeout(live.idle);
    live.idle = undefined;
    entry.sideQuestions++;
    try {
      const result = await live.query.askSideQuestion(prompt, {
        ...(signal ? { signal } : {}),
        ...(history?.length ? { history } : {}),
      });
      if (!result) throw new Error(`${this.flavor.tool.name} returned no answer for this side question.`);
      const fallbackNotice = result.refusalFallback
        ? `Answered by fallback model ${result.refusalFallback.fallbackModel}.`
        : undefined;
      return {
        response: result.response,
        ...(result.synthetic ? { synthetic: true } : {}),
        ...(fallbackNotice ? { fallbackNotice } : {}),
      };
    } catch (error) {
      const name = (error as { name?: string })?.name;
      const message = (error as Error)?.message ?? String(error);
      if (name === 'UnsupportedCliCapabilityError' || (/side_question/i.test(message) && /unsupported|not supported|capability/i.test(message))) {
        entry.sideQuestionSupported = false;
        throw new Error(`This ${this.flavor.tool.name} version does not support side questions. Update the CLI and try again.`);
      }
      const mapped = this.flavor.promptError?.(message);
      throw mapped ? new Error(mapped) : error;
    } finally {
      entry.sideQuestions = Math.max(0, entry.sideQuestions - 1);
      if (!live.closed && entry.live.get(id) === live && !entry.cache.get(id)?.turnId && entry.sideQuestions === 0) {
        clearTimeout(live.idle);
        live.idle = setTimeout(() => {
          if (!entry.cache.get(id)?.turnId && entry.sideQuestions === 0) {
            this.closeLive(live);
            entry.live.delete(id);
            this.pruneCache(entry);
          }
        }, idleClose);
        live.idle.unref?.();
      }
    }
  }

  async input(serverId: string, id: string, text: string, turnId?: string, model?: string, effort?: string, attachments?: unknown) {
    const images = imageInputs(attachments);
    if (!text.trim() && !images.length) throw new Error('Enter a message or attach an image.');
    const entry = this.entry(serverId);
    const cache = await this.load(entry, id);
    if (turnId || cache.turnId) throw new Error(`${this.flavor.tool.name} cannot accept updates during a running turn. Wait for it to finish or stop it first.`);
    const active = randomUUID();
    cache.turnId = active;
    cache.userTurn = true;
    cache.sawAssistant = false;
    cache.authFailure = false;
    cache.pendingTaskNotification = false;
    cache.lastAccessedAt = Date.now();
    cache.unsent = false;
    const session = this.session(entry, id);
    session.state = 'running';
    let live: Live;
    // Remember explicit choices so later turns, reloads and new native processes keep them.
    this.settings?.save(serverId, id, { model, effort });
    const saved = this.settings?.get(serverId, id);
    try { live = await this.live(entry, id, model ?? saved?.model, effort ?? saved?.effort); }
    catch (error) { cache.turnId = null; cache.userTurn = false; session.state = 'idle'; this.publish(entry, id); throw error; }
    clearTimeout(live.idle);
    live.idle = undefined;
    const uuid = randomUUID();
    const content = [...(text.trim() ? [{ type: 'text', text }] : []), ...images.map((url) => ({ type: 'image',
      source: { type: 'base64', media_type: url.slice(5, url.indexOf(';')), data: url.slice(url.indexOf(',') + 1) } }))];
    cache.transcript.set({ id: uuid, kind: 'user', text, ...(images.length ? { images } : {}) });
    session.updatedAt = Date.now();
    live.inbox.push({ type: 'user', uuid, message: { role: 'user', content }, parent_tool_use_id: null });
    this.publish(entry, id);
    return { turnId: active };
  }
  async compact(serverId: string, id: string, signal?: AbortSignal) {
    if (!this.flavor.compact) throw new Error(`${this.flavor.tool.name} does not support native context compaction.`);
    if (signal?.aborted) throw new Error('Compaction was interrupted.');
    const entry = this.entry(serverId);
    const cache = await this.load(entry, id);
    if (signal?.aborted) throw new Error('Compaction was interrupted.');
    if (cache.turnId || entry.compacting.has(id)) throw new Error('Wait until the current turn finishes before compacting.');
    const active = randomUUID();
    cache.turnId = active;
    cache.compacting = true;
    cache.userTurn = false;
    cache.sawAssistant = false;
    cache.authFailure = false;
    cache.pendingTaskNotification = false;
    cache.lastAccessedAt = Date.now();
    const session = this.session(entry, id);
    session.state = 'running';
    let live: Live;
    const saved = this.settings?.get(serverId, id);
    this.publish(entry, id);
    try {
      live = await this.live(entry, id, saved?.model, saved?.effort);
      if (signal?.aborted) throw new Error('Compaction was interrupted.');
    } catch (error) {
      cache.turnId = null;
      delete cache.compacting;
      this.session(entry, id).state = 'idle';
      this.publish(entry, id);
      throw error;
    }
    clearTimeout(live.idle);
    live.idle = undefined;
    let timer: NodeJS.Timeout | undefined;
    let abortTimer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        entry.compacting.set(id, { turnId: active, sawBoundary: false, resolve, reject });
        const requestInterrupt = () => {
          interrupted.add(active);
          void live.query.interrupt().catch(() => {});
        };
        timer = setTimeout(() => {
          if (entry.compacting.get(id)?.turnId !== active) return;
          entry.compacting.delete(id);
          requestInterrupt();
          reject(new Error('Compaction timed out.'));
        }, this.compactTimeoutMs);
        timer.unref?.();
        if (signal) {
          onAbort = () => {
            if (entry.compacting.get(id)?.turnId !== active || abortTimer) return;
            clearTimeout(timer);
            requestInterrupt();
            abortTimer = setTimeout(() => {
              if (entry.compacting.get(id)?.turnId !== active) return;
              entry.compacting.delete(id);
              reject(new Error('Compaction was interrupted.'));
            }, Math.min(COMPACT_ABORT_GRACE_MS, this.compactTimeoutMs));
            abortTimer.unref?.();
          };
          signal.addEventListener('abort', onAbort, { once: true });
        }
        this.session(entry, id).updatedAt = Date.now();
        live.inbox.push({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: [{ type: 'text', text: '/compact' }] }, parent_tool_use_id: null });
        this.publish(entry, id);
      });
    } finally {
      clearTimeout(timer);
      clearTimeout(abortTimer);
      if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      if (entry.compacting.get(id)?.turnId === active) entry.compacting.delete(id);
    }
  }
  startTrackedTurn(serverId: string, id: string, prompt: string, images?: string[]) {
    return this.input(serverId, id, prompt, undefined, undefined, undefined, images);
  }
  async turnProgress(serverId: string, id: string, turnId: string): Promise<TurnProgress | null> {
    const entry = this.entry(serverId);
    const finished = entry.finished.get(turnId);
    if (finished?.sessionId === id) return finished.progress;
    return entry.cache.get(id)?.turnId === turnId && entry.live.has(id) ? { status: 'running' } : null;
  }
  async interrupt(serverId: string, id: string, turnId: string) {
    const entry = this.entry(serverId);
    const cache = entry.cache.get(id);
    const live = entry.live.get(id);
    if (!live || !cache?.turnId || cache.turnId !== turnId) throw new Error('This turn is no longer active on this connection');
    interrupted.add(turnId);
    for (const pending of entry.requests.values()) if (pending.request.threadId === id) pending.resolve(deny('The user stopped this turn.'));
    await live.query.interrupt();
    return { sent: true };
  }
  async answer(serverId: string, id: string, requestId: string, value: unknown) {
    const entry = this.entry(serverId);
    const pending = entry.requests.get(requestId);
    if (!pending || pending.request.threadId !== id) throw new Error('This request has already been resolved');
    if (pending.request.kind === 'question') {
      const answers = (value as { answers?: Record<string, unknown> })?.answers ?? {};
      const questions = pending.input.questions as any[];
      pending.resolve({ behavior: 'allow', updatedInput: { ...pending.input,
        answers: Object.fromEntries(questions.map((question, index) => [String(question?.question ?? ''), String(answers[String(index)] ?? '')])) } });
      return;
    }
    const choice = pending.choices.get(String((value as { decision?: unknown })?.decision));
    if (!choice) throw new Error('Choose an option offered by the agent');
    pending.resolve(choice.result(pending.input));
  }

  async workingDirectory(serverId: string, id: string) {
    const entry = this.entry(serverId);
    if (!entry.sessions.some((session) => session.id === id)) await this.refresh(serverId);
    return this.session(entry, id).cwd;
  }
  async directory(serverId: string, id: string, directory: string) {
    const entry = this.entry(serverId);
    const cwd = await this.workingDirectory(serverId, id);
    const path = sessionFilePath(cwd, directory);
    return { cwd, path, ...await this.withLocal(entry, (client) => listRemoteDirectory(client, path)) };
  }
  async folders(serverId: string, path: string) {
    return this.withLocal(this.entry(serverId), (client) => listRemoteFolders(client, path));
  }
  async file(serverId: string, id: string, filePath: string) {
    const entry = this.entry(serverId);
    const path = sessionFilePath(await this.workingDirectory(serverId, id), filePath);
    return { path, data: await this.withLocal(entry, (client) => readRemoteFile(client, path)) };
  }
  async shell(serverId: string, target: ShellTarget, command: string) {
    const entry = this.entry(serverId);
    const cwd = typeof target === 'string' ? await this.workingDirectory(serverId, target) : target.cwd;
    if (!cwd.startsWith('/') || cwd.includes('\0')) throw new Error('Session working directory is unavailable');
    return this.withLocal(entry, (client) => runShell(client, cwd, command));
  }
  async accountUsage(serverId: string) {
    const usage = this.flavor.accountUsage;
    if (!usage) return { buckets: [] };
    const entry = this.entry(serverId);
    const executable = await this.executable(entry);
    return this.withLocal(entry, (client) => usage({
      run: (args, stdin) => execRemote(client, toolCommand(executable, args), 20_000, stdin),
      idleQuery: (read) => this.idleQuery(entry, read),
    }));
  }
  close() { for (const entry of this.entries.values()) this.closeEntry(entry); this.entries.clear(); }
}

const interrupted = new Set<string>();
export { allowOnce, deny };
