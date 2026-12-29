import type { MonitorServer, TeamSummary } from '@shared/types';
import type { SessionTarget } from './attention';

export const findSession = (servers: MonitorServer[] | null, target: SessionTarget | null) => target
  ? servers?.find(({ id }) => id === target.serverId)?.sessions.find(({ id }) => id === target.threadId) : undefined;

/** Teams with a member at work. Each counts once, because the sessions of its members are not listed on their own.
 *  `marked` tells whether the Gate marks those sessions. If it does not, the listed ones already count themselves. */
export function busyTeams(teams: TeamSummary[] | null, servers: MonitorServer[] | null, sessions: Set<string>, marked: boolean) {
  const busy = teams?.filter((team) => team.running) ?? [];
  if (marked || !busy.length) return busy;
  const listed = servers?.some((server) => server.sessions.some(({ id }) => sessions.has(JSON.stringify([server.id, id]))));
  return listed ? [] : busy;
}

/** Shown when the open Gate is too old to start a team from a conversation. The browser knows this Gate only by its address. */
export const updateFirst = () => `Update Gate on “${location.hostname}” first.`;
