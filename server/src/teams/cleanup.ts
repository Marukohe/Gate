import { posix } from 'node:path';
import { quote } from '../ssh.js';
import { withWorktreeContainerLock, WORKTREE_CONTAINER, worktreeContainerOf, worktreeContainerScript } from '../worktree-container.js';
import type { MonitorServer, TeamTask, TeamWorkspace } from '../types.js';
import { integrationKey } from './integration.js';
import type { TeamStore } from './store.js';
import { endpointOf, type TeamTransport } from './transport.js';

const GRACE = 60 * 60_000;
const INTERVAL = 10 * 60_000;
const QUERY_TIMEOUT = 15_000;

function withDeadline<T>(start: () => Promise<T>, deadline: number): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return Promise.reject(new Error('Cleanup check timed out.'));
  let work: Promise<T>;
  try { work = Promise.resolve(start()); } catch (error) { return Promise.reject(error); }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      work.catch(() => {});
      reject(new Error('Cleanup check timed out.'));
    }, remaining);
  });
  return Promise.race([work, timeout]).finally(() => { clearTimeout(timer); });
}

interface Checkout {
  workspace: TeamWorkspace;
  serverId: string;
  directory: string;
  branch: string;
  sessionId?: string;
}

function checkouts(store: TeamStore, task: TeamTask): Checkout[] {
  const suffix = `${task.number}-${task.id.slice(0, 4)}`;
  const summaries = task.workspaces.filter(w => w.branch === `team/${suffix}` && w.directory.endsWith(`-team-${suffix}`));
  // One directory can have a long sequence of assignments. Only the last checkout owns it.
  const members = new Map<string, Checkout>();
  for (const work of store.taskWork(task.id)) {
    if (!work.ready) continue;
    const workspace = summaries.find(w => integrationKey(w) === integrationKey(work.workspace));
    if (!workspace || !work.branch.startsWith('team-work/')) continue;
    const stem = `${workspace.directory}-${work.memberId.slice(0, 8)}`;
    if (work.directory !== `${workspace.directory}-member-${work.memberId}` &&
        !(work.directory.startsWith(stem) && /^(-[0-9]+)?$/.test(work.directory.slice(stem.length)))) continue;
    const { serverId, directory, branch, sessionId } = work;
    members.set(JSON.stringify([workspace.endpoint, directory]), { workspace, serverId, directory, branch, sessionId });
  }
  return [...members.values(), ...summaries.map(workspace => ({ workspace, serverId: workspace.serverId,
    directory: workspace.directory, branch: workspace.branch! }))];
}

function removal(task: TeamTask, { workspace, directory, branch }: Checkout, protectedPaths: string[]) {
  // Run all Git guards on the owning account, in the same invocation as the non-forced removal.
  // Resolve the repository from the original checkout, never from the directory we're about to remove.
  const suffix = `${task.number}-${task.id.slice(0, 4)}`;
  const script = `set -eu
export LC_ALL=C GIT_NO_REPLACE_OBJECTS=1
root=${quote(workspace.root)}
dir=${quote(directory)}
repo() { git -C "$root" -c core.hooksPath=/dev/null "$@"; }
here() { git -C "$dir" -c core.hooksPath=/dev/null -c core.fsmonitor=false "$@"; }
top=$(repo rev-parse --show-toplevel)
parent=$(dirname -- "$top")
name=$(basename -- "$top")
case "$parent" in
  /) container=${quote(`/${WORKTREE_CONTAINER}`)} ;;
  *) container="$parent/${WORKTREE_CONTAINER}" ;;
esac
legacy="$top"${quote(`-team-${suffix}`)}
hidden="$container/$name"${quote(`-team-${suffix}`)}
[ "$legacy" = ${quote(workspace.directory)} ] || [ "$hidden" = ${quote(workspace.directory)} ]
if [ "$hidden" = ${quote(workspace.directory)} ]; then
  [ ! -L "$container" ]
  [ "$(dirname -- "$dir")" = "$container" ]
fi
[ ! -L "$dir" ]
if [ ! -e "$dir" ]; then
  if [ "$hidden" = ${quote(workspace.directory)} ] && [ ! -L "$container" ] && [ -d "$container" ]; then
    rmdir -- "$container" 2>/dev/null || true
  fi
  echo absent
  exit 0
fi
[ -f "$dir/.git" ] && [ ! -L "$dir/.git" ] || exit 1
[ "$(here rev-parse --show-toplevel)" = "$dir" ]
trees=$(repo -c core.quotePath=false worktree list --porcelain)
printf '%s\\n' "$trees" | grep -Fqx "worktree $dir"
for cwd in ${protectedPaths.map(quote).join(' ')}; do
  [ -d "$cwd" ] || continue
  real=$(cd -P -- "$cwd" && pwd -P)
  case "$real/" in "$dir/"*) exit 1;; esac
done
gitdir=$(here rev-parse --absolute-git-dir)
[ "$(cat "$gitdir/gitdir")" = "$dir/.git" ]
for marker in MERGE_HEAD rebase-merge rebase-apply REBASE_HEAD CHERRY_PICK_HEAD REVERT_HEAD sequencer index.lock gate-integration.lock; do
  [ ! -e "$gitdir/$marker" ]
done
changes=$(here status --porcelain --untracked-files=all --ignore-submodules=none)
[ -z "$changes" ]
# Neither status nor worktree remove reliably detects edits to these index entries.
if here ls-files -v | grep -q '^[a-zS]'; then exit 1; fi
head=$(here rev-parse --verify HEAD)
refs=$(repo for-each-ref --contains="$head" --format='%(refname)' refs/heads/)
printf '%s\\n' "$refs" | grep -vE '^refs/heads/(team|team-work)/' | grep -q '^refs/heads/'
[ "$(here symbolic-ref -q HEAD)" = ${quote('refs/heads/' + branch)} ]
[ "$(here rev-parse --verify HEAD)" = "$head" ]
repo worktree remove -- "$dir"
if [ "$hidden" = ${quote(workspace.directory)} ] && [ ! -L "$container" ] && [ -d "$container" ]; then
  rmdir -- "$container" 2>/dev/null || true
fi
echo removed`;
  return `exec /bin/sh -c ${quote(script)}`;
}

// Reuse the existing native shell API even on older account Gates. A later assignment can be
// from a new member without a session, so also keep the original task's session as a fallback.
export function sessionFor(store: TeamStore, task: TeamTask, serverId: string) {
  return store.members(task.teamId, true).find(m => m.serverId === serverId && m.sessionId)?.sessionId ??
    store.taskSession(task.id, serverId);
}

export async function restoreWorkspace(store: TeamStore, transport: TeamTransport, task: TeamTask, workspace: TeamWorkspace, serverId: string) {
  const session = sessionFor(store, task, serverId);
  if (!session) throw new Error('No session is available to restore the task worktree.');
  const container = worktreeContainerOf(workspace.directory);
  await withWorktreeContainerLock(workspace.endpoint, container, async () => {
    const script = `set -eu
repo() { git -C ${quote(workspace.root)} -c core.hooksPath=/dev/null "$@"; }
repo show-ref --verify --quiet ${quote('refs/heads/' + workspace.branch)}
${container ? worktreeContainerScript(container) : ''}
dir=${quote(workspace.directory)}
[ ! -e "$dir" ] && [ ! -L "$dir" ] || { echo 'The original task directory is occupied.' >&2; exit 1; }
repo worktree add -- "$dir" ${quote(workspace.branch!)}`;
    const result = await transport.shell(serverId, session, `exec /bin/sh -c ${quote(script)}`);
    if (result.exitCode !== 0 || result.timedOut || result.error) {
      throw new Error(result.error || result.stderr.trim() || `Could not restore ${workspace.branch} in ${workspace.directory}.`);
    }
  });
}

export class TeamCleanup {
  private next = 0;
  private running = false;
  removing?: string;

  constructor(private readonly store: TeamStore, private readonly transport: TeamTransport,
    private readonly publish: (teamId: string) => void, private readonly inFlight: (taskId: string) => boolean,
    private readonly queryTimeout = QUERY_TIMEOUT) {}

  async tick(now: number) {
    if (this.running || now < this.next) return;
    this.next = now + INTERVAL;
    this.running = true;
    try {
      for (const task of this.store.cleanupCandidates(now - GRACE)) {
        if (!this.idle(task)) continue;
        // Older versions marked a stopped task done on a follow-up question, retaining the stop time.
        // The stop notice and final report both carry workspaces. Only a later report supersedes a stop.
        const outcome = this.store.taskMessages(task.id).findLast(m =>
          m.kind === 'report' || (m.from === 'gate' && m.kind === 'system' && m.payload.workspaces));
        if (outcome?.kind !== 'system') await this.clean(task);
      }
    } finally { this.running = false; }
  }

  private idle(task: TeamTask) {
    const current = this.store.task(task.id);
    return current?.phase === 'done' && current.finishedAt === task.finishedAt && !this.inFlight(task.id) &&
      !this.store.deliveries('queued', 'sending', 'running').some(d => d.taskId === task.id) &&
      !this.store.taskWork(task.id).some(w => w.merge) &&
      !this.store.items(task.id).some(item => item.status === 'merging') &&
      !(['question', 'ask', 'doubt'] as const).some(kind => this.store.openMessages(task.id, kind).length);
  }

  private async clean(task: TeamTask) {
    let removed = 0;
    let complete = true;
    for (const checkout of checkouts(this.store, task)) {
      const result = await this.remove(task, checkout).catch(() => undefined);
      if (result === 'removed') removed++;
      else if (result !== 'absent') complete = false;
    }
    if (!this.store.task(task.id)) return;
    this.store.transaction(() => {
      if (complete) this.store.cleanupComplete(task.id, task.finishedAt!);
      if (removed) this.store.addMessage({ teamId: task.teamId, taskId: task.id, from: 'gate', kind: 'system',
        text: `Task #${task.number}: removed ${removed} worktree${removed === 1 ? '' : 's'}. Branches and commits are preserved.`,
        payload: { routine: true } });
    });
    if (removed) this.publish(task.teamId);
  }

  private async remove(task: TeamTask, checkout: Checkout) {
    const { serverId, workspace, directory } = checkout;
    if (!posix.isAbsolute(directory) || posix.normalize(directory) !== directory || directory === workspace.root) return;
    if (!(sessionFor(this.store, task, serverId) ?? checkout.sessionId) || !this.idle(task)) return;
    return withWorktreeContainerLock(workspace.endpoint, worktreeContainerOf(directory), async () => {
      if (!this.idle(task)) return;
      const deadline = Date.now() + this.queryTimeout;
      const servers = await withDeadline(() => this.transport.servers(), deadline);
      // Peers include SSH account headers alongside the tools. Only tools own sessions.
      const same = servers.filter(s => s.tool !== 'ssh' && endpointOf(s) === workspace.endpoint);
      if (!same.some(s => s.id === serverId) || same.some(s => s.state !== 'connected')) return;
      // Filtered monitors cannot prove a hidden session is idle. Protect all paths in the raw
      // directory inventory, even aliases. If an older peer cannot provide it, defer removal.
      const protectedPaths = new Set(busyDirectories(same));
      for (const server of same) {
        if (server.hasFilters === false) continue;
        if (!this.transport.unfilteredDirectories) return;
        const paths = await withDeadline(() => this.transport.unfilteredDirectories!(server.id), deadline);
        if (!Array.isArray(paths) || !paths.length) return;
        for (const path of paths) protectedPaths.add(path);
      }
      const session = sessionFor(this.store, task, serverId) ?? checkout.sessionId;
      if (!session) return;
      // A former task directory may since have become another team's configured checkout.
      for (const member of this.store.memberDirectories()) {
        if (same.some(s => s.id === member.serverId)) protectedPaths.add(member.cwd);
      }
      for (const path of protectedPaths) {
        if (!posix.isAbsolute(path) || posix.normalize(path + '/').startsWith(directory + '/')) return;
      }
      // No await between the final database check and reserving the task. New deliveries wait for this command.
      if (!this.idle(task)) return;
      this.removing = task.id;
      try {
        const result = await this.transport.shell(serverId, session, removal(task, checkout, [...protectedPaths]));
        if (!result.error && !result.timedOut && result.exitCode === 0) return result.stdout.trim();
      } finally { this.removing = undefined; }
    });
  }
}

function busyDirectories(servers: MonitorServer[]) {
  return servers.flatMap(server => server.sessions
    .filter(s => s.state === 'running' || s.state === 'waiting' || (s.state === 'unknown' && s.cwd))
    .map(s => s.cwd));
}
