import type { MonitorServer, Session } from '@shared/types';
import { groupServers, serverLabel, toolName } from './server-groups';
export interface SessionTarget { serverId: string; threadId: string }
export interface AttentionSession extends SessionTarget { serverName: string; toolName: string; session: Session }
export const needsAttention = (session: Session) => session.state !== 'unknown' &&
  (session.state === 'waiting' || session.state === 'error' || !!session.attentionReason);
const sessionsBySnapshot = new WeakMap<MonitorServer[], AttentionSession[]>();
/** Sessions of team members are left out: their team speaks for them. */
export function otherSessions(servers: MonitorServer[] | null, current: SessionTarget | null): AttentionSession[] {
  if (!servers) return [];
  let items = sessionsBySnapshot.get(servers);
  if (!items) {
    items = groupServers(servers).flatMap(group => group.connections.filter(server => server.state === 'connected')
      .flatMap(server => server.sessions.filter(session => !session.teamId).map(session => ({
        serverId: server.id, threadId: session.id, serverName: serverLabel(group), toolName: toolName(server), session,
      }))));
    sessionsBySnapshot.set(servers, items);
  }
  return current ? items.filter(item => item.serverId !== current.serverId || item.threadId !== current.threadId) : items;
}
