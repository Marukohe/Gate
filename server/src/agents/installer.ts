import { randomUUID } from 'node:crypto';
import type { Client } from 'ssh2';
import { posix } from 'node:path';
import { platformKey } from '../node-release.js';
import type { Database } from '../db.js';
import { connectLocal } from '../local.js';
import { log } from '../logger.js';
import { connectSsh, execRemote, quote } from '../ssh.js';
import type { MonitorServer, MonitorTool, Server, ToolInventory, ToolJob, ToolStatus } from '../types.js';
import type { AgentAdapter, InstallRecipe } from './backend.js';
import { deviceChannel } from './device-channel.js';
import { hasProxyEnv, interactiveProxyEnv, resolveTools, toolCommand, toolShell } from './executable.js';
import { cachedReleaseVersion, installationScript, isNewerVersion, latestRelease, refreshCachedRelease, type InstallPlan } from './install-package.js';
import type { AgentService } from './service.js';

function sanitizeError(message: string) {
  const redacted = message.replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, '$1***@');
  const lines = redacted.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  return (lines.at(-1) ?? '').slice(-300);
}

type Supported = AgentAdapter & { installer: InstallRecipe };
type Binary = { file: string; path: string };
type Target = { adapter: Supported; previous?: Server; binary?: Binary; runtimePath?: string };
const supported = (adapter: AgentAdapter): adapter is Supported => !!adapter.installer;
const VERSION_CHECK_INTERVAL = 6 * 60 * 60 * 1000;

async function locate(ssh: Client, adapters: Supported[], connections: Server[]): Promise<Target[]> {
  const targets = adapters.map(adapter => {
    const previous = connections.find(server => server.tool === adapter.tool.id);
    const configured = previous?.executablePath || adapter.tool.executable;
    const legacy = adapter.installer.legacyExecutables?.includes(configured.split('/').at(-1) ?? '');
    return { adapter, previous, executable: legacy ? adapter.tool.executable : configured };
  });
  const found = await resolveTools(ssh, [...new Set([...targets.map(({ executable }) => executable), 'node'])]);
  return targets.map(({ adapter, previous, executable }) => {
    const binary = found.get(executable);
    const node = found.get('node');
    if (node && binary && adapter.installer.npm) binary.path = posix.dirname(node.file) + ':' + binary.path;
    return { adapter, previous, binary, runtimePath: node && posix.dirname(node.file) };
  });
}

async function platform(ssh: Client) {
  const output = await execRemote(ssh, 'uname -sm');
  const [os, arch] = output.split(/\s+/);
  return platformKey(os, arch);
}

async function version(ssh: Client, binary: Binary) {
  const raw = await execRemote(ssh, toolCommand(binary, ['--version']), 15_000);
  const match = raw.match(/\bv?(\d+\.\d+\.\d+)\b/);
  if (!match) throw new Error('Version unavailable.');
  return match[1];
}

const envExports = (env?: Record<string, string>) =>
  env ? Object.entries(env).map(([name, value]) => `export ${name}=${quote(value)}`).join('\n') : '';

async function loginStatus(ssh: Client, binary: Binary, check: NonNullable<InstallRecipe['checkLogin']>,
  proxyEnv?: Record<string, string>) {
  const command = [binary.file, ...check.args].map(quote).join(' ');
  // Separate shell startup messages from the native response. Some CLIs use exit 1 for both
  // signed-out and command errors, so the adapter needs the response and the exit code.
  // Only export the presence of an alternative credential, never its value.
  const external = check.externalAuthEnv?.map(name => '[ -n "${' + name + ':-}" ]').join(' || ');
  const script = `${envExports(proxyEnv)}
printf '\\000'
${command} </dev/null ${check.includeStderr ? '2>&1' : '2>/dev/null'}
printf '\\000%d' "$?"
${external ? `if ${external}; then printf '\\000external'; fi` : ''}`;
  const probe = async (interactive: boolean) => {
    try {
      const raw = await execRemote(ssh, toolShell(binary, script, interactive), 10_000);
      const [, output, status, mode] = raw.split('\0');
      if (!status || !/^\d+$/.test(status)) return;
      const code = Number(status);
      const signedIn = check.signedIn(output.trim(), code);
      const loginRequired = mode === 'external' ? false
        : check.loginRequired ? check.loginRequired(output.trim()) : !!check.required;
      return { signedIn, loginRequired };
    } catch { return undefined; }
  };
  const first = await probe(false);
  if (first?.signedIn) return first;
  // Credentials can be set only in ~/.bashrc or ~/.zshrc. Both shells must confirm a missing login.
  const fallback = await probe(true);
  if (fallback?.signedIn) return fallback;
  const signedIn = first?.signedIn === false && fallback?.signedIn === false ? false : undefined;
  const loginRequired = first?.loginRequired === false || fallback?.loginRequired === false ? false
    : first?.loginRequired && fallback?.loginRequired;
  return { signedIn, loginRequired };
}

async function checkStatus(agents: AgentService, ssh: Client, previous: Server | undefined, binary: Binary,
  check: NonNullable<InstallRecipe['checkLogin']>, proxyEnv?: Record<string, string>) {
  const native = previous && await agents.loginStatus(previous.id);
  if (!native) return loginStatus(ssh, binary, check, proxyEnv);
  if (native.loginRequired === true && native.signedIn === false && check.externalAuthEnv) {
    const cli = await loginStatus(ssh, binary, check, proxyEnv);
    if (cli.loginRequired === false) return { signedIn: false, loginRequired: false };
  }
  return native;
}

async function inspect(
  agents: AgentService,
  ssh: Client,
  target: Target,
  system: string,
  setupOnly: boolean,
  proxyEnv?: Record<string, string>,
  live?: MonitorServer,
): Promise<ToolStatus> {
  const { adapter: { tool, installer }, previous, binary } = target;
  const status: ToolStatus = { id: tool.id, name: tool.name, source: installer.source, hint: installer.hint,
    state: 'missing', connectionId: previous?.id };
  if (!binary && previous?.executablePath?.startsWith('/')) {
    return { ...status, state: 'error', error: 'Check the executable path in server settings.' };
  }
  const connected = live?.state === 'connected' && !live.error;
  try {
    if (!binary) return status;
    status.version = await version(ssh, binary);
    status.state = 'installed';
    const check = installer.checkLogin;
    if (check) {
      const login = connected && check.connectionProvesLogin ? { signedIn: true }
        : await checkStatus(agents, ssh, previous, binary, check, proxyEnv);
      Object.assign(status, login);
      if (!connected && check.required && login.signedIn === false && login.loginRequired !== false) status.state = 'signin';
    }
  } catch {
    return { ...status, state: 'error', error: 'Could not verify the tool. Check its path and runtime.' };
  }
  if (setupOnly) return status;
  const release = await latestRelease(installer, system, status.version, proxyEnv).catch(() => undefined);
  if (isNewerVersion(release?.version, status.version)) status.latest = release?.version;
  return status;
}

export class ToolManager {
  private jobs = new Map<string, { tool: string; job: ToolJob }>();
  private versions = new Map<string, { platform: string; tools: Map<string, string>; checkedAt: number }>();
  private probing = new Map<string, Promise<void>>();
  private rev = 1;
  constructor(private db: Database, private agents: AgentService) {}

  version() { return this.rev; }

  get busy() {
    return [...this.jobs.values()].some(({ job }) => job.phase !== 'failed' && job.phase !== 'done');
  }

  private account(id: string) {
    const account = this.db.getServer(id);
    if (account?.tool !== 'ssh') throw new Error('Choose a saved SSH account.');
    return account;
  }

  private connections(account: Server) {
    return this.db.listServers().filter(s => s.sshAccountId === account.id);
  }

  private recordVersions(accountId: string, system: string, entries: Iterable<[string, string]>, replace = false) {
    const previous = this.versions.get(accountId);
    const nextTools = replace ? new Map<string, string>() : new Map(previous?.tools);
    for (const [toolId, ver] of entries) nextTools.set(toolId, ver);
    let changed = !previous || previous.platform !== system || previous.tools.size !== nextTools.size;
    if (!changed && previous) {
      for (const [toolId, ver] of nextTools) {
        if (previous.tools.get(toolId) !== ver) { changed = true; break; }
      }
    }
    this.versions.set(accountId, { platform: system, tools: nextTools, checkedAt: Date.now() });
    if (changed) this.rev++;
  }

  catalog(id: string): MonitorTool[] {
    const active = this.jobs.get(id);
    const snapshot = this.versions.get(id);
    return (this.agents.adapters ?? []).filter(supported).map(({ tool: { id: toolId, name } }) => {
      const installed = snapshot?.tools.get(toolId);
      const job = active?.tool === toolId ? active.job : undefined;
      return {
        id: toolId,
        name,
        ...(job ? { job } : {}),
        ...(installed ? { version: installed } : {}),
        ...(snapshot?.platform ? { platform: snapshot.platform } : {}),
      };
    });
  }

  enrichTools(tools: MonitorTool[] | undefined): MonitorTool[] | undefined {
    if (!tools?.length) return tools;
    let changed = false;
    const enriched = tools.map((item) => {
      if (!item.version) return item;
      const adapter = (this.agents.adapters ?? []).find(a => a.tool.id === item.id);
      if (!adapter || !supported(adapter)) return item;
      const latest = cachedReleaseVersion(adapter.installer, item.platform || 'linux-x64', item.version);
      const effectiveLatest = isNewerVersion(latest, item.version)
        ? (isNewerVersion(item.latest, latest) ? item.latest : latest)
        : (isNewerVersion(item.latest, item.version) ? item.latest : undefined);
      if (effectiveLatest === item.latest) return item;
      changed = true;
      return effectiveLatest ? { ...item, latest: effectiveLatest } : { ...item, latest: undefined };
    });
    return changed ? enriched : tools;
  }

  async probeInstalled(accountId?: string): Promise<void> {
    const hostedId = this.db.hostedLocalAccountId();
    const accounts = !hostedId ? []
      : accountId && accountId !== hostedId ? []
      : [this.db.getServer(hostedId)].filter((server): server is Server => server?.tool === 'ssh' && server.authType === 'local');
    await Promise.all(accounts.map((account) => {
      let pending = this.probing.get(account.id);
      if (!pending) {
        pending = (async () => {
          const connections = this.connections(account);
          const connectedAdapters = (this.agents.adapters ?? []).filter(supported)
            .filter((adapter) => connections.some((server) => server.tool === adapter.tool.id));
          if (!connectedAdapters.length) return;
          const ssh = await connectSsh(account, AbortSignal.timeout(25_000));
          try {
            const system = await platform(ssh);
            const targets = await locate(ssh, connectedAdapters, connections);
            const detected: [string, string][] = [];
            await Promise.all(targets.map(async (target) => {
              if (!target.binary) return;
              const ver = await version(ssh, target.binary).catch(() => undefined);
              if (ver) detected.push([target.adapter.tool.id, ver]);
            }));
            this.recordVersions(account.id, system, detected, true);
          } catch { /* Background probes never fail monitor traffic. */ }
          finally { ssh.end(); }
        })().finally(() => { this.probing.delete(account.id); });
        this.probing.set(account.id, pending);
      }
      return pending;
    }));
  }

  async refreshLatestReleases(
    observed: Iterable<{ id: string; version?: string; platform?: string }> = [],
    force = false,
  ): Promise<void> {
    const byTool = new Map<string, { platforms: Set<string>; versions: Set<string> }>();
    for (const item of observed) {
      let bucket = byTool.get(item.id);
      if (!bucket) { bucket = { platforms: new Set(), versions: new Set() }; byTool.set(item.id, bucket); }
      if (item.platform) bucket.platforms.add(item.platform);
      if (item.version) bucket.versions.add(item.version);
    }
    const adapters = (this.agents.adapters ?? []).filter(supported);
    let proxyEnv: Record<string, string> | undefined;
    if (!hasProxyEnv(process.env) && process.platform !== 'win32') {
      const local = connectLocal();
      try { proxyEnv = await interactiveProxyEnv(local); } finally { local.end(); }
    }
    let changed = false;
    await Promise.all(adapters.flatMap((adapter) => {
      const bucket = byTool.get(adapter.tool.id);
      const platforms = bucket?.platforms.size ? [...bucket.platforms] : ['linux-x64'];
      const versions = bucket?.versions.size ? [...bucket.versions] : ['0.0.0'];
      const pairs = adapter.installer.manifest
        ? platforms.map((sys) => ({ sys, ver: versions[0] }))
        : [...new Set(versions.map((ver) => typeof adapter.installer.npm === 'function' ? adapter.installer.npm(ver) : adapter.installer.npm))]
          .map((pkg) => ({ sys: platforms[0], ver: versions.find((v) => (typeof adapter.installer.npm === 'function' ? adapter.installer.npm(v) : adapter.installer.npm) === pkg) ?? '0.0.0' }));
      return pairs.map(async ({ sys, ver }) => {
        const before = cachedReleaseVersion(adapter.installer, sys, ver);
        const after = await refreshCachedRelease(adapter.installer, sys, ver, force, proxyEnv);
        if (after && after !== before) changed = true;
      });
    }));
    if (changed) this.rev++;
  }

  startVersionMonitor(options: {
    isAccount: boolean;
    observedTools?: () => { id: string; version?: string; platform?: string }[];
    probeMissingAccounts?: () => Promise<void>;
  }) {
    let closed = false;
    const tick = async () => {
      if (closed) return;
      if (options.isAccount) {
        await this.probeInstalled().catch(() => {});
        return;
      }
      await options.probeMissingAccounts?.().catch(() => {});
      if (!closed) await this.refreshLatestReleases(options.observedTools?.() ?? []).catch(() => {});
    };
    const initial = setTimeout(() => void tick(), options.isAccount ? 10_000 : 15_000);
    initial.unref();
    const interval = setInterval(() => void tick(), VERSION_CHECK_INTERVAL);
    interval.unref();
    return () => { closed = true; clearTimeout(initial); clearInterval(interval); };
  }

  private async loginOnly(ssh: Client, { adapter: { tool, installer }, previous, binary }: Target): Promise<ToolStatus> {
    const status: ToolStatus = { id: tool.id, name: tool.name, state: 'installed', source: installer.source,
      hint: installer.hint, connectionId: previous?.id };
    const check = installer.checkLogin;
    if (!binary || !check) return status;
    return { ...status, ...await checkStatus(this.agents, ssh, previous, binary, check) };
  }

  async inventory(id: string, setupOnly = false, loginOnly = false): Promise<ToolInventory> {
    const account = this.account(id);
    const ssh = await connectSsh(account, AbortSignal.timeout(65_000));
    try {
      const system = await platform(ssh);
      const connections = this.connections(account);
      const adapters = this.agents.adapters.filter(supported).filter(adapter =>
        loginOnly || !setupOnly || !connections.some(server => server.tool === adapter.tool.id));
      const targets = await locate(ssh, adapters, connections);
      if (loginOnly) {
        const tools = await Promise.all(targets.filter(t => t.binary).map(t => this.loginOnly(ssh, t)));
        return { platform: system, tools };
      }
      const proxyEnv = setupOnly ? undefined : await interactiveProxyEnv(ssh);
      const live = new Map(this.agents.monitor().servers.map((server) => [server.id, server]));
      const tools = await Promise.all(targets.map(target =>
        inspect(this.agents, ssh, target, system, setupOnly, proxyEnv, target.previous ? live.get(target.previous.id) : undefined)));
      // If the user signed in from a terminal, recycle any idle backend stuck in an auth error state.
      for (const tool of tools) {
        if (tool.signedIn === true && tool.connectionId && live.get(tool.connectionId)?.state === 'error') {
          this.agents.signedIn(tool.connectionId);
        }
      }
      const installed = tools.filter((tool): tool is ToolStatus & { version: string } => !!tool.version)
        .map((tool): [string, string] => [tool.id, tool.version]);
      if (installed.length) this.recordVersions(account.id, system, installed, !setupOnly);
      return { platform: system, tools };
    } finally { ssh.end(); }
  }

  async login(ssh: Client, account: Server, tool: string, dimensions: { rows: number; cols: number }, signal = new AbortController().signal) {
    const adapter = this.agents.adapters.find(a => a.tool.id === tool);
    if (!adapter || !supported(adapter)) throw new Error('Unsupported login.');
    const [{ binary: cli, previous }] = await locate(ssh, [adapter], this.connections(account));
    if (!cli) throw new Error('Install the tool first.');
    const device = previous && this.agents.deviceLoginFor(previous.id);
    const channel = device ? deviceChannel(device, signal) : await new Promise<import('ssh2').ClientChannel>((resolve, reject) => {
      ssh.exec(toolCommand(cli, adapter.installer.login), { pty: { term: 'xterm-256color', ...dimensions } },
        (error, stream) => error ? reject(error) : resolve(stream));
    });
    if (previous) channel.once('exit', code => {
      if (code === 0) this.agents.signedIn(previous.id);
    });
    return channel;
  }

  start(id: string, tool: string, action: unknown) {
    const account = this.account(id);
    const adapter = this.agents.adapters.find(a => a.tool.id === tool);
    if (!adapter || !supported(adapter)) throw new Error('Unsupported tool.');
    if (action !== 'install' && action !== 'update' && action !== 'connect') throw new Error('Invalid tool action.');
    const existing = this.jobs.get(id)?.job;
    if (existing && !['failed', 'done'].includes(existing.phase)) throw new Error('Installation already in progress.');
    const job: ToolJob = { id: randomUUID(), phase: 'checking' };
    this.jobs.set(id, { tool, job });
    this.rev++;
    void this.install(account, adapter, job, action).then(() => {
      job.phase = 'done';
      this.rev++;
    }).catch((error: unknown) => {
      const detail = sanitizeError(error instanceof Error ? error.message : String(error));
      log.error('AI tool action failed', { tool, action, phase: job.phase, ...(detail ? { detail } : {}) });
      // Native installers can print proxy URLs and credentials. Never relay their output.
      job.error = job.phase === 'checking' ? 'Check SSH, tool paths and release availability. Updates require an idle tool.'
        : job.phase === 'installing' ? 'Installation failed. Check network access, write permissions and the installer requirements.'
        : 'Could not activate the tool. Check its version, account settings and active sessions.';
      job.phase = 'failed';
      this.rev++;
    }).finally(() => {
      setTimeout(() => {
        if (this.jobs.get(id)?.job === job) { this.jobs.delete(id); this.rev++; }
      }, 600_000).unref();
    });
    return job;
  }

  private async install(account: Server, adapter: Supported, job: ToolJob, action: string) {
    const ssh = await connectSsh(account, AbortSignal.timeout(540_000));
    try {
      const { tool, installer } = adapter;
      const [target] = await locate(ssh, [adapter], this.connections(account));
      const { previous, binary } = target;
      const idle = () => !previous || this.agents.canReconnect([previous.id]);
      const system = await platform(ssh);
      if (!idle() || (!binary && previous?.executablePath?.startsWith('/'))) throw new Error();
      if (action === 'connect' && !binary) throw new Error();
      const proxyEnv = action === 'connect' ? undefined : await interactiveProxyEnv(ssh);
      const plan: InstallPlan = { main: !binary, file: binary?.file, runtimePath: target.runtimePath, env: proxyEnv };
      let before: string | undefined;
      if (action === 'update') {
        if (!binary) throw new Error();
        before = await version(ssh, binary);
        const release = await latestRelease(installer, system, before, proxyEnv);
        plan.pkg = release.pkg;
        plan.main = isNewerVersion(release.version, before);
        if (!plan.main) throw new Error();
      }
      let resolved = target;
      if (plan.main) {
        if (!idle()) throw new Error();
        job.phase = 'installing'; this.rev++;
        await execRemote(ssh, `"$SHELL" -lc ${quote('sh -c ' + quote(installationScript(system, installer, plan)))}`, 480_000);
        job.phase = 'verifying'; this.rev++;
        [resolved] = await locate(ssh, [adapter], this.connections(account));
      }
      job.phase = 'verifying'; this.rev++;
      if (!resolved.binary?.file.startsWith('/') || !idle()) throw new Error();
      const after = await version(ssh, resolved.binary);
      if (before && plan.main && !isNewerVersion(after, before)) throw new Error();
      if (!idle()) throw new Error();
      this.db.attachInstalledTool(account, tool.id, resolved.binary.file, previous);
      this.recordVersions(account.id, system, [[tool.id, after]]);
      this.agents.sync(this.db.agentServers());
      if (action === 'update' && previous) this.agents.signedIn(previous.id);
    } finally { ssh.end(); }
  }
}
