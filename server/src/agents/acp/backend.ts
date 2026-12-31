import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AcpConnector, AcpMessage, AcpRpc } from './connection.js';
import { SignedOutError, SessionDirectoryRequired, type AgentBackend, type ShellTarget, type TurnProgress } from '../backend.js';
import { MAX_LISTED_SESSIONS, recordBounded, sameSessionList } from '../shared.js';
import { classifyCommand, classifyItemTitle } from '../activity.js';
import { imageInputs } from '../../images.js';
import { sessionFilePath } from '../../session-files.js';
import { connectionKey } from '../../ssh.js';
import type { Item, ModelOption, MonitorServer, Request, Server, ServerEvent, Session, SessionDetail, SessionUsage, TeamActivityDoing, ToolDefinition } from '../../types.js';

function acpRawInputCommand(update: any): string | undefined {
  const input = update?.rawInput;
  if (input && typeof input === 'object') {
    for (const key of ['command', 'CommandLine', 'cmd', 'script']) {
      if (typeof input[key] === 'string' && input[key].trim()) return input[key];
    }
  }
  return undefined;
}

export function acpToolActivity(update: any, previous?: Pick<Item, 'title' | 'activity'>): TeamActivityDoing {
  const kind = typeof update?.kind === 'string' ? update.kind.toLowerCase() : '';
  if (kind === 'read') return 'reading';
  if (kind === 'edit' || kind === 'delete' || kind === 'move') return 'editing';
  if (kind === 'search') return 'searching';
  if (kind === 'fetch') return 'browsing';
  if (kind === 'think') return 'thinking';

  const rawCommand = acpRawInputCommand(update);
  const title = typeof update?.title === 'string' ? compact(update.title) : '';

  if (kind === 'execute') {
    if (rawCommand) {
      const fromInput = classifyCommand(rawCommand);
      if (fromInput !== 'running' || !previous?.activity) return fromInput;
      return previous.activity;
    }
    if (title) {
      const fromTitle = classifyCommand(title);
      if (fromTitle !== 'running') return fromTitle;
    }
    return previous?.activity ?? 'running';
  }

  if (Array.isArray(update?.content) && update.content.some((part: any) => part?.type === 'diff')) return 'editing';

  if (rawCommand) {
    const fromInput = classifyCommand(rawCommand);
    if (fromInput !== 'running') return fromInput;
    return previous?.activity ?? 'running';
  }

  if (title && title !== previous?.title) {
    const fromTitle = classifyItemTitle(title);
    if (fromTitle !== 'running' || !previous?.activity) return fromTitle;
    return previous.activity;
  }

  if (previous?.activity) return previous.activity;
  if (title) return classifyItemTitle(title);
  return 'running';
}

const statusNote = 'Live status covers work started through this Gate connection. ACP does not report activity in other terminal clients.';
const ACP_CACHE_MAX_IDLE = 6;
const ACP_CACHE_IDLE_TTL = 5 * 60_000;
const choices = (option: any): any[] => (option?.options ?? []).flatMap((entry: any) => entry.options ?? [entry]);
const compact = (value: unknown, max = 200) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const time = (value: unknown) => typeof value === 'string' ? Date.parse(value) || 0 : 0;
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
type Cache = { items: Item[]; index: Map<string, number>; version: string; config: any[]; legacyModels: any; turnId: string | null;
  replaying: boolean; sequence: number; lastMessage?: string; skipUserEcho: boolean; dirty: boolean; usage?: SessionUsage;
  lastAccessedAt: number; pinned?: boolean };
type Entry = { settings: Server; signature: string; controller: AbortController; rpc?: AcpRpc; connecting?: Promise<AcpRpc>;
  sessions: Session[]; cache: Map<string, Cache>; loading: Map<string, Promise<Cache>>; requests: Map<string, { request: Request; message: AcpMessage }>;
  missingDirectories: Set<string>;
  finishedTurns: Map<string, { sessionId: string; progress: TurnProgress }>;
  projects: Map<string, string>; projectsAt: number; checkedAt: number; refreshing?: Promise<void>; hasMore: boolean; listed: boolean; error?: string; errorCode?: 'signed_out' };

export interface AcpPermissionOption { optionId: string; kind?: string; name?: string }

export class AcpBackend extends EventEmitter implements AgentBackend {
  private entries = new Map<string, Entry>();
  private rev = 1;
  constructor(private readonly tool: Pick<ToolDefinition, 'name' | 'id' | 'executable'>, private readonly connector: AcpConnector,
    private readonly behavior: {
      // true prefers allow_always; a function picks a native option ID or leaves the request to the user.
      autoApprove?: boolean | ((options: AcpPermissionOption[]) => string | undefined); historyNote?: string; promptError?: (message: string) => string | undefined;
      afterReplay?: (rpc: AcpRpc, sessionId: string, items: Item[]) => Promise<void>;
      directoryRecovery?: {
        directory(serverId: string, sessionId: string): string | undefined;
        lookup?(rpc: AcpRpc, sessionId: string): Promise<string | undefined>;
        remember(serverId: string, sessionId: string, cwd: string): void;
        isDirectoryError(error: unknown): boolean;
      };
    } = {}) { super(); }
  private publish(entry: Entry, threadId?: string, item?: Item) {
    if (!item) this.rev++;
    this.emit('event', { serverId: entry.settings.id, threadId, type: item ? 'item' : 'changed', ...(item ? { item } : {}) } satisfies ServerEvent);
  }
  sync(servers: Server[]) {
    this.rev++;
    const ids = new Set(servers.map((server) => server.id));
    for (const [id, entry] of this.entries) if (!ids.has(id)) { entry.controller.abort(); entry.rpc?.close(); this.entries.delete(id); }
    for (const settings of servers) {
      const signature = connectionKey(settings, settings.executablePath || this.tool.executable); const old = this.entries.get(settings.id);
      if (old?.signature === signature) {
        if (old.settings.defaultWorkingDir !== settings.defaultWorkingDir) old.missingDirectories.clear();
        old.settings = settings;
        continue;
      }
      old?.controller.abort(); old?.rpc?.close();
      this.entries.set(settings.id, { settings, signature, controller: new AbortController(), sessions: [], cache: new Map(), loading: new Map(),
        requests: new Map(), missingDirectories: new Set(), finishedTurns: new Map(), projects: new Map(), projectsAt: 0, checkedAt: 0, hasMore: false, listed: false });
    }
  }
  signedIn(id: string) {
    // An ACP process may have cached the unauthenticated state at startup.
    const entry = this.entries.get(id);
    if (!entry || entry.loading.size || this.hasActiveWork(id)) return;
    entry.rpc?.close();
    entry.checkedAt = 0;
  }
  protected agentConnection(serverId: string) { return this.connection(this.entry(serverId)); }
  hasActiveWork(id?: string) {
    const entries = id ? [this.entry(id)] : [...this.entries.values()];
    return entries.some((entry) => entry.requests.size || [...entry.cache.values()].some((cache) => cache.turnId));
  }
  private entry(id: string) { const entry = this.entries.get(id); if (!entry) throw new Error('Server not found'); return entry; }
  private async connection(entry: Entry): Promise<AcpRpc> {
    if (entry.rpc) return entry.rpc;
    if (entry.connecting) return entry.connecting;
    entry.connecting = this.connector(entry.settings, entry.controller.signal).then((rpc) => {
      if (entry.controller.signal.aborted) { rpc.close(); throw new Error('Connection canceled'); }
      entry.rpc = rpc; entry.error = undefined; entry.errorCode = undefined; this.rev++;
      rpc.on('event', (message: AcpMessage) => this.event(entry, rpc, message));
      rpc.once('disconnected', () => {
        if (entry.rpc !== rpc) return;
        entry.rpc = undefined; entry.listed = false; entry.cache.clear(); entry.loading.clear(); entry.requests.clear(); entry.missingDirectories.clear();
        entry.errorCode = undefined;
        entry.error = `Disconnected from ${this.tool.name}. Check the session before sending again.`;
        entry.sessions = entry.sessions.map((session) => ({ ...session, state: 'unknown' }));
        this.rev++;
        this.emit('event', { serverId: entry.settings.id, type: 'disconnected' } satisfies ServerEvent);
      });
      return rpc;
    }).finally(() => { entry.connecting = undefined; });
    return entry.connecting;
  }
  private session(entry: Entry, id: string) {
    const session = entry.sessions.find((session) => session.id === id);
    if (!session) throw new Error('Session not found'); return session;
  }
  private setItem(entry: Entry, id: string, item: Item) {
    const cache = entry.cache.get(id); if (!cache) return;
    const index = cache.index.get(item.id);
    if (index === undefined) { cache.index.set(item.id, cache.items.length); cache.items.push(item); }
    else cache.items[index] = item;
    if (!cache.replaying) this.publish(entry, id, item);
  }
  private configure(entry: Entry, id: string, result: any) {
    const cache = entry.cache.get(id); if (!cache) return;
    if (Array.isArray(result.configOptions)) cache.config = result.configOptions;
    if (result.models) cache.legacyModels = result.models;
    const session = this.session(entry, id);
    session.model = cache.config.find((c) => c.category === 'model')?.currentValue ?? cache.legacyModels?.currentModelId;
    session.effort = cache.config.find((c) => c.category === 'thought_level')?.currentValue;
  }
  private event(entry: Entry, rpc: AcpRpc, message: AcpMessage) {
    if (entry.rpc !== rpc) return;
    const p = message.params ?? {}; const id = p.sessionId; const cache = entry.cache.get(id);
    if (message.id !== undefined) {
      if (message.method === 'session/request_permission' && cache) {
        const options = (p.options ?? []).filter((option: any) => typeof option.optionId === 'string');
        const policy = this.behavior.autoApprove;
        const allow = typeof policy === 'function' ? policy(options) : policy ? (options.find((option: any) => option.kind === 'allow_always')
          ?? options.find((option: any) => option.kind === 'allow_once'))?.optionId : undefined;
        if (allow) {
          void rpc.send({ id: message.id, result: { outcome: { outcome: 'selected', optionId: allow } } }).catch(() => {});
          return;
        }
        const request: Request = { id: String(message.id), threadId: id, turnId: cache.turnId ?? undefined, method: message.method,
          kind: 'approval', title: compact(p.toolCall?.title || 'Allow this action?'), detail: JSON.stringify(p.toolCall?.rawInput ?? {}, null, 2).slice(0, 32_000),
          choices: options.map((option: any) => option.optionId), choiceLabels: Object.fromEntries(options.map((option: any) => [option.optionId, option.name])),
          questions: [], answering: false };
        entry.requests.set(request.id, { request, message }); this.session(entry, id).state = 'waiting'; this.publish(entry, id);
      } else void rpc.send({ id: message.id, error: { code: -32601, message: 'Client method not supported' } }).catch(() => {});
      return;
    }
    if (message.method !== 'session/update' || !cache) return;
    const update = p.update ?? {}; const kind = update.sessionUpdate;
    if (kind === 'config_option_update') { this.configure(entry, id, update); this.publish(entry, id); return; }
    if (kind === 'session_info_update') {
      if (typeof update.title === 'string') this.session(entry, id).name = compact(update.title, 1000);
      this.publish(entry, id); return;
    }
    if (kind === 'usage_update') {
      const used = count(update.used) ? update.used : undefined;
      const size = count(update.size) && update.size > 0 ? update.size : undefined;
      if (used !== undefined || size !== undefined) {
        cache.usage = { ...cache.usage, ...(used !== undefined ? { contextTokens: used } : {}), ...(size ? { contextWindow: size } : {}) };
        if (!cache.replaying) this.publish(entry, id);
      }
      return;
    }
    if (kind === 'agent_thought_chunk' || kind === 'available_commands_update') return;
    if (kind === 'user_message_chunk' || kind === 'agent_message_chunk') {
      if (kind === 'user_message_chunk' && cache.skipUserEcho && !cache.replaying) return;
      if (kind === 'agent_message_chunk') cache.skipUserEcho = false;
      const role = kind === 'user_message_chunk' ? 'user' : 'assistant';
      const lastIndex = cache.lastMessage !== undefined ? cache.index.get(cache.lastMessage) : undefined;
      const last = lastIndex !== undefined ? cache.items[lastIndex] : undefined;
      const itemId = update.messageId ? `message-${update.messageId}` : !cache.replaying && role === 'assistant' && last?.kind === role
        ? last.id : `message-${++cache.sequence}`;
      const previousIndex = cache.index.get(itemId);
      const previous = previousIndex !== undefined ? cache.items[previousIndex] : undefined;
      const content = update.content ?? {};
      const images = content.type === 'image' && content.data && content.mimeType
        ? [`data:${content.mimeType};base64,${content.data}`] : [];
      const text = content.type === 'text' ? content.text ?? '' : images.length ? '' : `[${content.type ?? 'content'}]`;
      // Some agents stream a copy of the RPC failure immediately before rejecting the prompt.
      if (cache.turnId && role === 'assistant' && typeof text === 'string' && text.startsWith('[Error] ') &&
        this.behavior.promptError?.(text.slice('[Error] '.length))) return;
      if (previous && previousIndex !== undefined && !images.length && text.length > 0 && previous.text.length + text.length <= 200_000) {
        previous.text += text;
        if (!cache.replaying) this.emit('event', { serverId: entry.settings.id, threadId: id, type: 'delta', itemId, delta: text } satisfies ServerEvent);
      } else {
        this.setItem(entry, id, { id: itemId, kind: role, text: ((previous?.text ?? '') + text).slice(-200_000),
          ...((previous?.images?.length || images.length) ? { images: [...(previous?.images ?? []), ...images] } : {}) });
      }
      cache.lastMessage = itemId; return;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update') {
      cache.lastMessage = undefined; cache.skipUserEcho = false;
      const itemId = `tool-${update.toolCallId}`;
      const previousIndex = cache.index.get(itemId);
      const previous = previousIndex !== undefined ? cache.items[previousIndex] : undefined;
      const content = update.content?.map((part: any) => part.type === 'diff' ? `${part.path}\n${part.newText ?? ''}`
        : part.content?.text ?? '').filter(Boolean).join('\n');
      const output = content || (update.rawOutput !== undefined ? JSON.stringify(update.rawOutput, null, 2) : undefined);
      this.setItem(entry, id, { id: itemId, kind: 'tool', title: compact(update.title ?? previous?.title ?? 'Tool'),
        status: update.status ?? previous?.status, activity: acpToolActivity(update, previous),
        text: String(output ?? previous?.text ?? '').slice(-32_000) });
    } else if (kind === 'plan') {
      this.setItem(entry, id, { id: `plan-${cache.turnId ?? cache.sequence}`, kind: 'tool', title: 'Plan',
        activity: 'thinking',
        text: (update.entries ?? []).map((step: any) => `[${step.status}] ${step.content}`).join('\n').slice(0, 32_000) });
    }
  }
  async refresh(id: string) {
    const entry = this.entry(id); if (entry.refreshing) return entry.refreshing;
    entry.refreshing = (async () => {
      try {
        const rpc = await this.connection(entry); const records: any[] = []; const seen = new Set<string>(); let cursor: string | undefined;
        do {
          const response = await rpc.request('session/list', cursor ? { cursor } : {});
          records.push(...(response.sessions ?? [])); cursor = response.nextCursor || undefined;
          if (cursor && seen.has(cursor)) throw new Error('ACP returned a repeated session cursor');
          if (cursor) seen.add(cursor);
        } while (cursor && records.length < MAX_LISTED_SESSIONS);
        const listed = records.slice(0, MAX_LISTED_SESSIONS).map(record => ({
          record,
          cwd: this.behavior.directoryRecovery?.directory(id, record.sessionId)
            ?? (typeof record.cwd === 'string' && record.cwd.startsWith('/') ? record.cwd : undefined),
        }));
        const directories = [...new Set([...listed.map(({ cwd }) => cwd),
          ...entry.sessions.filter((session) => entry.cache.has(session.id)).map((session) => session.cwd)]
          .filter((cwd): cwd is string => typeof cwd === 'string' && cwd.startsWith('/') && !cwd.includes('\0')))];
        if (Date.now() - entry.projectsAt > 60_000 || directories.some((cwd) => !entry.projects.has(cwd))) {
          const paths = await rpc.projectPaths(directories).catch(() => directories);
          entry.projects = new Map(directories.map((cwd, i) => [cwd, paths[i] || cwd])); entry.projectsAt = Date.now();
        }
        if (entry.rpc !== rpc) throw new Error('ACP disconnected during refresh');
        // Merge live state after SSH metadata finishes; permissions and turns may change while it is in flight.
        const sessions = listed.map(({ record, cwd: listedCwd }): Session => {
          const old = entry.sessions.find((session) => session.id === record.sessionId); const cache = entry.cache.get(record.sessionId);
          const updatedAt = time(record.updatedAt);
          const cwd = listedCwd ?? old?.cwd ?? '';
          if (cwd && cwd !== old?.cwd) entry.missingDirectories.delete(record.sessionId);
          if (cache && old && updatedAt > old.updatedAt && !cache.turnId && old.state !== 'error') cache.dirty = true;
          return { ...old, id: record.sessionId, cwd, name: record.title || old?.name || cwd.split('/').filter(Boolean).at(-1) || 'Session',
            preview: '', updatedAt: updatedAt || old?.updatedAt || Date.now(), state: cache?.turnId ? old?.state ?? 'running'
              : cache && !cache.dirty ? old?.state ?? 'saved' : 'saved', canInput: true };
        });
        // Newly created empty sessions may not appear in the native list until their first prompt.
        for (const old of entry.sessions) if (entry.cache.has(old.id) && !sessions.some((session) => session.id === old.id)) sessions.push(old);
        const nextSessions = sessions.map((session) => ({ ...session, projectPath: entry.projects.get(session.cwd) || session.cwd }));
        const nextHasMore = !!cursor || records.length > MAX_LISTED_SESSIONS;
        const changed = !sameSessionList(entry.sessions, nextSessions) || entry.hasMore !== nextHasMore || entry.error !== undefined || !entry.listed;
        entry.sessions = nextSessions;
        entry.hasMore = nextHasMore; entry.error = undefined; entry.errorCode = undefined; entry.listed = true;
        this.pruneCache(entry);
        if (changed) this.rev++;
      } catch (error) {
        const message = (error as Error).message;
        const errorCode = error instanceof SignedOutError ? error.errorCode : undefined;
        if (entry.error !== message || entry.errorCode !== errorCode) {
          entry.error = message; entry.errorCode = errorCode; this.rev++;
        }
      }
      finally { entry.checkedAt = Date.now(); entry.refreshing = undefined; }
    })(); return entry.refreshing;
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
        tool: this.tool.id, toolName: this.tool.name, statusNote, state: entry.error ? 'error' : entry.rpc && entry.listed ? 'connected' : 'connecting', error: entry.error, errorCode: entry.errorCode,
        ...(entry.rpc && { supportsImages: !!entry.rpc.capabilities.promptCapabilities?.image }),
        hasMore: entry.hasMore, sessions: entry.sessions.map((session) => ({ ...session, state: entry.error ? 'unknown' : session.state })) };
    }) };
  }
  private fresh(): Cache { return { items: [], index: new Map(), version: randomUUID(), config: [], legacyModels: null, turnId: null, replaying: true, sequence: 0, skipUserEcho: false, dirty: false, lastAccessedAt: Date.now() }; }
  private pruneCache(entry: Entry) {
    const now = Date.now();
    const idle: [string, number][] = [];
    for (const [id, cache] of entry.cache) {
      if (cache.turnId || cache.replaying || cache.pinned || entry.loading.has(id)) continue;
      if ([...entry.requests.values()].some((pending) => pending.request.threadId === id)) continue;
      if (now - cache.lastAccessedAt > ACP_CACHE_IDLE_TTL) {
        entry.cache.delete(id);
        continue;
      }
      idle.push([id, cache.lastAccessedAt]);
    }
    if (idle.length > ACP_CACHE_MAX_IDLE) {
      idle.sort((a, b) => a[1] - b[1]);
      for (const [id] of idle.slice(0, idle.length - ACP_CACHE_MAX_IDLE)) entry.cache.delete(id);
    }
  }
  private async load(entry: Entry, id: string, chosenDirectory?: string): Promise<Cache> {
    if (entry.loading.has(id)) return entry.loading.get(id)!;
    const cached = entry.cache.get(id);
    if (cached && !cached.dirty) { cached.lastAccessedAt = Date.now(); return cached; }
    const pending = (async () => {
      const rpc = await this.connection(entry);
      if (!entry.sessions.some((session) => session.id === id)) await this.refresh(entry.settings.id);
      const session = this.session(entry, id);
      const recovery = this.behavior.directoryRecovery;
      const directoryRequired = () => new SessionDirectoryRequired(`${this.tool.name} needs the original project folder to open this conversation.`);
      if (!chosenDirectory && entry.missingDirectories.has(id)) throw directoryRequired();
      let cwd = chosenDirectory ?? session.cwd;
      if (!cwd && recovery) {
        cwd = await recovery.lookup?.(rpc, id).catch(() => undefined) ?? '';
        if (!cwd) {
          const known = [entry.settings.defaultWorkingDir, ...entry.sessions.map(session => session.cwd)];
          const candidates = [...new Set(known.filter((path): path is string => !!path && path.startsWith('/') && !/[\0\r\n]/.test(path)))].slice(0, 4);
          for (const candidate of candidates) {
            const listed = await rpc.request<{ sessions?: { sessionId: string }[] }>('session/list',
              { cwd: candidate }, 3_000).catch(() => undefined);
            if (listed?.sessions?.some(record => record.sessionId === id)) { cwd = candidate; break; }
          }
        }
        if (!cwd) cwd = await rpc.listFolders('.').then(result => result.path, () => '');
      }
      const cache = this.fresh(); entry.cache.set(id, cache);
      try {
        const result = await rpc.request('session/load', { sessionId: id, cwd, mcpServers: [] });
        if (entry.rpc !== rpc) throw new Error('ACP disconnected during history load');
        await this.behavior.afterReplay?.(rpc, id, cache.items).catch(() => {});
        this.configure(entry, id, result); this.session(entry, id).state = 'saved'; this.rev++;
        if (recovery && cwd) {
          recovery.remember(entry.settings.id, id, cwd);
          const current = this.session(entry, id);
          current.cwd = cwd;
          current.projectPath = entry.projects.get(cwd) || cwd;
          entry.missingDirectories.delete(id);
        }
        cache.replaying = false; cache.lastMessage = undefined; cache.lastAccessedAt = Date.now();
        this.pruneCache(entry);
        return cache;
      } catch (error) {
        if (entry.cache.get(id) === cache) entry.cache.delete(id);
        if (entry.rpc === rpc && recovery?.isDirectoryError(error)) {
          entry.missingDirectories.add(id);
          if (chosenDirectory) throw new SessionDirectoryRequired(`${this.tool.name} could not find this conversation in the selected folder. Choose its original project folder.`);
          throw directoryRequired();
        }
        throw error;
      }
    })();
    entry.loading.set(id, pending);
    try { return await pending; } finally { if (entry.loading.get(id) === pending) entry.loading.delete(id); }
  }
  async recoverSession(serverId: string, id: string, cwd: string) {
    if (!this.behavior.directoryRecovery) throw new Error('This tool does not support selecting a session directory.');
    const entry = this.entry(serverId);
    await entry.loading.get(id)?.catch(() => {});
    await this.load(entry, id, cwd);
  }
  async detail(serverId: string, id: string, cursor?: string): Promise<SessionDetail> {
    const entry = this.entry(serverId); const cache = await this.load(entry, id);
    cache.lastAccessedAt = Date.now();
    if (cursor && !/^\d+$/.test(cursor)) throw new Error('Invalid history cursor');
    const end = cursor ? Math.min(Number(cursor), cache.items.length) : cache.items.length; const start = Math.max(0, end - 50);
    return { session: { ...this.session(entry, id) }, items: cache.items.slice(start, end), nextCursor: start ? String(start) : null,
      turnId: cache.turnId, requests: [...entry.requests.values()].map((value) => value.request).filter((request) => request.threadId === id),
      historyVersion: cache.version, toolName: this.tool.name,
      statusNote: this.behavior.historyNote ? `${statusNote} ${this.behavior.historyNote}` : statusNote,
      capabilities: { rename: false, images: !!entry.rpc?.capabilities.promptCapabilities?.image, steer: false,
        models: cache.config.some((c) => c.category === 'model') || !!cache.legacyModels, effort: cache.config.some((c) => c.category === 'thought_level'), selectModel: true, interrupt: true, usage: true, todos: true,
        fork: !!entry.rpc?.capabilities.sessionCapabilities?.fork },
      usage: cache.usage };
  }
  async create(serverId: string, cwd: string) {
    const entry = this.entry(serverId); const rpc = await this.connection(entry);
    const result = await rpc.request('session/new', { cwd, mcpServers: [] });
    this.behavior.directoryRecovery?.remember(serverId, result.sessionId, cwd);
    const session: Session = { id: result.sessionId, name: cwd.split('/').at(-1) || 'New session', cwd, preview: '', updatedAt: Date.now(), state: 'idle', canInput: true };
    entry.sessions.unshift(session); const cache = this.fresh(); cache.replaying = false; cache.pinned = true; entry.cache.set(session.id, cache);
    this.configure(entry, session.id, result); this.rev++; return session;
  }
  async fork(serverId: string, id: string) {
    const entry = this.entry(serverId); const rpc = await this.connection(entry);
    if (!rpc.capabilities.sessionCapabilities?.fork) throw new Error(`${this.tool.name} does not support forking conversations.`);
    const history = await this.load(entry, id);
    const source = this.session(entry, id); const cwd = source.cwd;
    if (!cwd) throw new Error(`${this.tool.name} did not report this conversation's working directory.`);
    const result = await rpc.request('session/fork', { sessionId: id, cwd, mcpServers: [] }, 120_000);
    if (entry.rpc !== rpc) throw new Error('ACP disconnected while forking. Check the session list before trying again.');
    if (typeof result?.sessionId !== 'string' || !result.sessionId) throw new Error(`${this.tool.name} did not return the forked session.`);
    this.behavior.directoryRecovery?.remember(serverId, result.sessionId, cwd);
    // The fork is already open in this agent process, and some agents reject session/load for it.
    // It holds the same native history, so show the source's loaded items until the next native replay.
    const cache = this.fresh(); cache.replaying = false; cache.pinned = true;
    cache.items = history.items.map(item => ({ ...item })); cache.index = new Map(history.index); cache.sequence = history.sequence;
    entry.cache.set(result.sessionId, cache);
    const session: Session = { id: result.sessionId, name: source.name, cwd, preview: source.preview, updatedAt: Date.now(), state: 'idle', canInput: true };
    entry.sessions = [session, ...entry.sessions.filter(item => item.id !== session.id)];
    this.configure(entry, session.id, result); this.rev++;
    return session;
  }
  async models(serverId: string, id?: string): Promise<ModelOption[]> {
    if (!id) return [];
    const entry = this.entry(serverId); const cache = await this.load(entry, id);
    const model = cache.config.find((c) => c.category === 'model'); const effort = cache.config.find((c) => c.category === 'thought_level');
    if (!model) return (cache.legacyModels?.availableModels ?? []).map((m: any) => ({ id: m.modelId, name: m.name, efforts: [] }));
    return choices(model).map((m) => ({ id: m.value, name: m.name, efforts: choices(effort)
      .filter((e) => m.value === model.currentValue || cache.legacyModels?.availableModels?.some((native: any) => native.modelId === `${m.value}-${e.value}`))
      .map((e) => ({ id: e.value, description: e.name })), ...(m.value === model.currentValue ? { defaultEffort: effort?.currentValue } : {}) }));
  }
  // Native effort choices belong to the active model, so switch it immediately and report the new choices.
  async selectModel(serverId: string, id: string, model: string) {
    const entry = this.entry(serverId); const cache = await this.load(entry, id); const rpc = await this.connection(entry);
    if (entry.cache.get(id) !== cache) throw new Error('Connection changed. Check the session before changing the model.');
    if (cache.turnId) throw new Error('Change the model after this turn finishes.');
    try { await this.applyModel(entry, rpc, cache, id, model); } finally { this.publish(entry, id); }
    return this.models(serverId, id);
  }
  private async applyModel(entry: Entry, rpc: AcpRpc, cache: Cache, id: string, model: string) {
    const option = cache.config.find((c) => c.category === 'model');
    if (option) {
      if (!choices(option).some((choice) => choice.value === model)) throw new Error('Model is not offered by this agent');
      this.configure(entry, id, await rpc.request('session/set_config_option', { sessionId: id, configId: option.id, value: model }));
    } else {
      if (!cache.legacyModels?.availableModels?.some((m: any) => m.modelId === model)) throw new Error('Model is not offered by this agent');
      await rpc.request('session/set_model', { sessionId: id, modelId: model }); this.session(entry, id).model = model;
    }
  }
  async input(serverId: string, id: string, text: string, turnId?: string, model?: string, effort?: string, attachments?: unknown) {
    const images = imageInputs(attachments); if (!text.trim() && !images.length) throw new Error('Enter a message or attach an image.');
    const entry = this.entry(serverId); const cache = await this.load(entry, id); const rpc = await this.connection(entry);
    if (entry.cache.get(id) !== cache) throw new Error('Connection changed. Check the session before sending again.');
    if (turnId || cache.turnId) throw new Error(`${this.tool.name} cannot accept updates during a running turn. Wait for it to finish or stop it first.`);
    if (images.length && !rpc.capabilities.promptCapabilities?.image) throw new Error('This agent does not support image input.');
    const session = this.session(entry, id); cache.turnId = randomUUID(); session.state = 'running';
    try {
      if (model) await this.applyModel(entry, rpc, cache, id, model);
      if (effort) {
        const option = cache.config.find((c) => c.category === 'thought_level');
        if (!choices(option).some((choice) => choice.value === effort)) throw new Error('Reasoning effort is not offered for this model');
        this.configure(entry, id, await rpc.request('session/set_config_option', { sessionId: id, configId: option.id, value: effort }));
      }
    } catch (error) { cache.turnId = null; if (entry.rpc === rpc) this.session(entry, id).state = 'idle'; this.publish(entry, id); throw error; }
    const active = cache.turnId; cache.lastMessage = undefined; cache.skipUserEcho = true;
    const finish = (progress: TurnProgress) => {
      recordBounded(entry.finishedTurns, active, { sessionId: id, progress });
    };
    this.session(entry, id).updatedAt = Date.now();
    this.setItem(entry, id, { id: `message-${++cache.sequence}`, kind: 'user', text, ...(images.length ? { images } : {}) });
    const prompt = [...(text.trim() ? [{ type: 'text', text }] : []), ...images.map((url) => {
      const split = url.indexOf(','); return { type: 'image', mimeType: url.slice(5, url.indexOf(';')), data: url.slice(split + 1) };
    })];
    this.publish(entry, id);
    // ACP replies only when the turn finishes. HTTP acknowledges acceptance while events carry progress.
    void rpc.request('session/prompt', { sessionId: id, prompt }, 0).then((result) => {
      if (entry.rpc !== rpc) return;
      const turnTotal = result?.usage?.totalTokens;
      if (count(turnTotal)) cache.usage = { ...cache.usage, totalTokens: (cache.usage?.totalTokens ?? 0) + turnTotal };
      const reason = result?.stopReason;
      finish(reason === 'end_turn' ? { status: 'done' } : { status: 'failed',
        error: reason === 'cancelled' ? `${this.tool.name} turn was stopped.` :
          `${this.tool.name} did not finish the task${reason ? ` (${compact(reason)})` : ''}.` });
      this.session(entry, id).state = 'idle';
    }).catch((error) => {
      if (entry.rpc !== rpc) return;
      const message = (error as Error).message;
      const reason = this.behavior.promptError?.(message) ?? message;
      finish({ status: 'failed', error: reason });
      this.session(entry, id).state = 'error';
      this.setItem(entry, id, { id: `error-${active}`, kind: 'notice', text: `Turn failed: ${reason}`,
        ...(error instanceof SignedOutError && { errorCode: error.errorCode }) });
    }).finally(() => {
      if (entry.rpc !== rpc) return;
      cache.turnId = null; cache.lastMessage = undefined; cache.skipUserEcho = false;
      this.session(entry, id).updatedAt = Date.now();
      for (const [key, pending] of entry.requests) if (pending.request.threadId === id) entry.requests.delete(key);
      this.publish(entry, id);
    });
    return { turnId: active };
  }
  async startTrackedTurn(serverId: string, id: string, prompt: string, images?: string[]) {
    return this.input(serverId, id, prompt, undefined, undefined, undefined, images);
  }
  async turnProgress(serverId: string, id: string, turnId: string): Promise<TurnProgress | null> {
    const entry = this.entry(serverId);
    const finished = entry.finishedTurns.get(turnId);
    if (finished?.sessionId === id) return finished.progress;
    return entry.cache.get(id)?.turnId === turnId && entry.rpc ? { status: 'running' } : null;
  }
  async interrupt(serverId: string, id: string, turnId: string) {
    const entry = this.entry(serverId); const cache = entry.cache.get(id);
    if (!entry.rpc || !cache?.turnId || cache.turnId !== turnId) throw new Error('This turn is no longer active on this connection');
    await entry.rpc.send({ method: 'session/cancel', params: { sessionId: id } });
    for (const [key, pending] of entry.requests) if (pending.request.threadId === id) {
      await entry.rpc.send({ id: pending.message.id, result: { outcome: { outcome: 'cancelled' } } }); entry.requests.delete(key);
    }
    return { sent: true };
  }
  async answer(serverId: string, id: string, requestId: string, value: unknown) {
    const entry = this.entry(serverId); const pending = entry.requests.get(requestId); const choice = (value as any)?.decision;
    if (!entry.rpc || !pending || pending.request.threadId !== id) throw new Error('This request has already been resolved');
    if (pending.request.answering) throw new Error('A response is already being sent');
    if (!pending.request.choices.includes(choice)) throw new Error('Choose an option offered by the agent');
    pending.request.answering = true;
    try { await entry.rpc.send({ id: pending.message.id, result: { outcome: { outcome: 'selected', optionId: choice } } }); }
    finally { entry.requests.delete(requestId); }
    this.session(entry, id).state = [...entry.requests.values()].some((p) => p.request.threadId === id) ? 'waiting' : 'running';
    this.publish(entry, id);
  }
  async directory(serverId: string, id: string, directory: string) {
    const entry = this.entry(serverId); const rpc = await this.connection(entry);
    if (!entry.sessions.some((session) => session.id === id)) await this.refresh(serverId);
    const cwd = this.session(entry, id).cwd;
    const path = sessionFilePath(cwd, directory);
    return { cwd, path, ...await rpc.listDirectory(path) };
  }
  async folders(serverId: string, path: string) {
    return (await this.connection(this.entry(serverId))).listFolders(path);
  }
  async file(serverId: string, id: string, filePath: string) {
    const entry = this.entry(serverId); const rpc = await this.connection(entry);
    if (!entry.sessions.some((session) => session.id === id)) await this.refresh(serverId);
    const path = sessionFilePath(this.session(entry, id).cwd, filePath); return { path, data: await rpc.readFile(path) };
  }
  async shell(serverId: string, target: ShellTarget, command: string) {
    const entry = this.entry(serverId); const rpc = await this.connection(entry);
    const cwd = typeof target === 'string' ? await this.workingDirectory(serverId, target) : target.cwd;
    if (!cwd.startsWith('/') || cwd.includes('\0')) throw new Error('Session working directory is unavailable');
    return rpc.shell(cwd, command);
  }
  async workingDirectory(serverId: string, id: string) {
    const entry = this.entry(serverId);
    if (!entry.sessions.some((session) => session.id === id)) await this.refresh(serverId);
    return this.session(entry, id).cwd;
  }
  close() { for (const entry of this.entries.values()) { entry.controller.abort(); entry.rpc?.close(); } this.entries.clear(); }
}
