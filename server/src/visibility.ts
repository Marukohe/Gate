import { posix } from 'node:path';
import type { Session, VisibilitySettings } from './types.js';

const normalizePath = (path: string) =>
  path.length > 1 && !path.includes('//') && !path.includes('/.') && path.charCodeAt(path.length - 1) !== 47
    ? path
    : posix.normalize(path).replace(/\/+$/, '') || '/';

export function excludedDirectories(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error('Provide at most 100 excluded directories');
  return [...new Set(value.map((directory) => {
    if (typeof directory !== 'string' || !directory.startsWith('/') || directory.length > 4096 || /[\0\r\n]/.test(directory)) {
      throw new Error('Excluded directories must be absolute paths, one per line');
    }
    return normalizePath(directory);
  }))];
}

export function visibleSessions(sessions: Session[], settings: VisibilitySettings, archivedIds?: ReadonlySet<string>): Session[] {
  const excluded = settings.excludedDirectories;
  if (!settings.archivedSessions.length && !excluded.length) return sessions;
  const archived = archivedIds ?? new Set(settings.archivedSessions.map((session) => session.id));
  const excludedCount = excluded.length;
  const result: Session[] = [];
  for (let i = 0; i < sessions.length; i++) {
    const session = sessions[i];
    if (archived.has(session.id)) continue;
    if (excludedCount) {
      // The picker offers both working directories and repository roots, including roots of linked worktrees.
      let hidden = false;
      for (let p = 0; p < 2 && !hidden; p++) {
        const path = p === 0 ? session.cwd : session.projectPath;
        if (!path || path.charCodeAt(0) !== 47) continue;
        const normalized = normalizePath(path);
        for (let d = 0; d < excludedCount; d++) {
          const directory = excluded[d];
          if (normalized === directory || (directory === '/' ? normalized.charCodeAt(0) === 47
            : normalized.length > directory.length && normalized.charCodeAt(directory.length) === 47 && normalized.startsWith(directory))) {
            hidden = true;
            break;
          }
        }
      }
      if (hidden) continue;
    }
    result.push(session);
  }
  return result;
}

export function availableDirectories(sessions: Session[], settings: VisibilitySettings): string[] {
  // Use the unfiltered snapshot so hidden directories remain available to unblock.
  const paths = [...settings.excludedDirectories, ...sessions.flatMap((session) => [session.cwd, session.projectPath ?? '']),
    ...settings.archivedSessions.map((session) => session.cwd)];
  return [...new Set(paths.filter((path) => path.startsWith('/') && !/[\0\r\n]/.test(path))
    .map((path) => posix.normalize(path).replace(/\/+$/, '') || '/'))].sort((a, b) => a.localeCompare(b));
}
