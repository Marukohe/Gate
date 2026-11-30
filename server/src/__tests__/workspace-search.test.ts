import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { searchWorkspace } from '../workspace-search.js';

it('searches the worktree from a nested directory and keeps literal paths and line numbers', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gate-search-')));
  const cwd = join(root, 'src');
  const bin = join(root, 'bin');
  const git = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const name = "src/文档 #1 'test'.ts";
  const query = "Quote 'Test' \$HOME [literal]";
  try {
    mkdirSync(cwd);
    mkdirSync(bin);
    symlinkSync(git, join(bin, 'git'));
    execFileSync(git, ['init', '-q', root]);
    writeFileSync(join(root, '.gitignore'), 'ignored/\nbin/\n');
    writeFileSync(join(root, name), `// source\n${query}\n`);
    mkdirSync(join(root, 'ignored'));
    writeFileSync(join(root, 'ignored', 'hidden.ts'), query);
    writeFileSync(join(root, 'tracked.txt'), `${query}\n`);
    execFileSync(git, ['-C', root, 'add', '--', 'tracked.txt']);

    for (const PATH of [bin, process.env.PATH]) {
      const search = (mode: 'files' | 'text', query: string) => searchWorkspace(async (command) => {
        const output = spawnSync('/bin/sh', ['-c', command], { cwd, encoding: 'utf8', env: { ...process.env, PATH } });
        return { stdout: `Welcome\n${output.stdout}`, stderr: output.stderr, exitCode: output.status, timedOut: false, truncated: false };
      }, mode, query);
      await expect(search('files', "#1 'TEST'")).resolves.toEqual({
        root, matches: [{ path: join(root, name), relativePath: name }], truncated: false,
      });
      const { matches } = await search('text', query.toLowerCase());
      expect(matches).toHaveLength(2);
      expect(matches).toEqual(expect.arrayContaining([
        { path: join(root, name), relativePath: name, line: 2, text: query },
        { path: join(root, 'tracked.txt'), relativePath: 'tracked.txt', line: 1, text: query },
      ]));
      await expect(search('text', 'no results')).resolves.toMatchObject({ matches: [] });
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
