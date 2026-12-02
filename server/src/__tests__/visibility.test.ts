import { expect, it } from 'vitest';
import { availableDirectories, excludedDirectories, visibleSessions } from '../visibility.js';
import type { Session } from '../types.js';

it('normalizes directory rules and respects path component boundaries', () => {
  const directories = excludedDirectories(['/repo/', '/repo/./', '/other/../scratch']);
  expect(directories).toEqual(['/repo', '/scratch']);
  const sessions = ['/repo/', '/repo/src', '/repo-old', '/scratch/file', '/elsewhere', ''].map((cwd, i) =>
    ({ id: String(i), cwd }) as Session);
  expect(visibleSessions(sessions, { excludedDirectories: directories, archivedSessions: [] }).map((s) => s.cwd))
    .toEqual(['/repo-old', '/elsewhere', '']);
  expect(visibleSessions(sessions, { excludedDirectories: ['/'], archivedSessions: [] }).map((s) => s.cwd)).toEqual(['']);
  for (const invalid of [['relative'], ['~/repo'], ['/repo\n/other'], [null], null, Array(101).fill('/repo')]) {
    expect(() => excludedDirectories(invalid)).toThrow();
  }
});


it('hides linked worktrees when their repository root was selected in the directory picker', () => {
  const sessions = [
    { id: 'linked', cwd: '/worktrees/task', projectPath: '/repo/' },
    { id: 'neighbor', cwd: '/worktrees/other', projectPath: '/repo-old' },
    { id: 'unknown', cwd: '', projectPath: '/repo' },
  ] as Session[];
  const settings = { excludedDirectories: ['/repo'], archivedSessions: [] };
  expect(visibleSessions(sessions, settings).map(session => session.id)).toEqual(['neighbor']);
  expect(availableDirectories(sessions, settings)).toContain('/repo');
});

it('keeps blocked and archived directories selectable even when absent from the current snapshot', () => {
  const sessions = [{ id: 'one', cwd: '/repo/src', projectPath: '/repo' },
    { id: 'two', cwd: '/repo/src/', projectPath: '/repo' }, { id: 'unknown', cwd: '' }] as Session[];
  expect(availableDirectories(sessions, {
    excludedDirectories: ['/missing', '/repo'],
    archivedSessions: [{ id: 'archived', name: 'Work', cwd: '/old', archivedAt: 1 }],
  })).toEqual(['/missing', '/old', '/repo', '/repo/src']);
  expect(availableDirectories([], { excludedDirectories: ['/missing'], archivedSessions: [] })).toEqual(['/missing']);
});
