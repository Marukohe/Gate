import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { imageInputs } from '../images.js';
import type { AgentAdapter, AgentBackend } from './backend.js';
import type { Item, Server, ServerEvent, ToolDefinition } from '../types.js';

export class AgentService extends EventEmitter implements AgentBackend {
  private owners = new Map<string, AgentBackend>();
  private readonly registrations = new Map<string, { tool: ToolDefinition; backend: AgentBackend }>();
  private readonly pendingInput = new Map<string, number>();
  private readonly scheduledSubmissions = new Set<string>();
  private runningShells = 0;

  constructor(adapters: readonly AgentAdapter[], readonly defaultToolId: string) {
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
    for (const [toolId, { backend }] of this.registrations) backend.sync(byTool.get(toolId) ?? []);
  }
  private backend(id: string) {
    const backend = this.owners.get(id);
    if (!backend) throw new Error('Server not found');
    return backend;
  }
  monitor() { return { servers: [...this.registrations.values()].flatMap(({ backend }) => backend.monitor().servers) }; }
  get busy() { return this.pendingInput.size > 0 || this.scheduledSubmissions.size > 0 || this.runningShells > 0; }
  detail(id: string, session: string, cursor?: string) { return this.backend(id).detail(id, session, cursor); }
  workingDirectory(id: string, session: string) { return this.backend(id).workingDirectory(id, session); }
  create(id: string, cwd: string) { return this.backend(id).create(id, cwd); }
  models(id: string, session?: string) { return this.backend(id).models(id, session); }
  async accountUsage(id: string) { return await this.backend(id).accountUsage?.(id) ?? []; }
  async input(id: string, session: string, text: string, turn?: string, model?: string, effort?: string, images?: unknown) {
    this.backend(id);
    if (text.trimStart().startsWith('!')) {
      if (imageInputs(images).length) throw new Error('Remove image attachments before running a shell command.');
      const command = text.trimStart().slice(1).trim();
      if (!command || command.length > 32_000 || command.includes('\0')) throw new Error('Invalid shell command');
      // Older open pages still post to /input. Classify here before any native turn RPC.
      const item: Item = { id: `shell-${randomUUID()}`, kind: 'tool', title: `$ ${command}`, text: '', status: 'Running…' };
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
    const key = JSON.stringify([id, session]);
    if (this.scheduledSubmissions.has(key)) throw new Error('Gate is submitting a scheduled prompt. Try again when the turn appears.');
    this.pendingInput.set(key, (this.pendingInput.get(key) ?? 0) + 1);
    try {
      return await this.backend(id).input(id, session, text, turn, model, effort, images);
    } finally {
      const remaining = (this.pendingInput.get(key) ?? 1) - 1;
      if (remaining > 0) this.pendingInput.set(key, remaining); else this.pendingInput.delete(key);
    }
  }
  async scheduledInput(id: string, session: string, prompt: string): Promise<'submitted' | 'busy' | 'unavailable'> {
    const key = JSON.stringify([id, session]);
    if (this.pendingInput.has(key) || this.scheduledSubmissions.has(key)) return 'busy';
    this.scheduledSubmissions.add(key);
    try {
      const backend = this.backend(id);
      const availability = await this.readScheduleAvailability(backend, id, session);
      if (availability !== 'ready') return availability;
      if (this.backend(id) !== backend) return 'unavailable';
      await backend.input(id, session, prompt);
      return 'submitted';
    } finally { this.scheduledSubmissions.delete(key); }
  }
  async scheduleAvailability(id: string, session: string) {
    const key = JSON.stringify([id, session]);
    if (this.pendingInput.has(key) || this.scheduledSubmissions.has(key)) return 'busy';
    return this.readScheduleAvailability(this.backend(id), id, session);
  }
  private async readScheduleAvailability(backend: AgentBackend, id: string, session: string) {
    const detail = await backend.detail(id, session);
    const { state, canInput } = detail.session;
    if (detail.turnId || detail.requests.length || state === 'running' || state === 'waiting') return 'busy';
    return state === 'unknown' || !canInput ? 'unavailable' : 'ready';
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
  async shell(id: string, session: string, command: string) {
    this.runningShells++;
    try { return await this.backend(id).shell(id, session, command); }
    finally { this.runningShells--; }
  }
  close() { this.owners.clear(); for (const { backend } of this.registrations.values()) backend.close(); }
}
