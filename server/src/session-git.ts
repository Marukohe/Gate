import { posix } from 'node:path';
import { quote } from './ssh.js';
import type { GitChange, GitCommit, GitDiff, GitHistory, GitRef, GitStatus, GitSyncResult, GitWorktree, GitWorktrees, ShellResult } from './types.js';

const repository = `export LC_ALL=C
root=$(git rev-parse --show-toplevel) || exit $?
printf '\\0%s\\0' "$root"
git_root() { git --no-optional-locks --literal-pathspecs -C "$root" "$@"; }`;
const diffOptions = '--no-ext-diff --no-textconv --color=never --patch';
const historyPageSize = 50;
const objectId = /^(?:[\da-f]{40}|[\da-f]{64})$/;
type BranchBase = { head: unknown; branch: unknown };

function decorations(value: string): GitRef[] {
  const refs: GitRef[] = [];
  for (const decoration of value.split(', ')) {
    const ref = decoration.replace(/^HEAD -> |^tag: /, '');
    if (decoration === 'HEAD' || decoration.startsWith('HEAD -> ')) refs.push({ kind: 'head', name: 'HEAD' });
    if (ref.startsWith('refs/heads/')) refs.push({ kind: 'branch', name: ref.slice('refs/heads/'.length) });
    if (ref.startsWith('refs/remotes/')) refs.push({ kind: 'remote', name: ref.slice('refs/remotes/'.length) });
    if (ref.startsWith('refs/tags/')) refs.push({ kind: 'tag', name: ref.slice('refs/tags/'.length) });
  }
  return refs;
}

function fileArgument(value: unknown) {
  if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0') ||
      value.split('/').some((part) => !part || part === '.' || part === '..' || part === '.git')) {
    throw new Error('Choose a file relative to the repository.');
  }
  return quote(value);
}

export class SessionGit {
  constructor(private readonly shell: (command: string) => Promise<ShellResult>) {}

  private async run(command: string, acceptsDifference = false) {
    const result = await this.shell(`${repository}\n${command}`);
    if (result.error) throw new Error(result.error);
    if (result.timedOut) throw new Error('Git command timed out. Refresh to check the repository state.');
    const start = result.stdout.indexOf('\0');
    if (result.exitCode !== 0 && /not a git repository|must be run in a work tree/i.test(result.stderr)) return null;
    if (result.exitCode !== 0 && !(acceptsDifference && result.exitCode === 1)) {
      throw new Error(result.stderr.trim() || (result.signal ? `Git command stopped (${result.signal}).` : 'Git command failed.'));
    }
    const end = result.stdout.indexOf('\0', start + 1);
    if (start < 0 || end < 0) throw new Error('Git did not return a repository path.');
    return { root: result.stdout.slice(start + 1, end), text: result.stdout.slice(end + 1), stderr: result.stderr,
      truncated: result.truncated };
  }

  async status(): Promise<GitStatus | null> {
    const result = await this.run('git_root status --porcelain=v1 -b -z --untracked-files=all');
    if (!result) return null;
    const records = result.text.split('\0');
    records.pop(); // Drop the empty tail, or an incomplete record if shell output was truncated.
    const header = records.shift()?.slice(3) ?? '';
    const [name, tracking] = header.replace(/^(No commits yet on|Initial commit on) /, '').split('...');
    const branch = !name || name === 'HEAD (no branch)' ? null : name;
    const upstream = tracking?.split(' ')[0] || null;
    const changes: GitChange[] = [];
    for (let i = 0; i < records.length; i++) {
      const [index, worktree] = records[i];
      const path = records[i].slice(3);
      const renamed = /[RC]/.test(index + worktree);
      const originalPath = renamed ? records[++i] : undefined;
      if (path && (!renamed || originalPath)) changes.push({ path, originalPath, index, worktree });
    }
    return { root: result.root, branch, upstream, changes, truncated: result.truncated };
  }

  async synchronize(action: unknown, branch: unknown, upstream: unknown): Promise<GitSyncResult> {
    if (action !== 'pull' && action !== 'push') throw new Error('Choose Pull or Push.');
    if (typeof branch !== 'string' || !branch || branch.length > 4096 || branch.includes('\0') ||
        typeof upstream !== 'string' || !upstream || upstream.length > 4096 || upstream.includes('\0')) {
      throw new Error('Set an upstream for the current branch before pulling or pushing.');
    }
    const command = action === 'pull'
      ? 'git_root pull --ff-only --no-rebase --no-autostash -- "$remote" "$target"'
      : 'git_root push --porcelain --no-follow-tags --no-mirror --recurse-submodules=no -- "$remote" "$head:$target"';
    const expectedHead = quote(`refs/heads/${branch}`);
    // Match the selection from the panel before sending anything to the tracked remote.
    const result = await this.run(`export GIT_TERMINAL_PROMPT=0
head=$(git_root symbolic-ref --quiet HEAD) || head=''
tracking=$(git_root for-each-ref --count=1 --format='%(upstream:short)' -- ${expectedHead}) || exit $?
if [ "$head" != ${expectedHead} ] || [ "$tracking" != ${quote(upstream)} ]; then
  printf '%s\\n' 'The branch or upstream changed. Refresh Git before trying again.' >&2
  exit 2
fi
remote=$(git_root for-each-ref --count=1 --format='%(upstream:remotename)' -- "$head") || exit $?
target=$(git_root for-each-ref --count=1 --format='%(upstream:remoteref)' -- "$head") || exit $?
if [ -z "$remote" ] || [ -z "$target" ]; then
  printf '%s\\n' 'The current branch has no upstream configured.' >&2
  exit 2
fi
${command}`);
    if (!result) throw new Error('The session is outside a Git working tree.');
    return { output: [result.text.trim(), result.stderr.trim()].filter(Boolean).join('\n'), truncated: result.truncated };
  }

  async diff(kind: unknown, file: unknown, originalFile?: unknown): Promise<GitDiff> {
    if (kind !== 'staged' && kind !== 'unstaged' && kind !== 'untracked') throw new Error('Choose a diff type.');
    const path = fileArgument(file);
    const original = originalFile === undefined ? '' : fileArgument(originalFile);
    const command = kind === 'untracked'
      ? `candidate="$root/"${path}
         if { [ -f "$candidate" ] || [ -L "$candidate" ]; } && [ -n "$(git_root ls-files --others --exclude-standard -- ${path})" ]; then
           git_root diff ${diffOptions} --no-index -- /dev/null ./${path}
         else
           printf '%s\\n' 'This file is no longer untracked.' >&2
           exit 2
         fi`
      : `git_root diff ${diffOptions} ${kind === 'staged' ? '--cached' : ''} -- ${path} ${original}`;
    const result = await this.run(command, kind === 'untracked');
    if (!result) throw new Error('The session is outside a Git working tree.');
    return { text: result.text, truncated: result.truncated };
  }

  async history(cursor?: unknown, scope: unknown = 'all'): Promise<GitHistory | null> {
    if (scope !== 'current' && scope !== 'all') throw new Error('Invalid Git history scope.');
    let snapshot = '';
    let offset = 0;
    if (cursor !== undefined) {
      if (typeof cursor !== 'string' || cursor.length > 76) throw new Error('Invalid Git history cursor.');
      const [id, position, extra] = cursor.split(':');
      if (extra !== undefined || !objectId.test(id) || !/^\d{1,10}$/.test(position ?? '') || Number(position) > 2_147_483_597) {
        throw new Error('Invalid Git history cursor.');
      }
      snapshot = id; offset = Number(position);
    }
    // Check the ref set before each page so a fetch or checkout cannot shift the graph under an older cursor.
    const result = await this.run(`head=$(git_root rev-parse --verify --quiet HEAD) || head=''
branch=$(git_root symbolic-ref --quiet HEAD) || branch=''
refs=$(git_root for-each-ref --sort=refname --format='%(objectname) %(refname)' refs/heads refs/remotes refs/tags) || exit $?
generation=$(printf '%s\\n' '${scope}' "$head" "$branch" "$refs" | git_root hash-object --stdin) || exit $?
printf '%s\\0' "$generation" "$head"
[ -z ${quote(snapshot)} ] || [ "$generation" = ${quote(snapshot)} ] || exit 0
[ -n "${scope === 'current' ? '$head' : '$head$refs'}" ] || exit 0
set --${scope === 'all' ? ' --branches --remotes --tags' : ''}
[ -z "$head" ] || set -- "$@" "$head"
git_root log --topo-order "$@" --no-patch --no-notes --no-show-signature --decorate=full \\
  --max-count=${historyPageSize + 1} --skip=${offset} -z --format='%H%x00%P%x00%s%x00%an%x00%aI%x00%D' --`);
    if (!result) return null;
    const fields = result.text.split('\0');
    fields.pop();
    const generation = fields.shift();
    const head = fields.shift() || null;
    if (!generation || !objectId.test(generation)) throw new Error('Git did not return a history snapshot.');
    if (snapshot && generation !== snapshot) throw new Error('Git history changed. Refresh to load the current graph.');
    const commits: GitCommit[] = [];
    for (let i = 0; i + 5 < fields.length && commits.length <= historyPageSize; i += 6) {
      const [hash, parents, subject, author, date, refs] = fields.slice(i, i + 6);
      commits.push({ hash, parents: parents ? parents.split(' ') : [], subject, author, date, refs: decorations(refs) });
    }
    const hasMore = commits.length > historyPageSize || result.truncated;
    const page = commits.slice(0, historyPageSize);
    return { root: result.root, scope, head, commits: page, truncated: result.truncated,
      nextCursor: hasMore && page.length ? `${generation}:${offset + page.length}` : null };
  }

  async commitDiff(hash: unknown): Promise<GitDiff> {
    if (typeof hash !== 'string' || !objectId.test(hash)) throw new Error('Choose a valid Git commit.');
    const result = await this.run(`git_root show ${diffOptions} --format= --no-notes --no-show-signature --first-parent --diff-merges=first-parent --root ${quote(hash)} --`);
    if (!result) throw new Error('The session is outside a Git working tree.');
    return { text: result.text, truncated: result.truncated };
  }

  async worktrees(): Promise<GitWorktrees | null> {
    let legacy = false;
    const result = await this.run('git_root worktree list --porcelain -z').catch(error => {
      if (!(error instanceof Error) || !/unknown switch [`'"]z['"]/.test(error.message)) throw error;
      legacy = true;
      return this.run('git_root worktree list --porcelain');
    });
    if (!result) return null;
    const records = result.text.split(legacy ? '\n\n' : '\0\0');
    records.pop(); // Drop an empty tail or a record cut off by the shell output limit.
    const worktrees: GitWorktree[] = [];
    for (const record of records) {
      const fields = new Map(record.split(legacy ? '\n' : '\0').map((field) => {
        const space = field.indexOf(' ');
        return space < 0 ? [field, ''] : [field.slice(0, space), field.slice(space + 1)];
      }));
      const path = fields.get('worktree');
      if (path) worktrees.push({ path, branch: fields.get('branch')?.replace(/^refs\/heads\//, '') ?? null,
        head: fields.get('HEAD') ?? null, bare: fields.has('bare'), locked: fields.has('locked'), prunable: fields.has('prunable') });
    }
    return { root: result.root, worktrees, truncated: result.truncated };
  }

  async addWorktree(branch: unknown, directory: unknown, base?: BranchBase) {
    if (typeof directory !== 'string' || !posix.isAbsolute(directory) || directory.length > 4096 || /[\0\r\n]/.test(directory)) {
      throw new Error('Enter an absolute worktree directory.');
    }
    await this.createBranch(branch, base, directory);
  }

  async checkoutWorktree(branch: unknown, head: unknown, previous: unknown) {
    if (typeof branch !== 'string' || !branch || branch.length > 512 || branch.startsWith('-') ||
        /[\s\0]/.test(branch) || typeof head !== 'string' || !objectId.test(head) ||
        typeof previous !== 'string' || !previous || previous.includes('\0')) throw new Error('Choose a worktree branch and starting commit.');
    const ref = quote(`refs/heads/${branch}`);
    const result = await this.run(`git_root check-ref-format ${ref} || exit $?
status=$(git_root status --porcelain --untracked-files=normal) || exit $?
[ -z "$status" ] || { echo 'The member worktree has uncommitted changes. Commit or move them before trying again.' >&2; exit 2; }
current=$(git_root symbolic-ref -q HEAD) || exit $?
if [ "$current" = ${ref} ]; then
  [ "$(git_root rev-parse --verify HEAD)" = ${quote(head)} ] || { echo 'The reserved work branch changed.' >&2; exit 2; }
elif [ "$current" = ${quote(`refs/heads/${previous}`)} ]; then
  if tip=$(git_root rev-parse --verify -q ${ref}); then
    [ "$tip" = ${quote(head)} ] || { echo 'The reserved work branch changed.' >&2; exit 2; }
    git_root -c core.hooksPath=/dev/null checkout --no-overwrite-ignore ${quote(branch)}
  else
    git_root -c core.hooksPath=/dev/null checkout --no-overwrite-ignore -b ${quote(branch)} ${quote(head)}
  fi
else
  echo 'The member worktree is on an unexpected branch.' >&2; exit 2
fi`);
    if (!result) throw new Error('The directory is outside a Git working tree.');
  }

  async createBranch(branch: unknown, base: BranchBase | undefined, directory?: string) {
    if (typeof branch !== 'string' || !branch || branch.length > 512 || branch.startsWith('-') || /[\s\0]/.test(branch)) {
      throw new Error('Enter a new branch name.');
    }
    let guard = '';
    if (base) {
      if (typeof base.head !== 'string' || !objectId.test(base.head) ||
          (base.branch !== null && (typeof base.branch !== 'string' || base.branch.length > 4096 || base.branch.includes('\0')))) {
        throw new Error('Choose a starting commit.');
      }
      const ref = base.branch === null ? '' : 'refs/heads/' + base.branch;
      guard = `[ "$(git_root rev-parse --verify HEAD)" = ${quote(base.head)} ] &&
        [ "$(git_root symbolic-ref -q HEAD)" = ${quote(ref)} ] || {
          echo 'The branch or commit changed. Reopen the branch menu.' >&2
          exit 2
        }`;
    }
    const command = directory
      ? `git_root worktree add -b ${quote(branch)} -- ${quote(directory)} HEAD`
      : `git_root checkout -b ${quote(branch)} HEAD`;
    const result = await this.run(`git_root check-ref-format ${quote(`refs/heads/${branch}`)} || {
      printf '%s\\n' 'Invalid branch name.' >&2
      exit 2
    }
    ${guard}
    ${command}`);
    if (!result) throw new Error('The directory is outside a Git working tree.');
  }
}
