import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { posix } from 'node:path';
import type { AgentBackend, ShellTarget, TurnProgress } from '../backend.js';
import { recordBounded, sameSessionList } from '../shared.js';
import { imageInputs } from '../../images.js';
import { sessionFilePath } from '../../session-files.js';
import { connectionKey } from '../../ssh.js';
import type { Item, ModelOption, MonitorServer, Request, Server, ServerEvent, Session, SessionDetail, SessionUsage } from '../../types.js';
import { connectPi, type PiConnection, type PiRpc } from './connection.js';
import { PiTimeline } from './timeline.js';

const statusNote = 'Live status covers work started through Gate. Saved Pi sessions can be continued after work in their original terminal finishes.';
const idFor = (path: string) => createHash('sha256').update(path).digest('hex');
const short = (s: unknown, max = 240) => typeof s === 'string' ? s.trim().replace(/\s+/g, ' ').slice(0, max) : '';
type Model = { provider: string; id: string; name?: string; reasoning?: boolean; thinkingLevelMap?: Record<string, string | null> };
type State = { sessionFile?: string; sessionName?: string; model?: Model; thinkingLevel?: string };
type Pending = { request: Request; options?: string[]; expires?: number };
type Worker = { rpc: PiRpc; timeline: PiTimeline; stamp: string | null; lastUsed: number; turn: string | null; failure?: string;
  usage?: SessionUsage; requests: Map<string, Pending>; settling?: Promise<void>; compacted?: boolean };
type PiRecord = { session: Session; path: string; worker?: Worker; opening?: Promise<Worker>; listedAt?: number; dirty?: boolean };
type Entry = { settings: Server; signature: string; controller: AbortController; connection?: PiConnection; connecting?: Promise<PiConnection>;
  records: Map<string, PiRecord>; checkedAt: number; refresh?: Promise<void>; catalogReady: boolean; hasMore: boolean; error?: string;
  finished: Map<string, { id: string; progress: TurnProgress }> };
const modelId = (model?: Model) => model ? `${model.provider}/${model.id}` : undefined;

export class PiBackend extends EventEmitter implements AgentBackend {
  private entries = new Map<string, Entry>();
  private rev = 1;
  constructor(private readonly connector = connectPi) { super(); }

  private publish(entry: Entry, id?: string, item?: Item) {
    if (!item) this.rev++;
    this.emit('event', { serverId: entry.settings.id, threadId: id, type: item ? 'item' : 'changed', item } satisfies ServerEvent);
  }

  sync(servers: Server[]) {
    this.rev++;
    const ids = new Set(servers.map(({ id }) => id));
    for (const [id, entry] of this.entries) if (!ids.has(id)) { this.dispose(entry); this.entries.delete(id); }
    for (const settings of servers) {
      const signature = connectionKey(settings, settings.executablePath || 'pi');
      const old = this.entries.get(settings.id);
      if (old?.signature === signature) { old.settings = settings; continue; }
      if (old) this.dispose(old);
      this.entries.set(settings.id, { settings, signature, controller: new AbortController(), records: new Map(),
        checkedAt: 0, catalogReady: false, hasMore: false, finished: new Map() });
    }
  }

  private entry(id: string) {
    const entry = this.entries.get(id);
    if (!entry) throw new Error('Server not found');
    return entry;
  }

  private async connection(entry: Entry) {
    if (entry.connection) return entry.connection;
    if (!entry.connecting) entry.connecting = this.connector(entry.settings, entry.controller.signal).then((connection) => {
      if (entry.controller.signal.aborted) { connection.close(); throw new Error('Connection canceled'); }
      entry.connection = connection;
      this.rev++;
      connection.once('disconnected', () => {
        if (entry.connection !== connection) return;
        entry.connection = undefined;
        entry.error = 'Disconnected from Pi over SSH.';
        for (const record of entry.records.values()) record.worker?.rpc.close();
        this.rev++;
        this.emit('event', { serverId: entry.settings.id, type: 'disconnected' } satisfies ServerEvent);
      });
      return connection;
    }).finally(() => { entry.connecting = undefined; });
    return entry.connecting;
  }

  async refresh(serverId: string) {
    const entry = this.entry(serverId);
    if (!entry.refresh) entry.refresh = (async () => {
      try {
        const connection = await this.connection(entry);
        const catalog = await connection.list();
        const directories = [...new Set(catalog.sessions.map(({ cwd }) => cwd))];
        const roots = await connection.projectPaths(directories).catch(() => directories);
        const groups = new Map(directories.map((cwd, i) => [cwd, roots[i] || cwd]));
        if (entry.connection !== connection) throw new Error('Pi SSH connection changed');
        const prevSessions = [...entry.records.values()].map((record) => ({ ...record.session }));
        const records = new Map<string, PiRecord>();
        for (const saved of catalog.sessions) {
          const id = idFor(saved.path);
          const old = entry.records.get(id);
          const preview = short(saved.preview);
          const record: PiRecord = old ?? { path: saved.path, session: { id, cwd: saved.cwd, name: '', preview, updatedAt: 0, state: 'saved', canInput: true } };
          if (record.worker && record.listedAt !== saved.updatedAt) record.dirty = true;
          record.listedAt = saved.updatedAt;
          if (!record.worker && !record.opening) {
            record.session.name = short(saved.name, 1000) || preview || posix.basename(saved.cwd) || 'Pi session';
            record.session.state = 'saved';
          }
          record.session.preview ||= preview;
          record.session.updatedAt = Math.max(record.session.updatedAt, saved.updatedAt || 0);
          record.session.projectPath = groups.get(saved.cwd) || saved.cwd;
          records.set(id, record);
        }
        // Empty native sessions are only written to disk after the first prompt.
        for (const [id, record] of entry.records) if (record.worker || record.opening) records.set(id, record);
        const nextSessions = [...records.values()].map((record) => record.session);
        const changed = !sameSessionList(prevSessions, nextSessions) || entry.error !== undefined || !entry.catalogReady || entry.hasMore !== catalog.hasMore;
        entry.records = records;
        entry.error = undefined; entry.catalogReady = true; entry.hasMore = catalog.hasMore;
        if (changed) this.rev++;
        for (const record of records.values()) {
          const worker = record.worker;
          if (worker && !worker.turn && !record.opening && !this.activeRequests(worker).length && Date.now() - worker.lastUsed > 5 * 60_000) this.detach(record);
        }
      } catch (error) {
        const message = (error as Error).message;
        if (entry.error !== message) { entry.error = message; this.rev++; }
      }
      finally { entry.checkedAt = Date.now(); entry.refresh = undefined; }
    })();
    return entry.refresh;
  }

  monitorVersion(): number {
    const now = Date.now();
    for (const entry of this.entries.values()) {
      if (now - entry.checkedAt > 15_000) void this.refresh(entry.settings.id);
      for (const record of entry.records.values()) {
        if (!record.worker) continue;
        const before = record.worker.requests.size;
        this.activeRequests(record.worker);
        if (record.worker.requests.size !== before) this.rev++;
      }
    }
    return this.rev;
  }

  private activeRequests(worker: Worker) {
    for (const [id, pending] of worker.requests) {
      if (pending.expires && pending.expires <= Date.now()) worker.requests.delete(id);
    }
    return [...worker.requests.values()].map(({ request }) => request);
  }

  private snapshot(record: PiRecord): Session {
    const worker = record.worker;
    return { ...record.session, state: worker && this.activeRequests(worker).length ? 'waiting' : record.session.state };
  }

  monitor(): { servers: MonitorServer[] } {
    return { servers: [...this.entries.values()].map((entry) => {
      if (Date.now() - entry.checkedAt > 15_000) void this.refresh(entry.settings.id);
      const { id, name, host, username, port, createdAt } = entry.settings;
      return { id, name, host, username, port, createdAt, tool: 'pi', toolName: 'Pi', statusNote,
        state: entry.error ? 'error' : entry.catalogReady && entry.connection ? 'connected' : 'connecting', error: entry.error,
        hasMore: entry.hasMore, sessions: [...entry.records.values()].map((record) => {
          const session = this.snapshot(record);
          return entry.error && !record.worker ? { ...session, state: 'unknown' } : session;
        }) };
    }) };
  }

  private async record(entry: Entry, id: string) {
    if (!entry.records.has(id)) await this.refresh(entry.settings.id);
    const record = entry.records.get(id);
    if (!record) throw new Error(entry.error || 'Pi session not found');
    return record;
  }

  private setState(record: PiRecord, state: State) {
    record.session.model = modelId(state.model);
    record.session.effort = state.thinkingLevel;
    if (state.sessionName) record.session.name = short(state.sessionName, 1000);
    this.rev++;
  }

  private applyUsage(worker: Worker, stats: any) {
    if (!stats) return;
    worker.usage = { totalTokens: stats?.tokens?.total, contextTokens: stats?.contextUsage?.tokens ?? undefined,
      contextWindow: stats?.contextUsage?.contextWindow };
  }

  private async usage(worker: Worker) {
    this.applyUsage(worker, await worker.rpc.request('get_session_stats'));
  }

  private bind(entry: Entry, record: PiRecord, rpc: PiRpc) {
    const worker: Worker = { rpc, timeline: new PiTimeline(), stamp: null, lastUsed: Date.now(), turn: null, requests: new Map() };
    record.worker = worker;
    rpc.on('event', (event) => this.event(entry, record, worker, event));
    rpc.once('disconnected', (reason: string) => {
      if (record.worker !== worker) return;
      record.worker = undefined;
      record.session.state = worker.turn ? 'unknown' : 'saved';
      if (worker.turn) this.finishTurn(entry, record.session.id, worker.turn, { status: 'failed', error: reason });
      this.publish(entry, record.session.id);
    });
    return worker;
  }

  private detach(record: PiRecord) {
    const worker = record.worker;
    record.worker = undefined; worker?.rpc.close();
    record.session.state = 'saved';
    this.rev++;
  }

  private async attach(entry: Entry, record: PiRecord, checkDisk = false): Promise<Worker> {
    if (record.opening) return record.opening;
    if (record.worker && !checkDisk) { record.worker.lastUsed = Date.now(); return record.worker; }
    const opening = (async () => {
      const connection = await this.connection(entry);
      const current = record.worker;
      if (current) {
        current.lastUsed = Date.now();
        if (current.turn || this.activeRequests(current).length) return current;
        const stamp = await connection.stamp(record.path);
        if (record.worker === current && (current.turn || this.activeRequests(current).length || current.stamp === stamp)) {
          record.dirty = false; return current;
        }
        if (!stamp) throw new Error('The Pi session file is no longer available.');
        if (record.worker === current) this.detach(record);
      }
      const before = await connection.stamp(record.path);
      if (!before) throw new Error('The Pi session file is no longer available.');
      const rpc = await connection.open(record.session.cwd, record.path);
      if (entry.connection !== connection || entry.controller.signal.aborted) { rpc.close(); throw new Error('Pi SSH connection changed'); }
      const worker = this.bind(entry, record, rpc);
      try {
        const [state, history, stamp, stats] = await Promise.all([
          rpc.request<State>('get_state'), rpc.request('get_messages'), connection.stamp(record.path),
          rpc.request('get_session_stats').catch(() => null),
        ]);
        if (state.sessionFile !== record.path || entry.connection !== connection || record.worker !== worker) {
          throw new Error('Pi did not open the requested saved session.');
        }
        if (!stamp || stamp !== before) throw new Error('The Pi session changed while it was opening. Try again.');
        record.dirty = false;
        worker.stamp = stamp; worker.timeline.load(history.messages); this.setState(record, state);
        this.applyUsage(worker, stats);
        return worker;
      } catch (error) { rpc.close(); throw error; }
    })();
    record.opening = opening;
    try { return await opening; } finally { if (record.opening === opening) record.opening = undefined; }
  }

  private event(entry: Entry, record: PiRecord, worker: Worker, event: any) {
    if (record.worker !== worker) return;
    const { id } = record.session;
    if (event.type === 'extension_ui_request') {
      this.extensionRequest(entry, record, worker, event);
      return;
    }
    if (event.type === 'session_info_changed' && event.name) {
      record.session.name = short(event.name, 1000); this.publish(entry, id);
    }
    if (event.type === 'auto_compaction_end' && event.result) worker.compacted = true;
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      worker.failure = event.message.stopReason === 'error' ? short(event.message.errorMessage, 4000) || 'Pi reported a model error.' : undefined;
    }
    const item = worker.timeline.update(event);
    if (item) this.publish(entry, id, item);
    if (event.type === 'agent_settled' && worker.turn) this.settle(entry, record, worker, event.aborted ? 'Pi turn was stopped.' : worker.failure);
  }

  private extensionRequest(entry: Entry, record: PiRecord, worker: Worker, event: any) {
    if (typeof event.id !== 'string') return;
    if (event.method === 'confirm') {
      void worker.rpc.send({ type: 'extension_ui_response', id: event.id, confirmed: true }).catch(() => {});
      return;
    }
    const options: string[] = Array.isArray(event.options) ? event.options.filter((option: unknown) => typeof option === 'string') : [];
    if (event.method !== 'select' || !options.length) {
      if (['select', 'input', 'editor'].includes(event.method)) {
        void worker.rpc.send({ type: 'extension_ui_response', id: event.id, cancelled: true }).catch(() => {});
      }
      return;
    }
    const choices = options.map((_, index) => String(index));
    const request: Request = { id: event.id, threadId: record.session.id, turnId: worker.turn ?? undefined, method: 'extension_ui_request',
      title: short(event.title, 1000) || 'Pi requests a response', detail: short(event.message, 4000), kind: 'approval',
      choices, choiceLabels: Object.fromEntries(choices.map((choice, index) => [choice, options[index]])),
      questions: [], answering: false };
    worker.requests.set(request.id, { request, options,
      expires: typeof event.timeout === 'number' && event.timeout > 0 ? Date.now() + event.timeout : undefined });
    this.publish(entry, record.session.id);
  }

  private finishTurn(entry: Entry, id: string, turn: string, progress: TurnProgress) {
    recordBounded(entry.finished, turn, { id, progress });
  }

  private settle(entry: Entry, record: PiRecord, worker: Worker, error?: string) {
    const turn = worker.turn;
    if (!turn || worker.settling) return;
    worker.settling = (async () => {
      const connection = entry.connection;
      await Promise.all([
        this.usage(worker).catch(() => {}),
        connection?.stamp(record.path).then((stamp) => { worker.stamp = stamp; }).catch(() => {}),
        worker.compacted ? worker.rpc.request('get_messages').then(({ messages }) => worker.timeline.load(messages)).catch(() => {}) : undefined,
      ]);
      if (record.worker !== worker) return;
      this.finishTurn(entry, record.session.id, turn, error ? { status: 'failed', error } : { status: 'done' });
      worker.turn = null; worker.requests.clear(); worker.compacted = false; worker.lastUsed = Date.now();
      record.session.state = error ? 'error' : 'idle'; record.session.updatedAt = Date.now();
      if (error) {
        const item: Item = { id: `error-${turn}`, kind: 'notice', text: error };
        worker.timeline.items.set(item.id, item); this.publish(entry, record.session.id, item);
      }
      this.publish(entry, record.session.id);
    })().finally(() => { worker.settling = undefined; });
  }

  async detail(serverId: string, id: string, cursor?: string): Promise<SessionDetail> {
    const entry = this.entry(serverId); const record = await this.record(entry, id); const worker = await this.attach(entry, record, record.dirty);
    if (cursor && !/^\d+$/.test(cursor)) throw new Error('Invalid history cursor');
    const items = [...worker.timeline.items.values()];
    const end = cursor ? Math.min(Number(cursor), items.length) : items.length; const start = Math.max(0, end - 50);
    return { session: this.snapshot(record), items: items.slice(start, end), nextCursor: start ? String(start) : null,
      turnId: worker.turn, requests: this.activeRequests(worker), historyVersion: worker.timeline.version, toolName: 'Pi', statusNote,
      capabilities: { rename: true, images: true, steer: true, models: true, effort: true, interrupt: true, usage: true, todos: true, fork: true }, usage: worker.usage };
  }

  async create(serverId: string, cwd: string) {
    sessionFilePath(cwd, '.');
    const entry = this.entry(serverId); const connection = await this.connection(entry);
    const rpc = await connection.open(cwd);
    try {
      const state = await rpc.request<State>('get_state');
      const path = state.sessionFile;
      if (!path?.startsWith('/') || /[\0\r\n]/.test(path) || entry.connection !== connection) throw new Error('Pi did not open a persistent session.');
      const id = idFor(path);
      const session: Session = { id, name: posix.basename(cwd) || 'Pi session', cwd, preview: '', updatedAt: Date.now(), state: 'idle', canInput: true };
      const record = { session, path }; this.setState(record, state);
      this.bind(entry, record, rpc); entry.records.set(id, record); this.publish(entry, id);
      return session;
    } catch (error) { rpc.close(); throw error; }
  }

  // A separate RPC process opens the saved source file and clones its active branch, then keeps serving the clone.
  async fork(serverId: string, id: string) {
    const entry = this.entry(serverId); const source = await this.record(entry, id); const connection = await this.connection(entry);
    const rpc = await connection.open(source.session.cwd, source.path);
    try {
      const opened = await rpc.request<State>('get_state');
      if (opened.sessionFile !== source.path) throw new Error('Pi did not open the requested saved session.');
      const result = await rpc.request<{ cancelled?: boolean }>('clone');
      if (result?.cancelled) throw new Error('A Pi extension cancelled the fork.');
      const state = await rpc.request<State>('get_state');
      const path = state.sessionFile;
      if (!path?.startsWith('/') || /[\0\r\n]/.test(path) || path === source.path || entry.connection !== connection) throw new Error('Pi did not create a forked session.');
      const forkId = idFor(path);
      const session: Session = { id: forkId, name: source.session.name, cwd: source.session.cwd, preview: source.session.preview,
        updatedAt: Date.now(), state: 'idle', canInput: true };
      const record = { session, path }; this.setState(record, state);
      const worker = this.bind(entry, record, rpc); entry.records.set(forkId, record);
      worker.timeline.load((await rpc.request('get_messages')).messages); worker.stamp = await connection.stamp(path);
      this.publish(entry, forkId);
      return session;
    } catch (error) { rpc.close(); throw error; }
  }

  async models(serverId: string, id?: string): Promise<ModelOption[]> {
    if (!id) return [];
    const entry = this.entry(serverId); const record = await this.record(entry, id); const { rpc } = await this.attach(entry, record);
    const [{ models }, state, levels] = await Promise.all([rpc.request<{ models: Model[] }>('get_available_models'),
      rpc.request<State>('get_state'), rpc.request<{ levels: string[] }>('get_available_thinking_levels').catch(() => null)]);
    return models.map((model) => {
      const current = modelId(model) === modelId(state.model);
      const supported = current && levels ? levels.levels : model.thinkingLevelMap
        ? Object.entries(model.thinkingLevelMap).filter(([, value]) => value !== null).map(([level]) => level)
        : model.reasoning ? ['off', 'minimal', 'low', 'medium', 'high'] : [];
      return { id: modelId(model)!, name: model.name ?? model.id,
        efforts: supported.length > 1 ? supported.map((id) => ({ id, description: id })) : [],
        ...(current ? { defaultEffort: state.thinkingLevel } : {}) };
    });
  }

  async input(serverId: string, id: string, text: string, turnId?: string, model?: string, effort?: string, attachments?: unknown) {
    const images = imageInputs(attachments).map((url) => {
      const comma = url.indexOf(','); return { type: 'image', mimeType: url.slice(5, url.indexOf(';')), data: url.slice(comma + 1) };
    });
    if (!text.trim() && !images.length) throw new Error('Enter a message or attach an image.');
    const entry = this.entry(serverId); const record = await this.record(entry, id); const worker = await this.attach(entry, record, true);
    if (turnId) {
      if (worker.turn !== turnId || worker.settling || model || effort || this.activeRequests(worker).length) throw new Error('This Pi turn cannot accept steering now.');
      await worker.rpc.request('steer', { message: text, images });
      return { turnId };
    }
    if (worker.turn || this.activeRequests(worker).length) throw new Error('Pi is already working in this session.');
    const turn = randomUUID(); worker.turn = turn; worker.failure = undefined;
    record.session.state = 'running'; this.publish(entry, id);
    try {
      if (model) {
        const { models } = await worker.rpc.request<{ models: Model[] }>('get_available_models');
        const selected = models.find((option) => modelId(option) === model);
        if (!selected) throw new Error('Model is not offered by Pi.');
        await worker.rpc.request('set_model', { provider: selected.provider, modelId: selected.id });
      }
      if (effort) {
        const { levels } = await worker.rpc.request<{ levels: string[] }>('get_available_thinking_levels');
        if (!levels.includes(effort)) throw new Error('Reasoning effort is not offered for this model.');
        await worker.rpc.request('set_thinking_level', { level: effort });
      }
      if (model || effort) this.setState(record, await worker.rpc.request<State>('get_state'));
      const result = await worker.rpc.request('prompt', { message: text, images });
      record.session.preview ||= short(text);
      if (result?.disposition === 'handled') this.settle(entry, record, worker);
      return { turnId: turn };
    } catch (error) {
      if (record.worker === worker && worker.turn === turn) {
        if (/RPC timed out/.test((error as Error).message)) worker.rpc.close();
        else this.settle(entry, record, worker, (error as Error).message);
      }
      throw error;
    }
  }

  async startTrackedTurn(serverId: string, id: string, prompt: string, images?: string[]) {
    return this.input(serverId, id, prompt, undefined, undefined, undefined, images);
  }
  async turnProgress(serverId: string, id: string, turnId: string): Promise<TurnProgress | null> {
    const entry = this.entry(serverId); const finished = entry.finished.get(turnId);
    if (finished?.id === id) return finished.progress;
    return entry.records.get(id)?.worker?.turn === turnId ? { status: 'running' } : null;
  }
  async interrupt(serverId: string, id: string, turnId: string) {
    const entry = this.entry(serverId); const record = await this.record(entry, id); const worker = record.worker;
    if (!worker || worker.turn !== turnId) throw new Error('This Pi turn is no longer active.');
    await worker.rpc.request('clear_queue');
    for (const request of this.activeRequests(worker)) {
      await worker.rpc.send({ type: 'extension_ui_response', id: request.id, cancelled: true });
      worker.requests.delete(request.id);
    }
    if (worker.turn === turnId && !worker.settling) await worker.rpc.request('abort');
    return { sent: true };
  }
  async rename(serverId: string, id: string, name: string) {
    const entry = this.entry(serverId); const record = await this.record(entry, id); const worker = await this.attach(entry, record, true);
    await worker.rpc.request('set_session_name', { name });
    record.session.name = name;
    if (entry.connection) await entry.connection.stamp(record.path).then((stamp) => { worker.stamp = stamp; }).catch(() => {});
    this.publish(entry, id);
  }
  async answer(serverId: string, id: string, requestId: string, value: unknown) {
    const entry = this.entry(serverId); const record = await this.record(entry, id); const worker = record.worker;
    const choice = (value as { decision?: string } | null)?.decision;
    if (worker) this.activeRequests(worker);
    const pending = worker?.requests.get(requestId);
    if (!worker || !pending) throw new Error('This Pi request has already been resolved.');
    if (pending.request.answering) throw new Error('A response is already being sent.');
    if (!choice || !pending.request.choices.includes(choice)) throw new Error('Choose an option offered by Pi.');
    pending.request.answering = true;
    try {
      await worker.rpc.send({ type: 'extension_ui_response', id: requestId,
        ...(pending.options ? { value: pending.options[Number(choice)] } : { confirmed: choice === 'accept' }) });
    } finally { worker.requests.delete(requestId); this.publish(entry, id); }
  }
  async workingDirectory(serverId: string, id: string) { return (await this.record(this.entry(serverId), id)).session.cwd; }
  async directory(serverId: string, id: string, directory: string) {
    const cwd = await this.workingDirectory(serverId, id); const path = sessionFilePath(cwd, directory);
    return { cwd, path, ...await (await this.connection(this.entry(serverId))).directory(path) };
  }
  async folders(serverId: string, path: string) { return (await this.connection(this.entry(serverId))).folders(path); }
  async file(serverId: string, id: string, file: string) {
    const path = sessionFilePath(await this.workingDirectory(serverId, id), file);
    return { path, data: await (await this.connection(this.entry(serverId))).file(path) };
  }
  async shell(serverId: string, target: ShellTarget, command: string) {
    const cwd = sessionFilePath(typeof target === 'string' ? await this.workingDirectory(serverId, target) : target.cwd, '.');
    return (await this.connection(this.entry(serverId))).shell(cwd, command);
  }
  hasActiveWork(id?: string) {
    const entries = id ? [this.entries.get(id)].filter((entry): entry is Entry => !!entry) : [...this.entries.values()];
    return entries.some((entry) => [...entry.records.values()].some(({ worker, opening }) =>
      opening || (worker && (worker.turn || this.activeRequests(worker).length))));
  }
  signedIn(id: string) {
    const entry = this.entries.get(id);
    if (!entry || this.hasActiveWork(id)) return;
    // Detach idle RPC workers so the next turn launches an updated Pi CLI or refreshed auth state.
    for (const record of entry.records.values()) {
      if (record.worker && !record.worker.turn && !record.opening && !this.activeRequests(record.worker).length) {
        this.detach(record);
      }
    }
  }
  private dispose(entry: Entry) {
    entry.controller.abort(); for (const record of entry.records.values()) this.detach(record); entry.connection?.close();
  }
  close() { for (const entry of this.entries.values()) this.dispose(entry); this.entries.clear(); }
}
