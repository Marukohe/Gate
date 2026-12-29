import { inputTurnId, type AgentService } from '../agents/service.js';
import type { Gateways } from '../gateways.js';
import { SessionGit } from '../session-git.js';
import { quote } from '../ssh.js';
import { withWorktreeContainerLock, worktreeContainerOf, worktreeContainerScript } from '../worktree-container.js';
import type { GitWorktrees, Item, MonitorServer, Session, SessionDetail, SessionUsage, ShellResult, VisibilityOptions } from '../types.js';

class WorktreeContainerError extends Error {}

// Codex can ask an asynchronous question while the turn keeps running.
export const sessionAsking = (session: Session) => session.state === 'waiting' ||
  (session.state === 'running' && Boolean(session.attentionReason));

export interface TurnState {
  busy: boolean; asking: boolean; turnId: string | null; items: Item[]; nextCursor?: string | null; name?: string; cwd?: string;
  canInput?: boolean;
  // An account Gate or Gateway already applied its own display name to the detail.
  remote?: boolean;
  supportsImages?: boolean;
  usage?: SessionUsage;
  canCompact?: boolean;
}
export interface TeamTransport {
  servers(maxAgeMs?: number): Promise<MonitorServer[]>;
  isArchived?(serverId: string, sessionId: string, remote?: boolean): boolean | Promise<boolean>;
  suggest?(id: string, prompt: string, signal: AbortSignal): Promise<string | undefined>;
  unfilteredDirectories?(serverId: string): Promise<string[] | undefined>;
  start(serverId: string, cwd: string, prompt: string, options: { model?: string; effort?: string; images?: string[] }): Promise<{ sessionId: string; error?: string; turnId?: string }>;
  send(serverId: string, sessionId: string, prompt: string, options?: { model?: string; effort?: string; images?: string[] }): Promise<{ turnId?: string } | void>;
  read(serverId: string, sessionId: string, cursor?: string): Promise<TurnState>;
  compact?(serverId: string, sessionId: string, options?: { signal?: AbortSignal }): Promise<void>;
  shell(serverId: string, sessionId: string, command: string): Promise<ShellResult>;
  worktrees(serverId: string, cwd: string): Promise<GitWorktrees | null>;
  addWorktree(serverId: string, cwd: string, branch: string, directory: string, base: { head: string; branch: string | null }, sessionId?: string): Promise<void>;
  interrupt(serverId: string, sessionId: string, turnId: string): Promise<void>;
  rename(serverId: string, sessionId: string, name: string): Promise<void>;
}

// Connections on the same machine and account share files, so their members can share a workspace.
export const endpointOf = (server: Pick<MonitorServer, 'host' | 'port' | 'username' | 'gatewayId'>) =>
  JSON.stringify([server.gatewayId ?? '', server.host, server.port ?? 22, server.username]);

const containerLockedTransports = new WeakSet<TeamTransport>();
const containerLockedAddWorktree = new WeakSet<TeamTransport['addWorktree']>();

export const locksWorktreeContainer = (transport: TeamTransport) =>
  containerLockedTransports.has(transport) || containerLockedAddWorktree.has(transport.addWorktree);

// Members live on this Gate, its account Gates or a peer. All of them expose the same session API.
export function createTeamTransport(
  agents: AgentService,
  gateways: Gateways,
  isArchived?: (serverId: string, sessionId: string) => boolean,
): TeamTransport {
  const session = (id: string) => `/sessions/${encodeURIComponent(id)}`;
  const draftGit = (id: string, cwd: string) => new SessionGit((command) => agents.shell(id, { cwd }, command));
  const addWorktree: TeamTransport['addWorktree'] = async (id, cwd, branch, directory, base, sessionId) => {
    const container = worktreeContainerOf(directory);
    if (!container) {
      const body = { cwd, mode: 'worktree', branch, directory, head: base.head, fromBranch: base.branch };
      if (!await gateways.call(id, '/git/branches', body)) await draftGit(id, cwd).addWorktree(branch, directory, base);
      return;
    }
    const localServers = agents.monitor().servers;
    const remote = await gateways.monitor().catch(() => ({ servers: [] as MonitorServer[] }));
    const remoteServer = remote.servers.find((server) => server.id === id);
    const target = localServers.find((server) => server.id === id) ?? remoteServer;
    const endpoint = target ? endpointOf(target) : id;
    await withWorktreeContainerLock(endpoint, container, async () => {
      // Prepare and verify `.gate-worktrees` before invoking `/git/branches` so older remote account Gates
      // cannot bypass the 0700 permission and symlink/file guards.
      const candidates: string[] = [];
      if (sessionId) candidates.push(sessionId);
      for (const entry of remoteServer?.sessions ?? []) {
        if (!candidates.includes(entry.id)) candidates.push(entry.id);
      }
      const prepareCmd = `exec /bin/sh -c ${quote(`set -eu\n${worktreeContainerScript(container)}`)}`;
      let verified = false;
      for (const candidate of candidates.slice(0, 3)) {
        try {
          const result = await gateways.call<ShellResult>(id, `${session(candidate)}/shell`, { command: prepareCmd });
          if (!result) {
            await draftGit(id, cwd).addWorktree(branch, directory, base);
            return;
          }
          const { exitCode, timedOut, error, stderr } = result.value;
          if (exitCode === 0 && !timedOut && !error) {
            verified = true;
            break;
          }
          if (exitCode === 2 || /Worktree folder|Could not create worktree folder/i.test(stderr)) {
            throw new WorktreeContainerError(stderr.trim() || error || `Could not prepare ${container}.`);
          }
        } catch (error) {
          if (error instanceof WorktreeContainerError) throw error;
        }
      }
      if (verified) {
        const body = { cwd, mode: 'worktree', branch, directory, head: base.head, fromBranch: base.branch };
        if (!await gateways.call(id, '/git/branches', body)) await draftGit(id, cwd).addWorktree(branch, directory, base);
        return;
      }
      // Without an existing remote session for shell verification, require the remote Gate to support
      // `guarded-worktree` (which enforces the container guard inside SessionGit). Older Gates reject it.
      const guardedBody = { cwd, mode: 'guarded-worktree', branch, directory, head: base.head, fromBranch: base.branch };
      try {
        if (!await gateways.call(id, '/git/branches', guardedBody)) await draftGit(id, cwd).addWorktree(branch, directory, base);
      } catch (error) {
        if (error instanceof Error && error.message === 'Choose a new branch or worktree.') {
          throw new Error(`Cannot verify ${container} on an older remote Gate without an existing session. Upgrade the remote Gate or open a session on that server first.`);
        }
        throw error;
      }
    });
  };
  containerLockedAddWorktree.add(addWorktree);
  const transport: TeamTransport = {
    async isArchived(id, sessionId, remote = true) {
      if (isArchived?.(id, sessionId)) return true;
      if (!remote || agents.monitor().servers.some(server => server.id === id)) return false;
      const visibility = await gateways.call<VisibilityOptions>(id, '/visibility').catch(() => undefined);
      return !!visibility?.value.archivedSessions.some(session => session.id === sessionId);
    },
    async servers(maxAgeMs) {
      const remote = await gateways.monitor(false, maxAgeMs);
      // Local backends return all sessions directly. Remote monitors can omit hidden and archived sessions.
      return [...agents.monitor().servers.map(server => ({ hasFilters: false, ...server })), ...remote.servers];
    },
    async suggest(id, prompt, signal) {
      const response = await gateways.call<{ result?: string }>(id, '/suggest', { prompt }, signal);
      return response ? response.value.result : agents.isolatedSuggestion(id, prompt, signal);
    },
    async unfilteredDirectories(id) {
      // Account Gates already expose paths from the raw backend snapshot for the directory picker.
      // This needs neither a new account Gate build nor a detail read that could wake a session.
      return (await gateways.call<VisibilityOptions>(id, '/visibility'))?.value.directories;
    },
    async start(id, cwd, prompt, options) {
      const body = { cwd, prompt, ...(options.model !== undefined && { model: options.model }), ...(options.effort !== undefined && { effort: options.effort }),
        ...(options.images?.length ? { images: options.images } : {}) };
      const remote = await gateways.call<{ session: { id: string }; error?: string; turnId?: string }>(id, '/sessions', body);
      if (remote) return { sessionId: remote.value.session.id, error: remote.value.error, turnId: inputTurnId(remote.value) };
      const created = await agents.create(id, cwd);
      try {
        const result = await agents.input(id, created.id, prompt, undefined, options.model, options.effort, options.images);
        return { sessionId: created.id, turnId: inputTurnId(result) };
      } catch (error) {
        return { sessionId: created.id, error: (error as Error).message };
      }
    },
    async send(id, sessionId, prompt, options = {}) {
      const body = { text: prompt, ...(options.model !== undefined && { model: options.model }), ...(options.effort !== undefined && { effort: options.effort }),
        ...(options.images?.length ? { images: options.images } : {}) };
      const remote = await gateways.call(id, `${session(sessionId)}/input`, body);
      const result = remote ? remote.value : await agents.input(id, sessionId, prompt, undefined, options.model, options.effort, options.images);
      return { turnId: inputTurnId(result) };
    },
    async read(id, sessionId, cursor) {
      const path = session(sessionId) + (cursor ? `?${new URLSearchParams({ cursor })}` : '');
      const remote = await gateways.call<SessionDetail>(id, path);
      const detail = remote?.value ?? await agents.detail(id, sessionId, cursor);
      const { state, name, cwd } = detail.session;
      const asking = detail.requests.length > 0 || sessionAsking(detail.session);
      return { busy: !!detail.turnId || state === 'running' || asking, asking, turnId: detail.turnId,
        items: detail.items, nextCursor: detail.nextCursor, name, cwd, canInput: detail.session.canInput,
        remote: !!remote, supportsImages: detail.capabilities?.images,
        usage: detail.usage, canCompact: detail.capabilities?.compact };
    },
    async compact(id, sessionId, options) {
      if (!await gateways.call(id, `${session(sessionId)}/compact`, {}, options?.signal)) {
        await agents.compact(id, sessionId, options?.signal);
      }
    },
    async shell(id, sessionId, command) {
      return (await gateways.call<ShellResult>(id, `${session(sessionId)}/shell`, { command }))?.value ?? agents.shell(id, sessionId, command);
    },
    async worktrees(id, cwd) {
      const remote = await gateways.call<GitWorktrees | null>(id, `/git/worktrees?${new URLSearchParams({ cwd })}`);
      return remote ? remote.value : draftGit(id, cwd).worktrees();
    },
    addWorktree,
    async interrupt(id, sessionId, turnId) {
      if (!await gateways.call(id, `${session(sessionId)}/interrupt`, { turnId })) await agents.interrupt(id, sessionId, turnId);
    },
    async rename(id, sessionId, name) {
      if (!await gateways.call(id, `${session(sessionId)}/rename`, { name }) && agents.supportsNativeRename(id)) await agents.rename(id, sessionId, name);
    },
  };
  containerLockedTransports.add(transport);
  return transport;
}
