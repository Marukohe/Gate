import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '../db.js';
import { imageInputs } from '../images.js';
import { classifyCommand } from './activity.js';
import type { AgentAdapter, AgentBackend, ShellTarget } from './backend.js';
import type { Item, Server, ServerEvent, SideQuestionTurn, ToolDefinition, AccountUsage } from '../types.js';

export function inputTurnId(result: unknown): string | undefined {
  const response = result as { turnId?: unknown; turn?: { id?: unknown } } | null | undefined;
  const id = response?.turnId ?? response?.turn?.id;
  return typeof id === 'string' && id ? id : undefined;
}

type UsageSnapshot = { usage: AccountUsage; fetchedAt: number };

const USAGE_FRESH_TTL = 5 * 60_000;
const USAGE_STALE_TTL = 30 * 60_000;

export class AgentService extends EventEmitter implements AgentBackend {
  private owners = new Map<string, AgentBackend>();
  private readonly registrations = new Map<string, { tool: ToolDefinition; backend: AgentBackend }>();
  private readonly pendingInput = new Map<string, number>();
  private readonly automaticSubmissions = new Map<string, 'scheduled prompt' | 'todo task'>();
  private readonly usageCache = new Map<string, UsageSnapshot>();
  private readonly usageInFlight = new Map<string, Promise<UsageSnapshot>>();
  private runningShells = 0;
  private runningSideQuestions = 0;
  private rev = 1;

  constructor(readonly adapters: readonly AgentAdapter[], readonly defaultToolId: string,
    private readonly archives?: Pick<Database, 'archiveSession'>) {
    super();
    const ids = new Set(adapters.map(({ tool }) => tool.id));
    if (ids.size !== adapters.length) throw new Error('Agent tool IDs must be unique');
    if (!ids.has(defaultToolId)) throw new Error(`Default agent tool is not registered: ${defaultToolId}`);
    for (const adapter of adapters) {
      const { tool } = adapter;
      const backend = adapter.createBackend();
      this.registrations.set(tool.id, { tool, backend });
      backend.on('event', (event: ServerEvent) => {
        if (this.owners.get(event.serverId) === backend) this.emit('event', event);
      });
    }
  }
  tools() { return Array.from(this.registrations.values(), ({ tool }) => tool); }
  sync(servers: Server[]) {
    const owners = new Map<string, AgentBackend>();
    const byTool = new Map<string, Server[]>();
    for (const server of servers) {
      const toolId = server.tool || this.defaultToolId;
      const registration = this.registrations.get(toolId);
      if (!registration) throw new Error(`Unsupported tool: ${toolId}`);
      owners.set(server.id, registration.backend);
      const group = byTool.get(toolId);
      if (group) group.push(server); else byTool.set(toolId, [server]);
    }
    this.owners = owners;
    for (const id of [...this.usageCache.keys()]) if (!owners.has(id)) this.usageCache.delete(id);
    for (const id of [...this.usageInFlight.keys()]) if (!owners.has(id)) this.usageInFlight.delete(id);
    this.rev++;
    for (const [toolId, { backend }] of this.registrations) backend.sync(byTool.get(toolId) ?? []);
  }
  signedIn(id: string) {
    this.usageCache.delete(id);
    this.usageInFlight.delete(id);
    if (this.canReconnect([id])) this.owners.get(id)?.signedIn?.(id);
  }
  canReconnect(ids: string[]) {
    return ids.every(id => !this.owners.get(id)?.hasActiveWork?.(id) &&
      ![...this.pendingInput.keys(), ...this.automaticSubmissions.keys()].some(key => JSON.parse(key)[0] === id));
  }
  private backend(id: string) {
    const backend = this.owners.get(id);
    if (!backend) throw new Error('Server not found');
    return backend;
  }
  monitor() {
    return {
      servers: [...this.registrations.values()].flatMap(({ backend }) => {
        const supportsUsage = backend.supportsUsage ?? !!backend.accountUsage;
        return backend.monitor().servers.map((server) => ({ ...server, supportsUsage,
          ...(backend.suggest && this.archives && { supportsSuggestions: true }) }));
      }),
    };
  }
  async isolatedSuggestion(id: string, prompt: string, signal: AbortSignal) {
    const backend = this.owners.get(id);
    const archives = this.archives;
    if (!backend?.suggest || !archives) return;
    const cwd = await mkdtemp(join(tmpdir(), 'gate-suggest-'));
    const key = JSON.stringify([id, cwd]);
    this.pendingInput.set(key, 1);
    try {
      signal.throwIfAborted();
      return await backend.suggest(id, prompt, cwd, signal, sessionId => {
        archives.archiveSession(id, { id: sessionId, name: 'Team suggestion', cwd });
      });
    } finally {
      this.pendingInput.delete(key);
      await rm(cwd, { recursive: true, force: true });
    }
  }
  monitorVersion(): number | undefined {
    let total = this.rev;
    for (const { backend } of this.registrations.values()) {
      const version = backend.monitorVersion?.();
      if (version === undefined) return undefined;
      total += version;
    }
    return total;
  }
  get busy() {
    return this.pendingInput.size > 0 || this.automaticSubmissions.size > 0 || this.runningShells > 0 || this.runningSideQuestions > 0 ||
      [...this.registrations.values()].some(({ backend }) => backend.hasActiveWork?.());
  }
  detail(id: string, session: string, cursor?: string) { return this.backend(id).detail(id, session, cursor); }
  async recoverSession(id: string, session: string, cwd: string) {
    const backend = this.backend(id);
    if (!backend.recoverSession) throw new Error('This tool does not support selecting a session directory.');
    await backend.recoverSession(id, session, cwd);
  }
  workingDirectory(id: string, session: string) { return this.backend(id).workingDirectory(id, session); }
  create(id: string, cwd: string) { return this.backend(id).create(id, cwd); }
  models(id: string, session?: string) { return this.backend(id).models(id, session); }
  async selectModel(id: string, session: string, model: string) {
    const backend = this.backend(id);
    if (!backend.selectModel) throw new Error('This tool applies model changes with the next message.');
    return backend.selectModel(id, session, model);
  }
  private fetchAccountUsage(id: string, read: (serverId: string) => Promise<AccountUsage>): Promise<UsageSnapshot> {
    const active = this.usageInFlight.get(id);
    if (active) return active;
    const pending = read(id).then((usage) => {
      // A sign-in or removal invalidates even an unfinished background refresh.
      if (this.usageInFlight.get(id) !== pending) throw new Error('Usage read superseded.');
      const snapshot = { usage, fetchedAt: Date.now() };
      this.usageCache.set(id, snapshot);
      return snapshot;
    }).finally(() => {
      if (this.usageInFlight.get(id) === pending) this.usageInFlight.delete(id);
    });
    this.usageInFlight.set(id, pending);
    return pending;
  }
  async loginStatus(id: string): Promise<{ signedIn?: boolean; loginRequired?: boolean } | undefined> {
    const owner = this.owners.get(id);
    if (!owner?.loginStatus) return;
    // An unavailable native probe is unknown. A CLI may have credentials the running tool cannot see.
    return (await owner.loginStatus(id).catch(() => undefined)) ?? {};
  }

  deviceLoginFor(id: string) {
    const owner = this.owners.get(id);
    return owner?.deviceLogin?.bind(owner, id);
  }
  async accountUsage(id: string, options?: { force?: boolean }): Promise<AccountUsage> {
    const backend = this.backend(id);
    const read = backend.accountUsage?.bind(backend);
    if (!read) return { buckets: [] };
    const cached = this.usageCache.get(id);
    if (!options?.force && cached) {
      const ageMs = Math.max(0, Date.now() - cached.fetchedAt);
      if (ageMs < USAGE_STALE_TTL) {
        if (ageMs >= USAGE_FRESH_TTL && !this.usageInFlight.has(id)) void this.fetchAccountUsage(id, read).catch(() => {});
        return { ...cached.usage, ageMs };
      }
    }
    const snapshot = await this.fetchAccountUsage(id, read);
    return { ...snapshot.usage, ageMs: Math.max(0, Date.now() - snapshot.fetchedAt) };
  }
  async warmAccountUsage(): Promise<void> {
    const targets = this.monitor().servers.filter((server) => server.state === 'connected' && server.supportsUsage);
    for (const server of targets) {
      if (!this.owners.has(server.id)) continue;
      await this.accountUsage(server.id).catch(() => {});
    }
  }
  async input(id: string, session: string, text: string, turn?: string, model?: string, effort?: string, images?: unknown, serviceTier?: string) {
    const backend = this.backend(id);
    if (text.trimStart().startsWith('!')) {
      if (imageInputs(images).length) throw new Error('Remove image attachments before running a shell command.');
      const command = text.trimStart().slice(1).trim();
      if (!command || command.length > 32_000 || command.includes('\0')) throw new Error('Invalid shell command');
      // Older open pages still post to /input. Classify here before any native turn RPC.
      const item: Item = { id: `shell-${randomUUID()}`, kind: 'tool', title: `$ ${command}`, text: '', status: 'Running…', activity: classifyCommand(command) };
      const publish = () => this.emit('event', { serverId: id, threadId: session, type: 'item', item: { ...item } });
      publish();
      try {
        const result = await this.shell(id, session, command);
        item.status = result.error ? 'Unconfirmed' : result.timedOut ? 'Timed out' : result.signal ? `Signal ${result.signal}`
          : result.exitCode === null ? 'Exit unknown' : `Exit ${result.exitCode}`;
        item.text = [result.stdout, result.stderr && `Standard error:\n${result.stderr}`, result.error,
          result.timedOut && 'Stopped waiting after 60 seconds and requested termination. Check before running again.',
          result.truncated && 'Output truncated after 128,000 characters.'].filter(Boolean).join('\n') || 'No output.';
        publish();
        return { shell: result };
      } catch (error) {
        item.status = 'Unconfirmed'; item.text = `${(error as Error).message}. Check the command before running it again.`;
        publish(); throw error;
      }
    }
    if (serviceTier && !backend.supportsServiceTier) throw new Error('This tool does not support inference speed selection.');
    const key = JSON.stringify([id, session]);
    const automatic = this.automaticSubmissions.get(key);
    if (automatic) throw new Error(`Gate is submitting a ${automatic}. Try again when the turn appears.`);
    this.pendingInput.set(key, (this.pendingInput.get(key) ?? 0) + 1);
    try {
      return await backend.input(id, session, text, turn, model, effort, images, serviceTier);
    } finally {
      const remaining = (this.pendingInput.get(key) ?? 1) - 1;
      if (remaining > 0) this.pendingInput.set(key, remaining); else this.pendingInput.delete(key);
    }
  }
  async scheduledInput(id: string, session: string, prompt: string): Promise<'submitted' | 'busy' | 'unavailable'> {
    return this.withIdleSession(id, session, 'scheduled prompt', async (backend) => {
      await backend.input(id, session, prompt);
      return 'submitted' as const;
    });
  }
  supportsTodos(id: string) {
    const backend = this.backend(id);
    return !!backend.startTrackedTurn && !!backend.turnProgress;
  }
  todoInput(id: string, session: string, prompt: string, claim: () => boolean, images?: string[]) {
    return this.withIdleSession(id, session, 'todo task', async (backend) => {
      if (!backend.startTrackedTurn || !backend.turnProgress || !claim()) return 'unavailable' as const;
      return backend.startTrackedTurn(id, session, prompt, images);
    });
  }
  todoProgress(id: string, session: string, turn: string) {
    return this.backend(id).turnProgress?.(id, session, turn) ?? Promise.resolve(null);
  }
  private async withIdleSession<T>(id: string, session: string, source: 'scheduled prompt' | 'todo task',
    send: (backend: AgentBackend) => Promise<T>): Promise<T | 'busy' | 'unavailable'> {
    const key = JSON.stringify([id, session]);
    if (this.pendingInput.has(key) || this.automaticSubmissions.has(key)) return 'busy';
    this.automaticSubmissions.set(key, source);
    try {
      const backend = this.backend(id);
      const availability = await this.readScheduleAvailability(backend, id, session);
      if (availability !== 'ready') return availability;
      if (this.backend(id) !== backend) return 'unavailable';
      return await send(backend);
    } finally { this.automaticSubmissions.delete(key); }
  }
  async scheduleAvailability(id: string, session: string) {
    const key = JSON.stringify([id, session]);
    if (this.pendingInput.has(key) || this.automaticSubmissions.has(key)) return 'busy';
    return this.readScheduleAvailability(this.backend(id), id, session);
  }
  private async readScheduleAvailability(backend: AgentBackend, id: string, session: string) {
    const detail = await backend.detail(id, session);
    const { state, canInput } = detail.session;
    if (detail.turnId || detail.requests.length || state === 'running' || state === 'waiting') return 'busy';
    return state === 'unknown' || !canInput ? 'unavailable' : 'ready';
  }
  async fork(id: string, session: string) {
    const backend = this.backend(id);
    if (!backend.fork) throw new Error('This tool cannot fork conversations.');
    return backend.fork(id, session);
  }
  async compact(id: string, session: string, signal?: AbortSignal) {
    const backend = this.backend(id);
    if (!backend.compact) throw new Error('This tool does not support native context compaction.');
    const key = JSON.stringify([id, session]);
    if (this.pendingInput.has(key) || this.automaticSubmissions.has(key)) {
      throw new Error('Wait until the current turn finishes before compacting.');
    }
    this.pendingInput.set(key, (this.pendingInput.get(key) ?? 0) + 1);
    try {
      await backend.compact(id, session, signal);
    } finally {
      const remaining = (this.pendingInput.get(key) ?? 1) - 1;
      if (remaining > 0) this.pendingInput.set(key, remaining); else this.pendingInput.delete(key);
    }
  }
  supportsNativeRename(id: string) { return !!this.backend(id).rename; }
  async rename(id: string, session: string, name: string) {
    const backend = this.backend(id);
    if (!backend.rename) throw new Error('Native session renaming is unavailable');
    await backend.rename(id, session, name);
  }
  interrupt(id: string, session: string, turn: string) { return this.backend(id).interrupt(id, session, turn); }
  answer(id: string, session: string, request: string, value: unknown) { return this.backend(id).answer(id, session, request, value); }
  directory(id: string, session: string, path: string) { return this.backend(id).directory(id, session, path); }
  folders(id: string, path: string) { return this.backend(id).folders(id, path); }
  file(id: string, session: string, path: string) { return this.backend(id).file(id, session, path); }
  async shell(id: string, target: ShellTarget, command: string) {
    this.runningShells++;
    try { return await this.backend(id).shell(id, target, command); }
    finally { this.runningShells--; }
  }
  async sideQuestion(id: string, session: string, question: string, history?: SideQuestionTurn[], signal?: AbortSignal) {
    const backend = this.backend(id);
    if (!backend.sideQuestion) throw new Error('This tool does not support side questions.');
    this.runningSideQuestions++;
    try { return await backend.sideQuestion(id, session, question, history, signal); }
    finally { this.runningSideQuestions--; }
  }
  close() {
    this.owners.clear();
    this.usageCache.clear();
    this.usageInFlight.clear();
    for (const { backend } of this.registrations.values()) backend.close();
  }
}
