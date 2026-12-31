import { randomBytes } from 'node:crypto';
import express from 'express';
import compression from 'compression';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { createDb } from './db.js';
import { createAgentService } from './agents/registry.js';
import { routes } from './routes.js';
import { INPUT_BODY_LIMIT } from './images.js';
import { gateAuth, loadAccessToken } from './auth.js';
import { Gateways } from './gateways.js';
import { teamRoutes } from './routes/teams.js';
import { ToolManager } from './agents/installer.js';
import { Terminals } from './terminal/session.js';
import { createScheduleRunner } from './schedules.js';
import { createTodoRunner } from './todos.js';
import { TeamEngine } from './teams/engine.js';
import { createTeamTransport } from './teams/transport.js';
import { createUpdateControl } from './update.js';
import { startToolDiscovery } from './agents/discovery.js';
import { createHtmlPreviewServer } from './html-preview-server.js';
import { httpErrorBody, httpStatus } from './http-error.js';
import { log } from './logger.js';
import { removeStaleSocket } from './account/socket.js';
import { AccountGates, accountCacheDir } from './account/manager.js';
import { adoptionRouter } from './account/adopt-route.js';
import { ApnsPushService } from './apns.js';

const app = express();
const dataDir = process.env.GATE_DATA_DIR || path.join(os.homedir(), '.gate');
fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const { token, source } = loadAccessToken(dataDir, process.env.GATE_TOKEN);
const databaseFile = path.join(dataDir, 'gate.db');
const db = createDb(databaseFile);
for (const file of [databaseFile, databaseFile + '-wal', databaseFile + '-shm']) {
  if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
}
db.migrateSshAccounts();
// An account Gate listens only on a user-private Unix socket that its parent Gate reaches over SSH.
const socketPath = process.env.GATE_SOCKET;
if (process.env.GATE_ACCOUNT === '1') db.ensureLocalAccount(os.hostname(), os.userInfo().username);
// Direct invocations (e.g. external services running server/dist/index.js without bin/serve.js)
// still publish a verified running record so CLI status/start recognize this data directory.
const directInstanceKey = !socketPath && process.env.GATE_ACCOUNT !== '1' && !process.env.GATE_INSTANCE_KEY
  ? randomBytes(32).toString('hex')
  : undefined;
if (directInstanceKey) process.env.GATE_INSTANCE_KEY = directInstanceKey;
const access = gateAuth(token, db.instanceId, dataDir);
app.use('/api', access.router);
app.use(express.json({ limit: INPUT_BODY_LIMIT }));
const agents = createAgentService(db);
const http = createServer({ noDelay: true }, app);
// Keep idle peer/browser HTTP connections alive well past the 5s session poll interval to avoid keep-alive close races.
http.keepAliveTimeout = 65_000;
http.headersTimeout = 70_000;
const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 });
const terminalWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
const scheduledPrompts = createScheduleRunner(db, agents);
const todos = createTodoRunner(db.todos, agents);
const localOnly = new WeakSet<WebSocket>();
// Session event sockets are read-only. Interactive terminals have their own byte stream.
const broadcast = (event: object, relayed = false) => {
  const data = JSON.stringify(event);
  for (const client of wss.clients) if (client.readyState === WebSocket.OPEN && !(relayed && localOnly.has(client))) {
    if (client.bufferedAmount > 2 * 1024 * 1024) client.terminate(); else client.send(data);
  }
};
agents.on('event', broadcast);
const gateways = new Gateways(db, (event, local) => {
  broadcast(event, !local);
  apns?.notifyEvent();
});
const apns = process.env.GATE_ACCOUNT === '1' ? undefined : new ApnsPushService(dataDir, db, agents, gateways);
if (apns) {
  agents.on('event', () => apns.notifyEvent());
}
const accountGates = new AccountGates(db, gateways, accountCacheDir(dataDir));
const teamTransport = createTeamTransport(agents, gateways, (serverId, sessionId) => db.cachedVisibility(serverId).archivedIds.has(sessionId));
const teamChanged = (teamId: string) => {
  broadcast({ type: 'team', serverId: '', teamId }, true);
  apns?.notifyEvent();
};
// Teams belong to the Gate the user opens. Account Gates only run the members' sessions.
const teams = process.env.GATE_ACCOUNT === '1' ? undefined
  : new TeamEngine(db.teams, teamTransport, teamChanged, { accountUpdateYield: accountGates.yieldHook() });
if (teams) accountGates.attachTeams(teams.accountUpdateObserver());
if (process.env.GATE_ACCOUNT !== '1') accountGates.start();
const manager = new ToolManager(db, agents);
const terminals = new Terminals(db, agents, gateways, manager);
const updates = createUpdateControl(() => manager.busy || terminalWss.clients.size > 0 || terminals.busy || scheduledPrompts.busy || todos.busy || agents.busy || !!teams?.busy);
app.use('/api', updates.router);
http.on('upgrade', (req, socket, head) => {
  const [pathname, search] = (req.url ?? '').split('?', 2);
  const hub = pathname === '/ws' ? wss : pathname === '/ws/terminal' ? terminalWss : undefined;
  if (!hub) { socket.destroy(); return; }
  if (!access.auth(req)) { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return; }
  if (hub === terminalWss && updates.draining) { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n'); return; }
  const query = new URLSearchParams(search);
  if ('setNoDelay' in socket && typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
  hub.handleUpgrade(req, socket, head, (client) => {
    if (hub === wss && query.get('local') === '1') localOnly.add(client);
    hub.emit('connection', client, req);
    if (hub === terminalWss) void terminals.open(client, query);
  });
});
const port = Number(process.env.PORT) || 3030;
const host = process.env.HOST || '0.0.0.0';
const previewPortRaw = process.env.GATE_PREVIEW_PORT;
const previewPort = previewPortRaw === undefined ? port + 1 : previewPortRaw === 'off' ? -1 : Number(previewPortRaw);
const previewEnabled = !socketPath && Number.isInteger(previewPort) && previewPort >= 0 && previewPort <= 65535;
const htmlPreviewServer = previewEnabled ? createHtmlPreviewServer(
  async (serverId, threadId, filePath) => (await gateways.readSessionFile(serverId, threadId, filePath)) ?? agents.file(serverId, threadId, filePath),
  { host, preferredPort: previewPort, configuredOrigin: process.env.GATE_PREVIEW_ORIGIN },
) : undefined;
// Monitor snapshots and history pages can carry hundreds of KiB of repeated text.
// Match both local and relayed reads before either router writes the response.
app.get(['/api/monitor', '/api/servers/:id/sessions/:thread'], compression({ level: 1, threshold: '4kb' }));
if (htmlPreviewServer) app.use('/api', htmlPreviewServer.router);
if (apns) app.use('/api', apns.router());
app.use('/api', accountGates.router());
if (process.env.GATE_ACCOUNT === '1') app.use('/api', adoptionRouter(db, agents));
app.use('/api', gateways.router());
if (teams) app.use('/api', teamRoutes(db, teams, teamTransport, teamChanged));
app.use('/api', routes(db, agents, undefined, undefined, gateways, manager, accountGates));
app.use('/api', (_req, res) => res.status(404).json({ error: 'Not found' }));
app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(httpStatus(error)).json(httpErrorBody(error));
});
const lastPong = new WeakMap<WebSocket, number>();
const hubs = [wss, terminalWss];
const pulse = (hub: WebSocketServer, timeout: number) => {
  const now = Date.now();
  for (const client of hub.clients) {
    if (now - (lastPong.get(client) ?? now) >= timeout) { client.terminate(); continue; }
    if (client.readyState === WebSocket.OPEN) client.ping();
  }
};
const heartbeat = setInterval(() => pulse(wss, 60_000), 30_000);
const terminalHeartbeat = setInterval(() => pulse(terminalWss, 45_000), 15_000);
const bunGc = (globalThis as { Bun?: { gc?: (sync?: boolean) => void } }).Bun?.gc;
const gcTimer = bunGc ? setInterval(() => {
  if (process.memoryUsage().rss > 64 * 1024 * 1024) bunGc(false);
}, 5 * 60_000) : undefined;
gcTimer?.unref();
for (const hub of hubs) hub.on('connection', (client, req) => {
  lastPong.set(client, Date.now());
  client.on('error', () => client.terminate());
  client.on('pong', () => {
    if (access.auth(req)) lastPong.set(client, Date.now());
    else client.close(1008, 'Access expired');
  });
});
const clientDist = fileURLToPath(new URL('../../client/dist/', import.meta.url));
if (fs.existsSync(path.join(clientDist, 'index.html'))) {
  app.use(compression({ filter: (req, res) => !req.headers.range && compression.filter(req, res) }));
  app.use('/assets', express.static(path.join(clientDist, 'assets'), { maxAge: '1y', immutable: true }));
  app.use('/assets', (_req, res) => res.status(404).type('text/plain').send('Not found'));
  app.use(express.static(clientDist, {
    setHeaders(res, filePath) {
      if (filePath.endsWith('index.html') || filePath.endsWith('sw.js')) res.setHeader('Cache-Control', 'no-cache');
    },
  }));
  app.get('/{*path}', (_req, res) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile('index.html', { root: clientDist });
  });
}
const checkTasks = () => {
  if (updates.draining) return;
  void scheduledPrompts.tick().catch((error: Error) => log.error('Scheduled prompt check failed', { error: error.message }));
  void teams?.tick().catch((error: Error) => log.error('Team check failed', { error: error.message }));
  void todos.tick().catch((error: Error) => log.error('Todo check failed', { error: error.message }));
};
const scheduleTimer = setInterval(checkTasks, 1_000);
const stopToolDiscovery = startToolDiscovery(db, agents);
const stopVersionMonitor = manager.startVersionMonitor({
  isAccount: process.env.GATE_ACCOUNT === '1',
  probeMissingAccounts: () => gateways.probeAccountTools(false, true),
  observedTools: () => [
    ...db.monitorAccounts().flatMap((account) => manager.catalog(account.id)),
    ...gateways.observedTools(),
  ],
});
let usageWarmInitial: NodeJS.Timeout | undefined;
let usageWarmInterval: NodeJS.Timeout | undefined;
if (process.env.GATE_ACCOUNT === '1') {
  const warmUsage = () => { if (!updates.draining) void agents.warmAccountUsage(); };
  usageWarmInitial = setTimeout(warmUsage, 15_000);
  usageWarmInitial.unref();
  usageWarmInterval = setInterval(warmUsage, 10 * 60_000);
  usageWarmInterval.unref();
}
const writePidFile = (file: string) => {
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temp, `${process.pid}\n`, { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* Ignore cleanup failure. */ }
    throw error;
  }
};
let directRecordCleanupRegistered = false;
const started = () => {
  if (directInstanceKey) {
    const record = path.join(dataDir, 'standalone-running.json');
    const probeHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host;
    const url = 'http://' + (probeHost.includes(':') ? '[' + probeHost + ']' : probeHost) + ':' + port;
    fs.writeFileSync(record, JSON.stringify({
      pid: process.pid,
      url,
      host,
      port,
      dataDir: path.resolve(dataDir),
      startedAt: Date.now(),
      key: directInstanceKey,
      service: null,
      direct: true,
    }), { mode: 0o600 });
    if (!directRecordCleanupRegistered) {
      directRecordCleanupRegistered = true;
      process.once('exit', () => {
        try {
          if (JSON.parse(fs.readFileSync(record, 'utf8')).pid === process.pid) fs.unlinkSync(record);
        } catch { /* gone */ }
      });
    }
  }
  console.log(`Gate running on ${socketPath ?? `http://${host}:${port}`}\nAccess token: ${source}`);
  updates.ready();
  if (process.env.GATE_UPDATE_WORKER !== '1' && process.connected) {
    process.send?.({ type: 'gate:ready' }, () => {});
  }
  apns?.start();
  checkTasks();
};
http.on('error', (error: NodeJS.ErrnoException) => {
  if (!socketPath) {
    const inUse = error.code === 'EADDRINUSE' || /port\s+\d+\s+in\s+use/i.test(error.message);
    if (inUse) {
      const nextPort = port < 65535 ? port + 1 : 3031;
      console.error(`Port ${port} is already in use by another program.\nChoose another port:\n  gate -p ${nextPort}`);
      process.exit(1);
    }
    if (error.code === 'EACCES' || error.code === 'EADDRNOTAVAIL') {
      console.error(`Could not listen on ${host}:${port}: ${error.message}`);
      process.exit(1);
    }
  }
  throw error;
});
if (socketPath) {
  await removeStaleSocket(socketPath);
  const umask = process.umask(0o077);
  http.listen(socketPath, () => {
    process.umask(umask);
    fs.chmodSync(socketPath, 0o600);
    if (process.env.GATE_PID_FILE) writePidFile(process.env.GATE_PID_FILE);
    started();
  });
} else http.listen(port, host, started);
let closingAt = 0;
function shutdown(signal?: NodeJS.Signals) {
  if (closingAt) {
    if ((signal === 'SIGINT' || signal === 'SIGTERM') && Date.now() - closingAt > 250) {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    }
    return;
  }
  closingAt = Date.now();
  stopToolDiscovery();
  stopVersionMonitor();
  clearTimeout(usageWarmInitial); clearInterval(usageWarmInterval);
  clearInterval(scheduleTimer); scheduledPrompts.close(); todos.close();
  clearInterval(heartbeat); clearInterval(terminalHeartbeat); clearInterval(gcTimer);
  htmlPreviewServer?.close();
  apns?.stop();
  terminals.close(); accountGates.close(); gateways.close(); agents.close(); db.close();
  for (const hub of hubs) {
    for (const client of hub.clients) client.terminate();
    hub.close();
  }
  const forceExit = setTimeout(() => process.exit(0), 3_000);
  forceExit.unref();
  http.close(() => { clearTimeout(forceExit); process.exit(0); });
  http.closeIdleConnections?.();
  http.closeAllConnections?.();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
if (process.send) process.on('disconnect', () => shutdown());
