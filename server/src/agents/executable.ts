import { posix } from 'node:path';
import type { Client } from 'ssh2';
import { execRemote, quote } from '../ssh.js';

export interface Executable {
  file: string;
  path: string;
}

const shell = (script: string, interactive = false) =>
  `"$SHELL" ${interactive ? '-ilc' : '-lc'} ${quote(`sh -c ${quote(script)}`)}`;

async function lookup(ssh: Client, names: string[], interactive: boolean, defaults?: Map<string, Executable>) {
  const checks = (kind: string) => names.map((name, index) =>
    `file=$(command -v ${quote(name)}) && [ -f "$file" ] && [ -x "$file" ] && printf 'gate-${kind}-${index}:%s\\0' "$file"`);
  // A vendor installer may have just added a directory to a profile that SSH never sources.
  // Record these candidates separately so both shell PATHs take precedence.
  const fallback = defaults ? `
    export PATH="$HOME/.local/bin:$HOME/.opencode/bin:\${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/bin"
    ${checks('default').join(' || :\n')} || :` : '';
  const script = `printf '\\0gate-path:%s\\0' "$PATH"\n${checks('tool').join(' || :\n')} || :${fallback}`;
  const output = await execRemote(ssh, shell(script, interactive), interactive ? 5_000 : 10_000);
  const records = new Map(output.split('\0').filter((record) => record.startsWith('gate-')).map((record) => {
    const separator = record.indexOf(':');
    return [record.slice(0, separator), record.slice(separator + 1)] as const;
  }));
  const path = records.get('gate-path');
  const result = new Map<string, Executable>();
  if (path !== undefined) {
    names.forEach((name, index) => {
      const file = records.get(`gate-tool-${index}`);
      if (file) result.set(name, { file, path });
      const alternate = records.get(`gate-default-${index}`);
      if (alternate && !name.includes('/')) defaults?.set(name, { file: alternate, path });
    });
  }
  return result;
}

// Agents run user commands through their own shell tools, so give them the PATH of an interactive login shell
// (where version managers such as nvm usually initialize), like the Gate terminal. Falls back to the login PATH.
export async function interactivePath(ssh: Client) {
  const output = await execRemote(ssh, shell(`printf '\\0gate-path:%s\\0' "$PATH"`, true), 5_000).catch(() => '');
  return output.split('\0').find((record) => record.startsWith('gate-path:'))?.slice('gate-path:'.length);
}

export function mergePath(...paths: (string | undefined)[]) {
  return [...new Set(paths.filter((path): path is string => !!path).flatMap((path) => path.split(':')).filter(Boolean))].join(':');
}

export async function resolveTools(ssh: Client, names: string[]) {
  if (!names.length) return new Map<string, Executable>();
  const defaults = new Map<string, Executable>();
  const found = await lookup(ssh, names, false, defaults);
  const missing = names.filter((name) => !found.has(name) && !name.startsWith('/'));
  if (missing.length) {
    // Keep the login results when an interactive shell requires a terminal or fails to initialize.
    const fallback = await lookup(ssh, missing, true).catch(() => new Map<string, Executable>());
    for (const [name, executable] of fallback) found.set(name, executable);
  }
  for (const [name, cli] of defaults) if (!found.has(name)) found.set(name, cli);
  return found;
}

export async function resolveTool(ssh: Client, name: string, runtime?: string) {
  const resolved = await resolveTools(ssh, runtime ? [...new Set([name, runtime])] : [name]);
  const found = resolved.get(name);
  if (found) {
    const dependency = runtime ? resolved.get(runtime) : undefined;
    return dependency ? { ...found, path: `${posix.dirname(dependency.file)}:${found.path}` } : found;
  }
  throw new Error(`Could not find an executable for "${name}" on the remote SSH account. Set its absolute path in server settings.`);
}

export function toolShell(executable: Executable, script: string) {
  // Carry the selected PATH into a non-interactive launch, including runtimes such as Node.
  const path = quote(`${posix.dirname(executable.file)}:${executable.path}`);
  return shell(`export PATH=${path}\n${script}`);
}

export function toolCommand(executable: Executable, args: string[], cwd?: string) {
  const enter = cwd === undefined ? '' : `cd -- ${quote(cwd)} || exit $?\n`;
  return toolShell(executable, `${enter}exec ${[executable.file, ...args].map(quote).join(' ')}`);
}
