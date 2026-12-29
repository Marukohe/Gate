import type { MonitorServer, TeamSummary } from '@shared/types';
import type { SessionTarget } from './attention';

export const findSession = (servers: MonitorServer[] | null, target: SessionTarget | null) => target
  ? servers?.find(({ id }) => id === target.serverId)?.sessions.find(({ id }) => id === target.threadId) : undefined;

/** Teams with a member at work. Each counts once, because the sessions of its members are not listed on their own. */
export function busyTeams(teams: TeamSummary[] | null, servers: MonitorServer[] | null, sessions: Set<string>) {
  const busy = teams?.filter((team) => team.running) ?? [];
  if (!busy.length) return busy;
  // An older Gate does not mark the sessions of members, so they still count themselves.
  let unmarked = false;
  for (const server of servers ?? []) for (const session of server.sessions) {
    if (session.teamId) return busy;
    unmarked ||= sessions.has(JSON.stringify([server.id, session.id]));
  }
  return unmarked ? [] : busy;
}
