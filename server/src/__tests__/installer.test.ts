import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Client } from 'ssh2';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { platformKey } from '../node-release.js';
import { createDb } from '../db.js';
import { createAgentService } from '../agents/registry.js';
import { AgentService } from '../agents/service.js';
import type { AgentBackend } from '../agents/backend.js';
import { codexAdapter } from '../agents/codex/index.js';
import { claudeAdapter } from '../agents/claude/index.js';
import { clearReleaseCache, installationScript, isNewerVersion } from '../agents/install-package.js';
import { ToolManager } from '../agents/installer.js';
import * as transport from '../ssh.js';
import * as executables from '../agents/executable.js';

beforeEach(() => {
  vi.spyOn(transport, 'connectSsh').mockResolvedValue({ end: vi.fn() } as unknown as Client);
  vi.spyOn(executables, 'interactiveProxyEnv').mockResolvedValue({});
});
afterEach(() => {
  clearReleaseCache();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const settings = { name: 'Dev', host: 'dev', username: 'me', port: 22, authType: 'privateKey' as const };
const binary = (file: string) => ({ file, path: '/bin' });
const loginResult = (output: string, code = 0) => `\0${output}\0${code}`;

it('runs each vendor script in its recommended shell without changing the destination', () => {
  const agents = createAgentService();
  try {
    const expected = new Map([
      ['codex', 'sh https://chatgpt.com/codex/install.sh'],
      ['agy', 'bash https://antigravity.google/cli/install.sh'],
      ['opencode', 'bash https://opencode.ai/v2/install'],
      ['pi', 'sh https://pi.dev/install.sh'],
      ['claude', 'bash https://claude.ai/install.sh'],
      ['qoder', 'bash https://qoder.com/install'],
    ]);
    for (const { tool, installer } of agents.adapters) {
      if (!installer) continue;
      const script = installationScript('linux-x64', installer, { main: true });
      const fixture = `
        node() { return 0; }
        npm() { return 0; }
        curl() { printf '%s' "$4" > "$6"; }
        sh() { printf 'sh '; cat "$1"; }
        bash() { printf 'bash '; cat "$1"; }
      `;
      expect(execFileSync('/bin/sh', ['-c', fixture + script], { encoding: 'utf8' })).toBe(expected.get(tool.id));
      expect(script).not.toContain('.gate/tools');
      expected.delete(tool.id);
    }
    expect(expected.size).toBe(0);
  } finally { agents.close(); }
});

it('rechecks the default location after installing and attaches the verified CLI', async () => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  try {
    const account = db.saveSshAccount(settings, new Map());
    const manager = new ToolManager(db, agents);
    const file = '/home/me/.opencode/bin/opencode';
    vi.spyOn(executables, 'resolveTools').mockResolvedValueOnce(new Map())
      .mockResolvedValueOnce(new Map([['opencode', binary(file)]]));
    const remote = vi.spyOn(transport, 'execRemote').mockResolvedValueOnce('Linux x86_64')
      .mockResolvedValueOnce('').mockResolvedValueOnce('v2.4.4');
    const job = manager.start(account.id, 'opencode', 'install');
    await vi.waitFor(() => expect(job.phase).toBe('done'));
    expect(remote.mock.calls[1][1]).toContain('https://opencode.ai/v2/install');
    expect(remote.mock.calls[2][1]).toContain(file);
    expect(db.listServers().find(s => s.tool === 'opencode')?.executablePath).toBe(file);
  } finally { agents.close(); db.close(); }
});

it('installs Claude Code with its vendor script, attaches the CLI and serializes installs per account', async () => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  try {
    const account = db.saveSshAccount(settings, new Map());
    const manager = new ToolManager(db, agents);
    const file = '/home/me/.local/bin/claude';
    vi.spyOn(executables, 'resolveTools').mockResolvedValueOnce(new Map())
      .mockResolvedValueOnce(new Map([['claude', binary(file)]]));
    const remote = vi.spyOn(transport, 'execRemote').mockResolvedValueOnce('Linux x86_64')
      .mockResolvedValueOnce('').mockResolvedValueOnce('2.1.0 (Claude Code)');
    expect(() => manager.start(account.id, 'custom', 'install')).toThrow('Unsupported tool');
    expect(() => manager.start(account.id, 'claude', 'run')).toThrow('Invalid tool action');
    const job = manager.start(account.id, 'claude', 'install');
    expect(() => manager.start(account.id, 'pi', 'install')).toThrow('in progress');
    await vi.waitFor(() => expect(job.phase).toBe('done'));
    expect(manager.catalog(account.id).find(tool => tool.id === 'claude')?.job).toEqual(job);
    expect(remote.mock.calls[1][1]).toContain('https://claude.ai/install.sh');
    expect(remote.mock.calls[1][1]).not.toContain('claude-agent-acp');
    expect(db.listServers().find(s => s.tool === 'claude')).toMatchObject({ sshAccountId: account.id, executablePath: file });
  } finally { agents.close(); db.close(); }
});

it.each(['0.173.0', '0.172.0'])('checks the actual Codex version after an in-place update to %s', async after => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  try {
    const account = db.saveSshAccount(settings, new Map([['codex', 'codex']]));
    const manager = new ToolManager(db, agents);
    const file = '/home/me/.local/bin/codex';
    vi.spyOn(executables, 'resolveTools').mockResolvedValue(new Map([['codex', binary(file)]]));
    vi.stubGlobal('fetch', async () => Response.json({ version: '0.173.0' }));
    const remote = vi.spyOn(transport, 'execRemote').mockResolvedValueOnce('Darwin arm64')
      .mockResolvedValueOnce('0.172.0').mockResolvedValueOnce('').mockResolvedValueOnce(after);
    const job = manager.start(account.id, 'codex', 'update');
    await vi.waitFor(() => expect(job.phase).toBe(after === '0.173.0' ? 'done' : 'failed'));
    const command = remote.mock.calls[2][1];
    expect(command).toContain(file);
    expect(command).not.toContain('install.sh');
    expect(command).not.toContain('.gate/tools');
    execFileSync('/bin/sh', ['-n', '-c', command]);
  } finally { agents.close(); db.close(); }
});

it('keeps the previous connection and redacts installer failures on update', async () => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  try {
    const account = db.saveSshAccount(settings, new Map([['pi', 'pi']]));
    const manager = new ToolManager(db, agents);
    vi.spyOn(executables, 'resolveTools').mockResolvedValue(new Map([['pi', binary('/bin/pi')]]));
    vi.stubGlobal('fetch', async () => Response.json({ version: '1.7.0' }));
    vi.spyOn(transport, 'execRemote').mockResolvedValueOnce('Linux aarch64').mockResolvedValueOnce('1.6.0')
      .mockRejectedValueOnce(new Error('private installer output'));
    const job = manager.start(account.id, 'pi', 'update');
    await vi.waitFor(() => expect(job.phase).toBe('failed'));
    expect(job.error).not.toContain('private');
    expect(db.listServers().find(s => s.tool === 'pi')?.executablePath).toBe('pi');
    expect(manager.busy).toBe(false);
  } finally { agents.close(); db.close(); }
});

it.each([
  ['[]', false],
  ['[{"connections":[{}]}]', true],
  ['Unsupported format', undefined],
] as const)('distinguishes OpenCode provider status (%s) from a missing CLI during setup', async (output, signedIn) => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  try {
    const account = db.saveSshAccount(settings, new Map([['codex', 'codex']]));
    const manager = new ToolManager(db, agents);
    vi.spyOn(executables, 'resolveTools').mockResolvedValue(new Map([['opencode', binary('/bin/opencode')]]));
    vi.spyOn(transport, 'execRemote').mockImplementation(async (_ssh, command) => {
      if (command === 'uname -sm') return 'Darwin arm64';
      if (command.includes('--version')) return 'opencode v2.4.4';
      return loginResult(output);
    });
    const release = vi.fn();
    vi.stubGlobal('fetch', release);
    const { tools } = await manager.inventory(account.id, true);
    expect(tools.find(tool => tool.id === 'opencode')).toMatchObject({ state: 'installed', version: '2.4.4', signedIn });
    expect(tools.find(tool => tool.id === 'pi')?.state).toBe('missing');
    expect(tools.some(tool => tool.id === 'codex')).toBe(false);
    expect(release).not.toHaveBeenCalled();
  } finally { agents.close(); db.close(); }
});

it('keeps a newer local OpenCode even when an outdated client requests an update', async () => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  try {
    const account = db.saveSshAccount(settings, new Map([['opencode', 'opencode']]));
    const manager = new ToolManager(db, agents);
    vi.spyOn(executables, 'resolveTools').mockResolvedValue(new Map([['opencode', binary('/bin/opencode')]]));
    vi.stubGlobal('fetch', async () => Response.json({ version: '1.19.6' }));
    const remote = vi.spyOn(transport, 'execRemote').mockImplementation(async (_ssh, command) =>
      command === 'uname -sm' ? 'Linux x86_64' : 'opencode v2.4.3');
    const { tools } = await manager.inventory(account.id);
    const tool = tools.find(tool => tool.id === 'opencode');
    expect(tool?.version).toBe('2.4.3');
    expect(tool?.latest).toBeUndefined();
    const job = manager.start(account.id, 'opencode', 'update');
    await vi.waitFor(() => expect(job.phase).toBe('failed'));
    expect(remote.mock.calls.some(([, command]) => command.includes('npm install'))).toBe(false);
    expect(db.getServer(tool!.connectionId!)?.executablePath).toBe('opencode');
  } finally { agents.close(); db.close(); }
});

it('preserves account preferences and rejects stale activation after edits', () => {
  const db = createDb(':memory:');
  try {
    const account = db.saveSshAccount(settings, new Map());
    const id = db.attachInstalledTool(account, 'codex', '/first');
    const original = db.getServer(id)!;
    db.setExcludedDirectories(id, ['/hidden']);
    expect(db.attachInstalledTool(account, 'codex', '/second', original)).toBe(id);
    expect(db.getVisibility(id).excludedDirectories).toEqual(['/hidden']);
    expect(() => db.attachInstalledTool(account, 'codex', '/stale', original)).toThrow('settings changed');
    db.updateServer(account.id, { username: 'other' });
    expect(() => db.attachInstalledTool(account, 'pi', '/stale')).toThrow('account changed');
    expect(platformKey('Darwin', 'arm64')).toBe('darwin-arm64');
    expect(() => platformKey('Linux', 'riscv64')).toThrow('Install requires');
  } finally { db.close(); }
});

it('compares strict SemVer and enriches cached account tool versions from main Gate release cache', async () => {
  expect(isNewerVersion('0.10.0', '0.9.9')).toBe(true);
  expect(isNewerVersion('1.2.3', '1.2.3')).toBe(false);
  expect(isNewerVersion('1.2.3-beta.1', '1.2.3')).toBe(false);
  const db = createDb(':memory:');
  const agents = createAgentService();
  try {
    const localAccount = db.ensureLocalAccount('LocalBox', 'me');
    db.attachInstalledTool(localAccount, 'codex', '/usr/local/bin/codex');
    db.attachInstalledTool(localAccount, 'claude', '/usr/local/bin/claude');
    const manager = new ToolManager(db, agents);
    vi.spyOn(executables, 'resolveTools').mockResolvedValue(new Map([
      ['/usr/local/bin/codex', binary('/usr/local/bin/codex')],
      ['/usr/local/bin/claude', binary('/usr/local/bin/claude')],
    ]));
    vi.spyOn(transport, 'execRemote').mockImplementation(async (_ssh, command) => {
      if (command === 'uname -sm') return 'Linux x86_64';
      if (command.includes('codex')) return 'codex-cli 0.171.0';
      if (command.includes('claude')) return '2.1.337 (Claude Code)';
      return '';
    });
    const revBefore = manager.version();
    await manager.probeInstalled();
    expect(manager.version()).toBeGreaterThan(revBefore);
    const catalog = manager.catalog(localAccount.id);
    expect(catalog.find(t => t.id === 'codex')).toMatchObject({ version: '0.171.0', platform: 'linux-x64' });
    expect(catalog.find(t => t.id === 'claude')).toMatchObject({ version: '2.1.337', platform: 'linux-x64' });

    vi.stubGlobal('fetch', async (url: string | URL) => {
      const target = String(url);
      if (target.includes('@openai/codex')) return Response.json({ version: '0.175.0' });
      if (target.includes('@anthropic-ai/claude-code')) return Response.json({ version: '2.1.337' });
      return Response.json({ version: '1.0.0' });
    });
    await manager.refreshLatestReleases(catalog, true);
    const enriched = manager.enrichTools(catalog)!;
    expect(enriched.find(t => t.id === 'codex')?.latest).toBe('0.175.0');
    expect(enriched.find(t => t.id === 'claude')?.latest).toBeUndefined();
  } finally { agents.close(); db.close(); }
});

it('resolves native claude instead of legacy claude-agent-acp during inventory and updates', async () => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  try {
    const account = db.saveSshAccount(settings, new Map([['claude', 'claude-agent-acp']]));
    const manager = new ToolManager(db, agents);
    const resolveSpy = vi.spyOn(executables, 'resolveTools').mockResolvedValue(new Map([['claude', binary('/home/me/.local/bin/claude')]]));
    vi.stubGlobal('fetch', async () => Response.json({ version: '2.1.347' }));
    vi.spyOn(transport, 'execRemote').mockImplementation(async (_ssh, command) => {
      if (command === 'uname -sm') return 'Darwin arm64';
      if (command.includes('auth') && command.includes('status')) return loginResult('{"loggedIn":true}');
      return '2.1.333 (Claude Code)';
    });
    const inv = await manager.inventory(account.id);
    expect(resolveSpy).toHaveBeenCalledWith(expect.anything(), expect.arrayContaining(['claude']));
    expect(resolveSpy.mock.calls[0][1]).not.toContain('claude-agent-acp');
    expect(inv.tools.find(t => t.id === 'claude')).toMatchObject({ version: '2.1.333', latest: '2.1.347', state: 'installed' });
  } finally { agents.close(); db.close(); }
});

it('detects Antigravity login via login --status and Pi login via --list-models', async () => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  try {
    const account = db.saveSshAccount(settings, new Map());
    const manager = new ToolManager(db, agents);
    vi.spyOn(executables, 'resolveTools').mockResolvedValue(new Map([
      ['agy', binary('/home/me/.local/bin/agy')],
      ['pi', binary('/home/me/.local/bin/pi')],
    ]));
    vi.spyOn(transport, 'execRemote').mockImplementation(async (_ssh, command) => {
      if (command === 'uname -sm') return 'Linux x86_64';
      if (command.includes('agy') && command.includes('--version')) return '1.5.31';
      if (command.includes('agy') && command.includes('--status')) return loginResult('Signed in');
      if (command.includes('pi') && command.includes('--version')) return '1.10.0';
      if (command.includes('pi') && command.includes('--list-models')) return loginResult('provider  model\ndeepseek  deepseek-flash');
      return '';
    });
    const inv = await manager.inventory(account.id, true);
    expect(inv.tools.find(t => t.id === 'agy')).toMatchObject({ state: 'installed', version: '1.5.31', signedIn: true });
    expect(inv.tools.find(t => t.id === 'pi')).toMatchObject({ state: 'installed', version: '1.10.0', signedIn: true });

    vi.spyOn(transport, 'execRemote').mockImplementation(async (_ssh, command) => {
      if (command === 'uname -sm') return 'Linux x86_64';
      if (command.includes('agy') && command.includes('--version')) return '1.5.31';
      if (command.includes('agy') && command.includes('--status')) return loginResult('Not signed in', 1);
      if (command.includes('pi') && command.includes('--version')) return '1.10.0';
      if (command.includes('pi') && command.includes('--list-models')) return loginResult('No models available. Use /login to log into a provider.');
      return '';
    });
    const signedOut = await manager.inventory(account.id, true);
    expect(signedOut.tools.find(t => t.id === 'agy')).toMatchObject({ state: 'signin', signedIn: false });
    expect(signedOut.tools.find(t => t.id === 'pi')).toMatchObject({ state: 'installed', signedIn: false });
  } finally { agents.close(); db.close(); }
});

it('checks logins independently of live connections and keeps failed probes unknown', async () => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  const dir = mkdtempSync(join(tmpdir(), 'gate-login-'));
  try {
    const files = new Map(['claude', 'qodercli', 'codex', 'opencode', 'pi'].map(name => [name, binary(join(dir, name))]));
    const account = db.saveSshAccount(settings, new Map([...files.keys()].map(name => [name === 'qodercli' ? 'qoder' : name, name])));
    const servers = db.listServers().filter(server => server.tool !== 'ssh')
      .map(server => ({ ...server, state: 'connected' as const, sessions: [], hasMore: false, supportsUsage: true }));
    vi.spyOn(agents, 'monitor').mockReturnValue({ servers });
    const reconnect = vi.spyOn(agents, 'signedIn');
    vi.spyOn(executables, 'resolveTools').mockResolvedValue(files);
    vi.stubGlobal('fetch', async () => Response.json({ version: '2.1.333' }));
    const shell = join(dir, 'shell');
    writeFileSync(shell, `#!/bin/sh
if [ "$1" = -ilc ]; then
  echo "Welcome"
  if [ "$MODE" = interactive ]; then export MODE=in; fi
  if [ "$MODE" = external ]; then export OPENAI_API_KEY=test-secret; fi
fi
exec /bin/sh -c "$2"
`, { mode: 0o700 });
    for (const { file } of files.values()) writeFileSync(file, `#!/bin/sh
if [ "$1" = --version ]; then echo 2.1.333; exit; fi
if [ "$MODE" = error ]; then echo "Read failed" >&2; exit 1; fi
case "$*" in
  "auth status") if [ "$MODE" = in ]; then echo '{"loggedIn":true}'; else echo '{"loggedIn":false}'; exit 1; fi ;;
  "status --output json") if [ "$MODE" = in ]; then echo '{"logged_in":true}'; else echo '{"logged_in":false}'; fi ;;
  "login status") if [ "$MODE" = in ]; then exit 0; else echo "Not logged in" >&2; exit 1; fi ;;
  "auth list --format json") if [ "$MODE" = in ]; then echo '[{"connections":[{}]}]'; else echo '[]'; fi ;;
  "--list-models") if [ "$MODE" = in ]; then echo "provider  model"; else echo "No models available"; fi ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
    let mode = 'out';
    vi.spyOn(transport, 'execRemote').mockImplementation(async (_ssh, command) => {
      if (command === 'uname -sm') return 'Darwin arm64';
      if (mode === 'timeout' && command.includes('-ilc')) throw new Error('Remote command timed out');
      return execFileSync('/bin/sh', ['-c', command], {
        encoding: 'utf8', env: { SHELL: shell, MODE: mode, HOME: dir, PATH: '/bin:/usr/bin' }, stdio: 'pipe',
      }).trim();
    });
    const manager = new ToolManager(db, agents);
    expect(servers).toHaveLength(5);
    mode = 'external';
    const external = await manager.inventory(account.id, false, true);
    expect(external.tools.find(t => t.id === 'codex')?.loginRequired).toBe(false);
    expect(JSON.stringify(external)).not.toContain('test-secret');
    for (mode of ['out', 'in', 'interactive', 'error', 'timeout']) {
      const { tools } = await manager.inventory(account.id);
      for (const server of servers) {
        const tool = tools.find(t => t.id === server.tool);
        expect(tool, mode).toMatchObject({ state: 'installed', connectionId: server.id });
        expect(tool?.signedIn, mode + ' ' + server.tool).toBe(
          mode === 'timeout' || mode === 'error' ? undefined : mode !== 'out');
      }
    }
    expect(reconnect).not.toHaveBeenCalled();
  } finally { agents.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('limits login inventory to installed tools, without version checks, monitor refresh or reconnect', async () => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  const manager = new ToolManager(db, agents);
  try {
    const account = db.saveSshAccount(settings, new Map([['claude', 'claude'], ['codex', 'codex']]));
    const files = new Map(['claude', 'codex', 'agy', 'opencode'].map(name => [name, binary('/bin/' + name)]));
    vi.spyOn(executables, 'resolveTools').mockResolvedValue(files);
    const monitor = vi.spyOn(agents, 'monitor');
    const reconnect = vi.spyOn(agents, 'signedIn');
    const native = vi.spyOn(agents, 'loginStatus').mockImplementation(async id =>
      db.getServer(id)?.tool === 'codex' ? { signedIn: false, loginRequired: true } : undefined);
    const network = vi.fn();
    vi.stubGlobal('fetch', network);
    let claude = { loggedIn: false, authMethod: 'none', apiProvider: 'firstParty' };
    let external = false;
    const commands = vi.spyOn(transport, 'execRemote').mockImplementation(async (_ssh, command) => {
      if (command === 'uname -sm') return 'Darwin arm64';
      if (command.includes('/bin/claude')) return loginResult(JSON.stringify(claude), claude.loggedIn ? 0 : 1);
      if (command.includes('/bin/codex')) return loginResult('Not logged in', 1) + (external ? '\0external' : '');
      if (command.includes('/bin/agy')) return loginResult('Not signed in', 1);
      if (command.includes('/bin/opencode')) return loginResult('[]');
      throw new Error('unexpected probe');
    });
    const read = async () => (await manager.inventory(account.id, false, true)).tools;
    const installed = await read();
    expect(installed).toHaveLength(4);
    for (const tool of installed) {
      expect(tool).toMatchObject({ state: 'installed', signedIn: false, loginRequired: tool.id !== 'opencode' });
      if (['codex', 'claude'].includes(tool.id)) expect(tool.connectionId).toBeTruthy();
    }
    external = true;
    expect((await read()).find(t => t.id === 'codex')?.loginRequired).toBe(false);
    external = false;
    native.mockResolvedValue(undefined);
    expect((await read()).find(t => t.id === 'codex')?.loginRequired).toBeUndefined();
    for (const [authMethod, apiProvider] of [['api_key', 'firstParty'], ['third_party', 'bedrock'], ['third_party', 'vertex'], ['third_party', 'foundry']]) {
      claude = { loggedIn: true, authMethod, apiProvider };
      expect((await read()).find(t => t.id === 'claude')).toMatchObject({ signedIn: true, loginRequired: false });
    }
    claude = { loggedIn: false, authMethod: '', apiProvider: '' };
    expect((await read()).find(t => t.id === 'claude')?.loginRequired).toBeUndefined();
    expect(commands.mock.calls.some(([, command]) => command.includes('--version'))).toBe(false);
    expect(network).not.toHaveBeenCalled();
    expect(monitor).not.toHaveBeenCalled();
    expect(reconnect).not.toHaveBeenCalled();
  } finally { agents.close(); db.close(); }
});

it('trusts the running Codex over the CLI and uses its own sign-in channel without restarting it', async () => {
  const db = createDb(':memory:');
  const account = db.saveSshAccount(settings, new Map([['codex', 'codex']]));
  const connection = db.listServers().find(server => server.tool === 'codex')!;
  let loggedIn = false;
  const backend = Object.assign(new EventEmitter(), {
    sync: vi.fn(), close: vi.fn(), loginStatus: vi.fn(async () => ({ signedIn: loggedIn, loginRequired: true })),
    deviceLogin: vi.fn(async (_id, _signal, print) => { print('Device login'); loggedIn = true; }),
    monitor: () => ({ servers: [{ id: connection.id, state: 'connected' }] }),
  });
  const agents = new AgentService([{ ...codexAdapter, createBackend: () => backend as unknown as AgentBackend }], 'codex');
  try {
    agents.sync([connection]);
    const manager = new ToolManager(db, agents);
    vi.spyOn(executables, 'resolveTools').mockResolvedValue(new Map([['codex', binary('/bin/codex')]]));
    vi.stubGlobal('fetch', async () => Response.json({ version: '0.180.0' }));
    vi.spyOn(transport, 'execRemote').mockImplementation(async (_ssh, command) => {
      if (command === 'uname -sm') return 'Darwin arm64';
      if (command.includes('--version')) return '0.180.0';
      return loginResult('Logged in', 0);
    });
    const status = async (loginOnly: boolean) => (await manager.inventory(account.id, false, loginOnly)).tools[0];
    for (const loginOnly of [true, false]) {
      expect(await status(loginOnly)).toMatchObject({ signedIn: false, loginRequired: true });
      backend.loginStatus.mockRejectedValueOnce(new Error('Timed out'));
      expect((await status(loginOnly)).signedIn).toBeUndefined();
    }
    const ssh = { exec: vi.fn() };
    const channel = await manager.login(ssh as unknown as Client, account, 'codex', { rows: 24, cols: 80 });
    let output = '';
    channel.on('data', line => { output += line; });
    expect(await new Promise(resolve => channel.once('exit', resolve))).toBe(0);
    expect(output).toContain('Device login');
    expect(ssh.exec).not.toHaveBeenCalled();
    expect((await status(true)).signedIn).toBe(true);
    expect((await status(false)).signedIn).toBe(true);
    expect(backend.sync).toHaveBeenCalledOnce();
    expect(backend.close).not.toHaveBeenCalled();
  } finally { agents.close(); db.close(); }
});

it('refreshes Claude login and usage on terminal success without restarting a busy backend', async () => {
  const db = createDb(':memory:');
  const account = db.saveSshAccount(settings, new Map([['claude', 'claude']]));
  const connection = db.listServers().find(server => server.tool === 'claude')!;
  const backend = Object.assign(new EventEmitter(), {
    sync: vi.fn(), close: vi.fn(), hasActiveWork: () => true, signedIn: vi.fn(),
    accountUsage: vi.fn().mockResolvedValueOnce({ buckets: [] }).mockResolvedValueOnce({ buckets: [{ id: 'claude' }] }),
    monitor: () => ({ servers: [{ id: connection.id, state: 'connected' }] }),
  });
  const agents = new AgentService([{ ...claudeAdapter, createBackend: () => backend as unknown as AgentBackend }], 'claude');
  try {
    agents.sync([connection]);
    const manager = new ToolManager(db, agents);
    vi.spyOn(executables, 'resolveTools').mockResolvedValue(new Map([['claude', binary('/bin/claude')]]));
    vi.stubGlobal('fetch', async () => Response.json({ version: '2.1.333' }));
    let loggedIn = false;
    vi.spyOn(transport, 'execRemote').mockImplementation(async (_ssh, command) => {
      if (command === 'uname -sm') return 'Darwin arm64';
      if (command.includes('--version')) return '2.1.333';
      return loginResult(JSON.stringify({ loggedIn }), loggedIn ? 0 : 1);
    });
    expect((await manager.inventory(account.id)).tools[0].signedIn).toBe(false);
    expect((await agents.accountUsage(connection.id)).buckets).toEqual([]);
    const channel = new EventEmitter();
    const ssh = { exec: (_cmd: string, _opts: object, done: (err: null, stream: EventEmitter) => void) => done(null, channel) };
    await manager.login(ssh as unknown as Client, account, 'claude', { rows: 24, cols: 80 });
    loggedIn = true;
    channel.emit('exit', 0);
    expect((await manager.inventory(account.id)).tools[0].signedIn).toBe(true);
    expect((await agents.accountUsage(connection.id)).buckets).toEqual([{ id: 'claude' }]);
    expect(backend.signedIn).not.toHaveBeenCalled();
    expect(backend.sync).toHaveBeenCalledOnce();
  } finally { agents.close(); db.close(); }
});

it('falls back to interactive login, trusts connected Antigravity and reconnects errored tools after terminal login', async () => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  try {
    const account = db.saveSshAccount(settings, new Map([['agy', 'agy']]));
    const agyConn = db.listServers().find(s => s.tool === 'agy')!;
    const manager = new ToolManager(db, agents);
    vi.spyOn(executables, 'resolveTools').mockResolvedValue(new Map([['agy', binary('/home/me/.local/bin/agy')]]));
    vi.stubGlobal('fetch', async () => Response.json({ version: '1.6.4' }));

    // 1. Non-interactive login shell fails checkLogin, interactive shell succeeds -> signedIn: true and triggers signedIn() on errored backend.
    vi.spyOn(agents, 'monitor').mockReturnValue({
      servers: [{ id: agyConn.id, name: 'Dev', host: 'dev', username: 'me', tool: 'agy', state: 'error', error: 'Sign in required', sessions: [], hasMore: false, supportsUsage: true }],
    });
    const signedInSpy = vi.spyOn(agents, 'signedIn');
    vi.spyOn(transport, 'execRemote').mockImplementation(async (_ssh, command) => {
      if (command === 'uname -sm') return 'Linux x86_64';
      if (command.includes('--version')) return '1.6.4';
      if (command.includes('--status')) return command.includes('-ilc') ? loginResult('Signed in') : loginResult('Not signed in', 1);
      return '';
    });
    const recovered = await manager.inventory(account.id);
    expect(recovered.tools.find(t => t.id === 'agy')).toMatchObject({ state: 'installed', version: '1.6.4', signedIn: true });
    expect(signedInSpy).toHaveBeenCalledWith(agyConn.id);

    // 2. A live connected tool is trusted as signed in without failing checkLogin.
    vi.spyOn(agents, 'monitor').mockReturnValue({
      servers: [{ id: agyConn.id, name: 'Dev', host: 'dev', username: 'me', tool: 'agy', state: 'connected', sessions: [], hasMore: false, supportsUsage: true }],
    });
    const checkSpy = vi.spyOn(transport, 'execRemote').mockImplementation(async (_ssh, command) => {
      if (command === 'uname -sm') return 'Linux x86_64';
      if (command.includes('--version')) return '1.6.4';
      return 'no';
    });
    const connected = await manager.inventory(account.id);
    expect(connected.tools.find(t => t.id === 'agy')).toMatchObject({ state: 'installed', version: '1.6.4', signedIn: true });
    expect(checkSpy.mock.calls.some(([, command]) => command.includes('--status'))).toBe(false);
  } finally { agents.close(); db.close(); }
});

it('exports interactive shell proxy variables into tool installation scripts', async () => {
  const db = createDb(':memory:');
  const agents = createAgentService();
  try {
    const opencode = agents.adapters.find(a => a.tool.id === 'opencode')!.installer!;
    const script = installationScript('linux-x64', opencode, {
      main: true,
      env: {
        http_proxy: 'http://127.0.0.1:7890',
        https_proxy: 'http://127.0.0.1:7890',
        ALL_PROXY: 'socks5://127.0.0.1:7891',
        NO_PROXY: 'localhost,127.0.0.1',
      },
    });
    const probe = `
      curl() { printf '%s|%s|%s|%s' "$http_proxy" "$https_proxy" "$ALL_PROXY" "$NO_PROXY" > "$6"; }
      bash() { cat "$1"; }
    `;
    expect(execFileSync('/bin/sh', ['-c', probe + script], { encoding: 'utf8' }))
      .toBe('http://127.0.0.1:7890|http://127.0.0.1:7890|socks5://127.0.0.1:7891|localhost,127.0.0.1');

    const account = db.saveSshAccount(settings, new Map());
    const manager = new ToolManager(db, agents);
    const file = '/home/me/.opencode/bin/opencode';
    vi.spyOn(executables, 'interactiveProxyEnv').mockResolvedValue({ https_proxy: 'http://10.0.0.1:7890' });
    vi.spyOn(executables, 'resolveTools').mockResolvedValueOnce(new Map())
      .mockResolvedValueOnce(new Map([['opencode', binary(file)]]));
    const remote = vi.spyOn(transport, 'execRemote').mockResolvedValueOnce('Linux x86_64')
      .mockResolvedValueOnce('').mockResolvedValueOnce('v2.5.1');
    const job = manager.start(account.id, 'opencode', 'install');
    await vi.waitFor(() => expect(job.phase).toBe('done'));
    expect(remote.mock.calls[1][1]).toContain('export https_proxy=');
    expect(remote.mock.calls[1][1]).toContain('http://10.0.0.1:7890');
  } finally { agents.close(); db.close(); }
});
