import { posix } from 'node:path';
import { quote } from './ssh.js';
import type { GitChange, GitDiff, GitStatus, GitWorktree, GitWorktrees, ShellResult } from './types.js';

const repository = `export LC_ALL=C
root=$(git rev-parse --show-toplevel) || exit $?
printf '\\0%s\\0' "$root"
git_root() { git --no-optional-locks --literal-pathspecs -C "$root" "$@"; }`;
const diffOptions = '--no-ext-diff --no-textconv --color=never --patch';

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
    if (start < 0 && result.exitCode === 128 && /not a git repository|must be run in a work tree/.test(result.stderr)) return null;
    if (result.exitCode !== 0 && !(acceptsDifference && result.exitCode === 1)) {
      throw new Error(result.stderr.trim() || (result.signal ? `Git command stopped (${result.signal}).` : 'Git command failed.'));
    }
    const end = result.stdout.indexOf('\0', start + 1);
    if (start < 0 || end < 0) throw new Error('Git did not return a repository path.');
    return { root: result.stdout.slice(start + 1, end), text: result.stdout.slice(end + 1), truncated: result.truncated };
  }

  async status(): Promise<GitStatus | null> {
    const result = await this.run('git_root status --porcelain=v1 -b -z --untracked-files=all');
    if (!result) return null;
    const records = result.text.split('\0');
    records.pop(); // Drop the empty tail, or an incomplete record if shell output was truncated.
    const header = records.shift()?.slice(3) ?? '';
    const branch = !header || header === 'HEAD (no branch)' ? null
      : header.replace(/^(No commits yet on|Initial commit on) /, '').split('...')[0];
    const changes: GitChange[] = [];
    for (let i = 0; i < records.length; i++) {
      const [index, worktree] = records[i];
      const path = records[i].slice(3);
      const renamed = /[RC]/.test(index + worktree);
      const originalPath = renamed ? records[++i] : undefined;
      if (path && (!renamed || originalPath)) changes.push({ path, originalPath, index, worktree });
    }
    return { root: result.root, branch, changes, truncated: result.truncated };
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

  async worktrees(): Promise<GitWorktrees | null> {
    const result = await this.run('git_root worktree list --porcelain -z');
    if (!result) return null;
    const records = result.text.split('\0\0');
    records.pop();
    const worktrees: GitWorktree[] = [];
    for (const record of records) {
      const fields = new Map(record.split('\0').map((field) => {
        const space = field.indexOf(' ');
        return space < 0 ? [field, ''] : [field.slice(0, space), field.slice(space + 1)];
      }));
      const path = fields.get('worktree');
      if (path) worktrees.push({ path, branch: fields.get('branch')?.replace(/^refs\/heads\//, '') ?? null,
        head: fields.get('HEAD') ?? null, bare: fields.has('bare'), locked: fields.has('locked'), prunable: fields.has('prunable') });
    }
    return { root: result.root, worktrees, truncated: result.truncated };
  }

  async addWorktree(branch: unknown, directory: unknown) {
    if (typeof branch !== 'string' || !branch || branch.length > 512 || branch.startsWith('-') || /[\s\0]/.test(branch)) {
      throw new Error('Enter a new branch name.');
    }
    if (typeof directory !== 'string' || !posix.isAbsolute(directory) || directory.length > 4096 || /[\0\r\n]/.test(directory)) {
      throw new Error('Enter an absolute worktree directory.');
    }
    const result = await this.run(`git_root check-ref-format ${quote(`refs/heads/${branch}`)} || {
      printf '%s\\n' 'Invalid branch name.' >&2
      exit 2
    }
    git_root worktree add -b ${quote(branch)} -- ${quote(directory)} HEAD`);
    if (!result) throw new Error('The session is outside a Git working tree.');
  }
}
