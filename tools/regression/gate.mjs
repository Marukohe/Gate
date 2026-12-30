import { EventEmitter, once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { test as base, expect } from 'playwright/test';
import { WebSocket, WebSocketServer } from 'ws';
import { claudeAdapter } from '../../server/dist/agents/claude/index.js';
import { CodexService } from '../../server/dist/agents/codex/backend.js';
import { codexAdapter } from '../../server/dist/agents/codex/index.js';
import { AgentService } from '../../server/dist/agents/service.js';
import { gateAuth } from '../../server/dist/auth.js';
import { createDb } from '../../server/dist/db.js';
import { Gateways } from '../../server/dist/gateways.js';
import { createHtmlPreviewServer } from '../../server/dist/html-preview-server.js';
import { INPUT_BODY_LIMIT } from '../../server/dist/images.js';
import { routes } from '../../server/dist/routes.js';
import { teamRoutes } from '../../server/dist/routes/teams.js';
import { TeamEngine } from '../../server/dist/teams/engine.js';
import { createTeamTransport } from '../../server/dist/teams/transport.js';
import { shellCommand } from '../../server/dist/ssh.js';

// Replace the SSH peer only. Browser actions still pass through Gate's routes,
// agent dispatch and native request/response translation.
class NativeSession {
  calls = [];
  replies = [];
  thread = { id: 'native', name: 'Review', cwd: '/repo', updatedAt: 1700000000,
    status: { type: 'idle' }, canAcceptDirectInput: true };
  turns = [];
  disconnectOnStart = false;
  uploadError = '';
  gitScratch;
  startAcknowledgement;
  models = [];
  modelError;
  files = new Map();

  connect() {
    this.peer = Object.assign(new EventEmitter(), {
      request: async (method, params) => this.request(method, params),
      send: async message => { this.replies.push(message); },
      projectPaths: async dirs => dirs,
      listDirectory: async (dir) => {
        const prefix = dir.replace(/\/$/, '') + '/';
        const seen = new Map();
        for (const [path, data] of this.files) {
          if (!path.startsWith(prefix)) continue;
          const rest = path.slice(prefix.length);
          const slash = rest.indexOf('/');
          if (slash === -1) seen.set(rest, { name: rest, kind: 'file', symlink: false, size: Buffer.byteLength(data) });
          else if (!seen.has(rest.slice(0, slash))) seen.set(rest.slice(0, slash), { name: rest.slice(0, slash), kind: 'directory', symlink: false, size: 0 });
        }
        return { entries: [...seen.values()], truncated: false };
      },
      readFile: async (path) => {
        const data = this.files.get(path);
        if (data === undefined) throw new Error(`File not found: ${path}`);
        return Buffer.isBuffer(data) ? data : Buffer.from(data);
      },
      shell: async (cwd, command) => {
        if (!this.gitScratch || !cwd.startsWith(this.gitScratch + '/')) throw new Error('Shell access requires the test Git directory.');
        const shell = process.env.SHELL || '/bin/sh';
        const result = spawnSync(shell, ['-c', shellCommand(cwd, command)], { encoding: 'utf8', env: { ...process.env, SHELL: shell } });
        return { stdout: result.stdout, stderr: result.stderr, exitCode: result.status, timedOut: false, truncated: false, error: result.error?.message };
      },
      close() {},
    });
    return this.peer;
  }

  request(method, params) {
    this.calls.push({ method, params });
    switch (method) {
      case 'thread/list': {
        const { model, reasoningEffort, ...summary } = this.thread;
        return { data: [summary], nextCursor: null };
      }
      case 'thread/resume':
      case 'thread/read': return { thread: this.thread };
      case 'thread/items/list':
        return { data: [{ item: { id: 'previous', type: 'agentMessage', text: 'Existing history' } }], nextCursor: null };
      case 'thread/turns/list': return { data: this.turns, nextCursor: null };
      case 'model/list':
        if (this.modelError) throw new Error(this.modelError);
        return { data: this.models, nextCursor: null };
      case 'account/rateLimits/read': return {};
      case 'turn/start':
        this.thread.status = { type: 'active', activeFlags: [] };
        this.turns = [{ id: 'active-turn', status: 'inProgress' }];
        if (this.disconnectOnStart) {
          this.peer.emit('disconnected');
          throw new Error('Lost acknowledgement');
        }
        return this.startAcknowledgement?.then(() => ({ turn: this.turns[0] })) ?? { turn: this.turns[0] };
      case 'turn/steer': return { turnId: this.turns[0].id };
      case 'turn/interrupt':
        this.thread.status = { type: 'idle' };
        this.turns[0].status = 'interrupted';
        return {};
      default: throw new Error('Unexpected RPC: ' + method);
    }
  }

  get writes() {
    return this.calls.filter(({ method }) => method.startsWith('turn/') || method === 'thread/start');
  }
}

// The second tool supplies settings and session metadata without launching a native tool.
function idleBackend(tool, state) {
  let servers = [];
  return Object.assign(new EventEmitter(), {
    sync: (connections) => { servers = connections; },
    monitor: () => ({ servers: servers.map(({ id, name, host, port, username, createdAt }) => ({
      id, name, host, port, username, createdAt, tool: tool.id, toolName: tool.name,
      ...state.place, state: 'connected', sessions: [...state.sessions.values()].map(({ model, effort, ...summary }) => summary), hasMore: false,
    })) }),
    monitorVersion: () => 0,
    async detail(_serverId, id) {
      state.detailReads.push(id);
      const read = state.beforeDetail.get(id);
      if (read) await read();
      const session = state.sessions.get(id);
      if (!session) throw new Error('Session not found');
      return { session, items: state.items?.get(id) ?? [], requests: [],
        ...(state.sideQuestion && { capabilities: { sideQuestion: true } }) };
    },
    async models(_serverId, sessionId) {
      state.modelRequests.push(sessionId);
      return state.models.get(sessionId) ?? [];
    },
    sideQuestion: (...args) => state.sideQuestion(...args),
    async suggest() {},
    close() {},
  });
}

export const test = base.extend({
  withClaude: [false, { option: true }],
  withSuggestions: [false, { option: true }],
  // Shows the second tool on a machine of its own, as another account Gate would report it.
  claudeOn: [undefined, { option: true }],
  other: async ({ browser }, use) => {
    const page = await browser.newPage();
    try { await use(page); } finally { await page.close(); }
  },
  gate: async ({ withClaude, withSuggestions, claudeOn }, use) => {
    const db = createDb(':memory:');
    // This Gate plays the account Gate that runs Codex for its own local account.
    const account = db.ensureLocalAccount('Development', 'tester');
    const server = db.createServer({ name: 'Development', host: 'localhost', username: 'tester',
      port: 0, authType: 'local', tool: 'codex', sshAccountId: account.id });
    const claude = withClaude ? db.createServer({ name: 'Development', host: 'localhost', username: 'tester',
      port: 0, authType: 'local', tool: 'claude', sshAccountId: account.id }) : undefined;
    const native = new NativeSession();
    const backend = new CodexService(async () => native.connect());
    const readDetail = backend.detail.bind(backend);
    // Codex questions take one option. `native.multiple` marks them as those of another tool, and null as those of an older Gate.
    backend.detail = async (...args) => {
      const detail = await readDetail(...args);
      return native.multiple === undefined ? detail : { ...detail, requests: detail.requests.map(request => ({ ...request,
        questions: request.questions.map(question => ({ ...question, multiple: native.multiple ?? undefined })) })) };
    };
    const adapters = [{ ...codexAdapter, createBackend: () => backend }];
    const secondary = { place: claudeOn, sessions: new Map(), models: new Map(), modelRequests: [], detailReads: [], beforeDetail: new Map() };
    if (claude) adapters.push({ ...claudeAdapter, createBackend: () => idleBackend(claudeAdapter.tool, secondary) });
    const agents = new AgentService(adapters, 'codex', withSuggestions ? db : undefined);
    const app = express();
    const http = createServer(app);
    const token = 'test-access-token';
    const access = gateAuth(token, db.instanceId);
    const sockets = new WebSocketServer({ server: http, path: '/ws', verifyClient: ({ req }) => access.auth(req) });
    const broadcast = event => {
      for (const socket of sockets.clients) if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event));
    };
    agents.on('event', broadcast);
    const gateways = new Gateways(db, broadcast);
    // Members run through the real session API. Git tests opt in with a temporary directory.
    const transport = createTeamTransport(agents, gateways);
    const teamTransport = { ...transport, worktrees: async (...args) => native.gitScratch ? transport.worktrees(...args) : null,
      // The model's answer is the only part of a suggestion that tests replace.
      suggest: async (...args) => withSuggestions ? native.suggest(...args) : transport.suggest(...args) };
    const teamChanged = teamId => broadcast({ type: 'team', serverId: '', teamId });
    const teams = new TeamEngine(db.teams, teamTransport, teamChanged, { pollInterval: 50 });
    const teamTimer = setInterval(() => void teams.tick(), 50);
    const htmlPreview = createHtmlPreviewServer((serverId, threadId, filePath) => agents.file(serverId, threadId, filePath), {
      host: '127.0.0.1', preferredPort: 0,
    });
    try {
      app.use('/api', access.router, express.json({ limit: INPUT_BODY_LIMIT }), htmlPreview.router, gateways.router());
      app.use('/api', (req, res, next) => {
        if (native.uploadError && req.method === 'POST' && req.path.endsWith('/files/upload')) {
          return res.status(500).json({ error: native.uploadError });
        }
        if (native.beforeApi) return void Promise.resolve(native.beforeApi(req, res, next)).catch(next);
        next();
      });
      app.get('/api/update', (_req, res) => res.json(null));
      app.use('/api', teamRoutes(db, teams, teamTransport, teamChanged));
      app.use('/api', routes(db, agents, undefined, undefined, gateways));
      app.use((error, _req, res, _next) => res.status(400).json({ error: error.message }));
      const dist = fileURLToPath(new URL('../../client/dist/', import.meta.url));
      // Hashed files are cached as by the real server, so `native.assets` lists what a browser really had to load.
      app.use('/assets', (req, _res, next) => { (native.assets ??= []).push(req.path); next(); }, express.static(dist + 'assets', { maxAge: '1y', immutable: true }));
      app.use(express.static(dist));
      await backend.refresh(server.id);
      http.listen(0, '127.0.0.1');
      await once(http, 'listening');
      const origin = 'http://127.0.0.1:' + http.address().port;
      const serverUrl = origin + '/api/servers/' + server.id;
      const sessionUrl = serverUrl + '/sessions/' + native.thread.id;
      async function open(page) {
        await page.goto(origin + '/#session/' + server.id + '/' + native.thread.id);
        await page.getByLabel('Access token', { exact: true }).fill(token);
        await page.getByRole('button', { name: 'Sign in', exact: true }).click();
        await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
      }
      await use({ native, open, origin, serverUrl, sessionUrl, sockets, htmlPreview, teamStore: db.teams, claudeId: claude?.id, secondary });
    } finally {
      clearInterval(teamTimer);
      htmlPreview.close();
      for (const socket of sockets.clients) socket.terminate();
      sockets.close();
      http.closeAllConnections();
      http.close();
      gateways.close();
      agents.close();
      db.close();
    }
  },
});
