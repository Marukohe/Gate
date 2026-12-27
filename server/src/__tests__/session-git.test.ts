import { spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SessionGit } from '../session-git.js';

let directory: string;
let root: string;
let session: SessionGit;
const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' }).toString();

function inDirectory(cwd: string, legacyWorktree = false, env?: NodeJS.ProcessEnv) {
  return new SessionGit(async (command) => {
    if (legacyWorktree && command.endsWith('worktree list --porcelain -z')) {
      return { stdout: '', stderr: "error: unknown switch `z'", exitCode: 129, timedOut: false, truncated: false };
    }
    const output = spawnSync('/bin/sh', ['-c', command], { cwd, encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env });
    return { stdout: output.stdout, stderr: output.stderr, exitCode: output.status, timedOut: false, truncated: false };
  });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'gate-git-'));
  root = join(directory, 'repo');
  mkdirSync(root);
  git('init', '-b', 'main');
  for (const name of ['staged.txt', 'old.txt']) writeFileSync(join(root, name), 'first\n');
  writeFileSync(join(root, '.gitignore'), 'ignored.txt\n');
  git('add', '.');
  git('-c', 'user.name=Gate Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'Initial');
  mkdirSync(join(root, 'src'));
  session = inDirectory(join(root, 'src'));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

it('lists staged and unstaged changes from a nested session directory, with literal paths and rename diffs', async () => {
  const name = "文档 #% '[123]$.txt ";
  const renamed = 'renamed.txt';
  writeFileSync(join(root, 'staged.txt'), 'staged\n');
  git('add', 'staged.txt');
  writeFileSync(join(root, 'staged.txt'), 'unstaged\n');
  git('mv', 'old.txt', renamed);
  writeFileSync(join(root, name), 'untracked\n');
  writeFileSync(join(root, 'ignored.txt'), 'ignored\n');
  const status = await session.status();
  expect(status).toMatchObject({ root, branch: 'main', truncated: false });
  expect(status!.changes).toEqual(expect.arrayContaining([
    { path: 'staged.txt', index: 'M', worktree: 'M' },
    { path: renamed, originalPath: 'old.txt', index: 'R', worktree: ' ' },
    { path: name, index: '?', worktree: '?' },
  ]));
  expect(status!.changes).toHaveLength(3);
  expect((await session.diff('staged', 'staged.txt')).text).toContain('+staged');
  expect((await session.diff('unstaged', 'staged.txt')).text).toContain('+unstaged');
  expect((await session.diff('staged', renamed, 'old.txt')).text).toContain('rename from old.txt');
  expect((await session.diff('untracked', name)).text).toContain('+untracked');
  await expect(session.diff('untracked', 'ignored.txt')).rejects.toThrow('no longer untracked');
  await expect(session.diff('untracked', '../outside')).rejects.toThrow('relative');
});

it('treats filesystem-boundary non-repository errors as outside a Git working tree regardless of exit code', async () => {
  const boundaryError = 'fatal: not a git repository (or any parent up to mount point /home)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n';
  for (const exitCode of [128, 1, null] as const) {
    const outside = new SessionGit(async () => ({ stdout: '', stderr: boundaryError, exitCode, timedOut: false, truncated: false }));
    expect(await outside.status()).toBeNull();
    expect(await outside.history(undefined, 'all')).toBeNull();
    expect(await outside.worktrees()).toBeNull();
  }
});

it('lists linked worktrees and creates a new branch from HEAD without changing the current branch', async () => {
  const worktree = join(directory, "feature '目录'");
  const head = git('rev-parse', 'HEAD').trim();
  await session.addWorktree('feature/conversation', worktree);
  expect(await session.worktrees()).toMatchObject({ root, worktrees: [
    { path: root, branch: 'main', head }, { path: worktree, branch: 'feature/conversation', head },
  ] });
  expect(await inDirectory(worktree).status()).toMatchObject({ root: worktree, branch: 'feature/conversation' });
  await expect(session.addWorktree('main', worktree)).rejects.toThrow();
  await expect(session.addWorktree('bad..branch', join(directory, 'invalid'))).rejects.toThrow('Invalid branch name');
  expect(git('branch', '--show-current').trim()).toBe('main');
});

it('creates .gate-worktrees with 0700 permissions (including under POSIXLY_CORRECT=1) and rejects symlinks or regular files there', async () => {
  const container = join(directory, '.gate-worktrees');
  const target = join(container, "repo-team-1-abcd '中文'");
  // POSIXLY_CORRECT=1 matches BSD/macOS chmod option parsing (rejecting `chmod 700 -- "$container"`).
  await inDirectory(join(root, 'src'), false, { POSIXLY_CORRECT: '1' }).addWorktree('team/1-abcd', target);
  expect(statSync(container).mode & 0o777).toBe(0o700);
  expect(existsSync(join(target, '.git'))).toBe(true);

  // Regular file occupying .gate-worktrees must fail without modifying the file.
  const fileScratch = mkdtempSync(join(tmpdir(), 'gate-git-file-'));
  try {
    const r = join(fileScratch, 'repo');
    mkdirSync(r);
    execFileSync('git', ['-C', r, 'init', '-b', 'main'], { stdio: 'pipe' });
    writeFileSync(join(r, 'a.txt'), 'a\n');
    execFileSync('git', ['-C', r, 'add', '.'], { stdio: 'pipe' });
    execFileSync('git', ['-C', r, '-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-m', 'init'], { stdio: 'pipe' });
    const occupied = join(fileScratch, '.gate-worktrees');
    writeFileSync(occupied, 'keep me');
    await expect(inDirectory(r).addWorktree('team/1-file', join(occupied, 'repo-team-1-file'))).rejects.toThrow(/file|directory/i);
    expect(statSync(occupied).isFile()).toBe(true);
  } finally {
    rmSync(fileScratch, { recursive: true, force: true });
  }

  // Symlink (existing target or dangling) at .gate-worktrees must fail without writing outside.
  for (const dangling of [false, true]) {
    const linkScratch = mkdtempSync(join(tmpdir(), 'gate-git-link-'));
    try {
      const r = join(linkScratch, 'repo');
      const outside = join(linkScratch, 'outside');
      mkdirSync(r);
      if (!dangling) mkdirSync(outside);
      execFileSync('git', ['-C', r, 'init', '-b', 'main'], { stdio: 'pipe' });
      writeFileSync(join(r, 'a.txt'), 'a\n');
      execFileSync('git', ['-C', r, 'add', '.'], { stdio: 'pipe' });
      execFileSync('git', ['-C', r, '-c', 'user.name=T', '-c', 'user.email=t@e.invalid', 'commit', '-m', 'init'], { stdio: 'pipe' });
      const linked = join(linkScratch, '.gate-worktrees');
      symlinkSync(outside, linked);
      await expect(inDirectory(r).addWorktree('team/1-link', join(linked, 'repo-team-1-link'))).rejects.toThrow(/symbolic link/i);
      expect(existsSync(join(outside, 'repo-team-1-link'))).toBe(false);
    } finally {
      rmSync(linkScratch, { recursive: true, force: true });
    }
  }
});

it('creates a draft branch in place and rejects stale bases for both creation modes', async () => {
  const head = git('rev-parse', 'HEAD').trim();
  const base = { head, branch: 'main' };
  writeFileSync(join(root, 'staged.txt'), 'pending\n');
  git('add', 'staged.txt');
  await session.createBranch('feature/one', base);
  expect(git('branch', '--show-current').trim()).toBe('feature/one');
  expect(git('diff', '--cached')).toContain('+pending');
  await expect(session.createBranch('feature/two', base)).rejects.toThrow('changed');
  await expect(session.addWorktree('feature/two', join(directory, 'two'), base)).rejects.toThrow('changed');
  await expect(session.createBranch('feature/two', { branch: 'feature/one', head: 'a'.repeat(40) })).rejects.toThrow('changed');
  await expect(session.createBranch('-bad', base)).rejects.toThrow('branch name');
  git('checkout', '--detach');
  await session.addWorktree('feature/two', join(directory, 'two'), { head, branch: null });
  expect(git('branch', '--show-current').trim()).toBe('');
  expect(git('rev-parse', 'feature/two').trim()).toBe(head);
});

it('falls back to line-based porcelain when the remote Git lacks worktree -z', async () => {
  const worktree = join(directory, "feature 目录 'quoted'");
  await session.addWorktree('feature/legacy', worktree);
  git('worktree', 'lock', '--reason', 'Keep this worktree', worktree);
  expect(await inDirectory(root, true).worktrees()).toMatchObject({ root, truncated: false, worktrees: [
    { path: root, branch: 'main', locked: false },
    { path: worktree, branch: 'feature/legacy', locked: true },
  ] });
});

it('identifies directories without a working tree', async () => {
  const outside = inDirectory(directory);
  await expect(outside.status()).resolves.toBeNull();
  await expect(outside.worktrees()).resolves.toBeNull();
  await expect(outside.history()).resolves.toBeNull();
});

it('pulls and pushes only the tracked branch and rejects stale or diverged operations', async () => {
  const remote = join(directory, 'remote.git');
  const peer = join(directory, 'peer');
  const terminalGit = (...args: string[]) => execFileSync('git', args, { stdio: 'pipe' }).toString();
  const fromPeer = (...args: string[]) => terminalGit('-C', peer, ...args);
  const remoteHead = () => terminalGit('-C', remote, 'rev-parse', 'refs/heads/review').trim();
  terminalGit('init', '--bare', remote);
  git('remote', 'add', 'origin', remote);
  await expect(session.synchronize('push', 'main', undefined)).rejects.toThrow('Set an upstream');
  git('push', '-u', 'origin', 'main:refs/heads/review');
  terminalGit('clone', '--branch', 'review', remote, peer);
  fromPeer('config', 'user.name', 'Gate Peer'); fromPeer('config', 'user.email', 'peer@example.invalid');
  git('config', 'user.name', 'Gate Test'); git('config', 'user.email', 'test@example.invalid');

  fromPeer('commit', '--allow-empty', '-m', 'Remote update');
  fromPeer('push', 'origin', 'review');
  expect(await session.status()).toMatchObject({ branch: 'main', upstream: 'origin/review' });
  await expect(session.synchronize('pull', 'other', 'origin/review')).rejects.toThrow('branch or upstream changed');
  await expect(session.synchronize('pull', 'main', 'origin/other')).rejects.toThrow('branch or upstream changed');
  expect((await session.synchronize('pull', 'main', 'origin/review')).output).toContain('Fast-forward');
  expect(git('rev-parse', 'HEAD').trim()).toBe(remoteHead());

  git('commit', '--allow-empty', '-m', 'Local update');
  git('tag', '-a', 'local-only', '-m', 'Do not push tag');
  git('config', 'push.followTags', 'true');
  git('config', 'remote.origin.push', 'refs/heads/main:refs/heads/extra');
  expect((await session.synchronize('push', 'main', 'origin/review')).output).toContain('refs/heads/main:refs/heads/review');
  expect(remoteHead()).toBe(git('rev-parse', 'HEAD').trim());
  expect(terminalGit('-C', remote, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/review\n');

  fromPeer('pull', '--ff-only');
  fromPeer('commit', '--allow-empty', '-m', 'Diverging remote update');
  fromPeer('push', 'origin', 'review');
  git('commit', '--allow-empty', '-m', 'Diverging local update');
  git('config', 'pull.rebase', 'true');
  const localBeforePull = git('rev-parse', 'HEAD').trim();
  const remoteBeforePush = remoteHead();
  await expect(session.synchronize('pull', 'main', 'origin/review')).rejects.toThrow('Not possible to fast-forward');
  await expect(session.synchronize('push', 'main', 'origin/review')).rejects.toThrow('failed to push');
  expect(git('rev-parse', 'HEAD').trim()).toBe(localBeforePull);
  expect(remoteHead()).toBe(remoteBeforePush);
});

it('reads the real commit graph with local and remote branches, tags, and a first-parent merge diff', async () => {
  git('config', 'user.name', 'Gate 访客');
  git('config', 'user.email', 'test@example.invalid');
  git('switch', '-c', 'feature/topic');
  writeFileSync(join(root, 'feature.txt'), 'feature branch\n');
  git('add', 'feature.txt'); git('commit', '-m', 'Add topic');
  const topic = git('rev-parse', 'HEAD').trim();
  git('update-ref', 'refs/remotes/origin/topic', topic);
  git('switch', 'main');
  const current = (await session.history(undefined, 'current'))!;
  expect(current.commits.map((commit) => commit.subject)).toEqual(['Initial']);
  expect(current.head).toBe(current.commits[0].hash);
  expect((await session.history(undefined, 'all'))!.commits[0].hash).toBe(topic);
  writeFileSync(join(root, 'main.txt'), 'main branch\n');
  git('add', 'main.txt'); git('commit', '-m', 'Change main');
  const main = git('rev-parse', 'HEAD').trim();
  git('merge', '--no-ff', 'feature/topic', '-m', 'Merge topic');
  git('tag', '-a', 'v1.0', '-m', 'Tag the merge');

  const history = await session.history();
  expect((await session.history(undefined, 'current'))!.commits).toEqual(history!.commits);
  expect(history).toMatchObject({ root, nextCursor: null, truncated: false });
  const merge = history!.commits[0];
  expect(merge).toMatchObject({ subject: 'Merge topic', author: 'Gate 访客', parents: [main, topic] });
  expect(merge.refs).toEqual(expect.arrayContaining([{ kind: 'head', name: 'HEAD' }, { kind: 'branch', name: 'main' }, { kind: 'tag', name: 'v1.0' }]));
  expect(history!.commits.find((commit) => commit.hash === topic)?.refs).toEqual(expect.arrayContaining([
    { kind: 'branch', name: 'feature/topic' }, { kind: 'remote', name: 'origin/topic' },
  ]));
  for (const [index, commit] of history!.commits.entries()) {
    for (const parent of commit.parents) expect(history!.commits.findIndex((row) => row.hash === parent)).toBeGreaterThan(index);
  }
  const diff = await session.commitDiff(merge.hash);
  expect(diff.text).toContain('+feature branch');
  expect((await session.commitDiff(history!.commits.at(-1)!.hash)).text).toContain('+first');
  await expect(session.commitDiff('HEAD')).rejects.toThrow('valid Git commit');
});

it('pages a stable graph and rejects an older cursor after the refs change', async () => {
  git('config', 'user.name', 'Gate Test'); git('config', 'user.email', 'test@example.invalid');
  for (let number = 1; number <= 52; number++) git('commit', '--allow-empty', '-m', `Commit ${number}`);
  const first = (await session.history())!;
  expect(first.commits).toHaveLength(50);
  await expect(session.history(first.nextCursor, 'current')).rejects.toThrow('Git history changed');
  await expect(session.history(undefined, '--all')).rejects.toThrow('Invalid Git history scope');
  const second = (await session.history(first.nextCursor!))!;
  expect(second.commits.map(({ subject }) => subject)).toEqual(['Commit 2', 'Commit 1', 'Initial']);
  expect(second.nextCursor).toBeNull();
  git('update-ref', 'refs/remotes/origin/main', second.commits[0].hash);
  await expect(session.history(first.nextCursor)).rejects.toThrow('Git history changed');
});

it('returns an empty graph for an unborn repository', async () => {
  const empty = join(directory, 'empty');
  execFileSync('git', ['init', '-b', 'main', empty]);
  await expect(inDirectory(empty).history()).resolves.toEqual({ root: empty, scope: 'all', head: null, commits: [], nextCursor: null, truncated: false });
  git('switch', '--orphan', 'unborn');
  await expect(session.history(undefined, 'current')).resolves.toMatchObject({ head: null, commits: [] });
  expect((await session.history())!.commits).toHaveLength(1);
});
