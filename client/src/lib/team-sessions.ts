import type { MonitorServer, TeamSummary, TeamWaitingSession } from '@shared/types';
import type { SessionTarget } from './attention';

export const findSession = (servers: MonitorServer[] | null, target: SessionTarget | null) => target
  ? servers?.find(({ id }) => id === target.serverId)?.sessions.find(({ id }) => id === target.threadId) : undefined;

export const waitingSessionKey = ({ memberId, serverId, sessionId }: Pick<TeamWaitingSession, 'memberId' | 'serverId' | 'sessionId'>) =>
  `${memberId}\0${serverId}\0${sessionId}`;

/** One-line preview naming the member(s) waiting for an answer inside their own session. */
export function waitingSessionPreview(waiting?: TeamWaitingSession[]): string {
  if (!waiting?.length) return '';
  if (waiting.length === 1) return `@${waiting[0].handle} is waiting for an answer in its session`;
  if (waiting.length === 2) return `@${waiting[0].handle} and @${waiting[1].handle} are waiting for an answer in their sessions`;
  return `@${waiting[0].handle}, @${waiting[1].handle} and ${waiting.length - 2} more are waiting for an answer in their sessions`;
}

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
