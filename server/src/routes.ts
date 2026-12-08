import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { Router } from 'express';
import { availableDirectories, excludedDirectories, visibleSessions } from './visibility.js';
import type { Database } from './db.js';
import { publicServer } from './db.js';
import type { AgentService } from './agents/service.js';
import type { ScheduleSettings, Server, ServerEvent } from './types.js';
import { previewSessionFile, sendSessionFile } from './session-files.js';
import { searchWorkspace } from './workspace-search.js';
import { SessionGit } from './session-git.js';
import { sshHosts } from './ssh-config.js';
import { desktopTool } from './mac/tools.js';
import { deployDesktop } from './mac/deploy.js';
import { desktopVersion, updateDesktop } from './mac/update.js';
import { ToolManager } from './agents/installer.js';
import { discoverTools } from './agents/discovery.js';
import type { Gateways } from './gateways.js';
import type { AccountGates } from './account/manager.js';
import { nextScheduledRun } from './schedule-timing.js';
import { readHandoff } from './handoff.js';

function text(value: unknown, name: string, max = 200_000): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new Error(`Invalid ${name}`);
  return value.trim();
}
function isSessionKey(key: unknown): key is string {
  if (typeof key !== 'string' || key.length > 8192) return false;
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && parts.length === 2 && parts.every(part =>
      typeof part === 'string' && part.length > 0 && !part.includes('\0')) && JSON.stringify(parts) === key;
  } catch { return false; }
}
function filePath(value: unknown): string {
  // Preserve whitespace in filenames; SFTP paths are not shell commands.
  if (typeof value !== 'string' || !value || value.length > 4096 || /[\0\r\n]/.test(value)) throw new Error('Invalid file path');
  return value;
}
function scheduleSettings(body: Record<string, unknown>): ScheduleSettings {
  const cwd = filePath(body.cwd);
  if (!cwd.startsWith('/')) throw new Error('Use an absolute working directory');
  const prompt = text(body.prompt, 'prompt');
  if (prompt.startsWith('!')) throw new Error('Scheduled prompts must be sent to the AI. Enter a prompt without the shell prefix.');
  const timeZone = text(body.timeZone, 'time zone', 128);
  try { new Intl.DateTimeFormat('en-US', { timeZone }); } catch { throw new Error('Choose a valid time zone.'); }
  const { intervalSeconds, time, weekday } = body;
  if (intervalSeconds !== undefined && intervalSeconds !== null) {
    if (typeof intervalSeconds !== 'number' || !Number.isSafeInteger(intervalSeconds) || intervalSeconds < 1 ||
        Date.now() + intervalSeconds * 1000 > 8.64e15) throw new Error('Choose a valid interval of at least one second.');
    return { cwd, prompt, time: '00:00', timeZone, weekday: null, intervalSeconds };
  }
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new Error('Choose a valid time.');
  if (weekday !== null && (typeof weekday !== 'number' || !Number.isInteger(weekday) || weekday < 0 || weekday > 6)) {
    throw new Error('Choose every day or a day of the week.');
  }
  return { cwd, prompt, time, timeZone, weekday };
}
export function routes(db: Database, agents: AgentService, hosts = sshHosts, discover = discoverTools, gateways?: Gateways, deploy = deployDesktop, updateMac = updateDesktop, manager = new ToolManager(db, agents),
  accounts?: Pick<AccountGates, 'status' | 'version'>) {
  const router = Router();
  const sync = () => agents.sync(db.agentServers());
  sync();
  router.get('/servers/:id/ai-tools', async (req, res) => res.json(await manager.inventory(req.params.id, req.query.setup === '1')));
  router.post('/servers/:id/ai-tools/:tool', (req, res) => {
    res.status(202).json(manager.start(req.params.id, req.params.tool, req.body?.action));
  });
  router.get('/tools', (_req, res) => res.json({ tools: agents.tools() }));
  router.get('/ssh/hosts', async (_req, res) => res.json({ hosts: await hosts.list() }));
  router.get('/ssh/hosts/:alias', async (req, res) => res.json(await hosts.resolve(req.params.alias)));
  router.get('/health', (_req, res) => res.json({ status: 'ok' }));
  router.put('/preferences/simple-mode', (req, res) => {
    const enabled: unknown = req.body?.enabled;
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'Provide a boolean for simple mode.' });
    db.setSimpleMode(enabled);
    res.json({ simpleMode: enabled });
  });
  router.put('/preferences/pins', (req, res) => {
    const { key, pinned } = req.body ?? {};
    if (!isSessionKey(key) || typeof pinned !== 'boolean') return res.status(400).json({ error: 'Invalid session pin.' });
    db.setSessionPin(key, pinned);
    res.json({ pinnedSessions: db.pinnedSessions() });
  });
  router.post('/preferences/pins/import', (req, res) => {
    const keys: unknown = req.body?.keys;
    if (!Array.isArray(keys)) return res.status(400).json({ error: 'Invalid pinned sessions.' });
    db.importSessionPins(keys.filter(isSessionKey));
    res.json({ pinnedSessions: db.pinnedSessions() });
  });
  router.get('/servers/:id/sessions/:thread/todos', (req, res) => {
    const { id, thread } = req.params;
    const server = db.getServer(id);
    if (!server || server.tool === 'ssh') return res.status(404).json({ error: 'Tool connection not found.' });
    res.json({ todos: db.todos.list(id, thread), acceptsBatch: true });
  });
  router.post('/servers/:id/sessions/:thread/todos', async (req, res) => {
    const { id, thread } = req.params;
    const server = db.getServer(id);
    if (!server || server.tool === 'ssh') return res.status(404).json({ error: 'Tool connection not found.' });
    if (!agents.supportsTodos(id)) return res.status(409).json({ error: 'This tool does not support todo lists.' });
    const batch: unknown = req.body?.prompts;
    if (batch !== undefined && (!Array.isArray(batch) || !batch.length || batch.length > 100)) {
      throw new Error('Add between 1 and 100 tasks at a time.');
    }
    const prompts = (batch ?? [req.body?.prompt]).map((value: unknown) => {
      const prompt = text(value, 'task');
      if (prompt.startsWith('!')) throw new Error('Enter an AI task without the shell prefix.');
      return prompt;
    });
    const sessionId = text(thread, 'session ID', 200);
    await agents.workingDirectory(id, sessionId);
    if (batch === undefined) res.status(201).json(db.todos.add(id, sessionId, prompts[0]));
    else res.status(201).json({ todos: db.todos.addMany(id, sessionId, prompts) });
  });
  router.delete('/servers/:id/sessions/:thread/todos/:todo', (req, res) => {
    const { id, thread, todo } = req.params;
    const taskId = Number(todo);
    if (!Number.isSafeInteger(taskId) || taskId < 1) return res.status(400).json({ error: 'Invalid task ID.' });
    if (!db.todos.remove(id, thread, taskId)) return res.status(409).json({ error: 'This task has already started or was removed.' });
    res.status(204).end();
  });
  router.get('/schedules', async (req, res) => {
    const local = db.schedules.list();
    const peers = req.query.local === '1' ? undefined : await gateways?.schedules();
    res.set('Cache-Control', 'no-store');
    res.json({ schedules: [...local, ...peers?.schedules ?? []], unavailable: peers?.unavailable ?? [] });
  });
  router.post('/servers/:id/schedules', (req, res) => {
    const server = db.getServer(req.params.id);
    if (!server || server.tool === 'ssh') return res.status(404).json({ error: 'Tool connection not found.' });
    const settings = scheduleSettings(req.body ?? {});
    res.status(201).json(db.schedules.create(server.id, settings, nextScheduledRun(settings, Date.now())));
  });
  router.post('/servers/:id/sessions/:thread/schedules', async (req, res) => {
    const server = db.getServer(req.params.id);
    if (!server || server.tool === 'ssh') return res.status(404).json({ error: 'Tool connection not found.' });
    const { thread } = req.params;
    const cwd = await agents.workingDirectory(server.id, thread);
    const settings = scheduleSettings({ ...req.body, cwd });
    res.status(201).json(db.schedules.create(server.id, settings, nextScheduledRun(settings, Date.now()), thread));
  });
  router.put('/servers/:id/schedules/:schedule', (req, res) => {
    const current = db.schedules.get(req.params.id, req.params.schedule);
    if (!current) return res.status(404).json({ error: 'Schedule not found.' });
    const settings = scheduleSettings(current.sessionId ? { ...req.body, cwd: current.cwd } : req.body ?? {});
    if (typeof req.body.enabled !== 'boolean') throw new Error('Choose whether the schedule is enabled.');
    const nextRunAt = req.body.enabled ? nextScheduledRun(settings, Date.now()) : null;
    res.json(db.schedules.update(current.serverId, current.id, settings, nextRunAt));
  });
  router.delete('/servers/:id/schedules/:schedule', (req, res) => {
    db.schedules.remove(req.params.id, req.params.schedule);
    res.sendStatus(204);
  });
  router.get('/servers', async (req, res) => {
    const local = db.listServers().map(publicServer);
    const remote = req.query.local === '1' ? [] : await gateways?.servers() ?? [];
    res.json([...local, ...remote]);
  });
  router.get('/servers/:id/models', async (req, res) => res.json({ models: await agents.models(req.params.id, typeof req.query.session === 'string' ? req.query.session : undefined) }));
  router.get('/servers/:id/usage', async (req, res) => res.json({ buckets: await agents.accountUsage(req.params.id) }));
  router.get('/servers/:id/folders', async (req, res) => {
    const path = req.query.path === undefined ? '.' : filePath(req.query.path);
    if (path !== '.' && !path.startsWith('/')) throw new Error('Use an absolute working directory');
    res.set('Cache-Control', 'no-store');
    res.json(await agents.folders(req.params.id, path));
  });
  const sshSettings = (body: any, existing?: Server) => {
    const port = Number(body.port ?? 22);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SSH port');
    if (!['password', 'privateKey'].includes(body.authType)) throw new Error('Invalid authentication method');
    return { name: text(body.name, 'name', 200), host: text(body.host, 'host', 500), username: text(body.username, 'username', 200),
      port, authType: body.authType as Server['authType'], password: body.password || existing?.password || '',
      privateKeyPath: body.privateKeyPath ? text(body.privateKeyPath, 'key path', 4096) : '' };
  };
  const settings = (body: any, existing?: Server) => {
    const toolId = body.tool ?? existing?.tool ?? agents.defaultToolId;
    const tool = agents.tools().find((tool) => tool.id === toolId);
    if (!tool) throw new Error('Unsupported tool');
    if (existing && toolId !== (existing.tool || agents.defaultToolId)) throw new Error('Add a separate connection for another tool.');
    const executable = body.executablePath ?? body.codexPath ?? existing?.executablePath ?? tool.executable;
    return { ...sshSettings(body, existing),
      defaultWorkingDir: body.defaultWorkingDir === undefined ? existing?.defaultWorkingDir : body.defaultWorkingDir ? text(body.defaultWorkingDir, 'directory', 4096) : '',
      tool: tool.id, executablePath: text(executable, 'tool executable', 4096),
      // Older databases and clients still carry this Codex-specific field.
      codexPath: tool.id === 'codex' ? text(executable, 'tool executable', 4096) : '' };
  };
  async function saveAccount(body: any, existing?: Server) {
    const ssh = sshSettings(body, existing);
    const children = existing ? db.listServers().filter((server) => server.sshAccountId === existing.id) : [];
    const overrides = new Map<string, string>();
    const manual = new Map<string, string>();
    const tools = agents.tools();
    for (const tool of tools) {
      const value = body.executables?.[tool.id];
      if (value === undefined) continue;
      const executable = value === '' ? tool.executable : text(value, 'tool executable', 4096);
      if (executable !== tool.executable && !executable.startsWith('/')) throw new Error(`Use an absolute path for ${tool.name}.`);
      if (value) manual.set(tool.id, executable);
      for (const child of children.filter((server) => server.tool === tool.id)) overrides.set(child.id, executable);
    }
    let platform = '';
    const detected = await discover(ssh, tools, value => { platform = value; });
    const executables = new Map(tools.filter((tool) => detected.includes(tool.id)).map((tool) => [tool.id, tool.executable]));
    for (const [tool, executable] of manual) executables.set(tool, executable);
    const account = db.saveSshAccount(ssh, executables, existing?.id, overrides, new Set(manual.keys()));
    sync();
    return { ...publicServer(account), offerDesktop: platform === 'Darwin' && !account.desktopSocket };
  }
  router.post('/ssh/accounts', async (req, res) => res.status(201).json(await saveAccount(req.body)));
  router.put('/ssh/accounts/:id', async (req, res) => {
    const account = db.getServer(req.params.id);
    if (account?.tool !== 'ssh') return res.status(404).json({ error: 'SSH account not found' });
    res.json(await saveAccount(req.body, account));
  });
  router.post('/ssh/accounts/:id/desktop', async (req, res) => {
    const account = db.getServer(req.params.id);
    if (account?.tool !== 'ssh') return res.status(404).json({ error: 'SSH account not found.' });
    const path = await deploy(account);
    const current = db.getServer(account.id);
    if (!current || current.host !== account.host || current.username !== account.username || current.port !== account.port) {
      throw new Error('SSH account changed during setup. Save the current settings and retry.');
    }
    const tools = db.listServers().filter(s => s.sshAccountId === account.id && desktopTool(s.tool));
    if (!agents.canReconnect(tools.map(s => s.id))) throw new Error('A tool is busy. Retry after its current turn finishes.');
    db.setDesktopSocket(account.id, path);
    sync();
    res.json({ deployed: true });
  });
  router.get('/ssh/accounts/:id/desktop/update', async (req, res) => {
    const account = db.getServer(req.params.id);
    if (account?.tool !== 'ssh' || !account.desktopSocket) return res.status(404).json({ error: 'Mac desktop Gate not found.' });
    res.json(await desktopVersion(account));
  });
  router.post('/ssh/accounts/:id/desktop/update', async (req, res) => {
    const account = db.getServer(req.params.id);
    if (account?.tool !== 'ssh' || !account.desktopSocket) return res.status(404).json({ error: 'Mac desktop Gate not found.' });
    const ids = db.listServers().filter(s => s.sshAccountId === account.id && desktopTool(s.tool)).map(s => s.id);
    if (!agents.canReconnect(ids)) return res.status(409).json({ error: 'A desktop tool is busy. Retry after its current turn finishes.' });
    res.json({ result: await updateMac(account, req.body?.confirmLegacyRestart === true) });
  });
  router.post('/servers', (req, res) => { const server = db.createServer(settings(req.body)); sync(); res.status(201).json(publicServer(server)); });
  router.put('/servers/:id', (req, res) => {
    const server = db.getServer(req.params.id);
    if (!server) return res.status(404).json({ error: 'Server not found' });
    db.updateServer(server.id, settings(req.body, server)); sync(); res.json(publicServer(db.getServer(server.id)!));
  });
  router.delete('/servers/:id', (req, res) => { db.deleteServer(req.params.id); sync(); res.sendStatus(204); });
  const monitorCache = new Map<'local' | 'full', { versionKey?: string; json: string; etag: string; gzip?: Buffer }>();
  const fastEtag = (payload: string) => {
    const bun = (globalThis as { Bun?: { hash(input: string): number | bigint } }).Bun;
    const digest = bun ? bun.hash(payload).toString(36) : createHash('sha1').update(payload).digest('base64url').slice(0, 16);
    return `W/"${payload.length.toString(16)}-${digest}"`;
  };
  const sendCachedJson = (req: import('express').Request, res: import('express').Response, entry: { json: string; etag: string; gzip?: Buffer }) => {
    res.set('ETag', entry.etag);
    const inm = req.headers['if-none-match'];
    if (inm === entry.etag || (typeof inm === 'string' && inm.includes(entry.etag))) {
      res.status(304).end();
      return;
    }
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.vary('Accept-Encoding');
    if (entry.json.length >= 4096 && /\bgzip\b/i.test(String(req.headers['accept-encoding'] ?? ''))) {
      entry.gzip ??= gzipSync(Buffer.from(entry.json), { level: 1 });
      res.set('Content-Encoding', 'gzip');
      res.end(entry.gzip);
      return;
    }
    res.end(entry.json);
  };
  router.get('/monitor', async (req, res) => {
    const isLocal = req.query.local === '1';
    const cacheKey = isLocal ? 'local' : 'full';
    const agentRev = agents.monitorVersion?.();
    const remote = isLocal ? undefined : await gateways?.monitor();
    const remoteRev = isLocal ? 0 : (gateways ? gateways.monitorVersion() : 0);
    const versionKey = agentRev !== undefined
      ? `${db.monitorVersion()}:${agentRev}:${manager.version()}:${remoteRev}:${accounts?.version() ?? 0}` : undefined;
    let entry = monitorCache.get(cacheKey);
    if (!entry || !versionKey || entry.versionKey !== versionKey) {
      const snapshot = agents.monitor();
      const accountRows = db.monitorAccounts().map(account => ({ ...account, installableTools: gateways?.accountTools(account.id) ?? manager.catalog(account.id), tool: 'ssh', state: 'connected', sessions: [], hasMore: false,
        ...accounts?.status(account.id) }));
      const local = [...accountRows, ...snapshot.servers.map((server) => {
        const { settings: visibility, archivedIds } = db.cachedVisibility(server.id);
        // A saved Gate name stays in effect until the session is renamed natively, including after a tool gains rename.
        const names = db.sessionDisplayNames(server.id);
        const visible = visibleSessions(server.sessions, visibility, archivedIds);
        const sessions = names?.size ? visible.map((session) => {
          const name = names.get(session.id);
          return name === undefined ? session : { ...session, name };
        }) : visible;
        return { ...server, sessions,
          hasFilters: visibility.excludedDirectories.length > 0 || visibility.archivedSessions.length > 0 };
      })];
      const json = JSON.stringify({ servers: [...local, ...remote?.servers ?? []], gateways: remote?.gateways ?? [], simpleMode: db.simpleMode(),
        pinnedSessions: isLocal ? undefined : db.pinnedSessions() });
      if (!entry || entry.json !== json) {
        entry = { versionKey, json, etag: fastEtag(json) };
        monitorCache.set(cacheKey, entry);
      } else {
        entry.versionKey = versionKey;
      }
    }
    sendCachedJson(req, res, entry);
  });
  router.use('/servers/:id/visibility', (req, res, next) => {
    if (!db.getServer(req.params.id)) return res.status(404).json({ error: 'Server not found' });
    next();
  });
  router.get('/servers/:id/visibility', (req, res) => {
    const settings = db.getVisibility(req.params.id);
    const owner = db.visibilityOwner(req.params.id);
    const sessions = agents.monitor().servers
      .filter(server => db.visibilityOwner(server.id) === owner)
      .flatMap(server => server.sessions);
    res.json({ ...settings, directoryScope: owner !== req.params.id ? 'account' : 'tool', directories: availableDirectories(sessions, settings) });
  });
  router.put('/servers/:id/visibility', (req, res) => {
    db.setExcludedDirectories(req.params.id, excludedDirectories(req.body.excludedDirectories));
    res.json(db.getVisibility(req.params.id));
  });
  router.post('/servers/:id/sessions/:thread/archive', (req, res) => {
    if (!db.getServer(req.params.id)) return res.status(404).json({ error: 'Server not found' });
    db.archiveSession(req.params.id, { id: text(req.params.thread, 'session ID', 200),
      name: text(req.body.name, 'session name', 1000), cwd: typeof req.body.cwd === 'string' ? req.body.cwd.slice(0, 4096) : '' });
    res.json({ archived: true });
  });
  router.delete('/servers/:id/sessions/:thread/archive', (req, res) => {
    if (!db.getServer(req.params.id)) return res.status(404).json({ error: 'Server not found' });
    db.restoreSession(req.params.id, req.params.thread); res.sendStatus(204);
  });
  router.post('/servers/:id/sessions', async (req, res) => {
    const cwd = filePath(req.body.cwd);
    if (!cwd.startsWith('/')) throw new Error('Use an absolute working directory');
    const prompt = text(req.body.prompt, 'first message');
    const session = await agents.create(req.params.id, cwd);
    try { await agents.input(req.params.id, session.id, prompt); res.status(201).json({ session }); }
    catch (error) { res.status(201).json({ session, error: (error as Error).message }); }
  });
  router.get('/servers/:id/sessions/:thread', async (req, res) => {
    const { id, thread } = req.params;
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : undefined;
    const detail = await agents.detail(id, thread, cursor);
    let payload: unknown = detail;
    const name = db.sessionDisplayName(id, thread);
    if (!agents.supportsNativeRename(id)) {
      payload = { ...detail, renameScope: 'display',
        ...(name === undefined ? {} : { nativeName: detail.session.name, session: { ...detail.session, name } }) };
    } else if (name !== undefined) payload = { ...detail, session: { ...detail.session, name } };
    const json = JSON.stringify(payload);
    sendCachedJson(req, res, { json, etag: fastEtag(json) });
  });
  router.post('/servers/:id/sessions/:thread/recover', async (req, res) => {
    const cwd = filePath(req.body.cwd);
    if (!cwd.startsWith('/')) throw new Error('Use an absolute working directory');
    await agents.recoverSession(req.params.id, req.params.thread, cwd);
    res.sendStatus(204);
  });
  router.get('/servers/:id/sessions/:thread/files', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await agents.directory(req.params.id, req.params.thread, req.query.path === undefined ? '.' : filePath(req.query.path)));
  });
  router.get('/servers/:id/sessions/:thread/workspace-search', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const { id, thread } = req.params;
    res.json(await searchWorkspace((command) => agents.shell(id, thread, command), req.query.mode, req.query.q));
  });
  router.get('/servers/:id/sessions/:thread/file', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const file = await agents.file(req.params.id, req.params.thread, filePath(req.query.path));
      if (req.query.view === 'preview') return res.json(previewSessionFile(file.path, file.data));
      await sendSessionFile(res, file.path, file.data, req.query.download === '1');
    } catch (error) {
      if (req.query.view === 'preview') return res.status(400).json({ error: `Cannot open file. ${(error as Error).message}` });
      res.status(400).type('text/plain').send(`Cannot open file. ${(error as Error).message}`);
    }
  });
  const draftGit = (id: string, path: unknown) => {
    const cwd = filePath(path);
    if (!cwd.startsWith('/')) throw new Error('Use an absolute working directory');
    return new SessionGit(command => agents.shell(id, { cwd }, command));
  };
  router.get('/servers/:id/git/worktrees', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await draftGit(req.params.id, req.query.cwd).worktrees());
  });
  router.post('/servers/:id/git/branches', async (req, res) => {
    const repo = draftGit(req.params.id, req.body?.cwd);
    const { mode, branch, directory, head, fromBranch } = req.body;
    const base = { head, branch: fromBranch };
    if (mode === 'worktree') await repo.addWorktree(branch, directory, base);
    else if (mode === 'branch') await repo.createBranch(branch, base);
    else throw new Error('Choose a new branch or worktree.');
    res.status(204).end();
  });
  const git = (id: string, thread: string) => new SessionGit((command) => agents.shell(id, thread, command));
  const gitPath = '/servers/:id/sessions/:thread/git';
  router.get(`${gitPath}/status`, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await git(req.params.id, req.params.thread).status());
  });
  router.post(`${gitPath}/sync`, async (req, res) => {
    res.json(await git(req.params.id, req.params.thread).synchronize(req.body?.action, req.body?.branch, req.body?.upstream));
  });
  router.get(`${gitPath}/diff`, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await git(req.params.id, req.params.thread).diff(req.query.kind, req.query.path, req.query.originalPath));
  });
  router.get(`${gitPath}/history`, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await git(req.params.id, req.params.thread).history(req.query.cursor, req.query.scope));
  });
  router.get(`${gitPath}/commit`, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await git(req.params.id, req.params.thread).commitDiff(req.query.hash));
  });
  router.get(`${gitPath}/worktrees`, async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await git(req.params.id, req.params.thread).worktrees());
  });
  router.post(`${gitPath}/worktrees`, async (req, res) => {
    await git(req.params.id, req.params.thread).addWorktree(req.body?.branch, req.body?.directory);
    res.status(204).end();
  });
  router.post('/servers/:id/sessions/:thread/input', async (req, res) => {
    const message = req.body.text === undefined || (typeof req.body.text === 'string' && !req.body.text.trim()) ? '' : text(req.body.text, 'message');
    res.json(await agents.input(req.params.id, req.params.thread, message,
      req.body.turnId ? text(req.body.turnId, 'turn ID', 200) : undefined,
      req.body.model === undefined ? undefined : text(req.body.model, 'model', 200),
      req.body.effort === undefined ? undefined : text(req.body.effort, 'reasoning effort', 50), req.body.images,
      req.body.serviceTier === undefined ? undefined : text(req.body.serviceTier, 'inference speed', 80)));
  });
  router.post('/servers/:id/sessions/:thread/model', async (req, res) => {
    res.json({ models: await agents.selectModel(req.params.id, req.params.thread, text(req.body.model, 'model', 200)) });
  });
  router.post('/servers/:id/sessions/:thread/shell', async (req, res) => {
    const command = text(req.body.command, 'shell command', 32_000);
    res.json(await agents.shell(req.params.id, req.params.thread, command));
  });
  router.post('/servers/:id/sessions/:thread/rename', async (req, res) => {
    const { id, thread } = req.params;
    if (agents.supportsNativeRename(id)) {
      await agents.rename(id, thread, text(req.body.name, 'session name', 1000));
      if (db.sessionDisplayName(id, thread) !== undefined) {
        db.setSessionDisplayName(id, thread, null);
        agents.emit('event', { serverId: id, threadId: thread, type: 'changed' } satisfies ServerEvent);
      }
    } else {
      const name = req.body.name === null ? null : text(req.body.name, 'session name', 1000);
      // Resolve the original session before writing a display preference.
      await agents.workingDirectory(id, thread);
      db.setSessionDisplayName(id, thread, name);
      agents.emit('event', { serverId: id, threadId: thread, type: 'changed' } satisfies ServerEvent);
    }
    res.json({ renamed: true });
  });
  router.get('/servers/:id/sessions/:thread/handoff', async (req, res) => {
    const { id, thread } = req.params;
    const name = db.sessionDisplayName(id, thread);
    res.set('Cache-Control', 'no-store');
    res.json(await readHandoff(async cursor => {
      const detail = await agents.detail(id, thread, cursor);
      return name ? { ...detail, session: { ...detail.session, name } } : detail;
    }));
  });
  router.post('/servers/:id/sessions/:thread/fork', async (req, res) => {
    const { id, thread } = req.params;
    const session = await agents.fork(id, thread);
    // Gate display names are not native; carry them to the copy.
    const name = db.sessionDisplayName(id, thread);
    if (name) { db.setSessionDisplayName(id, session.id, name); session.name = name; }
    res.status(201).json({ session });
  });
  router.post('/servers/:id/sessions/:thread/interrupt', async (req, res) => {
    res.json(await agents.interrupt(req.params.id, req.params.thread, text(req.body.turnId, 'turn ID', 200)));
  });
  router.post('/servers/:id/sessions/:thread/requests/:request', async (req, res) => {
    await agents.answer(req.params.id, req.params.thread, req.params.request, req.body);
    res.json({ sent: true });
  });
  return router;
}
