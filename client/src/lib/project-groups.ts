import type { Session, SessionState } from '../../../server/src/types';

const rank: Record<SessionState, number> = { waiting: 0, error: 0, running: 1, unknown: 2, idle: 3, saved: 3 };
export const isPastSession = (session: Session) => session.state === 'idle' || session.state === 'saved';
export interface ProjectGroup<T extends Session = Session> { path: string; name: string; context?: string; sessions: T[] }
const projectsBySessions = new WeakMap<Session[], ProjectGroup[]>();
export function groupProjects<T extends Session>(sessions: T[]): ProjectGroup<T>[] {
  const cached = projectsBySessions.get(sessions);
  if (cached) return cached as ProjectGroup<T>[];
  const groups = new Map<string, ProjectGroup<T>>();
  const names = new Map<string, ProjectGroup<T>[]>();
  const latest = new Map<string, number>();
  for (const session of sessions) {
    const path = (session.projectPath || session.cwd).replace(/\/+$/, '') || (session.cwd ? '/' : '');
    let group = groups.get(path);
    if (!group) {
      group = { path, name: path.split('/').at(-1) || path || 'No working directory', sessions: [] };
      groups.set(path, group);
      const peers = names.get(group.name);
      if (peers) peers.push(group); else names.set(group.name, [group]);
    }
    group.sessions.push(session);
    latest.set(path, Math.max(latest.get(path) ?? -Infinity, session.updatedAt));
  }
  for (const peers of names.values()) {
    if (peers.length < 2) continue;
    const counts = new Map<string, number>();
    const suffixes = peers.map(group => {
      const parents = group.path.split('/').filter(Boolean).slice(0, -1);
      return parents.map((_, i) => {
        const suffix = parents.slice(-1 - i).join('/');
        counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
        return suffix;
      });
    });
    peers.forEach((group, i) => {
      const candidates = suffixes[i];
      group.context = candidates.find(suffix => counts.get(suffix) === 1) ?? candidates.at(-1) ?? '/';
    });
  }
  for (const group of groups.values()) group.sessions.sort((a, b) => rank[a.state] - rank[b.state] || b.updatedAt - a.updatedAt);
  const result = [...groups.values()].sort((a, b) =>
    rank[a.sessions[0].state] - rank[b.sessions[0].state] || latest.get(b.path)! - latest.get(a.path)! || a.path.localeCompare(b.path));
  projectsBySessions.set(sessions, result);
  return result;
}
