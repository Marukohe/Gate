import { inputTurnId, type AgentService } from '../agents/service.js';
import type { Gateways } from '../gateways.js';
import { SessionGit } from '../session-git.js';
import type { GitWorktrees, Item, MonitorServer, SessionDetail, ShellResult } from '../types.js';

export interface TurnState {
  busy: boolean; asking: boolean; turnId: string | null; items: Item[]; nextCursor?: string | null; name?: string; cwd?: string;
}
export interface TeamTransport {
  servers(): Promise<MonitorServer[]>;
  start(serverId: string, cwd: string, prompt: string, options: { model?: string; effort?: string }): Promise<{ sessionId: string; error?: string; turnId?: string }>;
  send(serverId: string, sessionId: string, prompt: string, options?: { model?: string; effort?: string }): Promise<{ turnId?: string } | void>;
  read(serverId: string, sessionId: string, cursor?: string): Promise<TurnState>;
  shell(serverId: string, sessionId: string, command: string): Promise<ShellResult>;
  worktrees(serverId: string, cwd: string): Promise<GitWorktrees | null>;
  addWorktree(serverId: string, cwd: string, branch: string, directory: string, base: { head: string; branch: string | null }): Promise<void>;
  checkoutWorktree?(serverId: string, directory: string, branch: string, head: string, previous: string): Promise<void>;
  interrupt(serverId: string, sessionId: string, turnId: string): Promise<void>;
  rename(serverId: string, sessionId: string, name: string): Promise<void>;
}

// Connections on the same machine and account share files, so their members can share a workspace.
export const endpointOf = (server: Pick<MonitorServer, 'host' | 'port' | 'username' | 'gatewayId'>) =>
  JSON.stringify([server.gatewayId ?? '', server.host, server.port ?? 22, server.username]);

// Members live on this Gate, its account Gates or a peer. All of them expose the same session API.
export function createTeamTransport(agents: AgentService, gateways: Gateways): TeamTransport {
  const session = (id: string) => `/sessions/${encodeURIComponent(id)}`;
  const draftGit = (id: string, cwd: string) => new SessionGit((command) => agents.shell(id, { cwd }, command));
  return {
    async servers() {
      const remote = await gateways.monitor();
      return [...agents.monitor().servers, ...remote.servers];
    },
    async start(id, cwd, prompt, options) {
      const remote = await gateways.call<{ session: { id: string }; error?: string; turnId?: string }>(id, '/sessions', { cwd, prompt, ...options });
      if (remote) return { sessionId: remote.value.session.id, error: remote.value.error, turnId: inputTurnId(remote.value) };
      const created = await agents.create(id, cwd);
      try {
        const result = await agents.input(id, created.id, prompt, undefined, options.model, options.effort);
        return { sessionId: created.id, turnId: inputTurnId(result) };
      } catch (error) {
        return { sessionId: created.id, error: (error as Error).message };
      }
    },
    async send(id, sessionId, prompt, options = {}) {
      const remote = await gateways.call(id, `${session(sessionId)}/input`, { text: prompt, ...options });
      const result = remote ? remote.value : await agents.input(id, sessionId, prompt, undefined, options.model, options.effort);
      return { turnId: inputTurnId(result) };
    },
    async read(id, sessionId, cursor) {
      const path = session(sessionId) + (cursor ? `?${new URLSearchParams({ cursor })}` : '');
      const detail = (await gateways.call<SessionDetail>(id, path))?.value ?? await agents.detail(id, sessionId, cursor);
      const { state, name, cwd } = detail.session;
      const asking = detail.requests.length > 0 || state === 'waiting';
      return { busy: !!detail.turnId || state === 'running' || asking, asking, turnId: detail.turnId,
        items: detail.items, nextCursor: detail.nextCursor, name, cwd };
    },
    async shell(id, sessionId, command) {
      return (await gateways.call<ShellResult>(id, `${session(sessionId)}/shell`, { command }))?.value ?? agents.shell(id, sessionId, command);
    },
    async worktrees(id, cwd) {
      const remote = await gateways.call<GitWorktrees | null>(id, `/git/worktrees?${new URLSearchParams({ cwd })}`);
      return remote ? remote.value : draftGit(id, cwd).worktrees();
    },
    async addWorktree(id, cwd, branch, directory, base) {
      const body = { cwd, mode: 'worktree', branch, directory, head: base.head, fromBranch: base.branch };
      if (!await gateways.call(id, '/git/branches', body)) await draftGit(id, cwd).addWorktree(branch, directory, base);
    },
    async checkoutWorktree(id, cwd, branch, head, fromBranch) {
      const body = { cwd, mode: 'checkout-worktree', branch, head, fromBranch };
      if (!await gateways.call(id, '/git/branches', body)) await draftGit(id, cwd).checkoutWorktree(branch, head, fromBranch);
    },
    async interrupt(id, sessionId, turnId) {
      if (!await gateways.call(id, `${session(sessionId)}/interrupt`, { turnId })) await agents.interrupt(id, sessionId, turnId);
    },
    async rename(id, sessionId, name) {
      if (!await gateways.call(id, `${session(sessionId)}/rename`, { name }) && agents.supportsNativeRename(id)) await agents.rename(id, sessionId, name);
    },
  };
}
