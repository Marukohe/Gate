import { EventEmitter } from 'node:events';
import { posix } from 'node:path';
import type { AgentBackend, ShellTarget, TurnProgress } from '../agents/backend.js';
import type { AcpRpc } from '../agents/acp/rpc.js';
import { resolveTool } from '../agents/executable.js';
import { connectSsh, connectionKey, runShell } from '../ssh.js';
import { listRemoteDirectory, listRemoteFolders, readRemoteFile, sessionFilePath } from '../session-files.js';
import type { ModelOption, MonitorServer, Server, ServerEvent, Session, SessionDetail, UsageBucket } from '../types.js';
import { desktopTool } from './tools.js';
import { desktopWire } from './deploy.js';

type Connection = { ssh: Awaited<ReturnType<typeof connectSsh>>; wire: AcpRpc };
type Entry = { server: Server; key: string; stop: AbortController; connection?: Promise<Connection>;
  checked: number; refreshing?: Promise<void>; snapshot: MonitorServer };

export class DesktopBackend extends EventEmitter implements AgentBackend {
  private entries = new Map<string, Entry>();
  private rev = 1;
  sync(servers: Server[]) {
    this.rev++;
    const ids = new Set(servers.map(s => s.id));
    for (const [id, entry] of this.entries) if (!ids.has(id)) { entry.stop.abort(); this.entries.delete(id); }
    for (const server of servers) {
      const key = JSON.stringify([server.desktopSocket, connectionKey(server, server.executablePath || '')]);
      const old = this.entries.get(server.id);
      if (old?.key === key) { old.server = server; continue; }
      old?.stop.abort();
      this.entries.set(server.id, { server, key, stop: new AbortController(), checked: 0,
        snapshot: { id: server.id, name: server.name, host: server.host, username: server.username,
          tool: server.tool, toolName: desktopTool(server.tool)?.name,
          state: 'connecting', sessions: [], hasMore: false } });
    }
  }
  private entry(id: string) {
    const entry = this.entries.get(id);
    if (!entry) throw new Error('Desktop connection not found.');
    return entry;
  }
  hasActiveWork(id?: string) {
    const entries = id ? [this.entry(id)] : [...this.entries.values()];
    return entries.some(entry => entry.snapshot.sessions.some(session => session.state === 'running' || session.state === 'waiting'));
  }
  private connection(entry: Entry): Promise<Connection> {
    if (entry.connection) return entry.connection;
    const { server } = entry;
    const pending = (async () => {
      const ssh = await connectSsh(server, entry.stop.signal);
      try {
        const executable = await resolveTool(ssh, server.executablePath!, desktopTool(server.tool)?.runtime);
        const wire = await desktopWire(ssh, server.desktopSocket!);
        wire.once('disconnected', () => {
          if (entry.connection === pending) {
            entry.connection = undefined;
            entry.checked = 0;
            this.rev++;
            this.emit('event', { type: 'disconnected', serverId: server.id });
          }
          ssh.end();
        });
        wire.on('event', ({ method, params }) => {
          if (method === 'event' && entry.connection === pending) this.emit('event', { ...params, serverId: server.id } satisfies ServerEvent);
        });
        await wire.request('attach', { tool: server.tool, file: executable.file,
          path: posix.dirname(executable.file) + ':' + executable.path });
        return { ssh, wire };
      } catch (error) { ssh.destroy(); throw error; }
    })();
    entry.connection = pending;
    void pending.catch(() => { if (entry.connection === pending) entry.connection = undefined; });
    return pending;
  }
  private async call<T>(id: string, method: string, ...args: unknown[]): Promise<T> {
    const { wire } = await this.connection(this.entry(id));
    // A desktop operation can include several native requests, each with its own timeout.
    return wire.request<T>(method, { args }, 90_000);
  }
  private triggerRefresh(entry: Entry) {
    if (!entry.refreshing && Date.now() - entry.checked > 2500) {
      entry.refreshing = this.call<MonitorServer>(entry.server.id, 'monitor').then(snapshot => {
        entry.snapshot = snapshot;
        this.rev++;
      }).catch((error: Error) => {
        entry.snapshot = { ...entry.snapshot, state: 'error', error: error.message,
          sessions: entry.snapshot.sessions.map(s => ({ ...s, state: 'unknown' })) };
        this.rev++;
      }).finally(() => { entry.checked = Date.now(); entry.refreshing = undefined; });
    }
  }
  monitorVersion(): number {
    for (const entry of this.entries.values()) this.triggerRefresh(entry);
    return this.rev;
  }
  monitor() {
    return { servers: [...this.entries.values()].map(entry => {
      this.triggerRefresh(entry);
      const { id, name, host, username, port, createdAt } = entry.server;
      return { ...entry.snapshot, id, name, host, username, port, createdAt };
    }) };
  }
  async detail(id: string, session: string, cursor?: string) {
    try { return await this.call<SessionDetail>(id, 'detail', session, cursor); }
    catch (error) {
      const entry = this.entry(id);
      const cwd = entry.snapshot.sessions.find(s => s.id === session)?.cwd ?? '';
      if (error instanceof Error && error.message.includes('request timed out') &&
        /^\/Users\/[^/]+\/(Desktop|Documents|Downloads)(?:\/|$)/.test(cwd)) {
        throw new Error('Opening the session timed out. Check the Mac desktop for a folder access prompt, then reopen the session.');
      }
      throw error;
    }
  }
  workingDirectory(id: string, session: string) { return this.call<string>(id, 'workingDirectory', session); }
  create(id: string, cwd: string) { return this.call<Session>(id, 'create', cwd); }
  models(id: string, session?: string) { return this.call<ModelOption[]>(id, 'models', session); }
  // Older children omit the selectModel capability, so the browser keeps the model as a draft for them.
  selectModel(id: string, session: string, model: string) { return this.call<ModelOption[]>(id, 'selectModel', session, model); }
  async accountUsage(id: string) {
    const buckets = await this.call<UsageBucket[]>(id, 'accountUsage');
    // Older desktop children answered every unimplemented quota request with an empty list.
    if (!buckets.length && this.entry(id).server.tool === 'claude') {
      throw new Error('Update the Mac desktop Gate to read Claude Code plan limits.');
    }
    return buckets;
  }
  input(id: string, session: string, text: string, turn?: string, model?: string, effort?: string, images?: unknown) {
    return this.call(id, 'input', session, text, turn, model, effort, images);
  }
  interrupt(id: string, session: string, turn: string) { return this.call(id, 'interrupt', session, turn); }
  answer(id: string, session: string, request: string, value: unknown) { return this.call<void>(id, 'answer', session, request, value); }
  startTrackedTurn(id: string, session: string, prompt: string) { return this.call<{ turnId: string }>(id, 'startTrackedTurn', session, prompt); }
  turnProgress(id: string, session: string, turn: string) { return this.call<TurnProgress | null>(id, 'turnProgress', session, turn); }
  async directory(id: string, session: string, directory: string) {
    const cwd = await this.workingDirectory(id, session);
    const path = sessionFilePath(cwd, directory);
    return { cwd, path, ...await listRemoteDirectory((await this.connection(this.entry(id))).ssh, path) };
  }
  async file(id: string, session: string, file: string) {
    const path = sessionFilePath(await this.workingDirectory(id, session), file);
    return { path, data: await readRemoteFile((await this.connection(this.entry(id))).ssh, path) };
  }
  async folders(id: string, path: string) { return listRemoteFolders((await this.connection(this.entry(id))).ssh, path); }
  async shell(id: string, target: ShellTarget, command: string) {
    const cwd = typeof target === 'string' ? await this.workingDirectory(id, target) : target.cwd;
    return runShell((await this.connection(this.entry(id))).ssh, cwd, command);
  }
  close() { this.sync([]); }
}
