import { quote } from '../ssh.js';
import type { ShellResult, TeamWorkspace } from '../types.js';
import type { MemberWork } from './store.js';
import type { TeamTransport } from './transport.js';

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const unsupportedMergeTree = /unknown rev --write-tree\b|(?:unknown|unrecognized) option.{0,40}write-tree|usage: git merge-tree/i;

function oid(value: string) {
  if (!objectId.test(value)) throw new Error('Git did not return a commit or tree ID.');
  return value;
}

export const integrationKey = ({ endpoint, directory }: TeamWorkspace) => JSON.stringify([endpoint, directory]);

export interface ConflictResolutionCheck {
  valid: boolean;
  conflictTree?: string;
  conflictFiles: string[];
  extraFiles: string[];
  unchangedConflictFiles: string[];
}

function unquoteGitPath(value: string) {
  if (value.length < 2 || !value.startsWith('"') || !value.endsWith('"')) return value;
  const bytes: number[] = [];
  const inner = value.slice(1, -1);
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] !== '\\' || i + 1 >= inner.length) {
      bytes.push(...Buffer.from(inner[i], 'utf8'));
      continue;
    }
    const next = inner[++i];
    if (next >= '0' && next <= '7') {
      const oct = inner.slice(i, i + 3);
      if (/^[0-7]{3}$/.test(oct)) { bytes.push(parseInt(oct, 8)); i += 2; continue; }
    }
    const map: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 };
    if (next in map) bytes.push(map[next]);
    else bytes.push(...Buffer.from(next, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}

function parseStageFiles(details: string[]): string[] {
  const files: string[] = [];
  for (const line of details) {
    if (!line.trim()) break;
    const tab = line.indexOf('\t');
    if (tab >= 0) {
      const file = unquoteGitPath(line.slice(tab + 1));
      if (file && !files.includes(file)) files.push(file);
    }
  }
  return files;
}

export class IntegrationGit {
  constructor(private readonly transport: TeamTransport, private readonly work: MemberWork) {}

  private async run(directory: string, command: string, allowOne = false) {
    if (!this.work.sessionId) throw new Error('The native session for this assignment is unavailable.');
    const script = `export LC_ALL=C
git_here() { git -C ${quote(directory)} -c core.hooksPath=/dev/null -c core.quotepath=false "$@"; }
${command}`;
    // The account's login shell supplies the environment. POSIX sh owns the script and its cleanup traps.
    const result = await this.transport.shell(this.work.serverId, this.work.sessionId, `exec /bin/sh -c ${quote(script)}`);
    if (result.error || result.timedOut || (result.exitCode !== 0 && !(allowOne && result.exitCode === 1))) {
      throw new Error(this.failure(result));
    }
    return result;
  }

  private failure(result: ShellResult) {
    return (result.error || result.stderr.trim() || (result.timedOut ? 'The Git command timed out.' : 'The Git command failed.')).slice(0, 800);
  }

  async checkout(previous: string) {
    const { directory, branch, base } = this.work;
    const ref = quote(`refs/heads/${branch}`);
    const start = quote(oid(base));
    await this.run(directory, `git_here check-ref-format ${ref} || exit $?
status=$(git_here status --porcelain --untracked-files=normal) || exit $?
[ -z "$status" ] || { echo 'The member worktree has uncommitted changes. Commit or move them before trying again.' >&2; exit 2; }
current=$(git_here symbolic-ref -q HEAD) || exit $?
if [ "$current" = ${ref} ]; then
  [ "$(git_here rev-parse --verify HEAD)" = ${start} ] || { echo 'The reserved work branch changed.' >&2; exit 2; }
elif [ "$current" = ${quote(`refs/heads/${previous}`)} ]; then
  git_here checkout --no-overwrite-ignore -b ${quote(branch)} ${start}
else
  echo 'The member worktree is on an unexpected branch.' >&2; exit 2
fi`);
  }

  async inspect() {
    const { directory, branch, workspace } = this.work;
    const result = await this.run(directory, `head=$(git_here rev-parse --verify HEAD) || exit $?
[ "$(git_here symbolic-ref -q HEAD)" = ${quote(`refs/heads/${branch}`)} ] || { echo 'The member worktree is on an unexpected branch.' >&2; exit 2; }
status=$(git_here status --porcelain --untracked-files=normal) || exit $?
base=$(git_here merge-base ${quote(`refs/heads/${workspace.branch}`)} "$head") || exit $?
printf '%s\\n%s\\n%s' "$head" "$base" "$status"`);
    const [head, base, ...changes] = result.stdout.split('\n');
    return { head: oid(head), base: oid(base), dirty: changes.some(Boolean) };
  }

  private clean(expected?: string) {
    return `gitdir=$(git_here rev-parse --absolute-git-dir) || exit $?
lock="$gitdir/gate-integration.lock"
mkdir -- "$lock" || { echo "The integration worktree is locked: $lock" >&2; exit 2; }
trap 'rmdir -- "$lock"' 0
trap 'exit 1' HUP INT TERM
head=$(git_here rev-parse --verify HEAD) || exit $?
[ "$(git_here symbolic-ref -q HEAD)" = ${quote(`refs/heads/${this.work.workspace.branch}`)} ] || {
  echo 'The integration worktree is on an unexpected branch.' >&2; exit 2;
}
status=$(git_here status --porcelain --untracked-files=normal) || exit $?
[ -z "$status" ] && ! git_here rev-parse -q --verify MERGE_HEAD >/dev/null || {
  echo 'The integration worktree has unexpected changes or an unfinished merge. Check it before continuing.' >&2; exit 2;
}
${expected ? `[ "$head" = ${quote(expected)} ] || { echo 'The integration branch moved. Check it before continuing.' >&2; exit 2; }` : ''}`;
  }

  async head() {
    const result = await this.run(this.work.workspace.directory, `${this.clean()}
printf '%s\\n' "$head"`);
    return oid(result.stdout.trim());
  }

  // A normal integration commit has a different ID even when its entire tree is identical.
  async matchesReview(commit: string) {
    const result = await this.run(this.work.workspace.directory, `${this.clean()}
git_here rev-parse "$head^{tree}" ${quote(oid(commit) + '^{tree}')}`);
    const [current, reviewed] = result.stdout.trim().split('\n');
    return oid(current) === oid(reviewed);
  }

  private async mergeTree(directory: string, before: string, source: string) {
    let result = await this.run(directory, `git_here merge-tree --write-tree ${quote(oid(before))} ${quote(oid(source))}`, true)
      .catch((error: Error) => {
        if (!unsupportedMergeTree.test(error.message)) throw error;
        return this.detachedMerge(directory, before, source);
      });
    if (result.exitCode === 1 && !result.stdout && unsupportedMergeTree.test(result.stderr)) {
      result = await this.detachedMerge(directory, before, source);
    }
    const [firstLine, ...details] = result.stdout.split('\n');
    const first = firstLine.trim();
    if (result.exitCode === 1) {
      if (first.startsWith('conflict ')) {
        const tree = oid(first.slice('conflict '.length).trim());
        const conflictFiles = [...new Set(details.map((line) => unquoteGitPath(line.trim())).filter(Boolean))];
        return { conflicted: true as const, tree, conflictFiles, details: details.join('\n').trim().slice(0, 2000) };
      }
      if (first === 'conflict') {
        const conflictFiles = [...new Set(details.map((line) => unquoteGitPath(line.trim())).filter(Boolean))];
        return { conflicted: true as const, tree: undefined, conflictFiles, details: details.join('\n').trim().slice(0, 2000) };
      }
      const tree = oid(first);
      const conflictFiles = parseStageFiles(details);
      return { conflicted: true as const, tree, conflictFiles, details: details.join('\n').trim().slice(0, 2000) };
    }
    return { conflicted: false as const, tree: oid(first), conflictFiles: [] as string[], details: '' };
  }

  async prepare(before: string, source: string, title: string) {
    const path = this.work.workspace.directory;
    const ancestor = await this.run(path, `git_here merge-base --is-ancestor ${quote(oid(source))} ${quote(oid(before))}`, true);
    if (ancestor.exitCode === 0) return { target: before };
    const merged = await this.mergeTree(path, before, source);
    if (merged.conflicted) {
      return { conflict: merged.details, conflictFiles: merged.conflictFiles, conflictTree: merged.tree };
    }
    const prepared = await this.run(path, `git_here commit-tree ${quote(merged.tree)} -p ${quote(before)} -p ${quote(source)} -m ${quote(title)}`);
    return { target: oid(prepared.stdout.trim()) };
  }

  async inspectConflictResolution(
    acceptedCommit: string,
    conflictBase: string,
    head: string,
    base: string,
  ): Promise<ConflictResolutionCheck> {
    const dir = this.work.directory;
    const ancestor = await this.run(dir, `
git_here merge-base --is-ancestor ${quote(oid(acceptedCommit))} ${quote(oid(head))} || { printf 'invalid\\n'; exit 0; }
git_here merge-base --is-ancestor ${quote(oid(conflictBase))} ${quote(oid(head))} || { printf 'invalid\\n'; exit 0; }
printf 'ok\\n'`);
    if (ancestor.stdout.trim() !== 'ok') return { valid: false, conflictFiles: [], extraFiles: [], unchangedConflictFiles: [] };

    const merged = await this.mergeTree(dir, base, acceptedCommit);
    const conflictTree = merged.tree;
    if (!conflictTree) return { valid: false, conflictFiles: [], extraFiles: [], unchangedConflictFiles: [] };
    const diff = await this.run(dir, `git_here diff --name-only ${quote(conflictTree)} ${quote(oid(head))}`);
    const changed = diff.stdout.split('\n').map((line) => unquoteGitPath(line.trim())).filter(Boolean);
    const changedSet = new Set(changed);
    const conflictSet = new Set(merged.conflictFiles);
    const extraFiles = changed.filter((file) => !conflictSet.has(file));
    const unchangedConflictFiles = merged.conflictFiles.filter((file) => !changedSet.has(file));
    return { valid: true, conflictTree, conflictFiles: merged.conflictFiles, extraFiles, unchangedConflictFiles };
  }

  private detachedMerge(directory: string, before: string, source: string) {
    // Older Git can merge in a detached checkout without touching the integration branch.
    // Staging the conflicted worktree and writing its tree preserves both conflict markers and
    // clean auto-merges identically to `git merge-tree --write-tree`.
    return this.run(directory, `scratch=$(mktemp -d "\${TMPDIR:-/tmp}/gate-team-merge.XXXXXXXX") || exit $?
stage="$scratch/worktree"
cleanup() {
  code=$?
  trap - 0
  if [ -e "$stage/.git" ]; then git_here worktree remove --force -- "$stage" >&2 || exit 2; fi
  rmdir -- "$scratch" >&2 || exit 2
  exit "$code"
}
trap cleanup 0
trap 'exit 2' HUP INT TERM
git_here worktree add --detach -- "$stage" ${quote(before)} >&2 || exit 2
git_stage() { git -C "$stage" -c core.hooksPath=/dev/null -c core.quotepath=false -c rerere.enabled=false "$@"; }
if git_stage merge --no-commit --no-ff --no-autostash --no-overwrite-ignore ${quote(source)} >&2; then
  git_stage write-tree || exit 2
else
  unmerged=$(git_stage diff --name-only --diff-filter=U) || exit 2
  [ -n "$unmerged" ] || exit 2
  git_stage add -A >&2 || exit 2
  tree=$(git_stage write-tree) || exit 2
  printf 'conflict %s\\n%s\\n' "$tree" "$unmerged"
  exit 1
fi`, true);
  }

  async publish(before: string, target: string) {
    await this.run(this.work.workspace.directory, `${this.clean(before)}
git_here merge --ff-only --no-autostash --no-overwrite-ignore ${quote(oid(target))}`);
  }

  async rollback(target: string, before: string) {
    // Discard only Gate's own unpublished integration result, with a clean worktree and an exact HEAD.
    await this.run(this.work.workspace.directory, `${this.clean(target)}
git_here reset --keep ${quote(oid(before))}`);
  }
}
