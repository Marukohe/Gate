import { spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SessionGit } from '../session-git.js';

let directory: string;
let root: string;
let session: SessionGit;
const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' }).toString();

function inDirectory(cwd: string) {
  return new SessionGit(async (command) => {
    const output = spawnSync('/bin/sh', ['-c', command], { cwd, encoding: 'utf8' });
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

it('identifies directories without a working tree', async () => {
  const outside = inDirectory(directory);
  await expect(outside.status()).resolves.toBeNull();
  await expect(outside.worktrees()).resolves.toBeNull();
});
