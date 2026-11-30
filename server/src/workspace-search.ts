import { posix } from 'node:path';
import { quote } from './ssh.js';
import type { ShellResult, WorkspaceMatch, WorkspaceSearch } from './types.js';

const limit = 60;

export async function searchWorkspace(
  shell: (command: string) => Promise<ShellResult>, mode: unknown, query: unknown,
): Promise<WorkspaceSearch> {
  if (mode !== 'files' && mode !== 'text') throw new Error('Invalid workspace search mode');
  if (typeof query !== 'string' || !query.trim() || query.length > 200 || /[\0\r\n]/.test(query)) {
    throw new Error('Enter a search of 1 to 200 characters.');
  }
  const pattern = quote(query.trim());
  const rg = 'rg --no-config --hidden --glob \'!.git\'';
  const result = await shell(`export LC_ALL=C
# Gate workspace search
root=$(git rev-parse --show-toplevel 2>/dev/null) || root=''
cd -- "\${root:-$PWD}" || exit $?
printf '\\0%s\\0' "$PWD"
if command -v rg >/dev/null 2>&1; then
  printf 'rg\\0'
  ${mode === 'files'
    ? `${rg} --files --null . | rg --no-config --null-data --fixed-strings --ignore-case --max-count ${limit + 1} -e ${pattern}`
    : `${rg} --color=never --no-heading --with-filename --null --line-number --fixed-strings --ignore-case --max-count ${limit + 1} --max-columns 600 --max-filesize 1M -e ${pattern} .`}
elif [ -n "$root" ]; then
  printf 'git\\0'
  ${mode === 'files' ? 'git ls-files --cached --others --exclude-standard -z'
    : `git -c grep.column=false grep --null --line-number --untracked --exclude-standard --no-color -I -i -F -e ${pattern} -- .`}
else
  printf '%s\\n' 'Workspace search outside a Git repository requires ripgrep on the session server.' >&2
  exit 2
fi`);
  if (result.error || result.timedOut || (result.exitCode !== 0 && result.exitCode !== 1)) {
    throw new Error(result.error || (result.timedOut ? 'Workspace search timed out.' : result.stderr.trim() || 'Workspace search failed.'));
  }

  // Shell startup may print banners. Paths and engine are framed with NULs, including names with spaces.
  const [, root, engine, ...output] = result.stdout.split('\0');
  if (!root?.startsWith('/') || (engine !== 'rg' && engine !== 'git')) throw new Error('Invalid workspace search response.');
  const matches: WorkspaceMatch[] = [];
  const term = query.trim().toLowerCase();
  const seen = new Set<string>();
  const push = (name: string, location?: { line: number; text: string }) => {
    const path = posix.resolve(root, name);
    const relativePath = posix.relative(root, path);
    if (!relativePath || relativePath === '..' || relativePath.startsWith('../') || /[\r\n]/.test(path) || path.length > 4096) return;
    if (!location && (!relativePath.toLowerCase().includes(term) || seen.has(path))) return;
    seen.add(path);
    matches.push({ path, relativePath, ...location });
  };
  if (mode === 'files') {
    for (const name of output.slice(0, -1)) {
      push(name);
      if (matches.length > limit) break;
    }
  } else {
    // Each match is path + line + source. Git separates the line with NUL, ripgrep with a colon.
    const records = /([^\0]+)\0([1-9]\d*)[\0:]([^\n]*)\n/g;
    for (const [, name, line, source] of output.join('\0').matchAll(records)) {
      // Ripgrep can emit a placeholder for lines over max-columns. Keep previews readable.
      push(name, { line: Number(line), text: source.trim().slice(0, 300) });
      if (matches.length > limit) break;
    }
  }
  return { root, matches: matches.slice(0, limit), truncated: result.truncated || matches.length > limit };
}
