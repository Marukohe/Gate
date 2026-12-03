import { randomUUID } from 'node:crypto';
import type { Client } from 'ssh2';
import { posix } from 'node:path';
import { platformKey } from '../node-release.js';
import type { Database } from '../db.js';
import { connectSsh, execRemote, quote } from '../ssh.js';
import type { Server, ToolInventory, ToolJob, ToolStatus } from '../types.js';
import { desktopWire } from '../mac/deploy.js';
import { desktopLogin } from '../mac/login.js';
import { desktopTool } from '../mac/tools.js';
import type { AgentAdapter, InstallRecipe } from './backend.js';
import { resolveTools, toolCommand, toolShell } from './executable.js';
import { installPackage, latestRelease } from './install-package.js';
import type { AgentService } from './service.js';

type Supported = AgentAdapter & { installer: InstallRecipe };
type Binary = { file: string; path: string };
type Target = { adapter: Supported; previous?: Server; binary?: Binary; companion?: Binary };
const supported = (adapter: AgentAdapter): adapter is Supported => !!adapter.installer;

async function locate(ssh: Client, adapters: Supported[], connections: Server[]): Promise<Target[]> {
  const targets = adapters.map(adapter => {
    const previous = connections.find(server => server.tool === adapter.tool.id);
    return { adapter, previous, executable: previous?.executablePath || adapter.tool.executable };
  });
  const names = targets.flatMap(({ adapter, executable }) => {
    const other = adapter.installer.companion?.executable;
    return other ? [executable, other, posix.join(posix.dirname(executable), other)] : [executable];
  });
  const found = await resolveTools(ssh, [...new Set([...names, 'node'])]);
  return Promise.all(targets.map(async ({ adapter, previous, executable }) => {
    const other = adapter.installer.companion?.executable;
    const binary = found.get(executable);
    const companion = other ? found.get(posix.join(posix.dirname(executable), other)) ?? found.get(other) : undefined;
    if (companion?.file.includes('/.gate/tools/')) {
      // Gate links a pre-existing CLI by absolute path. npm links bundled CLIs within their prefix.
      const link = await execRemote(ssh, 'readlink ' + quote(companion.file)).catch(() => '');
      if (link.startsWith('/')) companion.file = link;
    }
    const node = found.get('node');
    if (node && adapter.installer.npm) {
      for (const cli of [binary, companion]) {
        if (cli) cli.path = posix.dirname(node.file) + ':' + cli.path;
      }
    }
    return { adapter, previous, binary, companion };
  }));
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

const newer = (candidate: string | undefined, current: string | undefined) =>
  !!candidate && !!current && candidate.localeCompare(current, 'en', { numeric: true }) > 0;

async function inspect(ssh: Client, account: Server, target: Target, system: string): Promise<ToolStatus> {
  const { adapter: { tool, installer }, previous, binary, companion } = target;
  const status: ToolStatus = { id: tool.id, name: tool.name, source: installer.source, hint: installer.hint,
    state: 'missing', connectionId: previous?.id };
  if (!binary && previous?.executablePath?.startsWith('/')) {
    return { ...status, state: 'error', error: 'Check the executable path in server settings.' };
  }
  try {
    if (companion) status.companionVersion = await version(ssh, companion);
    if (!binary) return status;
    status.version = await version(ssh, binary);
    if (installer.companion && !companion) return status;
    status.state = 'installed';
    if (installer.checkLogin) {
      const cli = companion ?? binary;
      const args = installer.checkLogin;
      let signedIn;
      if (account.desktopSocket && desktopTool(tool.id)) {
        const wire = await desktopWire(ssh, account.desktopSocket);
        try {
          signedIn = await wire.request<boolean>('signedIn', { tool: tool.id, file: cli.file, path: posix.dirname(cli.file) + ':' + cli.path });
        } finally { wire.close(); }
      } else {
        const command = [cli.file, ...args].map(quote).join(' ');
        const result = await execRemote(ssh, toolShell(cli, `${command} </dev/null >/dev/null 2>&1 && echo yes || echo no`));
        signedIn = result.split('\n').at(-1) === 'yes';
      }
      if (!signedIn) status.state = 'signin';
    }
  } catch {
    return { ...status, state: 'error', error: 'Could not verify the tool. Check its path and runtime.' };
  }
  const release = await latestRelease(installer, system).catch(() => undefined);
  if (newer(release?.version, status.version)) status.latest = release?.version;
  if (companion?.file.includes('/.gate/tools/') && newer(release?.companionVersion, status.companionVersion)) {
    status.companionLatest = release?.companionVersion;
  }
  return status;
}

export class ToolManager {
  private jobs = new Map<string, { tool: string; job: ToolJob }>();
  constructor(private db: Database, private agents: AgentService) {}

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

  catalog(id: string) {
    const active = this.jobs.get(id);
    return (this.agents.adapters ?? []).filter(supported).map(({ tool: { id, name } }) =>
      ({ id, name, job: active?.tool === id ? active.job : undefined }));
  }

  async inventory(id: string): Promise<ToolInventory> {
    const account = this.account(id);
    const ssh = await connectSsh(account, AbortSignal.timeout(65_000));
    try {
      const system = await platform(ssh);
      const targets = await locate(ssh, this.agents.adapters.filter(supported), this.connections(account));
      let desktopReady = false;
      if (account.desktopSocket) {
        const wire = await desktopWire(ssh, account.desktopSocket).catch(() => undefined);
        if (wire) {
          try {
            const health = await wire.request<{ toolManagement?: boolean }>('health', {}, 3000).catch(() => null);
            desktopReady = !!health?.toolManagement;
          } finally { wire.close(); }
        }
      }
      const tools = await Promise.all(targets.map(target => {
        const { adapter } = target;
        if (account.desktopSocket && desktopTool(adapter.tool.id) && !desktopReady) {
          return { id: adapter.tool.id, name: adapter.tool.name, source: adapter.installer.source,
            state: 'error' as const, error: 'Check or update the Mac desktop Gate first.' };
        }
        return inspect(ssh, account, target, system);
      }));
      return { platform: system, tools };
    } finally { ssh.end(); }
  }

  async login(ssh: Client, account: Server, tool: string, dimensions: { rows: number; cols: number }) {
    const adapter = this.agents.adapters.find(a => a.tool.id === tool);
    if (!adapter || !supported(adapter)) throw new Error('Unsupported login.');
    const [{ binary, companion, previous }] = await locate(ssh, [adapter], this.connections(account));
    const cli = adapter.installer.companion ? companion : binary;
    if (!cli) throw new Error('Install the tool first.');
    if (account.desktopSocket && desktopTool(tool)) {
      return desktopLogin(ssh, account.desktopSocket, tool, cli.file, posix.dirname(cli.file) + ':' + cli.path, dimensions);
    }
    const channel = await new Promise<import('ssh2').ClientChannel>((resolve, reject) => {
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
    void this.install(account, adapter, job, action).then(() => {
      job.phase = 'done';
    }).catch(() => {
      // Native installers can print proxy URLs and credentials. Never relay their output.
      job.error = job.phase === 'checking' ? 'Check SSH, tool paths and release availability. Updates require an idle tool.'
        : job.phase === 'installing' ? 'Installation failed. Check network access, disk space, curl and tar.'
        : 'Could not activate the tool. Check its version, account settings and active sessions.';
      job.phase = 'failed';
    }).finally(() => {
      setTimeout(() => {
        if (this.jobs.get(id)?.job === job) this.jobs.delete(id);
      }, 600_000).unref();
    });
    return job;
  }

  private async install(account: Server, adapter: Supported, job: ToolJob, action: string) {
    const ssh = await connectSsh(account, AbortSignal.timeout(540_000));
    try {
      const { tool, installer } = adapter;
      const [target] = await locate(ssh, [adapter], this.connections(account));
      const { previous, companion, binary } = target;
      const idle = () => !previous || this.agents.canReconnect([previous.id]);
      const system = await platform(ssh);
      if (!idle() || (!binary && previous?.executablePath?.startsWith('/'))) throw new Error();
      const complete = binary && (!installer.companion || companion);
      if (action === 'connect' && !complete) throw new Error();
      let file = binary?.file;
      if (!complete || action === 'update') {
        const release = await latestRelease(installer, system);
        let reuse = companion?.file;
        if (action === 'update') {
          if (!binary) throw new Error();
          const current = await version(ssh, binary);
          const updateCli = companion?.file.includes('/.gate/tools/') && newer(release.companionVersion, await version(ssh, companion));
          if (newer(current, release.version) || (!newer(release.version, current) && !updateCli)) throw new Error();
          if (updateCli) reuse = undefined;
        }
        job.phase = 'installing';
        if (account.desktopSocket && desktopTool(tool.id)) {
          const wire = await desktopWire(ssh, account.desktopSocket);
          try { file = await wire.request<string>('installTool', { tool: tool.id, companion: reuse }, 500_000); }
          finally { wire.close(); }
        } else {
          const run = (script: string, timeout?: number) =>
            execRemote(ssh, `"$SHELL" -lc ${quote('sh -c ' + quote(script))}`, timeout);
          file = await installPackage(run, system, tool, installer, release, reuse);
        }
      }
      job.phase = 'verifying';
      if (!file || !file.startsWith('/') || !idle()) throw new Error();
      const resolved = file === binary?.file ? binary : (await resolveTools(ssh, [file])).get(file);
      if (!resolved) throw new Error();
      await version(ssh, resolved);
      if (!idle()) throw new Error();
      this.db.attachInstalledTool(account, tool.id, file, previous);
      this.agents.sync(this.db.listServers().filter(s => s.tool !== 'ssh'));
    } finally { ssh.end(); }
  }
}
