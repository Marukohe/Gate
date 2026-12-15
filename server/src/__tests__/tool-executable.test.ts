import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Client } from 'ssh2';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as transport from '../ssh.js';
import { interactiveProxyEnv, resolveTool, resolveTools, toolCommand } from '../agents/executable.js';

const ssh = {} as Client;
let fixture: string;
let env: NodeJS.ProcessEnv;
let login: string;
let interactive: string;

const run = (command: string) => execFileSync('/bin/sh', ['-c', command], { env, encoding: 'utf8' }).trim();
function executable(file: string, script: string) {
  writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

beforeEach(() => {
  fixture = mkdtempSync(path.join(tmpdir(), 'gate-tool-test-'));
  login = path.join(fixture, 'login');
  interactive = path.join(fixture, "interactive bin's");
  const runtime = path.join(fixture, 'runtime');
  const system = path.join(fixture, 'system');
  for (const dir of [login, interactive, runtime, system]) mkdirSync(dir);
  symlinkSync('/bin/sh', path.join(system, 'sh'));
  const remoteShell = path.join(fixture, 'shell');
  executable(remoteShell, `
    if [ "$1" = '-ilc' ]; then
      [ "$REQUIRE_TTY" -eq 0 ] || exit 1
      printf 'Interactive startup output\\n'
      PATH="$INTERACTIVE_BIN:$RUNTIME_BIN:$PATH"
      [ -n "$ILC_HTTPS_PROXY" ] && export https_proxy="$ILC_HTTPS_PROXY"
      [ -n "$ILC_ALL_PROXY" ] && export ALL_PROXY="$ILC_ALL_PROXY"
    elif [ "$1" = '-ic' ]; then
      [ "$REQUIRE_TTY" -eq 0 ] || exit 1
      printf 'Interactive bashrc output\\n'
      [ -n "$IC_HTTP_PROXY" ] && export http_proxy="$IC_HTTP_PROXY"
      [ -n "$IC_NO_PROXY" ] && export no_proxy="$IC_NO_PROXY"
    else
      PATH="$LOGIN_BIN:$PATH"
      [ -n "$LC_HTTPS_PROXY" ] && export HTTPS_PROXY="$LC_HTTPS_PROXY"
    fi
    export PATH
    exec sh -c "$2"`);
  executable(path.join(login, 'agy'), 'exit 0');
  executable(path.join(interactive, 'codex'), 'exec gate-test-runtime "$@"');
  executable(path.join(runtime, 'gate-test-runtime'), 'printf "%s\\n" "$@"');
  env = { PATH: system, SHELL: remoteShell, LOGIN_BIN: login, INTERACTIVE_BIN: interactive, RUNTIME_BIN: runtime, REQUIRE_TTY: '0' };
  vi.spyOn(transport, 'execRemote').mockImplementation(async (_ssh, command) => run(command));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(fixture, { recursive: true, force: true });
});

it('finds terminal-only tools and carries their runtime PATH into clean native launches', async () => {
  const tools = await resolveTools(ssh, ['agy', 'codex']);
  expect(tools.get('agy')?.file).toBe(path.join(login, 'agy'));
  expect(tools.get('codex')?.file).toBe(path.join(interactive, 'codex'));
  expect(transport.execRemote).toHaveBeenCalledTimes(2);
  expect(run(toolCommand(tools.get('codex')!, ['app-server', 'daemon', 'version']))).toBe('app-server\ndaemon\nversion');
});

it('uses a configured absolute executable without opening an interactive shell', async () => {
  const tool = await resolveTool(ssh, path.join(login, 'agy'));
  expect(tool.file).toBe(path.join(login, 'agy'));
  expect(transport.execRemote).toHaveBeenCalledTimes(1);
});

it('finds a terminal-only runtime for an executable already on the login PATH', async () => {
  executable(path.join(login, 'pi'), 'exec gate-test-runtime "$@"');
  const tool = await resolveTool(ssh, 'pi', 'gate-test-runtime');
  expect(tool.file).toBe(path.join(login, 'pi'));
  expect(run(toolCommand(tool, ['--mode', 'rpc'], fixture))).toBe('--mode\nrpc');
});

it('keeps login tools when interactive startup fails and offers a path for missing tools', async () => {
  env.REQUIRE_TTY = '1';
  const tools = await resolveTools(ssh, ['agy', 'gate-tool-not-on-path']);
  expect([...tools.keys()]).toEqual(['agy']);
  await expect(resolveTool(ssh, 'gate-tool-not-on-path')).rejects.toThrow('Set its absolute path in server settings.');
});

it('checks installer defaults only after both shell paths and respects explicit paths', async () => {
  const bin = path.join(fixture, 'agent/bin');
  mkdirSync(bin, { recursive: true });
  executable(path.join(bin, 'codex'), 'exit 0');
  executable(path.join(bin, 'claude'), 'exit 0');
  env.PI_CODING_AGENT_DIR = path.join(fixture, 'agent');
  const tools = await resolveTools(ssh, ['codex', 'claude', '/missing/claude']);
  expect(tools.get('codex')?.file).toBe(path.join(interactive, 'codex'));
  expect(tools.get('claude')?.file).toBe(path.join(bin, 'claude'));
  expect(tools.has('/missing/claude')).toBe(false);
});

it('reads proxy environment variables from interactive login, interactive non-login, and login fallback shells', async () => {
  env.ILC_HTTPS_PROXY = 'http://127.0.0.1:7890';
  env.ILC_ALL_PROXY = 'socks5://127.0.0.1:7891';
  expect(await interactiveProxyEnv(ssh)).toEqual({
    https_proxy: 'http://127.0.0.1:7890',
    ALL_PROXY: 'socks5://127.0.0.1:7891',
  });

  // When -ilc has no proxy (e.g. bash ~/.profile does not source ~/.bashrc), fall back to -ic.
  delete env.ILC_HTTPS_PROXY;
  delete env.ILC_ALL_PROXY;
  env.IC_HTTP_PROXY = 'http://proxy.internal:8080';
  env.IC_NO_PROXY = 'localhost,127.0.0.1';
  expect(await interactiveProxyEnv(ssh)).toEqual({
    http_proxy: 'http://proxy.internal:8080',
    no_proxy: 'localhost,127.0.0.1',
  });

  // When interactive startup fails without a TTY, fall back to plain login shell -lc.
  env.REQUIRE_TTY = '1';
  env.LC_HTTPS_PROXY = 'http://login-proxy:3128';
  expect(await interactiveProxyEnv(ssh)).toEqual({
    HTTPS_PROXY: 'http://login-proxy:3128',
  });
});
