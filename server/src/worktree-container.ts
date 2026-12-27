import { posix } from 'node:path';
import { quote } from './ssh.js';

export const WORKTREE_CONTAINER = '.gate-worktrees';

const containerLocks = new Map<string, Promise<void>>();

// Serializes worktree creation, restoration, and cleanup sharing the same `.gate-worktrees`
// container on an endpoint so cleanup cannot remove a verified container mid-create.
export async function withWorktreeContainerLock<T>(endpoint: string, container: string | undefined, work: () => Promise<T>): Promise<T> {
  if (!container) return work();
  const key = JSON.stringify([endpoint, container]);
  const previous = containerLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => current);
  containerLocks.set(key, tail);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (containerLocks.get(key) === tail) containerLocks.delete(key);
  }
}

export function hiddenTaskWorktree(root: string, suffix: string): string {
  return posix.join(posix.dirname(root), WORKTREE_CONTAINER, `${posix.basename(root)}-team-${suffix}`);
}

// Returns the `.gate-worktrees` container path when `directory` sits directly inside one.
export function worktreeContainerOf(directory: string): string | undefined {
  const clean = posix.normalize(directory).replace(/\/+$/, '');
  if (!posix.isAbsolute(clean)) return undefined;
  const parent = posix.dirname(clean);
  return posix.basename(parent) === WORKTREE_CONTAINER ? parent : undefined;
}

// POSIX /bin/sh fragment that ensures `container` exists as a user-private (0700) real directory,
// refusing symbolic links or non-directory files instead of following or overwriting them.
export function worktreeContainerScript(container: string): string {
  return `container=${quote(container)}
if [ -L "$container" ]; then
  printf '%s\\n' "Worktree folder cannot be a symbolic link: $container" >&2
  exit 2
fi
if [ -e "$container" ]; then
  if [ ! -d "$container" ]; then
    printf '%s\\n' "Worktree folder path is occupied by a file: $container" >&2
    exit 2
  fi
else
  if ! (umask 077 && mkdir -- "$container") 2>/dev/null; then
    if [ -L "$container" ]; then
      printf '%s\\n' "Worktree folder cannot be a symbolic link: $container" >&2
      exit 2
    fi
    if [ ! -d "$container" ]; then
      printf '%s\\n' "Could not create worktree folder: $container" >&2
      exit 2
    fi
  fi
fi
if [ -L "$container" ]; then
  printf '%s\\n' "Worktree folder cannot be a symbolic link: $container" >&2
  exit 2
fi
if [ ! -d "$container" ]; then
  printf '%s\\n' "Worktree folder path is occupied by a file: $container" >&2
  exit 2
fi
chmod 700 "$container"`;
}
