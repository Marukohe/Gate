import type { MonitorServer, Session } from '@shared/types';

export const serverKey = (server: { host: string; port?: number; gatewayId?: string }) =>
  JSON.stringify([server.gatewayId ?? '', server.host.trim().toLowerCase(), server.port ?? 22]);
export const isLocalEndpoint = (server: { host: string; port?: number }) =>
  server.port === 0 && server.host.trim().toLowerCase() === 'localhost';
export const endpointLabel = (username: string, host: string, port?: number) =>
  isLocalEndpoint({ host, port }) ? `This machine · ${username}` : `${username}@${host}:${port ?? 22}`;
export const toolName = (connection: Pick<MonitorServer, 'tool' | 'toolName'>) => connection.toolName || connection.tool || 'Codex';
export function connectionLabel(connection: MonitorServer, connections: MonitorServer[]) {
  const peers = connections.filter((other) => toolName(other) === toolName(connection));
  return toolName(connection) + (peers.length > 1 ? ` · ${peers.some((other) => other.username !== connection.username) ? connection.username : connection.name}` : '');
}
export interface ServerSession extends Session { connectionId: string; toolName: string; toolNote?: string; username: string }
export interface ServerGroup {
  key: string; name: string; host: string; port: number;
  gatewayName?: string;
  accounts: MonitorServer[]; connections: MonitorServer[];
  /** Without the sessions of team members, which open from their team. */
  sessions: ServerSession[];
  hasTeamSessions: boolean;
}
export const serverLabel = (group: ServerGroup) => group.gatewayName ? `${group.name} · ${group.gatewayName}` : group.name;
// The monitor replaces snapshots atomically. Sidebar, attention and search can share one grouping per snapshot.
const groupsBySnapshot = new WeakMap<MonitorServer[], ServerGroup[]>();
// Group presentation by SSH endpoint. Every action still retains its owning connection and native session ID.
export function groupServers(connections: MonitorServer[]): ServerGroup[] {
  const cached = groupsBySnapshot.get(connections);
  if (cached) return cached;
  const groups = new Map<string, ServerGroup>();
  for (const connection of [...connections].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))) {
    const key = serverKey(connection);
    if (!groups.has(key)) groups.set(key, { key, name: connection.name, host: connection.host, port: connection.port ?? 22,
      gatewayName: connection.gatewayName, accounts: [], connections: [], sessions: [], hasTeamSessions: false });
    const group = groups.get(key)!;
    if (connection.tool === 'ssh') { group.accounts.push(connection); continue; }
    group.connections.push(connection);
    const own = connection.sessions.filter((session) => !session.teamId);
    if (own.length < connection.sessions.length) group.hasTeamSessions = true;
    group.sessions.push(...own.map((session) => ({ ...session, connectionId: connection.id,
      toolName: toolName(connection), toolNote: connection.statusNote, username: connection.username,
      state: connection.state === 'connected' ? session.state : 'unknown' as const })));
  }
  const result = [...groups.values()];
  groupsBySnapshot.set(connections, result);
  return result;
}

export function sameSession(a: ServerSession, b: ServerSession) {
  return a === b || (
    a.id === b.id && a.connectionId === b.connectionId && a.name === b.name && a.state === b.state &&
    a.cwd === b.cwd && a.projectPath === b.projectPath && a.preview === b.preview && a.updatedAt === b.updatedAt &&
    a.canInput === b.canInput && a.model === b.model && a.effort === b.effort && a.serviceTier === b.serviceTier &&
    a.attentionReason === b.attentionReason && a.toolName === b.toolName && a.toolNote === b.toolNote && a.username === b.username
  );
}
