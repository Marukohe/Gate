import { describe, expect, it } from 'vitest';
import type { MonitorServer, Session, TeamSummary } from '@shared/types';
import { otherSessions } from '../attention';
import { groupServers } from '../server-groups';
import { busyTeams } from '../team-sessions';

const session = (id: string, teamId?: string): Session =>
  ({ id, name: id, cwd: '/repo', preview: '', updatedAt: 1, state: 'running', canInput: true, ...(teamId && { teamId }) });
const monitor = (...sessions: Session[]): MonitorServer[] =>
  [{ id: 'tool', name: 'Dev', host: 'dev', username: 'me', tool: 'codex', state: 'connected', hasMore: false, sessions }];
const team = (id: string, running: number) => ({ id, name: id, running }) as TeamSummary;
const names = (teams: TeamSummary[]) => teams.map(({ id }) => id);

describe('sessions of team members', () => {
  it('leaves them out of the server lists but keeps them on their connection', () => {
    const [group] = groupServers(monitor(session('own'), session('member', 'a')));
    expect(group.sessions.map(({ id }) => id)).toEqual(['own']);
    expect(group.hasTeamSessions).toBe(true);
    expect(group.connections[0].sessions).toHaveLength(2);
    expect(otherSessions(monitor(session('own'), session('member', 'a')), null).map(({ threadId }) => threadId)).toEqual(['own']);
  });

  it('counts a busy team once, also when its sessions are hidden by filters', () => {
    const teams = [team('a', 3), team('b', 0)], working = new Set(['["tool","member"]']);
    expect(names(busyTeams(teams, monitor(session('member', 'a')), working, true))).toEqual(['a']);
    expect(names(busyTeams(teams, monitor(session('own')), working, true))).toEqual(['a']);
    expect(busyTeams(null, null, new Set(), true)).toEqual([]);
  });

  it('does not count the work twice when an older Gate lists the sessions themselves', () => {
    expect(busyTeams([team('a', 1)], monitor(session('member')), new Set(['["tool","member"]']), false)).toEqual([]);
  });

  it('counts a busy team although a session it worked in earlier is the user\'s own again', () => {
    const recent = new Set(['["tool","released"]', '["tool","hidden"]']);
    expect(names(busyTeams([team('a', 1)], monitor(session('released')), recent, true))).toEqual(['a']);
  });
});
