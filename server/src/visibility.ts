import { posix } from 'node:path';
import type { Session, VisibilitySettings } from './types.js';

export function excludedDirectories(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error('Provide at most 100 excluded directories');
  return [...new Set(value.map((directory) => {
    if (typeof directory !== 'string' || !directory.startsWith('/') || directory.length > 4096 || /[\0\r\n]/.test(directory)) {
      throw new Error('Excluded directories must be absolute paths, one per line');
    }
    return posix.normalize(directory).replace(/\/+$/, '') || '/';
  }))];
}

export function visibleSessions(sessions: Session[], settings: VisibilitySettings): Session[] {
  if (!settings.archivedSessions.length && !settings.excludedDirectories.length) return sessions;
  const archived = new Set(settings.archivedSessions.map((session) => session.id));
  return sessions.filter((session) => {
    if (archived.has(session.id)) return false;
    if (!settings.excludedDirectories.length) return true;
    // The picker offers both working directories and repository roots, including roots of linked worktrees.
    return ![session.cwd, session.projectPath].some(path => {
      if (!path?.startsWith('/')) return false;
      const normalized = posix.normalize(path).replace(/\/+$/, '') || '/';
      return settings.excludedDirectories.some(directory => normalized === directory ||
        normalized.startsWith(directory === '/' ? '/' : `${directory}/`));
    });
  });
}

export function availableDirectories(sessions: Session[], settings: VisibilitySettings): string[] {
  // Use the unfiltered snapshot so hidden directories remain available to unblock.
  const paths = [...settings.excludedDirectories, ...sessions.flatMap((session) => [session.cwd, session.projectPath ?? '']),
    ...settings.archivedSessions.map((session) => session.cwd)];
  return [...new Set(paths.filter((path) => path.startsWith('/') && !/[\0\r\n]/.test(path))
    .map((path) => posix.normalize(path).replace(/\/+$/, '') || '/'))].sort((a, b) => a.localeCompare(b));
}
