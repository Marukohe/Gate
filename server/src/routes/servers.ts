import { createRequire } from 'node:module';
import os from 'node:os';
import type { Router } from 'express';
import { publicServer } from '../db.js';
import { accountTarget } from '../account/deploy.js';
import { UsageError } from '../agents/usage-account.js';
import { isRecord } from '../agents/shared.js';
import { createRemoteFolder } from '../session-files.js';
import { connectSsh } from '../ssh.js';
import { sshFailure } from '../ssh-error.js';
import type { LocalHostInfo, Server } from '../types.js';
import { filePath, text, type RouteContext } from './helpers.js';

const { version } = createRequire(import.meta.url)('../../../package.json');

export function registerServerRoutes(router: Router, { db, agents, hosts, discover, gateways, manager, sync }: RouteContext) {
  router.get('/servers/:id/ai-tools', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await manager.inventory(req.params.id, req.query.setup === '1', req.query.login === '1'));
  });
  router.post('/servers/:id/ai-tools/:tool', (req, res) => {
    res.status(202).json(manager.start(req.params.id, req.params.tool, req.body?.action));
  });
  router.post('/ai-tools/check', async (req, res) => {
    const localOnly = req.query.local === '1';
    await Promise.all([
      manager.probeInstalled?.(),
      gateways?.probeAccountTools(!localOnly),
    ]);
    if (!localOnly) {
      const observed = [
        ...db.monitorAccounts().flatMap((account) => manager.catalog(account.id)),
        ...(gateways?.observedTools() ?? []),
      ];
      await manager.refreshLatestReleases?.(observed, true);
    }
    res.json({ checked: true });
  });
  // Transport support here describes this Gate. Session-specific actions are advertised by the owner.
  router.get('/info', (_req, res) => res.json({
    version, apiVersion: 1, capabilities: { events: true, files: true, git: true, terminal: true },
  }));
  const localHostInfo = (): LocalHostInfo | null => {
    if (db.hostedLocalAccountId() || process.env.GATE_ACCOUNT === '1') return null;
    if (process.platform !== 'linux' && process.platform !== 'darwin') return null;
    const username = os.userInfo().username;
    const added = db.listServers().some((server) => server.tool === 'ssh' && server.authType === 'local');
    return { hostname: os.hostname(), username, added };
  };

  router.get('/tools', (_req, res) => res.json({ tools: agents.tools() }));
  router.get('/ssh/hosts', async (_req, res) => res.json({ hosts: await hosts.list(), local: localHostInfo() }));
  router.get('/ssh/hosts/:alias', async (req, res) => res.json(await hosts.resolve(req.params.alias)));
  router.get('/health', (_req, res) => res.json({ status: 'ok' }));

  router.get('/servers', async (req, res) => {
    const local = db.listServers().map(publicServer);
    const remote = await gateways?.servers(req.query.local === '1') ?? [];
    res.json([...local, ...remote]);
  });
  router.get('/servers/:id/models', async (req, res) =>
    res.json({ models: await agents.models(req.params.id, typeof req.query.session === 'string' ? req.query.session : undefined) }));
  router.get('/servers/:id/usage', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      res.json(await agents.accountUsage(req.params.id, { force: req.query.refresh === '1' }));
    } catch (error) {
      if (error instanceof UsageError) throw error;
      throw new Error('Could not read usage. Check the tool connection and sign-in, then retry.');
    }
  });
  router.get('/servers/:id/folders', async (req, res) => {
    const path = req.query.path === undefined ? '.' : filePath(req.query.path);
    if (path !== '.' && !path.startsWith('/')) throw new Error('Use an absolute working directory');
    res.set('Cache-Control', 'no-store');
    res.json(await agents.folders(req.params.id, path));
  });
  router.post('/servers/:id/folders', async (req, res) => {
    const server = db.getServer(req.params.id);
    if (!server) throw new Error('Server not found');
    const parent = filePath(req.body?.parent);
    if (!parent.startsWith('/')) throw new Error('Use an absolute working directory');
    const name = text(req.body?.name, 'folder name', 255);
    const ssh = await connectSsh(server, AbortSignal.timeout(20_000));
    try {
      res.status(201).json(await createRemoteFolder(ssh, parent, name));
    } finally { ssh.end(); }
  });

  const sshSettings = (raw: unknown, existing?: Server) => {
    const body = isRecord(raw) ? raw : {};
    const port = Number(body.port ?? 22);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SSH port');
    if (body.authType !== 'password' && body.authType !== 'privateKey') throw new Error('Invalid authentication method');
    if (body.passphrase != null && (typeof body.passphrase !== 'string' || body.passphrase.includes('\0'))) {
      throw new Error('Invalid key passphrase');
    }
    const privateKeyPath = body.privateKeyPath ? text(body.privateKeyPath, 'key path', 4096) : '';
    return {
      name: text(body.name, 'name', 200),
      host: text(body.host, 'host', 500),
      username: text(body.username, 'username', 200),
      port,
      authType: body.authType as Server['authType'],
      password: (typeof body.password === 'string' && body.password) || existing?.password || '',
      // An empty edit keeps the secret only for the same key. Null explicitly clears it.
      passphrase: body.passphrase === null ? '' : body.passphrase || (privateKeyPath === existing?.privateKeyPath && existing.passphrase) || '',
      privateKeyPath,
    };
  };

  const settings = (raw: unknown, existing?: Server) => {
    const body = isRecord(raw) ? raw : {};
    const toolId = typeof body.tool === 'string' ? body.tool : existing?.tool ?? agents.defaultToolId;
    const tool = agents.tools().find((candidate) => candidate.id === toolId);
    if (!tool) throw new Error('Unsupported tool');
    if (existing && toolId !== (existing.tool || agents.defaultToolId)) throw new Error('Add a separate connection for another tool.');
    const executable = body.executablePath ?? body.codexPath ?? existing?.executablePath ?? tool.executable;
    return {
      ...sshSettings(body, existing),
      defaultWorkingDir: body.defaultWorkingDir === undefined
        ? existing?.defaultWorkingDir
        : body.defaultWorkingDir ? text(body.defaultWorkingDir, 'directory', 4096) : '',
      tool: tool.id,
      executablePath: text(executable, 'tool executable', 4096),
      // Older databases and clients still carry this Codex-specific field.
      codexPath: tool.id === 'codex' ? text(executable, 'tool executable', 4096) : '',
    };
  };

  const accountSettings = (raw: unknown, existing?: Server) => {
    const body = isRecord(raw) ? raw : {};
    if (body.authType === 'local' || existing?.authType === 'local') {
      if (existing && existing.authType !== 'local') throw new Error('Cannot change an SSH account to this machine.');
      if (existing?.authType === 'local' && body.authType !== undefined && body.authType !== 'local') {
        throw new Error('Cannot change this machine account to SSH.');
      }
      if (db.hostedLocalAccountId() || process.env.GATE_ACCOUNT === '1') throw new Error('Invalid authentication method');
      if (process.platform !== 'linux' && process.platform !== 'darwin') {
        throw new Error('Local machine accounts are supported on Linux and macOS.');
      }
      return {
        name: text(body.name, 'name', 200),
        host: 'localhost',
        username: existing?.username ?? os.userInfo().username,
        port: 0,
        authType: 'local' as const,
        password: '',
        privateKeyPath: '',
      };
    }
    return sshSettings(body, existing);
  };

  async function saveAccount(raw: unknown, existing?: Server) {
    const body = isRecord(raw) ? raw : {};
    const ssh = accountSettings(body, existing);
    const children = existing ? db.listServers().filter((server) => server.sshAccountId === existing.id) : [];
    const overrides = new Map<string, string>();
    const manual = new Map<string, string>();
    const tools = agents.tools();
    const rawExecutables = isRecord(body.executables) ? body.executables : undefined;
    for (const tool of tools) {
      const value = rawExecutables?.[tool.id];
      if (value === undefined) continue;
      const executable = value === '' ? tool.executable : text(value, 'tool executable', 4096);
      if (executable !== tool.executable && !executable.startsWith('/')) throw new Error(`Use an absolute path for ${tool.name}.`);
      if (value) manual.set(tool.id, executable);
      for (const child of children.filter((server) => server.tool === tool.id)) overrides.set(child.id, executable);
    }
    const changed = !existing || ssh.host !== existing.host || ssh.port !== existing.port;
    const detected = await discover(ssh, tools, changed && ssh.authType !== 'local' ? accountTarget : undefined).catch((error) => { throw sshFailure(error); });
    const executables = new Map(tools.filter((tool) => detected.includes(tool.id)).map((tool) => [tool.id, tool.executable]));
    for (const [tool, executable] of manual) executables.set(tool, executable);
    const account = db.saveSshAccount(ssh, executables, existing?.id, overrides, new Set(manual.keys()));
    sync();
    return publicServer(account);
  }

  // Check authentication and platform support without saving, deploying or changing an existing connection.
  router.post(['/ssh/accounts/test', '/ssh/accounts/:id/test'], async (req, res) => {
    const account = req.params.id ? db.getServer(String(req.params.id)) : undefined;
    if (req.params.id && account?.tool !== 'ssh') return res.status(404).json({ error: 'SSH account not found' });
    const settings = sshSettings(req.body, account);
    const ssh = await connectSsh(settings, AbortSignal.timeout(25_000));
    try {
      await accountTarget(ssh);
      res.json({ ok: true });
    } catch (error) { throw sshFailure(error); } finally { ssh.end(); }
  });
  router.post('/ssh/accounts', async (req, res) => res.status(201).json(await saveAccount(req.body)));
  router.put('/ssh/accounts/:id', async (req, res) => {
    const account = db.getServer(req.params.id);
    if (account?.tool !== 'ssh') return res.status(404).json({ error: 'SSH account not found' });
    res.json(await saveAccount(req.body, account));
  });
  router.post('/servers', (req, res) => {
    const server = db.createServer(settings(req.body));
    sync();
    res.status(201).json(publicServer(server));
  });
  router.put('/servers/:id', (req, res) => {
    const server = db.getServer(req.params.id);
    if (!server) return res.status(404).json({ error: 'Server not found' });
    const input = settings(req.body, server);
    // A linked tool inherits its account's credentials. Never copy them back onto the tool during an edit.
    if (server.sshAccountId) Object.assign(input, { password: '', passphrase: '', privateKeyPath: '' });
    db.updateServer(server.id, input);
    sync();
    res.json(publicServer(db.getServer(server.id)!));
  });
  router.delete('/servers/:id', (req, res) => {
    db.deleteServer(req.params.id);
    sync();
    res.sendStatus(204);
  });
}
