import assert from 'node:assert/strict';
import { once } from 'node:events';
import { posix } from 'node:path';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { chromium } from 'playwright';
import { gateAuth } from '../server/dist/auth.js';
import { Gateways } from '../server/dist/gateways.js';
import { createDb, publicServer } from '../server/dist/db.js';
import { routes } from '../server/dist/routes.js';
import { sendSessionFile } from '../server/dist/session-files.js';
import { INPUT_BODY_LIMIT } from '../server/dist/images.js';
const imageFile = { name: '截图.png', mimeType: 'image/png',
  buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64') };
const imageUrl = 'data:image/png;base64,' + imageFile.buffer.toString('base64');
const sourceText = `/* preview\n<script>window.fileExecuted = true</script>\n*/\n\nexport const longName = '${'abc'.repeat(180)}';\n`;
const db = createDb(':memory:');

// Isolated native-session fixtures: no SSH connections or real user conversations.
const server = { id: 'dev', name: 'Development', host: 'dev.local', username: 'alex', port: 22,
  authType: 'privateKey', privateKeyPath: '~/.ssh/id_ed25519', defaultWorkingDir: '/home/alex/projects/gate', hasPassword: false };
server.id = db.createServer(server).id;
const session = (id, name, state, preview) => ({ id, name, state, preview, cwd: `/home/alex/projects/${name}`,
  updatedAt: Date.now() - 120000, canInput: true });
const sessions = [session('api', 'api', 'waiting', 'The migration is ready. May I run the database tests?'),
  session('website', 'website', 'running', 'Updating the settings page and checking mobile layouts.'),
  session('gate', 'gate', 'idle', 'All checks passed. The change is ready to review.')];
sessions.push({ ...session('api-worktree', 'Validate migrations', 'running', 'Checking the migration on a feature branch.'),
  cwd: '/home/alex/worktrees/api-fix', projectPath: '/home/alex/projects/api' });
for (let i = 0; i < 12; i++) sessions.push({ ...session(`past-${i}`, `Past API session ${i}`, 'saved', `Migration notes ${i}`),
  cwd: '/home/alex/projects/api/src', projectPath: '/home/alex/projects/api' });
sessions.push({ ...session('archived-api', 'Archived API work', 'saved', 'Older deployment notes.'),
  cwd: '/home/alex/archive/api', projectPath: '/home/alex/archive/api' });
const monitor = { servers: [{ ...server, state: 'connected', sessions, hasMore: false },
  { id: 'build', name: 'Build server', host: 'build.local', username: 'alex', state: 'connected', hasMore: false,
    sessions: [session('compiler', 'compiler', 'running', 'Running the compiler regression suite.'),
      session('tools', 'tools', 'saved', 'Added a small command to inspect build artifacts.')] }] };
let detail = { session: { ...sessions[2], model: 'fixture-current', effort: 'high' }, items: [{ id: 'u1', kind: 'user', text: 'Simplify the session panel.' },
  { id: 'a1', kind: 'assistant', text: 'The panel now groups sessions by server.\n\n- Running work stays visible.\n- Questions appear in the conversation.\n- Each session has one place to continue.' }],
  capabilities: { rename: true, images: true, steer: true, models: true, effort: true, interrupt: true, usage: true },
  usage: { contextTokens: 12000, contextWindow: 100000, totalTokens: 42000 },
  nextCursor: 'older', turnId: null, requests: [] };
const writes = [];
const gitCommands = [];
const gitRoot = '/home/alex/projects/gate';
const gitBranch = 'feature/review';
const gitWorktree = `${gitRoot}-feature-review`;
const draftTrees = new Map([[gitRoot, 'main'], [gitWorktree, gitBranch]]);
const gitMerge = 'a'.repeat(40);
const gitLeft = 'b'.repeat(40);
const gitRight = 'c'.repeat(40);
const gitInitial = 'd'.repeat(40);
const gitSnapshot = 'e'.repeat(40);
const historyCommit = (hash, parents, subject, refs = '') => [hash, parents, subject, 'Alex', '2026-11-01T12:00:00Z', refs];
let worktreeCreated = false;
const createdOn = [];
const directoryReads = [];
let releaseSlowFile;
const separateDetails = new Map();
let sshHostsUnavailable = false;
let releaseSshHost;
let modelsUnavailable = false;
let holdDetail = null;
let holdInput = false;
let releaseInput;
let holdShell = false;
let releaseShell;
let historyProbe = false;
let simpleHistoryProbe = '';
const simpleHistoryRequests = [];
const graph = 'flowchart TB\n    iPhone & iPad & Mac --> SDK[GateKit · Swift]\n    SDK & Web --> Gate[子 Gate]';
const diagram = '\n\n```mermaid\n' + graph + '\n```';
const continuationIntro = 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.';
const compactedText = continuationIntro + '\n\n\nSummary:\n1. Primary Request and Intent:\nEarlier work.';
let slowFirstPage = false;
let sparseHistory = false;
let probeStream = '';
let releaseHistory;
let failHistory = true;
const historyRequests = [];
const probeMessages = (prefix, count) => Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}`, kind: 'assistant',
  text: `${prefix} message ${i}\n\nA paragraph to make this conversation scroll.` + (prefix === 'current' && i === 39
    ? '\n\n```ts\nconst answer = 42;\n```\n\n| Name | Value |\n| --- | --- |\n| answer | 42 |' + probeStream : '') }));
const app = express();
const accessToken = 'fixture-browser-access-token';
const access = gateAuth(accessToken, 'browser-smoke');
app.use('/api', access.router);
app.use(express.json({ limit: INPUT_BODY_LIMIT }));
const http = createServer(app);
const wss = new WebSocketServer({ noServer: true });
const terminalWss = new WebSocketServer({ noServer: true });
const terminalConnections = [];
const terminalPrompt = Buffer.from('gate fixture> \uE0A0 \uE73C \x1b[41m \x1b[48;2;17;111;201m \x1b[0m');
const heldUpgrades = new Map();
const holdUpgrades = (path) => {
  const pending = [];
  heldUpgrades.set(path, pending);
  return () => {
    heldUpgrades.delete(path);
    for (const resume of pending) resume();
  };
};
http.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url, 'http://localhost');
  const hub = url.pathname === '/ws/terminal' ? terminalWss : url.pathname === '/ws' ? wss : null;
  if (!hub || !access.auth(req)) { socket.destroy(); return; }
  const complete = () => {
    if (socket.destroyed) return;
    hub.handleUpgrade(req, socket, head, (client) => hub.emit('connection', client, url.searchParams));
  };
  const queue = heldUpgrades.get(url.pathname);
  if (queue) {
    socket.once('close', () => { const i = queue.indexOf(complete); if (i >= 0) queue.splice(i, 1); });
    queue.push(complete);
  } else complete();
});
terminalWss.on('connection', (socket, params) => {
  const connection = { socket, params, input: '', sizes: [] };
  terminalConnections.push(connection);
  socket.send(JSON.stringify({ type: 'ready', cwd: detail.session.cwd,
    terminalId: params.get('resume') ?? `fixture-${terminalConnections.length}` }));
  if (!params.has('resume')) socket.send(terminalPrompt);
  socket.on('message', (data, binary) => {
    if (binary) connection.input += data.toString();
    else connection.sizes.push(JSON.parse(data.toString()));
  });
});
const emit = (event = {}) => {
  if (historyProbe && event.type === 'delta' && event.itemId === 'current-39') probeStream += event.delta;
  for (const socket of wss.clients) socket.send(JSON.stringify({ serverId: server.id, threadId: detail.session.id, type: 'changed', ...event }));
};
const gateways = new Gateways(db, (event) => {
  for (const socket of wss.clients) socket.send(JSON.stringify(event));
});
app.use('/api', gateways.router());
app.get('/api/update', (_req, res) => res.json(null));
app.get('/api/servers', async (_req, res) => res.json([...db.listServers().map(publicServer), ...await gateways.servers()]));
app.get('/api/servers/:id/folders', (req, res) => {
  const path = req.query.path === '.' ? '/home/alex' : req.query.path;
  res.json({ path, folders: path === server.defaultWorkingDir ? ['src'] : [], truncated: false });
});
const usageReads = [];
app.get('/api/servers/:id/usage', (req, res) => {
  usageReads.push(req.params.id);
  if (db.getServer(req.params.id)?.tool === 'agy') return res.json({ buckets: [
    { id: 'Gemini Models', name: 'Gemini Models', windows: [
      { usedPercent: 35, durationMinutes: 300 }, { usedPercent: 25, durationMinutes: 10080, resetsAt: 1700000000000 },
    ] },
    { id: 'Claude and GPT models', name: 'Claude and GPT models', windows: [{ usedPercent: 60, durationMinutes: 10080 }] },
  ] });
  res.json({ buckets: [
    { id: 'other', windows: [{ usedPercent: 10, durationMinutes: 10080 }] },
    { id: 'codex', windows: [
      { usedPercent: 28, durationMinutes: 300, resetsAt: 1700000000000 },
      { usedPercent: 37, durationMinutes: 10080, resetsAt: 1700000000000 },
    ] },
  ] });
});
app.get('/api/servers/:id/models', (_req, res) => modelsUnavailable
  ? res.status(503).json({ error: 'Catalog unavailable' })
  : res.json({ models: [
    { id: 'fixture-current', name: 'Current fixture model', defaultEffort: 'medium', efforts: [{ id: 'medium', description: '' }, { id: 'high', description: 'Deeper thinking' }] },
    { id: 'fixture-other', name: 'Other model', serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Increased usage' }], defaultEffort: 'low', efforts: [{ id: 'low', description: '' }, { id: 'medium', description: '' }] },
  ] }));

async function sessionDetail(serverId, threadId, cursor) {
  if (holdDetail) await holdDetail;
  const separate = separateDetails.get(`${serverId}/${threadId}`); if (separate) return separate;
  if (simpleHistoryProbe && threadId === 'gate') {
    const result = { ...detail, toolName: 'Claude Code', historyVersion: simpleHistoryProbe };
    if (!cursor) return { ...result, items: [
      { id: 'simple-summary', kind: 'user', text: compactedText },
      { id: 'simple-recent', kind: 'user', text: continuationIntro + ' What does this mean?' },
    ], nextCursor: '1' };
    simpleHistoryRequests.push(cursor);
    const lastPage = simpleHistoryProbe === 'short' ? 3 : 6;
    if (cursor === '5') return { ...result, items: [{ id: 'older-summary', kind: 'user', text: compactedText }], nextCursor: '6' };
    if (Number(cursor) === lastPage) return { ...result, items: [{ id: 'simple-old', kind: 'assistant', text: 'Earlier conversation message.' }], nextCursor: null };
    return { ...result, items: [{ id: 'simple-hidden-' + cursor, kind: 'tool', title: 'Hidden orchestration' }],
      nextCursor: String(Number(cursor) + 1) };
  }
  if (historyProbe && threadId === 'gate') {
    if (!cursor) {
      if (slowFirstPage) await new Promise(resolve => setTimeout(resolve, 400));
      return { ...detail, items: probeMessages('current', 40), nextCursor: 'probe-1' };
    }
    historyRequests.push(cursor);
    if (cursor === 'probe-1') {
      if (sparseHistory) return { ...detail, items: [], nextCursor: 'probe-2' };
      await new Promise(resolve => { releaseHistory = resolve; });
      return { ...detail, items: probeMessages('older', 20), nextCursor: 'probe-2' };
    }
    if (failHistory) throw new Error('Could not load older messages. Please retry.');
    return { ...detail, items: [...probeMessages('ancient', 20), probeMessages('older', 1)[0]], nextCursor: null };
  }
  const target = monitor.servers.find(s => s.id === serverId)?.sessions.find(s => s.id === threadId);
  const value = threadId === detail.session.id || !target ? detail : { ...detail,
    session: { ...target, model: 'fixture-current', effort: 'high' }, turnId: target.state === 'running' ? `turn-${target.id}` : null,
    items: [{ id: 'intro', kind: 'assistant', text: 'The panel now groups sessions by server.' }], nextCursor: null, requests: [] };
  return cursor ? { ...value, items: [{ id: 'old', kind: 'user', text: 'Earlier context.' }], nextCursor: null } : value;
}
app.post('/api/servers/:id/sessions', (req, res) => {
  createdOn.push(req.params.id);
  writes.push({ type: 'create', ...req.body });
  detail = { ...detail, session: { ...session('created', 'gate', 'running', req.body.prompt), cwd: req.body.cwd },
    items: [{ id: 'first', kind: 'user', text: req.body.prompt }], turnId: 'turn-one', nextCursor: null };
  res.status(201).json({ session: detail.session });
});
app.post('/api/servers/:id/sessions/:thread/input', async (req, res) => {
  writes.push({ type: 'input', ...req.body });
  if (holdInput) await new Promise(resolve => { releaseInput = resolve; });
  if (req.body.model) detail.session.model = req.body.model;
  if (req.body.serviceTier) detail.session.serviceTier = req.body.serviceTier;
  if (req.body.effort) detail.session.effort = req.body.effort;
  detail.items.push({ id: `message-${writes.length}`, kind: 'user', text: req.body.text, images: req.body.images });
  detail.turnId = 'turn-two'; detail.session.state = 'running'; res.json({}); emit();
});
app.post('/api/servers/:id/sessions/:thread/model', (req, res) => {
  writes.push({ type: 'model', ...req.body });
  // ACP reports effort choices only for the active native model.
  detail.session.model = req.body.model; detail.session.effort = 'xhigh';
  res.json({ models: [
    { id: 'fixture-current', name: 'Current fixture model', efforts: [] },
    { id: req.body.model, name: 'Switched model', defaultEffort: 'xhigh', efforts: [{ id: 'low', description: '' }, { id: 'xhigh', description: '' }] },
  ] }); emit();
});
app.post('/api/servers/:id/sessions/:thread/interrupt', (req, res) => {
  writes.push({ type: 'interrupt', ...req.body }); detail.turnId = null; detail.session.state = 'idle'; res.json({}); emit();
});
app.post('/api/servers/:id/sessions/:thread/requests/:request', (req, res) => {
  writes.push({ type: 'answer', ...req.body }); detail.requests = []; res.json({}); emit();
});
const installer = {
  catalog(id) {
    if (db.getServer(id)?.host !== 'overridden.local') return [];
    return [{ id: 'codex', name: 'Codex' }, { id: 'agy', name: 'Antigravity' }, { id: 'opencode', name: 'OpenCode' }]
      .map(tool => ({ ...tool, job: this.last?.tool === tool.id ? this.last.job : undefined }));
  },
  inventory(id) {
    return { platform: 'linux-x64', tools: this.catalog(id).map(tool => {
      const connectionId = db.listServers().find(server => server.sshAccountId === id && server.tool === tool.id)?.id;
      if (tool.id === 'opencode' && !connectionId) return { ...tool, source: 'Fixture', state: 'installed', version: '2.4.4', signedIn: false };
      return { ...tool, connectionId, source: 'Fixture', state: connectionId ? 'installed' : 'missing',
        signedIn: connectionId && tool.id === 'codex' ? true : undefined, version: connectionId ? '1.2.3' : undefined };
    }) };
  },
  start(id, tool, action) {
    assert.equal(action, 'install');
    const account = db.getServer(id);
    const connectionId = db.attachInstalledTool(account, tool, '/fixture/' + tool);
    const toolName = this.catalog(id).find(item => item.id === tool).name;
    monitor.servers.push({ ...publicServer(db.getServer(connectionId)), toolName, state: 'connected', sessions: [], hasMore: false });
    this.last = { tool, job: { phase: 'done', id: connectionId } };
    return this.last.job;
  },
};
app.use('/api', routes(db, { canReconnect: () => true, defaultToolId: 'codex', tools: () => [{ id: 'codex', name: 'Codex', executable: 'codex', description: '' }, { id: 'agy', name: 'Antigravity (agy)', executable: 'agy', description: '' }], sync() {}, monitor: () => structuredClone(monitor),
  detail: sessionDetail, supportsNativeRename: (id) => db.getServer(id)?.tool !== 'agy',
  workingDirectory: async (id, thread) => (await sessionDetail(id, thread)).session.cwd,
  emit: (_event, message) => emit(message), async shell(serverId, threadId, command) {
  if (typeof threadId === 'object') {
    const { cwd } = threadId;
    if (serverId !== server.id || !draftTrees.has(cwd)) {
      return { stdout: '', stderr: 'not a git repository', exitCode: 128, timedOut: false, truncated: false };
    }
    if (command.includes('checkout -b')) {
      assert.ok(command.includes("checkout -b 'fix/draft' HEAD"));
      draftTrees.set(cwd, 'fix/draft');
    } else if (command.includes('worktree add')) {
      assert.ok(command.includes(`worktree add -b 'feature/new' -- '${cwd}-feature-new' HEAD`));
      draftTrees.set(cwd + '-feature-new', 'feature/new');
    } else assert.ok(command.includes('worktree list'));
    const rows = [...draftTrees].map(([path, branch]) => `worktree ${path}\0HEAD ${gitMerge}\0branch refs/heads/${branch}\0\0`);
    return { stdout: `\0${cwd}\0${rows.join('')}`, stderr: '', exitCode: 0, timedOut: false, truncated: false };
  }
  if (command.includes('# Gate workspace search\n')) {
    assert.equal(serverId, server.id); assert.equal(threadId, 'gate');
    const results = command.includes('--files --null') ? './src/main.ts\0' : './src/search-target.ts\0' + '135:const workspaceNeedle = true;\n';
    return { stdout: `\0${gitRoot}\0rg\0${results}`, stderr: '', exitCode: 0, timedOut: false, truncated: false };
  }
  if (command.startsWith('export LC_ALL=C\nroot=')) {
    assert.equal(serverId, server.id); assert.equal(threadId, 'gate');
    gitCommands.push(command);
    let result = '';
    let truncated = false;
    if (command.includes('status --porcelain')) result = ['## main...origin/main [ahead 1]', 'MM src/main.ts', '?? notes.txt', ''].join('\0');
    else if (command.includes('git_root pull --ff-only')) result = 'Already up to date.\n';
    else if (command.includes('git_root push --porcelain')) result = 'Pushed current branch.\n';
    else if (command.includes('diff --no-ext-diff')) result = 'diff --git a/src/main.ts b/src/main.ts\n-old\n+staged\n';
    else if (command.includes('log --topo-order')) {
      truncated = command.includes('--skip=0');
      const rows = truncated ? [historyCommit(gitMerge, `${gitLeft} ${gitRight}`, 'Merge feature', 'HEAD -> refs/heads/main'),
        historyCommit(gitLeft, gitInitial, 'Update main'), historyCommit(gitRight, gitInitial, 'Add feature', 'refs/remotes/origin/feature, tag: refs/tags/v1.0')]
        : [historyCommit(gitInitial, '', 'Initial commit')];
      if (truncated && command.includes('--branches --remotes --tags')) {
        rows.unshift(historyCommit('f'.repeat(40), gitMerge, 'Unmerged Apple client', 'refs/heads/feat/apple-native'));
      }
      result = [gitSnapshot, gitMerge, ...rows.flat(), ''].join('\0');
    } else if (command.includes('show --no-ext-diff')) {
      assert.ok(command.includes(gitMerge));
      result = 'diff --git a/src/main.ts b/src/main.ts\n+merged\n';
    } else if (command.includes('worktree list')) result = ['worktree ' + gitRoot, 'HEAD abc1234', 'branch refs/heads/main', '',
      ...(worktreeCreated ? ['worktree ' + gitWorktree, 'HEAD abc1234', 'branch refs/heads/' + gitBranch, '', ''] : [''])].join('\0');
    else if (command.includes('worktree add')) {
      assert.ok(command.includes(`-b '${gitBranch}' -- '${gitWorktree}' HEAD`));
      worktreeCreated = true;
    } else assert.fail('Unexpected Git command');
    return { stdout: `\0${gitRoot}\0${result}`, stderr: '', exitCode: 0, timedOut: false, truncated };
  }
  writes.push({ type: 'shell', serverId, threadId, command });
  if (holdShell) await new Promise(resolve => { releaseShell = resolve; });
  return { stdout: command === 'pwd' ? '/home/alex/projects/gate\n' : 'shell-ok\n', stderr: command === 'pwd' ? '' : 'shell-error\n',
    exitCode: command === 'pwd' ? 0 : 7, timedOut: false, truncated: false };
}, async directory(serverId, threadId, path) {
  directoryReads.push({ serverId, threadId, path });
  const cwd = separateDetails.get(`${serverId}/${threadId}`)?.session.cwd ?? detail.session.cwd;
  path = posix.resolve(cwd, path);
  if (path.endsWith('/denied')) throw new Error('Permission denied');
  const file = (name, kind = 'file') => ({ name, kind, symlink: false, size: 40 });
  const entries = path.endsWith('/empty') ? [] : path.endsWith('/src') ? [file('main.ts')]
    : [file('src', 'directory'), file('empty', 'directory'), file('denied', 'directory'), file('文档 #1 %.txt '), file('chart.png'), file('archive.bin'), file('slow.txt'), file('guide.md'), file('page.html')];
  return { path, cwd, entries, truncated: false };
}, async file(serverId, threadId, path) {
  assert.ok(serverId === server.id || separateDetails.has(`${serverId}/${threadId}`));
  if (path.endsWith('/slow.txt')) await new Promise(resolve => { releaseSlowFile = resolve; });
  if (path.endsWith('/archive.bin')) return { path, data: Buffer.from([0, 255]) };
  if (path.endsWith('/main.ts')) return { path, data: Buffer.from(sourceText) };
  if (path.endsWith('/search-target.ts')) return { path, data: Buffer.from('\n'.repeat(134) + 'const workspaceNeedle = true;\n' + '\n'.repeat(20)) };
  if (path.endsWith('/guide.md')) return { path, data: Buffer.from('# File guide\n\n**Rendered markdown**\n\n| Name | Value |\n| --- | --- |\n| Gate | Ready |\n\n![Guide chart](images/chart.png)\n\n[Source](src/main.ts:2)\n\n[File guide](#file-guide)' + diagram) };
  if (path.endsWith('/page.html')) return { path, data: Buffer.from('<!doctype html><html><head><link rel="stylesheet" href="page.css"><style>h1{color:rgb(20, 90, 150)}</style><script>window.previewRan=true; try{parent.fileExecuted=true}catch{}</script><script src="page.js"></script></head><body style="padding:16px"><h1>HTML document</h1><p id="script-out">static</p><img alt="HTML chart" src="images/chart.png" onload="try{parent.fileExecuted=true}catch{}"><iframe src="/api/forbidden-preview-read"></iframe><form action="/api/forbidden-preview-write" method="post"><button>Submit preview form</button></form></body></html>') };
  if (path.endsWith('/page.css')) return { path, data: Buffer.from('#script-out { color: rgb(12, 120, 60); }') };
  if (path.endsWith('/page.js')) return { path, data: Buffer.from('document.addEventListener("DOMContentLoaded", () => { const el = document.getElementById("script-out"); if (el) el.textContent = "interactive-ready"; });') };
  if (path.endsWith('.png')) return { path, data: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64') };
  if (path === 'missing.txt') throw new Error('No such file');
  return { path: '/remote/repo/' + path, data: Buffer.from('first line\n<script>window.fileExecuted = true</script>\nthird line') };
}, async rename(serverId, threadId, name) {
  writes.push({ type: 'rename', serverId, threadId, name });
  detail.session.name = name;
  for (const s of sessions) if (s.id === threadId) s.name = name;
  emit();
} }, {
  async list() { if (sshHostsUnavailable) throw new Error('SSH config unavailable'); return ['configured', 'delayed', 'broken']; },
  async resolve(alias) {
    if (alias === 'broken') throw new Error('This host requires a proxy that Gate cannot import.');
    if (alias === 'delayed') await new Promise(resolve => { releaseSshHost = resolve; });
    return { alias, host: 'configured.local', port: 2200, username: 'configured-user', identityFiles: ['/keys/configured', '/keys/alternate'] };
  },
}, async ({ host }, _tools, onPlatform) => {
  onPlatform?.(host === 'other.local' ? 'Darwin' : 'Linux');
  return host === 'other.local' ? ['codex', 'agy'] : [];
}, gateways, installer));
app.use((error, _req, res, _next) => res.status(400).json({ error: error.message }));
app.use(express.static(process.env.GATE_CLIENT_DIST || fileURLToPath(new URL('../client/dist/', import.meta.url))));
await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) });
const context = await browser.newContext({ viewport: { width: 1365, height: 1200 } });
const page = await context.newPage();
page.setDefaultTimeout(10000);
const errors = []; page.on('pageerror', error => errors.push(error.message));
const shotDir = process.env.GATE_SCREENSHOT_DIR;
async function shot(name) { if (shotDir) { await mkdir(shotDir, { recursive: true }); await page.screenshot({ path: `${shotDir}/${name}.png` }); } }
// Layout settles a moment after a resize, so one early reading can be wrong either way. Require two good readings
// in a row, and fail if anything is still outside the viewport after a short wait.
async function bounded() {
  const deadline = Date.now() + 2000;
  for (let good = 0;;) {
    const problem = await outsideViewport();
    good = problem ? 0 : good + 1;
    if (good === 2) return;
    assert.ok(!problem || Date.now() < deadline, problem);
    await page.waitForTimeout(50);
  }
}
async function outsideViewport() {
  if (!await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)) return 'Page overflows viewport';
  const controls = page.getByRole('button', { name: 'Send message', exact: true });
  if (await controls.count()) {
    const box = await controls.boundingBox();
    const { width, height } = page.viewportSize();
    if (!box || box.x < 0 || box.x + box.width > width || box.y + box.height > height) {
      return `Send button is outside the ${width}x${height} viewport: ${JSON.stringify(box)}`;
    }
  }
}
async function chooseOption(trigger, label) {
  await trigger.click();
  const menu = page.getByRole('listbox');
  await menu.getByRole('option', { name: label, exact: true }).click();
  await menu.waitFor({ state: 'hidden' });
}
async function checkFieldGaps(dialog, labels) {
  for (const name of labels) {
    const gap = await dialog.getByLabel(name, { exact: true }).evaluate((control) => {
      const text = Array.from(control.labels[0].childNodes).find((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
      const range = document.createRange();
      range.selectNodeContents(text);
      return control.getBoundingClientRect().top - range.getBoundingClientRect().bottom;
    });
    assert.ok(gap >= 5, `${name} label is only ${gap}px from its control`);
  }
}
async function showSidebar() {
  if (!await page.getByRole('complementary', { name: 'Sessions', exact: true }).isVisible()) {
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
    // App moves focus on the next frame. Wait before sending keys to a session control.
    await page.locator('#session-sidebar [aria-label="Close sidebar"]:focus').waitFor();
  }
}
async function searchGate(query) {
  await page.keyboard.press('ControlOrMeta+k');
  const dialog = page.getByRole('dialog', { name: 'Search Gate', exact: true });
  await dialog.getByRole('combobox').fill(query);
  return dialog;
}
async function dragSidebar(side, dx) {
  const handle = page.getByRole('separator', { name: `Resize ${side} sidebar` });
  const box = await handle.boundingBox();
  const x = box.x + box.width / 2, y = box.y + box.height / 2;
  await page.mouse.move(x, y); await page.mouse.down();
  await page.mouse.move(x + dx, y, { steps: 8 }); await page.mouse.up();
  assert.equal(await handle.getAttribute('data-dragging'), 'false');
}
async function serverAction(server, action) {
  await page.getByRole('button', { name: `Manage ${server}`, exact: true }).click();
  await page.getByRole('menuitem', { name: action, exact: true }).click();
}
async function sidebarWidth(side, expected) {
  await page.waitForFunction(({ side, expected }) => {
    const pane = document.getElementById(side === 'sessions' ? 'session-sidebar' : 'session-files');
    return !!pane && Math.abs(pane.getBoundingClientRect().width - expected) < 1;
  }, { side, expected });
}
async function checkGateways() {
  const remoteToken = 'fixture-remote-access-token';
  const remote = express();
  const remoteAccess = gateAuth(remoteToken, 'remote-fixture');
  remote.use('/api', remoteAccess.router);
  remote.use(express.json());
  const remoteSession = session('gate', 'Peer compilation', 'idle', '');
  const localSession = session('gate', 'Local compilation', 'idle', '');
  monitor.servers = [{ ...server, state: 'connected', sessions: [localSession], hasMore: false }];
  const remoteItems = [{ id: 'remote-hello', kind: 'assistant', text: 'Conversation from the remote Gate.' }];
  const remoteWrites = [];
  const remoteTasks = express.Router();
  remote.use('/api/servers/:id', remoteTasks);
  remote.get('/api/gate', (_req, res) => res.json({ protocol: 1, instanceId: 'remote-fixture' }));
  remote.get('/api/monitor', (req, res) => {
    assert.equal(req.query.local, '1');
    res.json({ servers: [{ ...server, state: 'connected', sessions: [remoteSession], hasMore: false }] });
  });
  remote.get('/api/servers', (req, res) => {
    assert.equal(req.query.local, '1');
    res.json([publicServer(server)]);
  });
  remote.get('/api/servers/:id/models', (_req, res) => res.json({ models: [] }));
  remote.get('/api/servers/:id/sessions/:thread', (req, res) => {
    assert.equal(req.params.id, server.id); assert.equal(req.params.thread, 'gate');
    res.json({ session: remoteSession, items: remoteItems, nextCursor: null, turnId: null, requests: [] });
  });
  remote.post('/api/servers/:id/sessions/:thread/input', (req, res) => {
    assert.equal(req.params.id, server.id); assert.equal(req.params.thread, 'gate');
    remoteWrites.push(req.body.text);
    remoteItems.push({ id: 'remote-input', kind: 'user', text: req.body.text });
    res.json({});
  });
  remote.get('/api/servers/:id/sessions/:thread/file', async (req, res) => {
    if (req.query.path === '/repo/main.ts') return sendSessionFile(res, '/repo/main.ts', Buffer.from('export const remote = true;'));
    assert.equal(req.query.path, '/repo/notes.txt');
    res.set('Set-Cookie', 'upstream=1').type('text/plain').send('Remote file contents');
  });
  const listener = createServer(remote);
  const peerSocket = new WebSocketServer({ server: listener, path: '/ws',
    verifyClient: ({ req }) => req.url === '/ws?local=1' && remoteAccess.auth(req) });
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const address = `http://127.0.0.1:${listener.address().port}`;
  let disconnected = false;
  const stop = async () => {
    if (disconnected) return;
    disconnected = true;
    for (const client of peerSocket.clients) client.terminate();
    await new Promise(resolve => peerSocket.close(resolve));
    listener.closeAllConnections();
    await new Promise(resolve => listener.close(resolve));
  };
  try {
    await page.reload();
    await showSidebar();
    await page.getByRole('button', { name: 'Gateways', exact: true }).click();
    await page.getByRole('button', { name: 'Add Gate', exact: true }).click();
    await checkFieldGaps(page.getByRole('dialog'), ['Name', 'Address', 'Access token']);
    await page.getByLabel('Name', { exact: true }).fill('Office Gate');
    await page.getByLabel('Address', { exact: true }).fill(address);
    await page.getByLabel('Access token', { exact: true }).fill('wrong');
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await page.getByText('Gate rejected its access token.', { exact: true }).waitFor();
    await page.getByLabel('Access token', { exact: true }).fill(remoteToken);
    await page.getByRole('button', { name: 'Connect', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    const [peer] = db.listGateways();
    const hubAddress = `http://127.0.0.1:${http.address().port}`;
    const stored = await (await page.request.get(hubAddress + '/api/gateways')).json();
    assert.deepEqual(stored, [{ id: peer.id, name: 'Office Gate', url: address }]);
    const remoteGroup = page.getByRole('region', { name: 'Development · Office Gate sessions', exact: true });
    const localGroup = page.getByRole('region', { name: 'Development sessions', exact: true });
    await remoteGroup.waitFor(); await localGroup.waitFor();
    const remoteServerId = `${peer.id}~${server.id}`;
    const remoteDetailUrl = `${hubAddress}/api/servers/${remoteServerId}/sessions/gate`;
    const previousDetail = await page.request.get(remoteDetailUrl);
    const validator = previousDetail.headers().etag;
    assert.ok(validator);
    assert.equal((await page.request.get(remoteDetailUrl, { headers: { 'If-None-Match': validator } })).status(), 304);
    const scheduleButton = page.getByRole('button', { name: 'Schedule prompt', exact: true });
    const openRemoteDraft = () => remoteGroup.getByRole('button', { name: 'New session on Development · Office Gate', exact: true }).click();
    const draftSchedulePath = `/api/servers/${remoteServerId}/schedules`;
    const sessionSchedulePath = `/api/servers/${remoteServerId}/sessions/gate/schedules`;
    const scheduleProbe = (path) => page.waitForResponse((response) =>
      new URL(response.url()).pathname === path && response.request().method() === 'OPTIONS');
    let probe = scheduleProbe(draftSchedulePath);
    await openRemoteDraft();
    assert.equal((await probe).status(), 404);
    assert.equal(await scheduleButton.count(), 0, 'A peer without schedules has no draft schedule button');
    // An older peer can expose just the new-session route.
    remoteTasks.post('/schedules', () => assert.fail('Capability checks must not create schedules'));
    await page.reload();
    await scheduleButton.waitFor();
    await showSidebar();
    probe = scheduleProbe(sessionSchedulePath);
    await (await searchGate('compilation')).getByRole('option', { name: /^Peer compilation.*Office Gate/ }).click();
    await page.getByText('Conversation from the remote Gate.', { exact: true }).waitFor();
    assert.equal((await probe).status(), 404);
    assert.equal(await scheduleButton.count(), 0, 'Draft support alone does not enable session scheduling');
    await page.getByRole('button', { name: 'Session details', exact: true }).click();
    assert.equal(await page.getByRole('button', { name: 'Todo list', exact: true }).count(), 0);
    await page.keyboard.press('Escape');
    remoteTasks.post('/sessions/:thread/schedules', () => assert.fail('Capability checks must not create schedules'));
    await page.reload();
    await scheduleButton.waitFor();
    assert.equal(new URL(page.url()).hash, `#session/${remoteServerId}/gate`);
    const event = { type: 'item', serverId: server.id, threadId: 'gate',
      item: { id: 'remote-event', kind: 'assistant', text: 'Streamed through the remote Gate.' } };
    assert.ok(peerSocket.clients.size);
    for (const client of peerSocket.clients) client.send(JSON.stringify(event));
    await page.getByText(event.item.text, { exact: true }).waitFor();
    const localWrites = writes.length;
    await page.getByLabel('Message', { exact: true }).fill('Send only to the peer');
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await page.getByText('Send only to the peer', { exact: true }).waitFor();
    assert.deepEqual(remoteWrites, ['Send only to the peer']);
    assert.equal((await page.request.get(remoteDetailUrl, { headers: { 'If-None-Match': validator } })).status(), 200);
    assert.equal(writes.length, localWrites);
    const file = await page.request.get(`${hubAddress}/api/servers/${peer.id}~${server.id}/sessions/gate/file?path=%2Frepo%2Fnotes.txt`);
    assert.equal(await file.text(), 'Remote file contents');
    assert.match(file.headers()['content-security-policy'], /^sandbox/);
    assert.equal(file.headers()['set-cookie'], undefined);
    const code = await page.request.get(`${hubAddress}/api/servers/${peer.id}~${server.id}/sessions/gate/file?path=%2Frepo%2Fmain.ts`);
    assert.match(code.headers()['content-security-policy'], /^sandbox;/);
    assert.match(await code.text(), /<span class="token keyword">export<\/span>/);
    const direct = await (await page.request.get(hubAddress + '/api/monitor?local=1')).json();
    assert.deepEqual(direct.servers.map(({ id }) => id), [server.id]);
    await page.reload();
    await page.getByText('Conversation from the remote Gate.', { exact: true }).waitFor();
    await stop();
    await showSidebar();
    await page.getByText('Office Gate · Could not reach the Gate API.', { exact: true }).waitFor();
    await localGroup.waitFor();
    assert.equal((await page.request.get(hubAddress + '/api/servers')).status(), 200);
    await page.getByRole('button', { name: 'Gateways', exact: true }).click();
    await page.getByRole('button', { name: /^Office Gate/ }).click();
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await page.getByRole('dialog').waitFor({ state: 'hidden' });
    await remoteGroup.waitFor({ state: 'hidden' });
    assert.equal(db.listGateways().length, 0);
  } finally { await stop(); }
}
async function checkGatewayUpdates() {
  const hubAddress = `http://127.0.0.1:${http.address().port}`;
  const fixtures = [
    { id: 'west', name: 'West Gate', version: '1.5.0', requests: [] },
    { id: 'east', name: 'East Gate', version: '1.5.0', requests: [] },
    { id: 'legacy', name: 'Legacy Gate', requests: [] },
  ];
  try {
    for (const fixture of fixtures) {
      const token = `fixture-update-token-${fixture.id}`;
      const remote = express();
      remote.use('/api', gateAuth(token, fixture.id).router, express.json());
      remote.get('/api/gate', (_req, res) => res.json({ protocol: 1, instanceId: fixture.id }));
      remote.get('/api/monitor', (_req, res) => res.json({ servers: [] }));
      remote.get('/api/servers', (_req, res) => res.json([]));
      if (fixture.version) {
        remote.get('/api/update', (_req, res) => {
          if (fixture.restarting) return res.sendStatus(503);
          res.json({ version: fixture.version, latestVersion: fixture.latest ?? null, phase: fixture.phase ?? 'idle' });
        });
        remote.post('/api/update', (req, res) => {
          fixture.requests.push(req.body.action);
          if (req.body.action === 'check') fixture.latest = '1.6.0';
          if (req.body.action === 'install') fixture.phase = 'waiting';
          res.status(202).json({ accepted: true });
        });
      }
      fixture.listener = remote.listen(0, '127.0.0.1');
      await new Promise(resolve => fixture.listener.once('listening', resolve));
      const response = await page.request.post(`${hubAddress}/api/gateways`, { data: {
        name: fixture.name, url: `http://127.0.0.1:${fixture.listener.address().port}`, token,
      } });
      assert.equal(response.status(), 201);
      fixture.gatewayId = (await response.json()).id;
    }
    const target = `${hubAddress}/api/gateways/${fixtures[0].gatewayId}/update`;
    const unauthorized = await fetch(target, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"action":"install"}' });
    assert.equal(unauthorized.status, 401);
    const invalid = await page.request.post(target, { data: { action: 'restart' } });
    assert.equal(invalid.status(), 400);
    assert.deepEqual(fixtures[0].requests, []);
    await page.goto(hubAddress);
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Update Gate', exact: true }).last().click();
    const panel = page.getByRole('dialog', { name: 'Update Gate', exact: true });
    assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth), 'Peer update dialog fits the viewport');
    const west = panel.getByRole('checkbox', { name: 'West Gate', exact: true });
    const east = panel.getByRole('checkbox', { name: 'East Gate', exact: true });
    await panel.getByText('Web updates unavailable.', { exact: true }).waitFor();
    assert.equal(await panel.getByRole('checkbox', { name: 'Legacy Gate', exact: true }).isDisabled(), true);
    await panel.getByText('Check for a release', { exact: true }).nth(1).waitFor();
    const westText = panel.getByText('West Gate', { exact: true });
    await westText.click();
    assert.equal(await west.isChecked(), true);
    const update = panel.getByRole('button', { name: /^Update selected/ });
    assert.equal(await update.isDisabled(), true, 'Check the selected Gateway before offering installation');
    const [checkboxBox, titleBox] = await Promise.all([west.boundingBox(), westText.boundingBox()]);
    assert.ok(Math.abs(checkboxBox.y + checkboxBox.height / 2 - titleBox.y - titleBox.height / 2) < 1);
    await panel.getByRole('button', { name: 'Check selected', exact: true }).click();
    await panel.getByRole('button', { name: 'Update selected (1)', exact: true }).click();
    await panel.getByText('Waiting for active tasks and terminals to finish.', { exact: true }).waitFor();
    assert.deepEqual(fixtures.map(({ requests }) => requests), [['check', 'install'], [], []]);
    fixtures[0].restarting = true;
    await panel.getByText('Waiting for Gate to reconnect…', { exact: true }).waitFor();
    Object.assign(fixtures[0], { restarting: false, version: '1.6.0', phase: 'idle' });
    await panel.getByText('Up to date', { exact: true }).waitFor();
    assert.equal(await west.isEnabled(), true);
    assert.equal(await east.isEnabled(), true);
    assert.equal(await west.isChecked(), false);
    const requests = page.waitForResponse(response =>
      response.url().endsWith('/api/gateways/' + fixtures[1].gatewayId + '/update') && response.request().method() === 'POST');
    await panel.getByRole('button', { name: 'Check gateways', exact: true }).click();
    await requests;
    await panel.getByText('Version 1.6.0 available', { exact: true }).waitFor();
    assert.deepEqual(fixtures.map(({ requests }) => requests), [['check', 'install', 'check'], ['check'], []]);
    await page.keyboard.press('Escape');
  } finally {
    for (const { listener, gatewayId } of fixtures) {
      if (gatewayId) await page.request.delete(`${hubAddress}/api/gateways/${gatewayId}`);
      if (listener) {
        listener.closeAllConnections();
        await new Promise(resolve => listener.close(resolve));
      }
    }
  }
}
async function checkSignInAgain() {
  const authPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
  authPage.setDefaultTimeout(10_000);
  const url = `http://127.0.0.1:${http.address().port}/#session/${server.id}/gate`;
  const dialog = authPage.getByRole('dialog', { name: 'Sign in again', exact: true });
  const composer = authPage.getByLabel('Message', { exact: true });
  const signIn = async (token = accessToken) => {
    await authPage.getByLabel('Access token', { exact: true }).fill(token);
    await authPage.getByRole('button', { name: 'Sign in', exact: true }).click();
  };
  try {
    await authPage.goto(url);
    await signIn();
    await composer.fill('Keep this draft after token expiry');
    const sends = writes.length;
    await authPage.context().clearCookies({ name: /^gate_session_/ });
    await dialog.waitFor();
    assert.equal(await authPage.getByRole('region', { name: 'Conversation', exact: true }).count(), 0);
    assert.equal(await dialog.getByLabel('Access token', { exact: true }).evaluate((input) => input === document.activeElement), true);
    await authPage.keyboard.press('Escape');
    assert.equal(await dialog.isVisible(), true);
    await signIn('wrong-token');
    await dialog.getByText('Invalid access token.', { exact: true }).waitFor();
    await signIn();
    await composer.waitFor();
    assert.equal(await composer.inputValue(), 'Keep this draft after token expiry');
    assert.equal(authPage.url(), url);
    assert.equal(writes.length, sends);

    // A proxy can report the access-required response with a different HTTP error status.
    await authPage.route('**/api/monitor', (route) => route.fulfill({
      status: 403, json: { error: 'Access token required.' },
    }), { times: 1 });
    await dialog.waitFor();
    await signIn();
    await composer.waitFor();
    assert.equal(await composer.inputValue(), 'Keep this draft after token expiry');
  } finally { await authPage.close(); }
}
async function checkGlobalSearch() {
  const search = await page.context().newPage();
  const home = new URL('/', page.url()).href;
  try {
    await search.setViewportSize({ width: 320, height: 900 });
    await search.goto(home);
    await search.getByRole('button', { name: /^api Needs you/ }).waitFor();
    // The update entry is reachable on a phone even for a standalone Gate with no peers.
    await search.getByRole('button', { name: 'Settings', exact: true }).click();
    await search.getByRole('button', { name: 'Update Gate', exact: true }).last().click();
    const updates = search.getByRole('dialog', { name: 'Update Gate', exact: true });
    await updates.getByText(/start this instance with the installed/i).waitFor();
    assert.equal(await updates.getByRole('button', { name: 'Update', exact: true }).count(), 0);
    await search.keyboard.press('Escape');
    await search.getByRole('button', { name: 'Search Gate', exact: true }).click();
    const dialog = search.getByRole('dialog', { name: 'Search Gate', exact: true });
    const input = dialog.getByRole('combobox');
    assert.equal(await input.evaluate((element) => element === document.activeElement), true);
    await input.fill('@main');
    await dialog.getByText('Open a session to search its workspace.', { exact: true }).waitFor();
    await input.fill('gate');
    await dialog.getByRole('option', { name: /^gate Development/ }).waitFor();
    await input.press('Enter');
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(new URL(search.url()).hash, `#session/${server.id}/gate`);
    await search.getByRole('region', { name: 'Conversation' }).waitFor();
    const searchButton = search.getByRole('button', { name: 'Search Gate', exact: true });
    const previousLabel = (element) => element.previousElementSibling?.getAttribute('aria-label');
    assert.equal(await search.getByRole('button', { name: 'Open files', exact: true }).evaluate(previousLabel), 'Search Gate');

    await search.keyboard.press('Control+k');
    await input.fill('@main');
    await dialog.getByRole('option', { name: 'src/main.ts', exact: true }).waitFor();
    await input.fill('@main ');
    await dialog.getByRole('option', { name: 'src/main.ts', exact: true }).click();
    const files = search.getByRole('complementary', { name: 'Session files' });
    await files.getByLabel('File content').getByText(/longName/).waitFor();
    assert.equal(await search.getByRole('button', { name: 'Hide files', exact: true }).evaluate(previousLabel), 'Search Gate');
    await searchButton.click();
    await input.fill('#workspaceNeedle');
    await dialog.getByRole('option', { name: /^src\/search-target.ts:135/ }).waitFor();
    await input.press('Enter');
    const row = files.locator('[data-workspace-match]');
    await row.getByText('135', { exact: true }).waitFor();
    await search.waitForFunction(() => {
      const row = document.querySelector('[data-workspace-match]');
      if (!row) return false;
      const box = row.getBoundingClientRect();
      return box.top > 100 && box.bottom < innerHeight;
    });
    await searchButton.click();
    await input.press('Escape');
    await dialog.waitFor({ state: 'hidden' });
    await search.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Search Gate');
  } finally { await search.close(); }
}

try {
  await page.goto(`http://127.0.0.1:${http.address().port}`);
  // Exercise production navigation routing; disabling the worker hides file tabs opening the app shell.
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  assert.equal((await page.request.get(`http://127.0.0.1:${http.address().port}/api/monitor`)).status(), 401);
  await page.getByLabel('Access token', { exact: true }).fill('wrong-token');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByText('Invalid access token.', { exact: true }).waitFor();
  await page.getByLabel('Access token', { exact: true }).fill(accessToken);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: /^api Needs you/ }).waitFor();
  await checkGlobalSearch();
  await checkSignInAgain();
  assert.equal(await page.getByRole('navigation', { name: 'Server sessions' }).count(), 1);
  const sidebar = page.getByRole('complementary', { name: 'Sessions', exact: true });
  async function chooseTheme(label) {
    await sidebar.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('group', { name: 'Theme', exact: true }).getByRole('button', { name: label, exact: true }).click();
    await page.keyboard.press('Escape');
  }
  assert.equal(await sidebar.getByLabel('Search sessions', { exact: true }).count(), 0);
  const monitorNode = await sidebar.getByRole('navigation', { name: 'Server sessions' }).elementHandle();
  await page.getByRole('button', { name: 'Close sidebar', exact: true }).click();
  assert.equal(await sidebar.isVisible(), false);
  assert.equal(await monitorNode.evaluate(node => node.isConnected), true, 'Collapsing keeps the monitor mounted');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Open sidebar');
  await page.reload();
  assert.equal(await sidebar.isVisible(), false, 'Desktop sidebar preference survives reload');
  await showSidebar();
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Close sidebar');
  const runningProject = page.getByRole('group', { name: 'Project /home/alex/projects/website', exact: true });
  const collapseRunning = runningProject.getByRole('button', { name: 'Collapse sessions in website' });
  assert.equal(await collapseRunning.isEnabled(), true);
  assert.equal(await collapseRunning.getAttribute('aria-expanded'), 'true');
  await collapseRunning.click();
  assert.equal(await runningProject.getByRole('button', { name: /^website Running/ }).count(), 0);
  await page.waitForResponse(response => response.url().endsWith('/api/monitor'));
  assert.equal(await runningProject.getByRole('button', { name: /^website Running/ }).count(), 0);
  await runningProject.getByRole('button', { name: 'Show all sessions in website' }).click();
  await runningProject.getByRole('button', { name: /^website Running/ }).waitFor();
  await page.mouse.move(0, 0);
  assert.equal(await page.evaluate(() => matchMedia('(hover: hover)').matches), true);
  for (const name of ['Pin website · Codex', 'Archive website']) {
    const action = runningProject.getByRole('button', { name, exact: true });
    const shown = () => action.evaluate((button) => getComputedStyle(button.closest('.row-actions')).opacity);
    assert.equal(await shown(), '0', `${name} waits for the pointer`);
    await action.hover();
    assert.equal(await shown(), '1', `${name} appears under the pointer`);
    await page.mouse.move(0, 0);
  }
  const project = page.getByRole('group', { name: 'Project /home/alex/projects/api', exact: true });
  assert.equal(await page.getByRole('group', { name: 'Project /home/alex/worktrees/api-fix', exact: true }).count(), 0);
  await project.getByRole('button', { name: /^Validate migrations/ }).waitFor();
  assert.equal(await page.getByRole('button', { name: /^gate Idle/ }).count(), 0);
  assert.equal(await page.getByRole('button', { name: /^Past API session/ }).count(), 12, 'An expanded active project includes saved history');
  assert.match(await page.getByRole('group', { name: /^Project / }).first().getAttribute('aria-label'), /projects\/api$/);
  await page.getByRole('button', { name: 'Show all sessions in api (archive)' }).waitFor();
  const heading = project.getByRole('heading', { name: 'Collapse sessions in api (projects)' });
  assert.equal(await heading.getByRole('button').getAttribute('title'), '/home/alex/projects/api');
  assert.equal(await project.getByText('/home/alex/projects/api', { exact: true }).count(), 0);
  assert.equal(await project.getByText('Show 12 past sessions', { exact: true }).count(), 0);
  await heading.getByRole('button').focus();
  await page.keyboard.press('Enter');
  assert.equal(await project.locator('.monitor-session').count(), 0, 'One click collapses the whole folder');
  await page.keyboard.press('Enter');
  assert.equal(await project.getByRole('button', { name: /^Past API session/ }).count(), 12);
  await page.waitForResponse(response => response.url().endsWith('/api/monitor'));
  assert.equal(await project.getByRole('button', { name: /^Past API session/ }).count(), 12);
  await project.getByRole('button', { name: 'Collapse sessions in api (projects)' }).click();
  assert.equal(await project.getByRole('button', { name: /^Validate migrations/ }).count(), 0);
  await (await searchGate('Migration notes 7')).getByRole('option', { name: /^Past API session 7 Development/ }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Show all sessions in api (projects)' }).waitFor();
  assert.equal(await page.getByRole('button', { name: /^Past API session/ }).count(), 0);
  assert.equal(await project.getByRole('button', { name: /^Validate migrations/ }).count(), 0);
  await page.reload();
  await page.getByRole('button', { name: /^api Needs you/ }).waitFor();
  await shot('session-monitor');
  for (const width of [390, 320]) { await page.setViewportSize({ width, height: 844 }); await bounded(); }
  await shot('monitor-mobile');
  const savedProject = page.getByRole('group', { name: 'Project /home/alex/projects/gate', exact: true });
  assert.ok((await savedProject.boundingBox()).height <= 52, 'An inactive project should occupy one row');
  await savedProject.getByRole('button', { name: 'Show all sessions in gate' }).click();
  await savedProject.getByRole('button', { name: /^gate Idle/ }).waitFor();
  await savedProject.getByRole('button', { name: 'Collapse sessions in gate' }).click();
  const runningCard = page.getByRole('button', { name: 'Running', exact: true });
  const waitingCard = page.getByRole('button', { name: 'Needs you', exact: true });
  await runningProject.getByRole('button', { name: 'Collapse sessions in website' }).click();
  await runningCard.click();
  assert.equal(await runningCard.getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('.monitor-session').count(), 3);
  await runningProject.getByRole('button', { name: /^website Running/ }).waitFor();
  assert.equal(await page.getByRole('button', { name: /^api Needs you/ }).count(), 0);
  assert.equal(await savedProject.count(), 0);
  assert.match(await runningCard.innerText(), /3/);
  await bounded(); await shot('running-mobile');
  await waitingCard.click();
  assert.equal(await runningCard.getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('.monitor-session').count(), 1);
  await page.getByRole('button', { name: /^api Needs you/ }).waitFor();
  sessions[0].state = 'running';
  await page.getByText('No sessions need your attention.', { exact: true }).waitFor();
  await runningCard.click();
  assert.equal(await page.locator('.monitor-session').count(), 4);
  sessions[0].state = 'waiting';
  await page.getByRole('button', { name: /^api Running/ }).waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: /^Validate migrations Running/ }).click();
  await page.getByText('The panel now groups sessions by server.').waitFor();
  assert.equal(await sidebar.isVisible(), false, 'Picking a session closes the mobile sidebar');
  await page.getByLabel('Message', { exact: true }).fill('Keep this sidebar draft');
  const chatNode = await page.getByRole('region', { name: 'Conversation', exact: true }).elementHandle();
  await page.setViewportSize({ width: 1365, height: 844 });
  await sidebar.waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem('gate-sidebar-open')), 'true', 'Mobile navigation does not change the desktop preference');
  assert.equal(await page.getByRole('button', { name: /^Validate migrations Running/ }).getAttribute('aria-current'), 'page');
  await page.getByRole('button', { name: 'Close sidebar', exact: true }).click();
  assert.equal(await chatNode.evaluate(node => node.isConnected), true, 'Collapsing must not remount chat');
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), 'Keep this sidebar draft');
  await showSidebar();
  assert.equal(await page.getByRole('button', { name: 'Running', exact: true }).getAttribute('aria-pressed'), 'true');
  await page.getByLabel('Message', { exact: true }).fill('');
  await shot('sidebar-conversation');
  for (const width of [1365, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.locator('header').waitFor();
    const header = await page.locator('header').boundingBox();
    const conversation = await page.getByRole('region', { name: 'Conversation', exact: true }).boundingBox();
    assert.ok(header.height <= 52, 'Chat header should occupy one compact row');
    assert.ok(Math.abs(conversation.y - header.y - header.height) < 1, 'Conversation should start directly below the header');
    await bounded();
  }
  const headerRunning = page.getByRole('button', { name: 'Running sessions and teams', exact: true });
  assert.match(await headerRunning.innerText(), /Running\s*3/, 'Running count includes the current running conversation');
  await headerRunning.click();
  assert.equal(await page.getByRole('button', { name: /^Validate migrations Codex Current/ }).isDisabled(), true);
  await page.keyboard.press('Escape');
  await showSidebar();
  await page.getByRole('button', { name: /^Validate migrations Running/ }).waitFor();
  assert.equal(await runningCard.getAttribute('aria-pressed'), 'true', 'Returning from chat must keep the status filter');
  assert.equal(await page.getByRole('button', { name: /^api Needs you/ }).count(), 0);
  await runningCard.click();
  await page.getByRole('button', { name: /^api Needs you/ }).waitFor();
  assert.equal(await runningCard.getAttribute('aria-pressed'), 'false');
  // Exercise real visibility routes and SQLite through the browser, then reload the page.
  await serverAction('Development', 'Filter sessions on Development');
  await page.getByRole('button', { name: 'Hide /home/alex/projects/api', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Hide /home/alex/projects/api/src', exact: true }).count(), 0);
  assert.equal(await page.getByRole('list', { name: 'Blocked directories', exact: true }).isVisible(), false);
  await page.getByText('Blocked directories (1)', { exact: true }).click();
  await page.getByRole('button', { name: 'Show /home/alex/projects/api', exact: true }).click();
  await page.getByRole('button', { name: 'Hide /home/alex/projects/api/src', exact: true }).waitFor();
  await page.getByText('Blocked directories (0)', { exact: true }).click();
  await page.getByLabel('Search directories', { exact: true }).fill('website');
  await page.getByRole('button', { name: 'Hide /home/alex/projects/website', exact: true }).click();
  await page.getByLabel('Search directories', { exact: true }).fill('api');
  await page.getByLabel('Search directories', { exact: true }).fill('');
  await page.getByRole('button', { name: 'Save filters', exact: true }).click();
  await page.getByRole('group', { name: 'Project /home/alex/projects/website', exact: true }).waitFor({ state: 'hidden' });
  assert.deepEqual(db.getVisibility(server.id).excludedDirectories, ['/home/alex/projects/website']);
  await page.reload();
  await showSidebar();
  await serverAction('Development', 'Filter sessions on Development');
  assert.equal(await page.getByRole('button', { name: 'Hide /home/alex/projects/website', exact: true }).count(), 0);
  assert.equal(await page.getByRole('list', { name: 'Blocked directories', exact: true }).isVisible(), false);
  await page.getByText('Blocked directories (1)', { exact: true }).click();
  await page.getByRole('button', { name: 'Show /home/alex/projects/website', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await (await searchGate('website')).getByText('No matching sessions.', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Archive Validate migrations', exact: true }).click();
  await page.getByRole('button', { name: /^Validate migrations/ }).waitFor({ state: 'hidden' });
  assert.equal(db.getVisibility(server.id).archivedSessions[0].id, 'api-worktree');
  await page.reload();
  await showSidebar();
  await serverAction('Development', 'Filter sessions on Development');
  await page.getByText('Archived sessions (1)', { exact: true }).click();
  await page.getByRole('button', { name: 'Restore Validate migrations', exact: true }).waitFor();
  await bounded(); await shot('session-filters-mobile');
  await page.getByRole('button', { name: 'Restore Validate migrations', exact: true }).click();
  await page.getByText('Archived sessions (0)', { exact: true }).waitFor();
  assert.equal(db.getVisibility(server.id).archivedSessions.length, 0);
  await page.getByText('Blocked directories (1)', { exact: true }).click();
  await page.getByRole('button', { name: 'Show /home/alex/projects/website', exact: true }).click();
  await page.getByRole('button', { name: 'Save filters', exact: true }).click();
  await page.getByRole('button', { name: /^Validate migrations/ }).waitFor();
  await page.getByRole('group', { name: 'Project /home/alex/projects/website', exact: true }).waitFor();
  const parent = '/home/alex/Codex';
  const dated = (id, cwd) => ({ ...session(id, id, 'saved', 'Dated work'), cwd });
  sessions.push(dated('dated-old', `${parent}/2026-11-05`), dated('dated-neighbor', `${parent}-backup`));
  await page.getByRole('group', { name: `Project ${parent}/2026-11-05`, exact: true }).waitFor();
  await serverAction('Development', 'Filter sessions on Development');
  assert.equal(await page.getByRole('button', { name: `Hide ${parent}`, exact: true }).count(), 0);
  await page.getByLabel('Add another directory', { exact: true }).fill('relative/path');
  await page.getByRole('button', { name: 'Add', exact: true }).click();
  await page.getByRole('alert').getByText('Use an absolute directory path.', { exact: true }).waitFor();
  await page.getByLabel('Add another directory', { exact: true }).fill(`${parent}/`);
  await page.getByLabel('Add another directory', { exact: true }).press('Enter');
  assert.equal(await page.getByRole('button', { name: `Hide ${parent}/2026-11-05`, exact: true }).count(), 0);
  await page.getByText('Blocked directories (1)', { exact: true }).waitFor();
  assert.equal(await page.getByRole('list', { name: 'Blocked directories', exact: true }).isVisible(), false);
  await bounded(); await shot('custom-directory-mobile');
  await page.getByRole('button', { name: 'Save filters', exact: true }).click();
  await page.getByRole('group', { name: `Project ${parent}/2026-11-05`, exact: true }).waitFor({ state: 'hidden' });
  await page.getByRole('group', { name: `Project ${parent}-backup`, exact: true }).waitFor();
  sessions.push(dated('dated-future', `${parent}/2026-11-07`));
  const futureSnapshot = await page.request.get(`http://127.0.0.1:${http.address().port}/api/monitor`);
  assert.equal((await futureSnapshot.json()).servers[0].sessions.some(s => s.id === 'dated-future'), false);
  await page.reload();
  await showSidebar();
  await serverAction('Development', 'Filter sessions on Development');
  await page.getByText('Blocked directories (1)', { exact: true }).click();
  await page.getByRole('button', { name: `Show ${parent}`, exact: true }).click();
  // Saving also includes a typed path when the user skips the Add button.
  await page.getByLabel('Add another directory', { exact: true }).fill('/home/alex/not-yet-created');
  await page.getByRole('button', { name: 'Save filters', exact: true }).click();
  assert.deepEqual(db.getVisibility(server.id).excludedDirectories, ['/home/alex/not-yet-created']);
  await page.getByRole('group', { name: `Project ${parent}/2026-11-07`, exact: true }).waitFor();
  await serverAction('Development', 'Filter sessions on Development');
  await page.getByText('Blocked directories (1)', { exact: true }).click();
  await page.getByRole('button', { name: 'Show /home/alex/not-yet-created', exact: true }).click();
  await page.getByRole('button', { name: 'Save filters', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  sessions.splice(sessions.findIndex(s => s.id === 'dated-old'), 3);
  await (await searchGate('gate')).getByRole('option', { name: /^gate Development/ }).click();
  await page.getByText('The panel now groups sessions by server.').waitFor();
  await page.getByRole('button', { name: 'Session details', exact: true }).click();
  await page.getByRole('button', { name: 'Rename session', exact: true }).click();
  await page.getByLabel('Session name', { exact: true }).fill('Do not save');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  assert.equal(writes.some(w => w.type === 'rename'), false);
  await page.getByRole('button', { name: 'Session details', exact: true }).click();
  await page.getByRole('button', { name: 'Rename session', exact: true }).click();
  await page.getByLabel('Session name', { exact: true }).fill('修复登录 · Gate');
  await bounded(); await shot('rename-mobile');
  await page.getByRole('button', { name: 'Save name', exact: true }).click();
  await page.getByRole('heading', { name: '修复登录 · Gate', exact: true }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: '修复登录 · Gate', exact: true }).waitFor();
  assert.deepEqual(writes.at(-1), { type: 'rename', serverId: server.id, threadId: 'gate', name: '修复登录 · Gate' });
  const originalItems = detail.items;
  detail.items = [...originalItems, { id: 'flow', kind: 'assistant', text: diagram }, { id: 'file-links', kind: 'assistant', text:
    '[Source](src/main.ts:2) · [Absolute](file:///tmp/a%20b.txt#L3) · [Missing](missing.txt) · [Website](https://example.com/)\n\n![Local chart](sandbox:/tmp/chart.png)' }];
  await page.reload();
  const chart = page.getByRole('img', { name: 'Local chart', exact: true });
  await chart.waitFor();
  await page.waitForFunction(() => document.querySelector('img[alt="Local chart"]')?.naturalWidth === 1);
  const flow = page.locator('[data-message-id="flow"]');
  await flow.scrollIntoViewIfNeeded();
  const diagramImage = flow.getByAltText('Mermaid diagram', { exact: true });
  await diagramImage.evaluate(image => image.decode());
  assert.ok(await diagramImage.evaluate(image => image.src.startsWith('data:image/svg+xml')));
  await flow.getByRole('button', { name: 'Show Mermaid source' }).click();
  assert.equal(await flow.locator('pre').textContent(), graph);
  await flow.getByRole('button', { name: 'Show Mermaid diagram' }).click();
  await diagramImage.click();
  await page.getByAltText('Expanded Mermaid diagram').waitFor();
  await bounded();
  await page.keyboard.press('Escape');
  const sourceLink = page.getByRole('link', { name: 'Source', exact: true });
  const previewPromise = page.waitForEvent('popup');
  await sourceLink.click();
  const preview = await previewPromise; await preview.waitForLoadState();
  assert.equal(new URL(preview.url()).hash, '#L2');
  assert.ok((await preview.locator('#L2').textContent()).includes('<script>'));
  assert.equal(await preview.evaluate(() => window.fileExecuted), undefined, 'File content must remain inert');
  await preview.close();
  const absoluteURL = new URL(await page.getByRole('link', { name: 'Absolute', exact: true }).getAttribute('href'), page.url());
  assert.equal(absoluteURL.searchParams.get('path'), '/tmp/a b.txt');
  assert.equal(absoluteURL.hash, '#L3');
  assert.equal(await page.getByRole('link', { name: 'Website', exact: true }).getAttribute('href'), 'https://example.com/');
  const missingPromise = page.waitForEvent('popup');
  await page.getByRole('link', { name: 'Missing', exact: true }).click();
  const missing = await missingPromise; await missing.waitForLoadState();
  assert.match(await missing.locator('body').textContent(), /Cannot open file.*No such file/);
  await missing.close();
  const resourceTab = await page.context().newPage();
  const imageResponse = await resourceTab.goto(new URL(await chart.getAttribute('src'), page.url()).href);
  assert.equal(imageResponse.headers()['content-type'], 'image/png');
  assert.equal(imageResponse.fromServiceWorker(), false, 'Image navigation must bypass the app shell');
  await resourceTab.locator('img').evaluate(image => image.decode());
  const apiResponse = await resourceTab.goto(new URL('/api/tools?navigation=1', page.url()).href);
  assert.match(apiResponse.headers()['content-type'], /application\/json/);
  assert.equal(apiResponse.fromServiceWorker(), false);
  await resourceTab.close();
  // Browse session files through the same routes; neither viewing nor downloads start model turns.
  assert.equal(directoryReads.length, 0, 'Closed file sidebar performs no directory reads');
  const writesBeforeFiles = writes.length;
  const filePanel = page.getByRole('complementary', { name: 'Session files', exact: true });
  await page.getByLabel('Message', { exact: true }).fill('Draft stays while browsing files');
  for (const width of [1365, 1000, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    assert.equal(await page.getByRole('button', { name: 'Open files', exact: true }).evaluate(
      (element) => element.previousElementSibling?.getAttribute('aria-label')), 'Search Gate');
    await page.getByRole('button', { name: 'Open files', exact: true }).click();
    await filePanel.getByRole('button', { name: 'Open folder src', exact: true }).waitFor();
    if (width >= 1200) assert.equal(await sidebar.isVisible(), true);
    else assert.equal(await sidebar.isVisible(), false, 'Narrow screens keep one sidebar open');
    if (width < 768) assert.equal(await page.getByRole('region', { name: 'Conversation', exact: true }).isVisible(), false);
    if (width === 1365) {
      const messageNode = await page.getByLabel('Message', { exact: true }).elementHandle();
      const filesNode = await filePanel.getByRole('button', { name: 'Open folder src', exact: true }).elementHandle();
      const readsBeforeResize = directoryReads.length;
      await dragSidebar('sessions', 80); await sidebarWidth('sessions', 400);
      await dragSidebar('files', -128); await sidebarWidth('files', 480);
      await sidebarWidth('sessions', 400);
      assert.equal(await messageNode.evaluate(node => node.isConnected), true, 'Resizing keeps the composer mounted');
      assert.equal(await filesNode.evaluate(node => node.isConnected), true, 'Resizing keeps the file listing mounted');
      assert.equal(directoryReads.length, readsBeforeResize, 'Resizing does not reread files');
      assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), 'Draft stays while browsing files');
      const preferred = await page.evaluate(() => localStorage.getItem('gate-sidebar-widths'));
      assert.deepEqual(JSON.parse(preferred), { sessions: 400, files: 480 });
      for (const narrow of [1200, 768, 390]) {
        await page.setViewportSize({ width: narrow, height: 900 });
        await page.waitForFunction(() => document.querySelector('.gate-workspace').getBoundingClientRect().width >= 440 || innerWidth < 768);
        if (narrow < 768) {
          await sidebarWidth('files', narrow);
          await page.getByRole('separator', { name: 'Resize files sidebar' }).waitFor({ state: 'detached' });
          assert.equal(await page.getByRole('separator', { name: /^Resize .* sidebar$/ }).count(), 0);
        }
        assert.equal(await page.evaluate(() => localStorage.getItem('gate-sidebar-widths')), preferred, 'Window size must not replace preferred widths');
        await bounded();
      }
      await page.setViewportSize({ width, height: 900 });
      await sidebarWidth('sessions', 400); await sidebarWidth('files', 480);
      await page.getByRole('button', { name: 'Close files', exact: true }).click();
      await page.getByRole('button', { name: 'Open files', exact: true }).click();
      await sidebarWidth('files', 480);
      await page.reload();
      await sidebarWidth('sessions', 400);
      await page.getByRole('button', { name: 'Open files', exact: true }).click();
      await filePanel.getByRole('button', { name: 'Open folder src', exact: true }).waitFor();
      await sidebarWidth('files', 480);
      await page.getByLabel('Message', { exact: true }).fill('Draft stays while browsing files');
      const leftHandle = page.getByRole('separator', { name: 'Resize sessions sidebar' });
      const rightHandle = page.getByRole('separator', { name: 'Resize files sidebar' });
      await leftHandle.press('ArrowLeft'); await sidebarWidth('sessions', 384);
      await rightHandle.press('ArrowRight'); await sidebarWidth('files', 464);
      await leftHandle.press('End'); await sidebarWidth('sessions', 461);
      await rightHandle.press('Home'); await sidebarWidth('files', 320);
      await leftHandle.dblclick(); await sidebarWidth('sessions', 320);
      await rightHandle.dblclick(); await sidebarWidth('files', 352);
      assert.equal(await filePanel.getByRole('button', { name: 'Filter file names', exact: true }).count(), 0);
    }
    await filePanel.getByRole('button', { name: 'Open folder src', exact: true }).click();
    await filePanel.getByRole('button', { name: 'Open file main.ts', exact: true }).click();
    const source = filePanel.getByLabel('File content', { exact: true });
    const keyword = source.locator('.token[style*="color"]').filter({ hasText: /^export$/ });
    await keyword.waitFor();
    const sourceLines = source.locator('.file-line-content');
    assert.equal((await sourceLines.allTextContents()).join(''), sourceText);
    assert.deepEqual(await source.locator('.file-line-number').allTextContents(), ['1', '2', '3', '4', '5', '6']);
    assert.equal(await sourceLines.nth(1).locator('.token[style*="color"]').textContent(), '<script>window.fileExecuted = true</script>\n');
    assert.equal(await page.evaluate(() => window.fileExecuted), undefined, 'File preview must render HTML as text');
    if (width === 1365) {
      assert.equal(await sidebar.getByRole('button', { name: 'Toggle theme', exact: true }).count(), 0);
      const color = () => keyword.evaluate((element) => getComputedStyle(element).color);
      const initialColor = await color();
      await chooseTheme('Dark');
      assert.notEqual(await color(), initialColor, 'Source tokens should follow the Gate theme');
      await chooseTheme('Light');
      assert.equal(await color(), initialColor);
      // Touch layouts fix #root to the viewport, leaving the body with zero height.
      const expectTheme = async (scheme) => {
        await page.waitForFunction(expected => getComputedStyle(document.documentElement).colorScheme === expected, scheme);
        assert.ok(await page.evaluate(() => {
          const bg = node => getComputedStyle(node).backgroundColor;
          return bg(document.documentElement) === bg(document.body) && bg(document.querySelector('#root')) === bg(document.body);
        }), 'The viewport and app must both paint the active theme');
      };
      await page.emulateMedia({ colorScheme: 'dark' });
      await expectTheme('light');
      await chooseTheme('System');
      await expectTheme('dark');
      assert.notEqual(await color(), initialColor);
      await page.emulateMedia({ colorScheme: 'light' });
      await expectTheme('light');
      assert.equal(await color(), initialColor);
      const opened = page.waitForEvent('popup');
      await filePanel.getByRole('link', { name: 'Open file in new tab', exact: true }).click();
      const fileTab = await opened;
      const keywordInTab = fileTab.locator('#L5 .token.keyword').filter({ hasText: /^export$/ });
      await keywordInTab.waitFor();
      assert.equal(await fileTab.locator('#L2 .token.comment').textContent(), '<script>window.fileExecuted = true</script>');
      assert.equal(await fileTab.locator('script, #root').count(), 0, 'The highlighted tab contains only a static source preview');
      await fileTab.emulateMedia({ colorScheme: 'light' });
      const lightColor = await keywordInTab.evaluate(node => getComputedStyle(node).color);
      await fileTab.emulateMedia({ colorScheme: 'dark' });
      assert.notEqual(await keywordInTab.evaluate(node => getComputedStyle(node).color), lightColor);
      await fileTab.locator('#L2 a').click();
      await fileTab.waitForURL(/#L2$/);
      await fileTab.close();
    }
    if (width === 320) {
      const wrap = filePanel.getByRole('button', { name: 'Wrap lines', exact: true });
      const longLine = sourceLines.nth(4);
      await wrap.click();
      assert.equal(await source.getAttribute('data-wrap'), 'true');
      assert.ok((await longLine.boundingBox()).height > (await sourceLines.first().boundingBox()).height);
      assert.equal(await source.locator('.file-line-number').nth(4).textContent(), '5');
      assert.equal((await sourceLines.allTextContents()).join(''), sourceText);
      await wrap.click();
      assert.equal(await filePanel.getByRole('button', { name: 'Find in file', exact: true }).count(), 0);
      const find = filePanel.getByRole('searchbox', { name: 'Find in file' });
      await source.press('ControlOrMeta+f');
      await find.fill("LONGNAME = '");
      const activeMatch = () => page.evaluate(() => Array.from(CSS.highlights.get('gate-file-current-match') ?? [], String));
      assert.deepEqual(await activeMatch(), ["longName = '"], 'A match can span several syntax tokens');
      assert.equal(await find.evaluate(input => document.activeElement === input), true);
      await find.fill('abc');
      await filePanel.getByRole('status').filter({ hasText: /^1 \/ 180$/ }).waitFor();
      await find.press('Shift+Enter');
      await filePanel.getByRole('status').filter({ hasText: /^180 \/ 180$/ }).waitFor();
      assert.equal(await source.evaluate(node => node.parentElement.scrollLeft > 0), true, 'Match navigation scrolls long lines horizontally');
      await wrap.click();
      assert.deepEqual(await activeMatch(), ['abc']);
      await filePanel.getByRole('button', { name: 'Next match', exact: true }).click();
      await filePanel.getByRole('status').filter({ hasText: /^1 \/ 180$/ }).waitFor();
      await find.fill('.*');
      await filePanel.getByRole('status').filter({ hasText: /^No matches$/ }).waitFor();
      await find.press('Escape');
      assert.equal(await find.isVisible(), false);
      assert.equal(await source.evaluate(element => document.activeElement === element), true);
      assert.deepEqual(await activeMatch(), []);
      assert.equal((await sourceLines.allTextContents()).join(''), sourceText);
      await wrap.click();
    }
    await bounded(); await shot(`files-text-${width}`);
    await filePanel.getByRole('button', { name: 'Back to files', exact: true }).click();
    await filePanel.getByRole('button', { name: 'Parent directory', exact: true }).click();
    await filePanel.getByRole('button', { name: 'Open file 文档 #1 %.txt ', exact: true }).click();
    await filePanel.getByLabel('File content', { exact: true }).waitFor();
    assert.equal(await filePanel.locator('.file-line-content .token').count(), 0, 'Plain text has no syntax tokens');
    const fileLink = new URL(await filePanel.getByRole('link', { name: 'Open file in new tab', exact: true }).getAttribute('href'), page.url());
    assert.equal(fileLink.searchParams.get('path'), detail.session.cwd + '/文档 #1 %.txt ');
    if (width === 1365) {
      const opened = page.waitForEvent('popup');
      await filePanel.getByRole('link', { name: 'Open file in new tab', exact: true }).click();
      const fileTab = await opened; await fileTab.locator('#L1').waitFor();
      assert.equal(await fileTab.locator('#root').count(), 0, 'A file tab must show the file, not Gate');
      const response = await fileTab.reload();
      assert.equal(response.fromServiceWorker(), false); await fileTab.locator('#L2').waitFor();
      await fileTab.close();
    }
    await filePanel.getByRole('button', { name: 'Back to files', exact: true }).click();
    await filePanel.getByRole('button', { name: 'Open file chart.png', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#session-files img')?.naturalWidth === 1);
    await filePanel.getByRole('button', { name: 'Back to files', exact: true }).click();
    await filePanel.getByRole('button', { name: 'Close files', exact: true }).click();
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Open files');
    assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), 'Draft stays while browsing files');
  }
  await page.getByRole('button', { name: 'Open files', exact: true }).click();
  await filePanel.getByRole('button', { name: 'Open folder denied', exact: true }).click();
  await filePanel.getByText('Permission denied', { exact: true }).waitFor();
  await filePanel.getByRole('button', { name: 'Go to working directory', exact: true }).click();
  await filePanel.getByRole('button', { name: 'Open folder empty', exact: true }).click();
  await filePanel.getByText('This folder is empty.', { exact: true }).waitFor();
  await filePanel.getByRole('button', { name: 'Parent directory', exact: true }).click();
  await filePanel.getByRole('button', { name: 'Open file archive.bin', exact: true }).click();
  await filePanel.getByText('Preview is unavailable for this file', { exact: false }).waitFor();
  const downloaded = page.waitForEvent('download');
  await filePanel.getByRole('link', { name: 'Download file', exact: true }).click();
  assert.equal((await downloaded).suggestedFilename(), 'archive.bin');
  await filePanel.getByRole('button', { name: 'Back to files', exact: true }).click();
  await filePanel.getByRole('button', { name: 'Open file slow.txt', exact: true }).click();
  await filePanel.getByText('Loading files…', { exact: true }).waitFor();
  await filePanel.getByRole('button', { name: 'Back to files', exact: true }).click();
  await filePanel.getByRole('button', { name: 'Open file chart.png', exact: true }).click();
  releaseSlowFile();
  await page.waitForFunction(() => document.querySelector('#session-files img')?.naturalWidth === 1);
  assert.equal(await filePanel.getByLabel('File content', { exact: true }).count(), 0, 'A late file response cannot replace the new selection');
  await filePanel.getByRole('button', { name: 'Close files', exact: true }).click();
  assert.equal(writes.length, writesBeforeFiles, 'File browsing must never send model input or shell commands');
  await page.setViewportSize({ width: 1365, height: 900 });
  const chat = page.getByRole('region', { name: 'Conversation', exact: true });
  const chatHeight = (await chat.boundingBox()).height;
  const terminalPanel = page.getByRole('complementary', { name: 'Session terminal', exact: true });
  await page.getByRole('button', { name: 'Open terminal', exact: true }).click();
  const terminalCanvas = terminalPanel.locator('canvas');
  await terminalCanvas.waitFor();
  const terminalArrows = terminalPanel.getByRole('group', { name: 'Terminal arrow keys' });
  assert.equal(await terminalArrows.count(), 0, 'Desktop uses its physical arrow keys');
  const canvasNode = await terminalCanvas.elementHandle();
  assert.ok(await page.evaluate(() => Array.from(document.fonts).some(
    (face) => face.family === 'Gate Terminal' && face.status === 'loaded'
  )), 'Terminal font must load before drawing');
  const hasTerminalColors = ({ background, ansiRed }) => {
    const canvas = document.querySelector('.terminal-screen canvas');
    if (!canvas) return false;
    const context = canvas.getContext('2d');
    const empty = context.getImageData(canvas.width - 1, canvas.height - 1, 1, 1).data;
    if (background.some((value, index) => value !== empty[index])) return false;
    const pixels = context.getImageData(0, 0, canvas.width, 16).data;
    const hasColor = ([r, g, b]) => {
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] === r && pixels[i + 1] === g && pixels[i + 2] === b && pixels[i + 3] === 255) return true;
      }
      return false;
    };
    return hasColor(ansiRed) && hasColor([17, 111, 201]);
  };
  const darkCanvas = { background: [22, 24, 29], ansiRed: [228, 124, 135] };
  const lightCanvas = { background: [250, 250, 252], ansiRed: [170, 39, 58] };
  const wasDark = await page.locator('html').evaluate((html) => html.classList.contains('dark'));
  await page.waitForFunction(hasTerminalColors, wasDark ? darkCanvas : lightCanvas);
  await chooseTheme(wasDark ? 'Light' : 'Dark');
  await page.waitForFunction(hasTerminalColors, wasDark ? lightCanvas : darkCanvas);
  assert.ok(await terminalCanvas.evaluate((canvas, original) => canvas === original, canvasNode));
  assert.equal(terminalConnections.length, 1, 'Theme switching must keep the live terminal connection');
  await chooseTheme('System');
  await page.waitForFunction(hasTerminalColors, wasDark ? darkCanvas : lightCanvas);
  const terminalHeight = (await terminalPanel.boundingBox()).height;
  await page.getByRole('button', { name: 'Open files', exact: true }).click();
  await filePanel.waitFor();
  const [filesBox, terminalBox] = await Promise.all([filePanel.boundingBox(), terminalPanel.boundingBox()]);
  assert.equal(filesBox.x, terminalBox.x);
  assert.equal(filesBox.width, terminalBox.width);
  assert.ok(filesBox.y + filesBox.height <= terminalBox.y);
  assert.equal((await chat.boundingBox()).height, chatHeight);
  const terminalScreen = terminalPanel.locator('.terminal-screen');
  await terminalScreen.click({ position: { x: 3, y: 3 } });
  assert.deepEqual(await terminalScreen.evaluate((screen) => ({
    focused: document.activeElement === screen,
    editable: screen.isContentEditable,
    caret: getComputedStyle(screen).caretColor,
  })), { focused: true, editable: true, caret: 'rgba(0, 0, 0, 0)' });
  await page.keyboard.type('pwd');
  await page.keyboard.press('Enter');
  assert.equal(terminalConnections.at(-1).params.get('server'), server.id);
  assert.equal(terminalConnections.at(-1).params.get('session'), detail.session.id);
  for (let i = 0; i < 20 && terminalConnections.at(-1).input !== 'pwd\r'; i++) await page.waitForTimeout(50);
  assert.equal(terminalConnections.at(-1).input, 'pwd\r');
  await filePanel.getByRole('button', { name: 'Close files', exact: true }).click();
  assert.equal((await terminalPanel.boundingBox()).height, terminalHeight);
  await terminalPanel.getByRole('button', { name: 'Close terminal', exact: true }).click();
  await page.setViewportSize({ width: 390, height: 900 });
  await page.getByRole('button', { name: 'Open files', exact: true }).click();
  await page.getByRole('button', { name: 'Open terminal', exact: true }).click();
  await terminalPanel.waitFor();
  assert.equal((await terminalPanel.boundingBox()).width, 390);
  assert.ok((await terminalPanel.boundingBox()).y >= (await filePanel.boundingBox()).height);
  assert.equal(await chat.isVisible(), false);
  assert.equal(terminalConnections.length, 1, 'Opening a hidden terminal reuses its socket');
  assert.ok(terminalConnections[0].sizes.length > 0, 'Fit changes are sent to the PTY');
  assert.equal(gitCommands.length, 0, 'Closed Git pane performs no Git requests');
  const gitPane = page.getByRole('complementary', { name: 'Session Git', exact: true });
  await page.getByRole('button', { name: 'Open Git', exact: true }).click();
  // The terminal briefly fills the sidebar while the lazy Git pane loads.
  await gitPane.waitFor();
  await terminalCanvas.click();
  const fullScreen = await terminalScreen.boundingBox();
  const fullRows = terminalConnections[0].sizes.at(-1).rows;
  // Mobile Safari can shrink and pan only the visual viewport while the layout stays 900px tall.
  await page.evaluate(() => {
    Object.defineProperty(visualViewport, 'height', { configurable: true, value: 510 });
    visualViewport.dispatchEvent(new Event('resize'));
    Object.defineProperty(visualViewport, 'offsetTop', { configurable: true, value: 38 });
    visualViewport.dispatchEvent(new Event('scroll'));
  });
  await page.waitForFunction(() => {
    const screen = document.querySelector('.terminal-sidebar:not([hidden]) .terminal-screen');
    return Math.abs(screen.getBoundingClientRect().bottom - (visualViewport.offsetTop + visualViewport.height)) <= 1;
  }, null, { timeout: 3000 });
  assert.equal(await page.evaluate(() => innerHeight), 900);
  assert.ok(await terminalScreen.evaluate(screen => screen.contains(document.activeElement)));
  for (let i = 0; i < 20 && terminalConnections[0].sizes.at(-1).rows >= fullRows; i++) await page.waitForTimeout(50);
  assert.ok(terminalConnections[0].sizes.at(-1).rows < fullRows, 'Keyboard opening refits the existing PTY');
  const keyboardCanvas = await terminalCanvas.boundingBox();
  assert.ok(keyboardCanvas.y + keyboardCanvas.height <= 548, 'Terminal cursor rows fit above the keyboard');
  await page.evaluate(() => {
    delete visualViewport.height;
    delete visualViewport.offsetTop;
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await page.waitForFunction(height => Math.abs(document.querySelector('.terminal-sidebar:not([hidden]) .terminal-screen')
    .getBoundingClientRect().height - height) <= 1, fullScreen.height);
  for (let i = 0; i < 20 && terminalConnections[0].sizes.at(-1).rows !== fullRows; i++) await page.waitForTimeout(50);
  assert.equal(terminalConnections[0].sizes.at(-1).rows, fullRows, 'Closing the keyboard restores the PTY size');
  assert.equal(terminalConnections.length, 1);
  await page.getByRole('button', { name: 'Open files', exact: true }).click();
  await terminalCanvas.click();
  await terminalScreen.evaluate(() => {
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', keyCode: 229, bubbles: true, cancelable: true }));
  });
  await page.keyboard.insertText('abc');
  const terminalIme = await context.newCDPSession(page);
  await terminalIme.send('Input.imeSetComposition', { text: 'zhongwen', selectionStart: 8, selectionEnd: 8 });
  await terminalIme.send('Input.insertText', { text: '中文' });
  await terminalIme.detach();
  await terminalScreen.evaluate(() => {
    const input = document.activeElement;
    const commit = (type, data) => input.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));
    const edit = (inputType, data = null, isComposing = false) => input.dispatchEvent(
      new InputEvent('beforeinput', { inputType, data, isComposing, bubbles: true, cancelable: true }));
    commit('compositionstart', '');
    edit('insertCompositionText', 'nihao', true);
    edit('insertText', '你好');
    commit('compositionend', '你好');
    edit('insertText', '你好');
    edit('insertText', '朋友');
    commit('compositionend', '朋友');
    edit('insertText', '朋友');
    edit('deleteContentBackward');
    edit('insertLineBreak');
  });
  const expectedSoftInput = 'pwd\rabc中文你好朋友朋友\x7f\r';
  for (let i = 0; i < 20 && terminalConnections[0].input.length < expectedSoftInput.length; i++) await page.waitForTimeout(50);
  assert.equal(terminalConnections[0].input, expectedSoftInput, 'The PTY gets committed soft-keyboard input once in either event order');
  const hasTerminalFocus = () => terminalScreen.evaluate((screen) => screen.contains(document.activeElement));
  assert.equal(await hasTerminalFocus(), true);
  for (const name of ['Left arrow', 'Up arrow', 'Down arrow', 'Right arrow']) {
    await terminalArrows.getByRole('button', { name, exact: true }).click();
  }
  assert.equal(await hasTerminalFocus(), true, 'Arrow buttons keep focus in the terminal');
  const expectedArrows = expectedSoftInput + '\x1b[D\x1b[A\x1b[B\x1b[C';
  for (let i = 0; i < 20 && terminalConnections[0].input.length < expectedArrows.length; i++) await page.waitForTimeout(50);
  assert.equal(terminalConnections[0].input, expectedArrows);
  // The device status reply confirms Ghostty has processed the cursor mode change.
  terminalConnections[0].socket.send(Buffer.from('\x1b[?1h\x1b[5n'));
  for (let i = 0; i < 20 && !terminalConnections[0].input.endsWith('\x1b[0n'); i++) await page.waitForTimeout(50);
  assert.equal(terminalConnections[0].input, expectedArrows + '\x1b[0n');
  await terminalArrows.getByRole('button', { name: 'Up arrow', exact: true }).click();
  for (let i = 0; i < 20 && !terminalConnections[0].input.endsWith('\x1bOA'); i++) await page.waitForTimeout(50);
  assert.equal(terminalConnections[0].input, expectedArrows + '\x1b[0n\x1bOA');
  terminalConnections[0].socket.send(Buffer.from('\x1b[?1l'));
  const wrappedUrl = 'https://example.test/' + 'long-path/'.repeat(9) + '?first=1&second=2';
  const outputFrames = [
    '\r\n' + wrappedUrl + '\r\n\x1b]',
    '8;;https://example.test/target\x1b',
    '\\Docs\x1b]8;;\x1b\\\r\n\x1b]8;;file:///home/alex/projects/gate/src/main.ts#L2\x1b\\Source\x1b]8;;\x1b\\\x1b[5n',
  ];
  for (const frame of outputFrames) terminalConnections[0].socket.send(Buffer.from(frame));
  for (let i = 0; i < 20 && !terminalConnections[0].input.endsWith('\x1bOA\x1b[0n'); i++) await page.waitForTimeout(50);
  assert.ok(terminalConnections[0].input.endsWith('\x1bOA\x1b[0n'));
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await terminalPanel.getByRole('button', { name: 'Terminal links', exact: true }).click();
  const linksDialog = page.getByRole('dialog', { name: 'Terminal links', exact: true });
  const wrapped = linksDialog.getByRole('link', { name: wrappedUrl, exact: true });
  await wrapped.waitFor();
  const oscUrl = 'https://example.test/target';
  await linksDialog.getByRole('listitem').filter({ hasText: oscUrl }).getByRole('button', { name: 'Copy link', exact: true }).click();
  await linksDialog.getByRole('button', { name: 'Copied link', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), oscUrl);
  const terminalFile = linksDialog.getByRole('link', { name: 'file:///home/alex/projects/gate/src/main.ts#L2', exact: true });
  const openedFile = page.waitForEvent('popup');
  await terminalFile.click();
  const terminalFileTab = await openedFile;
  await terminalFileTab.waitForLoadState();
  assert.equal(new URL(terminalFileTab.url()).hash, '#L2');
  await terminalFileTab.locator('#L2').waitFor();
  await terminalFileTab.close();
  await page.keyboard.press('Escape');
  await linksDialog.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Back to conversation', exact: true }).click();
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), 'Draft stays while browsing files');
  await page.getByRole('button', { name: 'Open terminal', exact: true }).click();
  const terminalPixel = ({ rgb: [r, g, b], visible }) => {
    const canvas = document.querySelector('.terminal-screen canvas');
    const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] === r && pixels[i + 1] === g && pixels[i + 2] === b) return visible;
    return !visible;
  };
  const cursorColor = wasDark ? [182, 207, 255] : [55, 90, 149];
  await page.waitForFunction(terminalPixel, { rgb: cursorColor, visible: true });
  await terminalCanvas.click();
  await page.keyboard.type('exit');
  await page.keyboard.press('Enter');
  for (let i = 0; i < 20 && !terminalConnections[0].input.endsWith('exit\r'); i++) await page.waitForTimeout(50);
  assert.match(terminalConnections[0].input, /exit\r$/);
  terminalConnections[0].socket.send(Buffer.from('\r\n\x1b[48;2;20;100;180m \x1b[0m'));
  terminalConnections[0].socket.close(1000, 'Shell exited');
  await terminalPanel.getByRole('status').filter({ hasText: 'Shell exited.' }).waitFor();
  await page.waitForFunction(terminalPixel, { rgb: cursorColor, visible: false });
  await page.waitForFunction(terminalPixel, { rgb: [20, 100, 180], visible: true });
  assert.ok(await terminalCanvas.evaluate((canvas, original) => canvas === original, canvasNode));
  await terminalPanel.getByRole('button', { name: 'New terminal', exact: true }).click();
  await terminalPanel.getByRole('status').waitFor({ state: 'hidden' });
  assert.equal(terminalConnections.length, 2);
  const resumedCanvas = await terminalCanvas.elementHandle();
  const statusQuery = Buffer.from('\x1b[5n');
  terminalConnections[1].socket.send(statusQuery);
  for (let i = 0; i < 20 && !terminalConnections[1].input.endsWith('\x1b[0n'); i++) await page.waitForTimeout(50);
  assert.equal(terminalConnections[1].input, '\x1b[0n');
  const releaseTerminalWs = holdUpgrades('/ws/terminal');
  try {
    terminalConnections[1].socket.terminate();
    await terminalPanel.getByText('Reconnecting to the same terminal…', { exact: true }).waitFor();
  } finally {
    releaseTerminalWs();
  }
  await terminalPanel.getByRole('status').waitFor({ state: 'hidden' });
  assert.equal(terminalConnections.length, 3);
  assert.equal(terminalConnections[2].params.get('resume'), 'fixture-2');
  assert.equal(terminalConnections[2].params.get('offset'), String(terminalPrompt.byteLength + statusQuery.byteLength));
  assert.ok(await terminalCanvas.evaluate((canvas, original) => canvas === original, resumedCanvas));
  await terminalPanel.getByRole('button', { name: 'End terminal', exact: true }).click();
  assert.equal(await chat.isVisible(), true);
  // Format previews reuse source content, resolve assets beside the file, and isolate untrusted HTML.
  await page.getByRole('button', { name: 'Open files', exact: true }).click();
  await filePanel.getByRole('button', { name: 'Back to files', exact: true }).click();
  await filePanel.getByRole('button', { name: 'Open file guide.md', exact: true }).click();
  const markdownSource = filePanel.getByLabel('File content', { exact: true });
  const tableSourceLines = markdownSource.locator('.file-line-content').filter({ hasText: /^\|/ });
  await tableSourceLines.first().locator('.token[style*="color"]').first().waitFor();
  assert.deepEqual(await tableSourceLines.allTextContents(), ['| Name | Value |\n', '| --- | --- |\n', '| Gate | Ready |\n']);
  const tableRowsFit = await tableSourceLines.evaluateAll(lines => lines.every(line =>
    line.getBoundingClientRect().height <= parseFloat(getComputedStyle(line).lineHeight) + 0.1));
  assert.ok(tableRowsFit, 'Highlighted Markdown table rows stay on their original source lines');
  await filePanel.getByRole('button', { name: 'Preview', exact: true }).click();
  await filePanel.getByRole('heading', { name: 'File guide', exact: true }).waitFor();
  assert.equal(await filePanel.locator('strong').innerText(), 'Rendered markdown');
  assert.equal(await filePanel.getByRole('cell', { name: 'Ready', exact: true }).count(), 1);
  await page.waitForFunction(() => document.querySelector('#session-files img[alt="Guide chart"]')?.naturalWidth === 1);
  await filePanel.getByAltText('Mermaid diagram', { exact: true }).evaluate(image => image.decode());
  const guideImage = new URL(await filePanel.getByAltText('Guide chart').getAttribute('src'), page.url());
  assert.equal(guideImage.searchParams.get('path'), detail.session.cwd + '/images/chart.png');
  const routeBeforeAnchor = page.url(); await filePanel.getByRole('link', { name: 'File guide', exact: true }).click();
  assert.equal(page.url(), routeBeforeAnchor, 'Markdown anchors cannot replace the session route');
  await bounded(); await shot('files-markdown');
  await filePanel.getByRole('button', { name: 'Source', exact: true }).click();
  await filePanel.getByLabel('File content', { exact: true }).waitFor();
  await filePanel.getByRole('button', { name: 'Wrap lines', exact: true }).waitFor();
  await filePanel.getByRole('button', { name: 'Back to files', exact: true }).click();
  const forbiddenPreviewRequests = [];
  const watchPreview = request => { if (request.url().includes('forbidden-preview-')) forbiddenPreviewRequests.push(request.url()); };
  page.on('request', watchPreview);
  await filePanel.getByRole('button', { name: 'Open file page.html', exact: true }).click();
  await filePanel.getByRole('button', { name: 'Preview', exact: true }).click();
  const htmlPreview = page.frameLocator('iframe[title="HTML preview"]');
  await htmlPreview.getByRole('heading', { name: 'HTML document', exact: true }).waitFor();
  assert.equal(await htmlPreview.locator('h1').evaluate(node => getComputedStyle(node).color), 'rgb(20, 90, 150)');
  assert.equal(await htmlPreview.locator('body').evaluate(node => getComputedStyle(node).padding), '16px');
  await htmlPreview.getByAltText('HTML chart').evaluate(image => image.decode());
  assert.equal(await filePanel.locator('iframe').getAttribute('sandbox'), '');
  assert.equal(await htmlPreview.locator('body').evaluate(() => window.previewRan), undefined);
  assert.equal(await filePanel.locator('iframe').evaluate(frame => frame.contentDocument), null, 'HTML has an opaque origin');
  await page.setViewportSize({ width: 1365, height: 900 });
  await sidebarWidth('files', 352);
  // Drag into the iframe, then back out, without losing pointer events or remounting the preview.
  const previewNode = await filePanel.locator('iframe').elementHandle();
  await dragSidebar('files', 32); await sidebarWidth('files', 320);
  await dragSidebar('files', -180); await sidebarWidth('files', 500);
  assert.equal(await previewNode.evaluate(node => node.isConnected), true);
  await page.getByRole('separator', { name: 'Resize files sidebar' }).dblclick();
  await sidebarWidth('files', 352);
  await page.setViewportSize({ width: 320, height: 900 }); await sidebarWidth('files', 320);
  await htmlPreview.getByRole('button', { name: 'Submit preview form', exact: true }).click();
  await htmlPreview.getByRole('heading', { name: 'HTML document', exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.fileExecuted), undefined);
  assert.deepEqual(forbiddenPreviewRequests, []); page.off('request', watchPreview);
  await bounded(); await shot('files-html');
  // Opt-in script execution runs local JS/CSS inside an opaque allow-scripts sandbox without touching Gate's origin.
  await filePanel.getByRole('button', { name: 'Run scripts', exact: true }).click();
  await htmlPreview.getByText('interactive-ready', { exact: true }).waitFor();
  assert.equal(await filePanel.locator('iframe').getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await htmlPreview.locator('#script-out').evaluate(node => getComputedStyle(node).color), 'rgb(12, 120, 60)');
  assert.equal(await htmlPreview.locator('body').evaluate(() => window.previewRan), true);
  assert.equal(await filePanel.locator('iframe').evaluate(frame => frame.contentDocument), null, 'Scripted HTML preview still has an opaque origin');
  assert.equal(await page.evaluate(() => window.fileExecuted), undefined, 'Scripted HTML preview must never touch Gate');
  await filePanel.getByRole('button', { name: 'Stop scripts', exact: true }).click();
  await htmlPreview.getByText('static', { exact: true }).waitFor();
  assert.equal(await filePanel.locator('iframe').getAttribute('sandbox'), '');
  await filePanel.getByRole('button', { name: 'Preview', exact: true }).press('ControlOrMeta+f');
  await filePanel.getByRole('searchbox', { name: 'Find in file' }).fill('HTML document');
  await filePanel.getByRole('status').filter({ hasText: /^1 \/ 1$/ }).waitFor();
  await filePanel.getByLabel('File content', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Open Git', exact: true }).click();
  assert.equal(await filePanel.isVisible(), false);
  const gitViews = gitPane.getByRole('group', { name: 'Git views' });
  assert.deepEqual(await gitViews.getByRole('button').allTextContents(), ['History', 'Changes', 'Worktrees']);
  await gitPane.getByRole('list', { name: 'Commit history' }).waitFor();
  await gitViews.getByRole('button', { name: 'Changes', exact: true }).click();
  await gitPane.getByText('origin/main', { exact: true }).waitFor();
  await gitPane.getByRole('button', { name: 'Pull', exact: true }).click();
  await gitPane.getByText('Pull · origin/main complete', { exact: true }).waitFor();
  await gitPane.getByText('Already up to date.', { exact: true }).waitFor();
  await gitPane.getByRole('button', { name: 'Push', exact: true }).click();
  const pushComplete = gitPane.getByText('Push · origin/main complete', { exact: true });
  await pushComplete.waitFor();
  await gitPane.getByText('Pushed current branch.', { exact: true }).waitFor();
  await pushComplete.waitFor({ state: 'detached', timeout: 6000 });
  await bounded();
  await gitPane.getByRole('button', { name: 'View staged diff for src/main.ts', exact: true }).click();
  await gitPane.getByLabel('File content', { exact: true }).getByText('+staged', { exact: true }).waitFor();
  assert.ok(gitCommands.at(-1).includes("--cached -- 'src/main.ts'"));
  await gitPane.getByRole('button', { name: 'Back to changes', exact: true }).click();
  assert.ok(await gitPane.getByRole('button', { name: 'View unstaged diff for src/main.ts', exact: true }).isVisible());
  assert.ok(await gitPane.getByRole('button', { name: 'View untracked diff for notes.txt', exact: true }).isVisible());
  await gitPane.getByRole('button', { name: 'Close Git', exact: true }).click();
  await page.getByRole('button', { name: 'Open Git', exact: true }).click();
  assert.equal(await gitViews.getByRole('button', { name: 'History' }).getAttribute('aria-pressed'), 'true');
  const mergeCommit = gitPane.getByRole('button', { name: /^View commit .*Merge feature$/ });
  await mergeCommit.waitFor();
  const currentScope = gitPane.getByRole('button', { name: 'Current branch', exact: true });
  const appleCommit = gitPane.getByRole('button', { name: /Unmerged Apple client$/ });
  assert.equal(await currentScope.getAttribute('aria-pressed'), 'true');
  assert.equal(await appleCommit.count(), 0);
  assert.equal(await mergeCommit.getAttribute('aria-current'), 'true');
  await gitPane.getByRole('button', { name: 'All branches', exact: true }).click();
  await appleCommit.waitFor();
  for (const attr of ['cx', 'fill']) {
    assert.notEqual(await appleCommit.locator('circle').getAttribute(attr), await mergeCommit.locator('circle').first().getAttribute(attr));
  }
  await currentScope.click();
  await mergeCommit.waitFor();
  assert.equal(await appleCommit.count(), 0);
  assert.equal(await mergeCommit.locator('[data-parent-edge]').count(), 2);
  assert.ok(await mergeCommit.getByText('HEAD', { exact: true }).isVisible());
  assert.ok(await gitPane.getByText('origin/feature', { exact: true }).isVisible());
  assert.ok(await gitPane.getByText('v1.0', { exact: true }).isVisible());
  await gitPane.getByRole('button', { name: 'Load older commits', exact: true }).click();
  const initialCommit = gitPane.getByRole('button', { name: /^View commit .*Initial commit$/ });
  await initialCommit.waitFor();
  assert.ok(!gitCommands.at(-1).includes('--branches --remotes --tags'));
  await mergeCommit.click();
  await gitPane.getByText('Merge diff against its first parent', { exact: true }).waitFor();
  await gitPane.getByLabel('File content', { exact: true }).getByText('+merged', { exact: true }).waitFor();
  await gitPane.getByRole('button', { name: 'Back to history', exact: true }).click();
  await initialCommit.waitFor();
  await bounded();
  await gitPane.getByRole('button', { name: 'Worktrees', exact: true }).click();
  await gitPane.getByText('Current', { exact: true }).waitFor();
  await gitPane.getByRole('button', { name: 'New worktree', exact: true }).click();
  await gitPane.getByLabel('New branch', { exact: true }).fill(gitBranch);
  assert.equal(await gitPane.getByLabel('Worktree directory', { exact: true }).inputValue(), gitWorktree);
  await gitPane.getByRole('button', { name: 'Create worktree', exact: true }).click();
  await gitPane.getByText(gitBranch, { exact: true }).waitFor();
  const beforeWorktreeDraft = writes.length;
  await gitPane.getByRole('button', { name: `New conversation in ${gitWorktree}`, exact: true }).click();
  const worktreeDraft = page.getByRole('main', { name: 'New conversation', exact: true });
  await worktreeDraft.getByText('gate-feature-review', { exact: true }).waitFor();
  const branchPicker = worktreeDraft.getByRole('button', { name: 'Branches and worktrees', exact: true });
  const branchMenu = page.getByRole('dialog', { name: 'Branches and worktrees', exact: true });
  await worktreeDraft.getByLabel('Message', { exact: true }).fill('Keep this draft');
  await branchPicker.click();
  await branchMenu.getByRole('button', { name: 'New branch', exact: true }).click();
  await branchMenu.getByLabel('New branch', { exact: true }).fill('fix/draft');
  await branchMenu.getByRole('button', { name: 'Create and switch' }).click();
  await branchPicker.getByText('fix/draft', { exact: true }).waitFor();
  await branchPicker.click();
  await branchMenu.getByRole('button', { name: 'New worktree', exact: true }).click();
  await branchMenu.getByLabel('New branch', { exact: true }).fill('feature/new');
  assert.equal(await branchMenu.getByLabel('Worktree directory').inputValue(), gitWorktree + '-feature-new');
  await branchMenu.getByRole('button', { name: 'Create worktree' }).click();
  await branchPicker.getByText('feature/new', { exact: true }).waitFor();
  assert.equal(await worktreeDraft.getByLabel('Working directory').getAttribute('title'), gitWorktree + '-feature-new');
  await branchPicker.click();
  await branchMenu.getByText('fix/draft', { exact: true }).click();
  await branchPicker.getByText('fix/draft', { exact: true }).waitFor();
  assert.equal(await worktreeDraft.getByLabel('Message', { exact: true }).inputValue(), 'Keep this draft');
  await worktreeDraft.getByLabel('Message', { exact: true }).fill('');
  assert.equal(writes.length, beforeWorktreeDraft, 'Starting a worktree draft does not send model input');
  await page.goBack();
  await page.getByRole('button', { name: 'Open files', exact: true }).click();
  await filePanel.getByLabel('File content', { exact: true }).waitFor();
  await bounded();
  await filePanel.getByRole('button', { name: 'Close files', exact: true }).click();
  await page.getByLabel('Message', { exact: true }).fill('');
  detail.items = originalItems;
  historyProbe = true;
  // Opening the event stream must not start a second copy of a slow history download.
  let initialReads = 0;
  const countFullReads = req => {
    const url = new URL(req.url());
    if (url.pathname.endsWith('/sessions/gate') && !url.search && !req.headers()['if-none-match']) initialReads++;
  };
  slowFirstPage = true;
  page.on('request', countFullReads);
  await page.reload();
  await page.getByText('current message 39', { exact: false }).waitFor();
  page.off('request', countFullReads);
  slowFirstPage = false;
  assert.equal(initialReads, 1, 'A slow initial conversation load should download one full history page');
  const historyViewport = page.getByRole('region', { name: 'Conversation', exact: true });
  const richMessage = page.locator('[data-message-id="current-39"]');
  await richMessage.getByRole('button', { name: 'Wrap', exact: true }).click();
  const originalCodeControl = await richMessage.getByRole('button', { name: 'Copy code', exact: true }).elementHandle();
  // Reproduce a refresh captured before live output but delivered after that output.
  let releaseSnapshot;
  let snapshotReady;
  const snapshotCaptured = new Promise(resolve => { snapshotReady = resolve; });
  const snapshotHeld = new Promise(resolve => { releaseSnapshot = resolve; });
  await page.route(url => url.pathname.endsWith('/sessions/gate') && !url.search, async route => {
    const response = await route.fetch();
    snapshotReady();
    await snapshotHeld;
    await route.fulfill({ response });
  }, { times: 1 });
  emit();
  await snapshotCaptured;
  emit({ type: 'delta', itemId: 'current-39', delta: '\n\n' + 'New output while refresh is pending.\n\n'.repeat(20) });
  await page.getByText('New output while refresh is pending.', { exact: true }).first().waitFor();
  const streamHeight = await historyViewport.evaluate(node => node.scrollHeight);
  const staleResponse = page.waitForResponse(response => response.url().endsWith('/sessions/gate'));
  releaseSnapshot(); await staleResponse;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.getByText('New output while refresh is pending.', { exact: true }).count(), 20, 'A delayed refresh must not erase live output');
  assert.equal(await historyViewport.evaluate(node => node.scrollHeight), streamHeight, 'A delayed refresh must not collapse the conversation');
  // The native history reader can briefly lag behind a streamed item.
  const liveStream = probeStream;
  probeStream = '';
  const unchangedPage = page.waitForResponse(response => response.url().endsWith('/sessions/gate'));
  emit();
  assert.equal((await unchangedPage).status(), 304);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.getByText('New output while refresh is pending.', { exact: true }).count(), 20);
  probeStream = liveStream + '\n\nReconciled from the server.';
  emit();
  await page.getByText('Reconciled from the server.', { exact: true }).waitFor();
  assert.equal(historyRequests.length, 0, 'Opening history must not automatically drain older pages');
  const historyButton = page.getByRole('button', { name: 'Earlier messages', exact: true });
  const historyControlBefore = await historyButton.evaluate(node => ({ width: node.getBoundingClientRect().width, opacity: getComputedStyle(node).opacity }));
  const firstHistoryRequest = page.waitForRequest(request => request.url().includes('cursor=probe-1'));
  await historyViewport.evaluate(node => { node.scrollTop = 0; });
  await firstHistoryRequest;
  await page.waitForFunction(() => document.querySelector('[aria-label="Conversation"] button')?.getAttribute('aria-busy') === 'true');
  assert.equal(await historyButton.isDisabled(), true);
  assert.deepEqual(await historyButton.evaluate(node => ({ width: node.getBoundingClientRect().width, opacity: getComputedStyle(node).opacity })),
    historyControlBefore, 'History loading must not change the control width, label, or opacity');
  assert.equal(await originalCodeControl.evaluate(node => node.isConnected), true, 'Loading history must not remount existing code blocks');
  assert.equal(await richMessage.getByRole('button', { name: 'Scroll', exact: true }).count(), 1, 'Loading must preserve table wrapping');
  await historyViewport.evaluate(node => {
    for (let i = 0; i < 4; i++) {
      node.scrollTop = 80; node.dispatchEvent(new Event('scroll'));
      node.scrollTop = 0; node.dispatchEvent(new Event('scroll'));
    }
  });
  emit({ type: 'delta', itemId: 'current-39', delta: '\n\n' + 'Streaming content below.\n\n'.repeat(40) });
  await page.getByText('Streaming content below.', { exact: false }).first().waitFor();
  assert.equal(await originalCodeControl.evaluate(node => node.isConnected), true, 'Streaming must retain existing code blocks');
  assert.equal(await richMessage.getByRole('button', { name: 'Scroll', exact: true }).count(), 1, 'Streaming must preserve table wrapping');
  const firstCurrent = page.locator('[data-message-id="current-0"]');
  const anchorBefore = await firstCurrent.boundingBox();
  assert.deepEqual(historyRequests, ['probe-1'], 'Rapid scrolls must share the pending history request');
  releaseHistory();
  await page.getByText('older message 0', { exact: false }).waitFor();
  assert.equal(await historyButton.getAttribute('aria-busy'), 'false');
  assert.deepEqual(await historyButton.evaluate(node => ({ width: node.getBoundingClientRect().width, opacity: getComputedStyle(node).opacity })), historyControlBefore);
  assert.ok(Math.abs((await firstCurrent.boundingBox()).y - anchorBefore.y) < 2, 'Prepending must preserve the visible message despite streaming below');
  assert.equal(await originalCodeControl.evaluate(node => node.isConnected), true, 'Prepending must retain mounted rich content');
  assert.deepEqual(historyRequests, ['probe-1'], 'Restoring the anchor must not automatically fetch another page');
  const originalViewport = page.viewportSize();
  const remaining = await historyViewport.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight);
  await page.setViewportSize({ width: originalViewport.width, height: Math.round(originalViewport.height + remaining - 80) });
  await historyViewport.evaluate(node => node.dispatchEvent(new Event('scroll')));
  const beforePoll = await firstCurrent.boundingBox();
  await page.waitForResponse(response => response.url().includes('/sessions/gate') && !response.url().includes('cursor'));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.ok(Math.abs((await firstCurrent.boundingBox()).y - beforePoll.y) < 2, 'Pagination correction must not enable bottom-follow on the next poll');
  await page.setViewportSize(originalViewport);
  await historyViewport.evaluate(node => { node.scrollTop = 0; });
  await page.getByText('Could not load older messages. Please retry.', { exact: true }).waitFor();
  assert.equal(await page.locator('[data-message-id]').count(), 60, 'Failure must retain already-loaded messages');
  // Residual scrolling at the top must not repeatedly toggle Loading / Earlier messages.
  for (let i = 0; i < 3; i++) {
    await historyViewport.evaluate(node => {
      node.scrollTop = 24; node.dispatchEvent(new Event('scroll'));
      node.scrollTop = 12; node.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(100);
  }
  assert.deepEqual(historyRequests, ['probe-1', 'probe-2'], 'Top-edge movement after failure must not automatically retry history');
  await historyViewport.evaluate(node => {
    node.scrollTop = 120; node.dispatchEvent(new Event('scroll'));
    node.scrollTop = 12; node.dispatchEvent(new Event('scroll'));
  });
  await page.waitForTimeout(100);
  assert.deepEqual(historyRequests, ['probe-1', 'probe-2'], 'A failed page must wait for explicit retry even on re-entry');
  failHistory = false;
  await page.getByRole('button', { name: 'Earlier messages', exact: true }).click();
  await page.getByText('ancient message 0', { exact: false }).waitFor();
  assert.equal(await page.locator('[data-message-id]').count(), 80, 'Overlapping pages must not duplicate messages');
  assert.equal(await page.getByRole('button', { name: 'Earlier messages', exact: true }).count(), 0, 'Stop when native pagination is exhausted');
  await historyViewport.evaluate(node => { node.scrollTop = 100; node.dispatchEvent(new Event('scroll')); node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  assert.deepEqual(historyRequests, ['probe-1', 'probe-2', 'probe-2']);
  await historyViewport.evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
  const readingPosition = await historyViewport.evaluate(node => {
    node.scrollTop -= 40; node.dispatchEvent(new Event('scroll')); return node.scrollTop;
  });
  await showSidebar();
  const hiddenChat = page.locator('[aria-label="Conversation"]');
  assert.equal(await hiddenChat.isVisible(), false);
  // Hidden chat must not treat image paste into the sidebar as a conversation attachment.
  assert.equal(await page.getByRole('button', { name: 'Close sidebar' }).evaluate((node, url) => {
    const bytes = Uint8Array.from(atob(url.split(',')[1]), character => character.charCodeAt(0));
    const clipboardData = new DataTransfer(); clipboardData.items.add(new File([bytes], 'sidebar.png', { type: 'image/png' }));
    const event = new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true });
    node.dispatchEvent(event); return event.defaultPrevented;
  }, imageUrl), false);
  await page.waitForResponse(response => response.url().includes('/sessions/gate') && !response.url().includes('cursor'));
  await page.keyboard.press('Escape');
  await historyViewport.waitFor();
  assert.ok(Math.abs(await historyViewport.evaluate(node => node.scrollTop) - readingPosition) < 2, 'Hiding chat through a refresh preserves the reading position');
  emit({ type: 'delta', itemId: 'current-39', delta: '\n\nOutput arriving while reading above the bottom.' });
  await page.getByText('Output arriving while reading above the bottom.', { exact: true }).waitFor();
  assert.ok(Math.abs(await historyViewport.evaluate(node => node.scrollTop) - readingPosition) < 2, 'A small upward scroll must stop bottom-follow during streaming');
  await historyViewport.evaluate(node => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event('scroll')); });
  emit({ type: 'delta', itemId: 'current-39', delta: '\n\nOutput after returning to the bottom.' });
  await page.getByText('Output after returning to the bottom.', { exact: true }).waitFor();
  assert.ok(await historyViewport.evaluate(node => node.scrollHeight - node.scrollTop - node.clientHeight) < 2, 'Scrolling back down must resume bottom-follow');
  // Native pages can contain only reasoning items, which Gate does not display.
  sparseHistory = true; historyRequests.length = 0;
  await page.reload();
  await page.getByText('current message 39', { exact: false }).waitFor();
  const sparsePage = page.waitForResponse(response => response.url().includes('cursor=probe-1'));
  await historyViewport.evaluate(node => { node.scrollTop = 40; });
  await sparsePage;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  for (let i = 0; i < 3; i++) {
    await historyViewport.evaluate(node => {
      node.scrollTop = 24; node.dispatchEvent(new Event('scroll'));
      node.scrollTop = 12; node.dispatchEvent(new Event('scroll'));
    });
    await page.waitForTimeout(100);
  }
  assert.deepEqual(historyRequests, ['probe-1'], 'An empty page must not chain more requests while still in the top zone');
  await historyViewport.evaluate(node => {
    node.scrollTop = 120; node.dispatchEvent(new Event('scroll'));
    node.scrollTop = 40; node.dispatchEvent(new Event('scroll'));
  });
  await page.getByText('ancient message 0', { exact: false }).waitFor();
  assert.deepEqual(historyRequests, ['probe-1', 'probe-2'], 'Leaving and re-entering the top zone must load the next page');
  sparseHistory = false;
  historyProbe = false;
  // Sparse simple-mode history should fill the viewport's conversation without manual paging.
  const earlierButton = page.getByRole('button', { name: 'Earlier messages', exact: true });
  const earlierDialogue = page.getByText('Earlier conversation message.', { exact: true });
  db.setSimpleMode(true);
  simpleHistoryProbe = 'short';
  await page.reload();
  await earlierDialogue.waitFor();
  await earlierButton.waitFor({ state: 'hidden' });
  assert.deepEqual(simpleHistoryRequests, ['1', '2', '3']);
  assert.equal(await page.locator('[data-message-id]').count(), 2, 'Simple mode omits commands and Claude summaries');
  await page.locator('[data-message-id="simple-recent"][data-speaker="user"]').waitFor();
  simpleHistoryProbe = 'long';
  simpleHistoryRequests.length = 0;
  await page.reload();
  await earlierButton.waitFor();
  assert.deepEqual(simpleHistoryRequests, ['1', '2', '3', '4'], 'Auto-fill must stop after a bounded number of pages');
  await earlierButton.click();
  await earlierDialogue.waitFor();
  await earlierButton.waitFor({ state: 'hidden' });
  assert.deepEqual(simpleHistoryRequests, ['1', '2', '3', '4', '5', '6'], 'Manual load skips a page containing only a Claude summary');
  assert.equal(await page.locator('[data-message-id$="-summary"]').count(), 0);
  await showSidebar();
  const settingsButton = page.getByRole('button', { name: 'Settings', exact: true });
  const simpleSwitch = page.getByRole('switch', { name: 'Simple mode' });
  await settingsButton.click();
  await simpleSwitch.and(page.locator('[aria-checked="true"]')).click();
  await simpleSwitch.and(page.locator('[aria-checked="false"]')).waitFor();
  await page.keyboard.press('Escape');
  if (page.viewportSize().width < 768) await page.getByRole('button', { name: 'Close sidebar', exact: true }).click();
  assert.equal(await page.locator('[data-message-id^="simple-hidden-"]').count(), 4, 'Turning off simple mode restores commands from the fetched pages');
  const compacted = page.locator('details[data-message-id="simple-summary"]');
  const compactedToggle = compacted.getByText('Context compacted', { exact: true });
  await compactedToggle.waitFor();
  assert.equal(await compacted.getAttribute('open'), null);
  await compactedToggle.click();
  await compacted.locator('div').waitFor();
  assert.equal(await compacted.locator('div').textContent(), compactedText);
  await compactedToggle.click();
  await compacted.locator('div').waitFor({ state: 'hidden' });
  simpleHistoryProbe = '';
  await page.reload();
  await page.getByRole('button', { name: 'Earlier messages' }).click();
  await page.getByText('Earlier context.', { exact: true }).waitFor();
  // Attachments are drafts scoped to a session, then become native user-message content.
  const imageComposer = page.getByLabel('Message', { exact: true });
  const imageInput = page.getByLabel('Attachment files', { exact: true });
  const previews = page.getByLabel('Attachments', { exact: true });
  await imageInput.setInputFiles(imageFile);
  await previews.getByRole('img', { name: imageFile.name }).waitFor();
  await page.waitForFunction(() => !document.querySelector('textarea').disabled);
  const imageHash = await page.evaluate(() => location.hash);
  await page.evaluate(hash => { location.hash = hash.replace(/\/gate$/, '/website'); }, imageHash);
  await page.getByRole('heading', { name: 'website', exact: true }).waitFor();
  assert.equal(await previews.count(), 0, 'Attachment drafts cannot leak to another session');
  await page.evaluate(hash => { location.hash = hash; }, imageHash);
  await previews.getByRole('img', { name: imageFile.name }).waitFor();
  await page.waitForFunction(() => !document.querySelector('textarea').disabled);
  await imageComposer.fill('!pwd');
  assert.equal(await page.getByRole('button', { name: 'Run shell command', exact: true }).isDisabled(), true);
  await page.getByText('Remove attachments before running a shell command.', { exact: true }).waitFor();
  await imageComposer.fill('Review this screenshot.');
  for (const width of [1365, 390, 320]) { await page.setViewportSize({ width, height: 844 }); await bounded(); }
  await shot('image-attachments-mobile');
  await page.route('**/sessions/gate/input', route => route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'Image request rejected' }) }));
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await page.getByRole('alert').getByText('Image request rejected').waitFor();
  assert.equal(await page.locator('[data-speaker="user"]').filter({ hasText: 'Review this screenshot.' }).count(), 0);
  assert.equal(await previews.getByRole('img').count(), 1, 'A failed send retains image drafts');
  assert.equal(await imageComposer.inputValue(), 'Review this screenshot.');
  await page.unroute('**/sessions/gate/input');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await page.getByRole('button', { name: 'Stop current turn' }).waitFor();
  assert.deepEqual(writes.at(-1).images, [imageUrl]);
  assert.equal(writes.at(-1).text, 'Review this screenshot.');
  assert.equal(await previews.count(), 0);
  const sentImage = page.getByRole('img', { name: 'Attached image 1', exact: true }).first();
  await sentImage.waitFor();
  await sentImage.scrollIntoViewIfNeeded();
  await page.waitForFunction(() => [...document.querySelectorAll('img[alt="Attached image 1"]')].some(image => image.complete && image.naturalWidth > 0));
  assert.ok(await sentImage.evaluate(image => image.complete && image.naturalWidth > 0));
  await page.getByRole('button', { name: 'Preview image 1', exact: true }).click();
  await page.getByRole('dialog').getByRole('img').waitFor();
  await page.getByRole('button', { name: 'Close', exact: true }).click();
  await sentImage.evaluate(image => { window.attachmentNode = image; });
  await page.waitForResponse(response => response.url().endsWith('/sessions/gate'));
  assert.equal(await sentImage.evaluate(image => image === window.attachmentNode), true, 'Polling must not remount images');
  // Use the system clipboard and a real keyboard paste, not only constructed ClipboardEvents.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas'); canvas.width = 32; canvas.height = 32;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = '#2563eb'; ctx.fillRect(0, 0, 32, 32);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
    window.imagePastes = [];
    document.addEventListener('paste', event => window.imagePastes.push({ trusted: event.isTrusted, target: event.target.tagName }));
    document.activeElement?.blur();
  });
  const beforePaste = writes.length;
  await page.keyboard.press('Control+V');
  await previews.getByRole('img').waitFor();
  await page.waitForFunction(() => document.activeElement === document.querySelector('textarea') && !document.querySelector('textarea').disabled);
  assert.equal(await previews.getByRole('img').count(), 1, 'Clipboard items and files must not duplicate attachments');
  assert.deepEqual(await page.evaluate(() => window.imagePastes[0]), { trusted: true, target: 'BODY' });
  assert.equal(writes.length, beforePaste, 'Pasting only adds a draft, never sends a message');
  await previews.getByRole('button').click();
  await page.getByRole('button', { name: 'Session details', exact: true }).click();
  await page.getByRole('button', { name: 'Rename session', exact: true }).click();
  await page.getByLabel('Session name', { exact: true }).focus();
  await page.keyboard.press('Control+V');
  assert.equal(await previews.count(), 0, 'Paste in another dialog must not attach to the conversation');
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.evaluate(() => navigator.clipboard.writeText('Pasted notes'));
  await imageComposer.fill('Before '); await imageComposer.press('End'); await page.keyboard.press('Control+V');
  assert.equal(await imageComposer.inputValue(), 'Before Pasted notes', 'Normal text paste keeps the browser default');
  await imageComposer.fill('');
  for (const representation of ['items', 'files']) {
    await imageComposer.evaluate((input, { representation, bytes }) => {
      const transfer = new DataTransfer(); transfer.items.add(new File([Uint8Array.from(bytes)], 'clipboard.png', { type: 'image/png' }));
      const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'clipboardData', { value: {
        items: representation === 'items' ? transfer.items : [], files: representation === 'files' ? transfer.files : [],
      } });
      input.dispatchEvent(event);
    }, { representation, bytes: [...imageFile.buffer] });
    await previews.getByRole('img', { name: 'clipboard.png' }).waitFor();
    await previews.getByRole('button').click();
  }
  // Clipboard and drop work without navigating the page or inserting file paths as text.
  for (const type of ['paste', 'drop']) {
    await imageComposer.evaluate((input, { type, bytes }) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(bytes)], `${type}.png`, { type: 'image/png' }));
      input.dispatchEvent(type === 'paste' ? new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true })
        : new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    }, { type, bytes: [...imageFile.buffer] });
    await previews.getByRole('img', { name: `${type}.png` }).waitFor();
    await page.waitForFunction(() => !document.querySelector('textarea').disabled);
  }
  await page.getByRole('button', { name: 'Remove drop.png', exact: true }).click();
  assert.equal(await previews.getByRole('img').count(), 1);
  await imageInput.setInputFiles(Array(4).fill(imageFile));
  await page.getByRole('alert').getByText('Attach up to 4 images.').waitFor();
  assert.equal(await previews.getByRole('img').count(), 1);
  await imageInput.setInputFiles({ name: 'invalid.png', mimeType: 'image/png', buffer: Buffer.from('broken') });
  await page.getByRole('alert').getByText('Cannot open invalid.png as an image.').waitFor();
  await imageInput.setInputFiles({ name: 'large.png', mimeType: 'image/png', buffer: Buffer.alloc(5 * 1024 * 1024 + 1) });
  await page.getByRole('alert').getByText('Each image must be 5 MB or smaller.').waitFor();
  await page.getByRole('button', { name: 'Send update', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('textarea').disabled);
  assert.deepEqual(writes.at(-1).images, [imageUrl]);
  assert.equal(writes.at(-1).text, '', 'Images can be sent without text');
  assert.equal(writes.at(-1).turnId, 'turn-two');
  assert.equal(await imageComposer.inputValue(), '');
  const placeholder = await imageComposer.evaluate((input) => {
    const style = getComputedStyle(input, '::placeholder');
    const box = getComputedStyle(input);
    const canvas = document.createElement('canvas').getContext('2d');
    canvas.font = `${style.fontSize} ${style.fontFamily}`;
    return { width: canvas.measureText(input.placeholder).width,
      available: input.clientWidth - parseFloat(box.paddingLeft) - parseFloat(box.paddingRight) };
  });
  assert.ok(placeholder.width <= placeholder.available,
    `The placeholder needs ${placeholder.width}px above the composer actions and has ${placeholder.available}px`);
  await page.getByRole('button', { name: 'Stop current turn' }).click();
  await page.getByRole('button', { name: 'Send message', exact: true }).waitFor();
  await page.reload();
  await page.getByRole('button', { name: 'Attach files', exact: true }).waitFor();
  await page.getByRole('img', { name: 'Attached image 1', exact: true }).nth(1).waitFor();
  assert.equal(await page.getByRole('img', { name: 'Attached image 1', exact: true }).count(), 2, 'Native history restores sent attachments');
  await page.getByRole('button', { name: 'Earlier messages' }).click();
  await page.getByText('Earlier context.', { exact: true }).waitFor();
  const reasoning = page.getByLabel('Reasoning effort', { exact: true });
  const usageButton = page.getByRole('button', { name: 'Usage', exact: true });
  const previousSize = page.viewportSize();
  await page.waitForFunction(() => document.querySelector('button[aria-label="Usage"]')?.textContent === '7d 63% left');
  assert.ok(usageReads.includes(server.id), 'The weekly limit loads before opening Usage');
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: previousSize.height });
    const settings = page.getByRole('button', { name: /^Model settings/ });
    await settings.waitFor();
    assert.equal(await reasoning.isVisible() || await usageButton.isVisible(), false, 'A narrow composer has one button for its settings');
    await settings.click();
    const panel = page.getByRole('dialog', { name: 'Model settings', exact: true });
    const boxes = await Promise.all([panel.getByLabel('Model', { exact: true }), panel.getByLabel('Reasoning effort', { exact: true }),
      panel.getByRole('button', { name: 'Usage', exact: true })].map(control => control.boundingBox()));
    assert.ok(boxes.every(box => box && box.x >= 0 && box.x + box.width < width));
    assert.ok(boxes[0].y < boxes[1].y && boxes[1].y < boxes[2].y, 'Each setting has a row of its own');
    await page.keyboard.press('Escape');
    await panel.waitFor({ state: 'hidden' });
  }
  await page.setViewportSize({ width: 1365, height: previousSize.height });
  await usageButton.waitFor();
  const [effortBox, usageBox] = await Promise.all([reasoning.boundingBox(), usageButton.boundingBox()]);
  assert.ok(usageBox.x >= effortBox.x + effortBox.width && usageBox.y === effortBox.y);
  assert.equal(await usageButton.innerText(), '7d 63% left');
  await usageButton.click();
  const usagePanel = page.getByRole('dialog', { name: 'Usage', exact: true });
  await usagePanel.getByText('72% left', { exact: true }).waitFor();
  await usagePanel.getByText('63% left', { exact: true }).waitFor();
  await usagePanel.getByText(/12.000 \/ 100.000 tokens/).waitFor();
  await usagePanel.getByText(/42.000 tokens/).waitFor();
  await page.keyboard.press('Escape');
  await usagePanel.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1365, height: previousSize.height });
  await page.evaluate(() => document.fonts.ready);
  const modelPicker = page.getByLabel('Model', { exact: true });
  const controlWidth = (control) => control.evaluate((button) => button.offsetWidth);
  await reasoning.and(page.locator(':enabled')).waitFor();
  const effortWidth = await controlWidth(reasoning);
  const modelWidth = await controlWidth(modelPicker);
  await reasoning.click();
  const selectList = page.getByRole('listbox');
  await selectList.getByRole('option', { name: 'High', exact: true }).waitFor();
  await page.waitForFunction(() => document.querySelector('[role="listbox"]')?.contains(document.activeElement));
  await page.keyboard.press('End');
  await page.waitForFunction(() => document.activeElement?.textContent === 'High');
  await page.keyboard.press('Enter');
  await selectList.waitFor({ state: 'hidden' });
  assert.equal(await reasoning.textContent(), 'High');
  assert.ok(await controlWidth(reasoning) < effortWidth, 'A short selected effort shrinks its control');
  const speedPicker = page.getByLabel('Inference speed', { exact: true });
  assert.equal(await speedPicker.count(), 0);
  await chooseOption(modelPicker, 'Other model');
  assert.ok(await controlWidth(modelPicker) < modelWidth, 'A short selected model shrinks its control');
  const tuning = page.getByRole('button', { name: 'Reasoning settings', exact: true });
  const tuningPanel = page.getByRole('dialog', { name: 'Reasoning settings', exact: true });
  const row = await tuning.boundingBox();
  for (const control of [modelPicker, usageButton]) assert.equal((await control.boundingBox()).y, row.y);
  await tuning.click();
  assert.equal(await speedPicker.textContent(), 'Standard');
  await speedPicker.click();
  await page.getByRole('option', { name: /Fast/ }).getByText('Increased usage').click();
  assert.equal(await speedPicker.textContent(), 'Fast');
  assert.equal(await reasoning.textContent(), 'Default: low', 'Changing models resets the effort draft');
  await reasoning.click();
  await selectList.getByRole('option', { name: 'Medium', exact: true }).waitFor();
  assert.equal(await selectList.getByRole('option', { name: 'High', exact: true }).count(), 0, 'Only show efforts supported by the selected model');
  await selectList.getByRole('option', { name: 'Medium', exact: true }).click();
  await page.waitForResponse(response => response.url().includes('/sessions/gate') && !response.url().includes('cursor'));
  assert.equal(await modelPicker.textContent(), 'Other model', 'Polling must retain an unsent model selection');
  assert.equal(await reasoning.textContent(), 'Medium', 'Polling must retain an unsent effort selection');
  await page.keyboard.press('Escape');
  await tuningPanel.waitFor({ state: 'hidden' });
  const composer = page.getByLabel('Message', { exact: true });
  await composer.fill('!');
  assert.equal(await page.getByRole('button', { name: 'Run shell command', exact: true }).isDisabled(), true);
  const beforeShell = writes.length;
  const shellCommand = 'printf shell-ok; printf shell-error >&2; exit 7';
  await composer.fill('!' + shellCommand);
  assert.equal(await page.getByLabel('Model', { exact: true }).count(), 0, 'Shell mode has no model picker');
  await composer.press('Enter');
  await page.getByText('shell-ok', { exact: true }).waitFor();
  await page.getByLabel('Standard error', { exact: true }).waitFor();
  await page.getByText('Exit 7', { exact: true }).waitFor();
  assert.deepEqual(writes.slice(beforeShell), [{ type: 'shell', serverId: server.id, threadId: 'gate', command: shellCommand }]);
  assert.equal(await modelPicker.textContent(), 'Other model');
  await tuning.click();
  assert.equal(await reasoning.textContent(), 'Medium', 'Shell execution preserves the next model turn settings');
  await page.keyboard.press('Escape');
  await tuningPanel.waitFor({ state: 'hidden' });
  // A pending command belongs to its original session and is never submitted again after navigation.
  holdShell = true;
  const originalHash = await page.evaluate(() => location.hash);
  await composer.fill('!pwd');
  await page.getByRole('button', { name: 'Run shell command', exact: true }).click();
  await page.getByText('Running…', { exact: true }).waitFor();
  await page.evaluate(() => { location.hash = 'sessions'; });
  await page.getByRole('button', { name: 'Add server', exact: true }).waitFor();
  releaseShell(); holdShell = false;
  await page.evaluate(hash => { location.hash = hash; }, originalHash);
  await page.getByText('/home/alex/projects/gate', { exact: true }).waitFor();
  await page.getByText('Exit 0', { exact: true }).waitFor();
  assert.equal(writes.slice(beforeShell).filter(w => w.type === 'shell').length, 2);
  assert.equal(writes.slice(beforeShell).filter(w => w.type === 'input').length, 0, 'Shell commands must never reach LLM input');
  await composer.fill('english');
  const ime = await composer.evaluate(input => {
    let submits = 0;
    const onSubmit = () => { submits++; };
    input.form.addEventListener('submit', onSubmit);
    const enter = (options) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, ...options });
      input.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const native = enter({ isComposing: true, keyCode: 13 });
    input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: 'english' }));
    const composing = enter({ isComposing: false, keyCode: 13 });
    input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: 'english' }));
    // Some browsers end composition before delivering the confirming Enter.
    const confirming = enter({ isComposing: false, keyCode: 229 });
    input.form.removeEventListener('submit', onSubmit);
    return { submits, native, composing, confirming, value: input.value };
  });
  assert.deepEqual(ime, { submits: 0, native: false, composing: false, confirming: false, value: 'english' });
  await composer.fill('Line one');
  await composer.press('Shift+Enter');
  await composer.press('End');
  assert.equal(await composer.inputValue(), 'Line one\n');
  await page.getByLabel('Message', { exact: true }).fill('Continue from the browser.');
  await composer.press('Enter');
  await page.getByRole('button', { name: 'Stop current turn' }).waitFor();
  assert.equal(writes.at(-1).turnId, null);
  assert.equal(writes.at(-1).model, 'fixture-other');
  assert.equal(writes.at(-1).effort, 'medium');
  assert.equal(writes.at(-1).serviceTier, 'priority');
  await tuning.click();
  assert.equal(await speedPicker.isDisabled(), true);
  assert.equal(await page.getByLabel('Model', { exact: true }).isDisabled(), true);
  assert.equal(await reasoning.isDisabled(), true);
  await page.keyboard.press('Escape');
  await tuningPanel.waitFor({ state: 'hidden' });
  const working = page.getByRole('status', { name: 'AI is working' });
  const toolItem = { id: 'simple-tool', kind: 'tool', title: 'Example shell command', text: 'shell transcript' };
  detail.items.push(toolItem);
  emit({ type: 'item', item: toolItem });
  const toolRow = page.locator('[data-message-id="simple-tool"]');
  await toolRow.waitFor();
  await showSidebar();
  await settingsButton.click();
  await simpleSwitch.and(page.locator('[aria-checked="false"]')).click();
  await simpleSwitch.and(page.locator('[aria-checked="true"]')).waitFor();
  await page.keyboard.press('Escape');
  if (page.viewportSize().width < 768) await page.getByRole('button', { name: 'Close sidebar', exact: true }).click();
  await working.waitFor();
  const otherBrowser = await browser.newContext();
  try {
    const url = new URL(page.url());
    assert.equal((await otherBrowser.request.post(new URL('/api/auth', url).href, { data: { token: accessToken } })).status(), 204);
    const otherPage = await otherBrowser.newPage();
    await otherPage.goto(url.href);
    await otherPage.locator('[data-simple-mode="true"]').waitFor();
    assert.equal(await otherPage.locator('[data-message-id="simple-tool"]').count(), 0, 'A separate browser inherits the Gate preference');
  } finally { await otherBrowser.close(); }
  assert.equal(await toolRow.count(), 0);
  assert.equal(await page.getByText('shell-ok', { exact: true }).count(), 0);
  await page.getByText('Continue from the browser.', { exact: true }).waitFor();

  detail.requests = [{ id: 'simple-approval', threadId: 'gate', title: 'Approve this change?', kind: 'approval',
    detail: 'Example shell command', choices: ['accept', 'decline'], questions: [], answering: false }];
  emit();
  await page.getByRole('button', { name: 'Allow once', exact: true }).waitFor();
  assert.equal(await working.count(), 0);
  detail.requests = [];
  emit();
  await working.waitFor();
  const beforeRunningShell = writes.length;
  await composer.fill('!pwd');
  assert.equal(await page.getByRole('button', { name: 'Stop current turn', exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Run shell command', exact: true }).click();
  await page.getByRole('button', { name: 'Stop current turn', exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector('textarea').disabled);
  assert.equal(writes.length, beforeRunningShell + 1);
  assert.equal(writes.at(-1).type, 'shell', 'Even during an active turn, shell commands bypass steering');
  await page.getByLabel('Message', { exact: true }).fill('Use the existing theme.');
  await page.getByRole('button', { name: 'Send update', exact: true }).click();
  await page.getByText('Use the existing theme.', { exact: true }).waitFor();
  assert.equal(writes.at(-1).turnId, 'turn-two');
  assert.equal(writes.at(-1).model, undefined, 'Steering must not include a model override');
  assert.equal(writes.at(-1).serviceTier, undefined);
  assert.equal(writes.at(-1).effort, undefined, 'Steering must not include an effort override');
  await page.getByRole('button', { name: 'Stop current turn' }).click();
  await page.getByRole('button', { name: 'Send message', exact: true }).waitFor();
  assert.equal(writes.at(-1).type, 'interrupt');
  await working.waitFor({ state: 'hidden' });
  await showSidebar();
  await settingsButton.click();
  await simpleSwitch.and(page.locator('[aria-checked="true"]')).click();
  await simpleSwitch.and(page.locator('[aria-checked="false"]')).waitFor();
  await page.keyboard.press('Escape');
  if (page.viewportSize().width < 768) await page.getByRole('button', { name: 'Close sidebar', exact: true }).click();
  await toolRow.waitFor();
  await page.getByText('shell-ok', { exact: true }).waitFor();
  // The monitor and all conversations share snapshots; switching preserves local work.
  await page.getByLabel('Message', { exact: true }).fill('Unsaved original draft');
  await chooseOption(modelPicker, 'Current fixture model');
  await chooseOption(reasoning, 'High');
  const viewport = page.getByRole('region', { name: 'Conversation', exact: true });
  await viewport.evaluate(node => { node.scrollTop = 0; node.dispatchEvent(new Event('scroll')); });
  assert.equal(await page.getByRole('button', { name: 'Dismiss session notice' }).count(), 0, 'Existing pending work must not toast on entry');
  sessions[1].state = 'waiting'; sessions[1].attentionReason = 'Waiting for approval';
  await page.getByRole('button', { name: 'Open session', exact: true }).waitFor();
  assert.match(await page.getByRole('status').innerText(), /website/);
  {
    const trigger = await page.getByRole('button', { name: 'Sessions and teams needing you', exact: true }).boundingBox();
    const notice = await page.getByRole('status').filter({ has: page.getByRole('button', { name: 'Open session', exact: true }) }).boundingBox();
    assert.ok(trigger && notice && notice.y >= trigger.y + trigger.height && notice.y - trigger.y - trigger.height <= 12,
      'Session notices must open directly below Needs you');
    assert.ok(notice.x <= trigger.x + trigger.width && notice.x + notice.width >= trigger.x, 'Session notices must line up with Needs you');
  }
  await bounded(); await shot('attention-notice-mobile');
  await page.getByRole('button', { name: 'Open session', exact: true }).click();
  await page.getByRole('heading', { name: 'website', exact: true }).waitFor();
  await page.getByLabel('Message', { exact: true }).fill('Separate website draft');
  await page.getByRole('button', { name: /^Return to 修复登录/ }).click();
  await page.getByRole('heading', { name: '修复登录 · Gate', exact: true }).waitFor();
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), 'Unsaved original draft');
  await page.waitForFunction(() => document.querySelector('button[aria-label="Model"]:enabled'));
  assert.equal(await modelPicker.textContent(), 'Current fixture model');
  assert.equal(await reasoning.textContent(), 'High');
  assert.equal(await viewport.evaluate(node => node.scrollTop), 0);
  const attentionButton = page.getByRole('button', { name: 'Sessions and teams needing you', exact: true });
  sessions[2].state = 'running'; sessions[2].attentionReason = 'Waiting for your answer';
  await attentionButton.filter({ hasText: /3$/ }).waitFor();
  await attentionButton.click();
  assert.equal(await page.getByRole('button', { name: /修复登录 · Gate Codex Current Development · Waiting for your answer/ }).isDisabled(), true);
  await page.getByRole('button', { name: /website Codex Development · Waiting for approval/ }).waitFor();
  delete sessions[2].attentionReason; sessions[2].state = 'idle';
  for (const width of [1365, 390, 320]) { await page.setViewportSize({ width, height: 844 }); await bounded(); }
  // The pickers have places of their own from 480px.
  await page.setViewportSize({ width: 1365, height: 844 });
  await shot('attention-list-mobile');
  await page.getByRole('button', { name: /website Codex Development · Waiting for approval/ }).click();
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), 'Separate website draft');
  await page.getByRole('button', { name: /^Next needs you/ }).click();
  await page.getByRole('heading', { name: 'api', exact: true }).waitFor();
  await page.getByRole('button', { name: /^Return to 修复登录/ }).click();
  await page.getByRole('heading', { name: '修复登录 · Gate', exact: true }).waitFor();
  await page.waitForResponse(response => response.url().endsWith('/api/monitor'));
  assert.equal(await page.getByRole('button', { name: 'Open session', exact: true }).count(), 0, 'Polling must not repeat alerts');
  monitor.servers[0].state = 'error';
  await attentionButton.click();
  await page.getByText('Some tools are unavailable; their session status is unknown.', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  monitor.servers[0].state = 'connected';
  await page.waitForResponse(response => response.url().endsWith('/api/monitor'));
  assert.equal(await page.getByRole('button', { name: 'Open session', exact: true }).count(), 0, 'Reconnection must not repeat alerts');
  sessions[1].state = 'error'; sessions[1].attentionReason = 'Session error';
  await page.getByRole('button', { name: 'Open session', exact: true }).waitFor();
  assert.match(await page.getByRole('status').innerText(), /Session error/);
  await page.getByRole('button', { name: 'Dismiss session notice', exact: true }).click();
  await page.waitForResponse(response => response.url().endsWith('/api/monitor'));
  assert.equal(await page.getByRole('button', { name: 'Open session', exact: true }).count(), 0, 'Dismissed pending work must not toast again');
  sessions[1].state = 'running'; delete sessions[1].attentionReason;
  await page.getByLabel('Message', { exact: true }).fill('');
  await chooseOption(reasoning, 'Default: medium');
  await chooseOption(modelPicker, 'Other model');
  await tuning.click();
  assert.equal(await reasoning.textContent(), 'Current: medium');
  await page.keyboard.press('Escape');
  await tuningPanel.waitFor({ state: 'hidden' });
  const writesBeforeSwitch = writes.length;
  holdInput = true;
  await imageInput.setInputFiles(imageFile);
  await previews.getByRole('img').waitFor();
  await page.waitForFunction(() => !document.querySelector('textarea').disabled);
  await page.getByLabel('Message', { exact: true }).fill('Pending switch check');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await attentionButton.click();
  await page.getByRole('button', { name: /api Codex Development · Waiting for you/ }).click();
  await page.getByRole('heading', { name: 'api', exact: true }).waitFor();
  await page.getByRole('button', { name: /^Return to 修复登录/ }).click();
  await page.getByRole('heading', { name: '修复登录 · Gate', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Send message', exact: true }).isDisabled(), true, 'A pending send stays pending across switches');
  const pendingBubble = page.locator('[data-speaker="user"]').filter({ hasText: 'Pending switch check' });
  await pendingBubble.getByRole('img', { name: 'Attached image 1' }).waitFor();
  holdInput = false; releaseInput();
  await page.getByRole('button', { name: 'Stop current turn', exact: true }).waitFor();
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), '', 'Confirmed send clears the original draft');
  assert.equal(writes.slice(writesBeforeSwitch).filter(w => w.type === 'input').length, 1, 'Switching must not replay pending sends');
  assert.deepEqual(writes.at(-1).images, [imageUrl]);
  assert.equal(await pendingBubble.count(), 1, 'History replaces the local message after switching back');
  assert.equal(await previews.count(), 0, 'Confirmed send clears attachments even after switching away and back');
  await page.getByRole('button', { name: 'Stop current turn', exact: true }).click();
  await page.getByRole('button', { name: 'Send message', exact: true }).waitFor();
  modelsUnavailable = true;
  await page.reload();
  await page.getByText('Catalog unavailable', { exact: false }).waitFor();
  assert.equal(await page.getByLabel('Message', { exact: true }).isEnabled(), true, 'Catalog failure must not disable chat');
  modelsUnavailable = false;
  await page.getByRole('button', { name: 'Retry models', exact: true }).click();
  await chooseOption(modelPicker, 'Current fixture model');
  detail.requests = [{ id: 'approval', threadId: 'gate', kind: 'approval', title: 'Allow this command?', detail: 'npm test', choices: ['accept', 'decline'], questions: [], answering: false }]; emit();
  await page.getByRole('button', { name: 'Allow once' }).click();
  await page.getByText('Allow this command?', { exact: true }).waitFor({ state: 'hidden' });
  assert.equal(writes.at(-1).decision, 'accept');
  detail.requests = [{ id: 'question', threadId: 'gate', kind: 'question', title: 'Codex needs your answer', detail: '', choices: [],
    questions: [{ id: 'scope', text: 'Which repository?', options: ['Current'], secret: false }], answering: false }]; emit();
  await page.getByLabel('Which repository?').fill('Current');
  await page.getByRole('button', { name: 'Send', exact: true }).click();
  await page.getByLabel('Which repository?').waitFor({ state: 'hidden' });
  assert.deepEqual(writes.at(-1).answers, { scope: 'Current' });
  await page.setViewportSize(previousSize);
  await bounded(); await shot('chat-mobile');
  const beforeReconnect = writes.length;
  await page.getByRole('button', { name: 'Session details', exact: true }).click();
  await page.getByText('Idle', { exact: true }).waitFor();
  const releaseWs = holdUpgrades('/ws');
  let releaseDetail;
  holdDetail = new Promise(resolve => { releaseDetail = resolve; });
  let reconnected;
  try {
    for (const socket of wss.clients) socket.close();
    await page.getByText('Reconnecting…', { exact: true }).waitFor();
    reconnected = once(wss, 'connection', { signal: AbortSignal.timeout(10_000) });
  } finally {
    holdDetail = null;
    releaseDetail();
    releaseWs();
  }
  await Promise.all([
    reconnected,
    page.getByText('Reconnecting…', { exact: true }).waitFor({ state: 'hidden' }),
    page.getByText('Idle', { exact: true }).waitFor(),
  ]);
  await page.keyboard.press('Escape');
  const afterReconnect = { id: 'reconnected-note', kind: 'assistant', text: 'Live updates resumed after reconnect.' };
  // Push over WebSocket before updating HTTP fixture state so periodic polling cannot mask a dead socket.
  emit({ type: 'item', item: afterReconnect });
  await page.getByText(afterReconnect.text, { exact: true }).waitFor();
  detail.items = [...detail.items, afterReconnect];
  assert.equal(writes.length, beforeReconnect, 'Reconnect must never replay writes');
  await showSidebar();
  const beforeNew = writes.length;
  await page.getByRole('button', { name: 'New session on Development' }).click();
  await page.getByRole('heading', { name: 'New conversation', exact: true }).waitFor();
  assert.equal(await page.getByRole('dialog').count(), 0);
  const workingFolder = page.getByRole('button', { name: 'Working directory', exact: true });
  assert.equal(await workingFolder.getAttribute('title'), server.defaultWorkingDir);
  await page.getByLabel('Message', { exact: true }).fill('Add a focused regression test.');
  await workingFolder.click();
  const folderPicker = page.getByRole('dialog', { name: 'Choose folder', exact: true });
  await folderPicker.getByRole('button', { name: 'Open folder src', exact: true }).click();
  await folderPicker.getByRole('button', { name: 'Use folder', exact: true }).click();
  assert.equal(await workingFolder.getAttribute('title'), `${server.defaultWorkingDir}/src`);
  await workingFolder.click();
  await folderPicker.getByRole('button', { name: 'Parent folder', exact: true }).click();
  await folderPicker.getByRole('button', { name: 'Open folder src', exact: true }).waitFor();
  await folderPicker.getByRole('button', { name: 'Use folder', exact: true }).click();
  assert.equal(writes.length, beforeNew, 'Opening a draft and browsing folders never creates a session');
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), 'Add a focused regression test.');
  await page.getByRole('button', { name: 'Schedule prompt', exact: true }).click();
  const scheduleEditor = page.getByRole('dialog', { name: 'Schedule prompt', exact: true });
  assert.equal(await scheduleEditor.getByLabel('Prompt', { exact: true }).inputValue(), 'Add a focused regression test.');
  const timeInput = scheduleEditor.getByLabel('Time', { exact: true });
  assert.ok(await timeInput.evaluate((input) => {
    const form = input.form.getBoundingClientRect();
    const control = input.getBoundingClientRect();
    return control.left >= form.left - 1 && control.right <= form.right + 1;
  }), 'Time input fits within the narrow schedule form');
  await timeInput.fill('09:15');
  await chooseOption(scheduleEditor.getByLabel('Repeat', { exact: true }), 'Monday');
  await bounded();
  await scheduleEditor.getByRole('button', { name: 'Save', exact: true }).click();
  const schedulesPanel = page.getByRole('dialog', { name: 'Scheduled prompts', exact: true });
  await schedulesPanel.getByText(/^Monday at 09:15 · in \d/).waitFor();
  const scheduleSwitch = schedulesPanel.getByRole('switch');
  assert.equal(await scheduleSwitch.getAttribute('aria-checked'), 'true');
  const scheduleAction = async (name) => {
    await schedulesPanel.getByRole('button', { name: /^More for / }).click();
    await page.getByRole('menuitem', { name, exact: true }).click();
  };
  await bounded();
  assert.equal(db.schedules.list()[0].serverId, server.id);
  assert.equal(writes.length, beforeNew, 'Saving a schedule does not send a native prompt');
  await scheduleSwitch.click();
  await schedulesPanel.getByText('Monday at 09:15 · paused', { exact: true }).waitFor();
  await scheduleAction('Edit');
  const editSchedule = page.getByRole('dialog', { name: 'Edit schedule', exact: true });
  await editSchedule.getByLabel('Prompt', { exact: true }).fill('Review changes every Monday.');
  await editSchedule.getByRole('button', { name: 'Save', exact: true }).click();
  await schedulesPanel.getByText('Review changes every Monday.', { exact: true }).waitFor();
  await scheduleSwitch.click();
  await schedulesPanel.getByText(/^Monday at 09:15 · in \d/).waitFor();
  page.once('dialog', dialog => dialog.accept());
  await scheduleAction('Delete');
  await schedulesPanel.getByText('No scheduled prompts', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), 'Add a focused regression test.');
  let releaseCreation;
  const creation = new Promise(resolve => { releaseCreation = resolve; });
  await page.route('**/servers/*/sessions', async route => {
    await creation;
    await route.continue();
  }, { times: 1 });
  await page.getByLabel('Message', { exact: true }).press('Enter');
  await page.locator('[data-speaker="user"]').getByText('Add a focused regression test.', { exact: true }).waitFor();
  releaseCreation();
  await page.waitForURL((url) => url.hash === `#session/${server.id}/created`);
  await page.getByText('Add a focused regression test.', { exact: true }).waitFor();
  assert.deepEqual(writes.at(-1), { type: 'create', cwd: server.defaultWorkingDir, prompt: 'Add a focused regression test.' });
  await bounded();
  const beforeBoundSchedule = writes.length;
  const existingSession = new URL(page.url()).hash;
  await page.getByRole('button', { name: 'Schedule prompt', exact: true }).click();
  await scheduleEditor.getByText('Times are skipped while this session is busy.', { exact: true }).waitFor();
  await scheduleEditor.getByLabel('Prompt', { exact: true }).fill('Review progress in this conversation.');
  const repeat = scheduleEditor.getByLabel('Repeat', { exact: true });
  await repeat.press('Enter');
  await selectList.waitFor();
  const listBounds = await selectList.boundingBox();
  assert.ok(listBounds && listBounds.x >= 0 && listBounds.x + listBounds.width < page.viewportSize().width);
  await page.keyboard.press('Escape');
  await selectList.waitFor({ state: 'hidden' });
  assert.ok(await scheduleEditor.isVisible(), 'Escape closes the select before the schedule dialog');
  await chooseOption(repeat, 'Interval');
  await scheduleEditor.getByLabel('Every', { exact: true }).fill('10');
  await chooseOption(scheduleEditor.getByLabel('Unit', { exact: true }), 'Minutes');
  assert.equal(await scheduleEditor.getByLabel('Time', { exact: true }).count(), 0);
  const chevronInset = await repeat.evaluate(trigger =>
    trigger.getBoundingClientRect().right - trigger.querySelector('svg').getBoundingClientRect().right);
  assert.ok(chevronInset >= 10, 'Repeat chevron has visible right padding');
  await bounded();
  await scheduleEditor.getByRole('button', { name: 'Save', exact: true }).click();
  await schedulesPanel.getByText(/^Every 10 minutes · in \d/).waitFor();
  assert.equal(db.schedules.list()[0].sessionId, 'created');
  assert.equal(db.schedules.list()[0].intervalSeconds, 600);
  await scheduleAction('Edit');
  assert.equal(await editSchedule.getByLabel('Every', { exact: true }).inputValue(), '10');
  await editSchedule.getByLabel('Every', { exact: true }).fill('1');
  await chooseOption(editSchedule.getByLabel('Unit', { exact: true }), 'Seconds');
  await editSchedule.getByRole('button', { name: 'Save', exact: true }).click();
  await schedulesPanel.getByText(/^Every second · /).waitFor();
  assert.equal(db.schedules.list()[0].intervalSeconds, 1);
  assert.equal(writes.length, beforeBoundSchedule);
  page.once('dialog', dialog => dialog.accept());
  await scheduleAction('Delete');
  await schedulesPanel.getByText('No scheduled prompts', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(new URL(page.url()).hash, existingSession);
  detail = { ...detail, toolName: 'Antigravity', historyVersion: 'agy-first',
    capabilities: { rename: false, steer: false, images: true, models: true, effort: true, interrupt: true, usage: true },
    usage: { contextTokens: 13236, contextWindow: 1048576 } };
  await page.reload();
  await page.getByRole('button', { name: 'Stop current turn', exact: true }).waitFor();
  await page.setViewportSize({ width: 1365, height: previousSize.height });
  await page.getByRole('button', { name: 'Usage', exact: true }).click();
  const agyUsage = page.getByRole('dialog', { name: 'Usage', exact: true });
  await agyUsage.getByText(/13.236 \/ 1.048.576 tokens/).waitFor();
  assert.equal(await agyUsage.getByText('Session total', { exact: true }).count(), 0, 'Omit cumulative total until a turn reports it');
  await page.keyboard.press('Escape');
  await agyUsage.waitFor({ state: 'hidden' });
  await page.getByLabel('Message', { exact: true }).fill('Keep this draft while agy runs');
  assert.equal(await page.getByRole('button', { name: 'Send update', exact: true }).isDisabled(), true);
  await page.getByRole('button', { name: 'Session details', exact: true }).click();
  assert.equal(await page.getByRole('button', { name: 'Rename session', exact: true }).count(), 0);
  await page.keyboard.press('Escape');
  detail.requests = [{ id: 'acp-choice', threadId: 'created', kind: 'approval', title: 'Allow file edit?', detail: 'fixture.txt',
    choices: ['allow-once', 'reject-once'], choiceLabels: { 'allow-once': 'Allow this edit', 'reject-once': 'Reject this edit' }, questions: [], answering: false }]; emit();
  await page.getByRole('button', { name: 'Reject this edit', exact: true }).click();
  assert.equal(writes.at(-1).decision, 'reject-once');
  await page.getByRole('button', { name: 'Stop current turn', exact: true }).click();
  await page.getByRole('button', { name: 'Send message', exact: true }).waitFor();
  detail = { ...detail, historyVersion: 'agy-reconnected', items: [{ id: 'replayed', kind: 'assistant', text: 'Restored native ACP history' }] }; emit();
  await page.getByText('Restored native ACP history', { exact: true }).waitFor();
  assert.equal(await page.getByText('Add a focused regression test.', { exact: true }).count(), 0, 'A fresh ACP replay replaces unstable cached message IDs');
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), 'Keep this draft while agy runs');
  const switchable = page.waitForResponse(response => /\/sessions\/created$/.test(new URL(response.url()).pathname));
  detail = { ...detail, session: { ...detail.session, model: 'fixture-current' }, capabilities: { ...detail.capabilities, selectModel: true } }; emit();
  await switchable;
  const acpModel = page.getByLabel('Model', { exact: true });
  await acpModel.click();
  await page.getByRole('option', { name: 'Current fixture model', exact: true }).click();
  assert.notEqual(writes.at(-1)?.type, 'model', 'Returning to the current model clears the draft without a native write');
  await acpModel.click();
  await page.getByRole('option', { name: 'Other model', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('[aria-label="Model"]')?.textContent === 'Switched model');
  assert.deepEqual(writes.at(-1), { type: 'model', model: 'fixture-other' }, 'ACP switches the native model when it is chosen');
  const acpEffort = page.getByLabel('Reasoning effort', { exact: true });
  assert.equal(await acpEffort.textContent(), 'Current: xhigh', 'The switched model reports its own current effort');
  await acpEffort.click();
  await page.getByRole('option', { name: 'Low', exact: true }).click();
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  assert.equal(writes.at(-1).model, undefined, 'A switched ACP model is not resent with input');
  assert.equal(writes.at(-1).effort, 'low');
  await page.getByRole('button', { name: 'Stop current turn', exact: true }).click();
  await page.getByRole('button', { name: 'Send message', exact: true }).waitFor();
  await page.setViewportSize(previousSize);
  // The sidebar of the wide layout is still there for a moment.
  await page.getByRole('button', { name: 'Open sidebar', exact: true }).waitFor();
  await showSidebar();
  await page.getByRole('button', { name: 'Add server', exact: true }).click();
  await chooseOption(page.getByLabel('SSH host', { exact: true }), 'Enter manually…');
  await checkFieldGaps(page.getByRole('dialog'), ['SSH host', 'Name', 'Host', 'Port', 'Username', 'Authentication', "Key path on Gate's machine"]);
  await chooseOption(page.getByLabel('Authentication', { exact: true }), 'Password');
  await page.getByLabel('Password', { exact: true }).waitFor();
  await chooseOption(page.getByLabel('Authentication', { exact: true }), 'SSH key');
  assert.equal(await page.getByLabel('Tool', { exact: true }).count(), 0);
  assert.equal(await page.getByLabel('Tool executable', { exact: true }).count(), 0);
  assert.equal(await page.getByLabel('Default working directory', { exact: true }).count(), 0);
  await page.getByLabel('Name', { exact: true }).fill('Another tool');
  await page.getByLabel('Host', { exact: true }).fill('other.local');
  await page.getByLabel('Username', { exact: true }).fill('alex');
  await page.getByLabel("Key path on Gate's machine", { exact: true }).fill('~/.ssh/id_ed25519');
  await page.getByRole('button', { name: 'Save server', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const added = db.listServers().find(server => server.host === 'other.local' && server.tool === 'ssh');
  assert.ok(added);
  assert.deepEqual(db.listServers().filter(server => server.sshAccountId === added.id).map(server => server.tool).sort(), ['agy', 'codex']);
  await page.route('**/api/update', route => route.fulfill({ json: {
    version: '1.7.0', latestVersion: '1.8.0', phase: 'idle',
  } }));
  const beforeUpdateSize = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 640 });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Update Gate', exact: true }).last().click();
  const localUpdate = page.getByRole('region', { name: 'This Gate update', exact: true });
  await localUpdate.getByText('v1.7.0', { exact: true }).waitFor();
  await localUpdate.getByText('Version 1.8.0 available', { exact: true }).waitFor();
  assert.ok(await page.getByRole('dialog', { name: 'Update Gate', exact: true })
    .evaluate(node => node.scrollWidth <= node.clientWidth), 'Update card fits a 320px screen');
  await page.keyboard.press('Escape');
  await page.unroute('**/api/update');
  await page.setViewportSize(beforeUpdateSize);
  db.deleteServer(added.id);
  await page.getByRole('button', { name: 'Add server', exact: true }).click();
  await chooseOption(page.getByLabel('SSH host', { exact: true }), 'configured');
  await page.getByText('configured-user@configured.local:2200', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Name', { exact: true }).inputValue(), 'configured');
  assert.equal(await page.getByLabel('Host', { exact: true }).isVisible(), false, 'Imported connection details stay collapsed');
  for (const width of [1365, 390, 320]) { await page.setViewportSize({ width, height: 900 }); await bounded(); await shot(`ssh-host-${width}`); }
  await page.getByText('configured-user@configured.local:2200', { exact: true }).click();
  assert.equal(await page.getByLabel('Host', { exact: true }).inputValue(), 'configured.local');
  assert.equal(await page.getByLabel('Port', { exact: true }).inputValue(), '2200');
  assert.equal(await page.getByLabel("Key path on Gate's machine", { exact: true }).inputValue(), '/keys/configured');
  await chooseOption(page.getByLabel('Configured SSH keys', { exact: true }), '/keys/alternate');
  assert.equal(await page.getByLabel("Key path on Gate's machine", { exact: true }).inputValue(), '/keys/alternate');
  await page.getByLabel('Host', { exact: true }).fill('overridden.local');
  await page.getByLabel('Name', { exact: true }).fill('Imported host');
  await page.getByRole('button', { name: 'Save server', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const imported = db.listServers().find(s => s.name === 'Imported host' && s.tool === 'ssh');
  assert.ok(imported && imported.host === 'overridden.local' && imported.port === 2200 && imported.privateKeyPath === '/keys/alternate');
  await page.getByRole('button', { name: 'Install AI tool', exact: true }).click();
  const toolDialog = page.getByRole('dialog', { name: 'AI tools', exact: true });
  await toolDialog.getByText('configured-user@overridden.local:2200', { exact: false }).waitFor();
  await bounded();
  await toolDialog.getByRole('button', { name: 'Install', exact: true }).first().click();
  await toolDialog.getByText('v1.2.3', { exact: true }).waitFor();
  assert.equal(await toolDialog.getByRole('button', { name: 'Sign in', exact: true }).count(), 1);
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'New session on Imported host' }).click();
  const newMessage = page.getByLabel('Message', { exact: true });
  await newMessage.fill('Keep my draft.');
  const draftTool = page.getByLabel('Tool', { exact: true });
  await page.waitForFunction(() => document.querySelector('button[aria-label="Working directory"]')?.title === '/home/alex');
  await chooseOption(draftTool, 'OpenCode · Sign in');
  await toolDialog.getByText('v2.4.4 · Not signed in', { exact: true }).waitFor();
  await toolDialog.getByRole('button', { name: 'Sign in', exact: true }).waitFor();
  await toolDialog.getByRole('button', { name: 'Connect', exact: true }).waitFor();
  assert.equal(await toolDialog.getByRole('button', { name: 'Install', exact: true }).count(), 0);
  await page.keyboard.press('Escape');
  await toolDialog.waitFor({ state: 'hidden' });
  await chooseOption(draftTool, 'Antigravity · Install');
  await page.getByRole('dialog').getByRole('button', { name: 'Install', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(await draftTool.textContent(), 'Antigravity');
  assert.equal(await newMessage.inputValue(), 'Keep my draft.');
  assert.equal(await workingFolder.getAttribute('title'), '/home/alex');
  await showSidebar();
  await serverAction('Imported host', 'Edit Imported host');
  await page.getByRole('button', { name: 'AI tools', exact: true }).click();
  await toolDialog.getByText('v1.2.3', { exact: true }).first().waitFor();
  assert.equal(await toolDialog.getByRole('button', { name: 'Sign in', exact: true }).count(), 1);
  await page.keyboard.press('Escape');
  const agyPath = page.getByLabel('Antigravity (agy) executable', { exact: true });
  assert.equal(await agyPath.isVisible(), false);
  await page.getByText('Tool paths', { exact: true }).click();
  await agyPath.fill('/opt/agy');
  await page.getByRole('button', { name: 'Save server', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.ok(db.listServers().some(s => s.sshAccountId === imported.id && s.tool === 'agy' && s.executablePath === '/opt/agy'));
  // Legacy profiles for the same SSH user split tool ownership across saved connections.
  const sibling = db.saveSshAccount({ name: 'Legacy SSH', host: imported.host, port: imported.port,
    username: imported.username, authType: 'privateKey', privateKeyPath: '/keys/legacy' }, new Map([['opencode', 'opencode']]));
  const siblingTool = db.listServers().find(server => server.sshAccountId === sibling.id && server.tool === 'opencode');
  monitor.servers.push({ ...publicServer(siblingTool), toolName: 'OpenCode', state: 'connected', sessions: [], hasMore: false });
  await page.reload();
  await showSidebar();
  await page.getByRole('button', { name: 'New session on Imported host' }).click();
  await draftTool.click();
  const toolMenu = page.getByRole('listbox');
  assert.deepEqual(await toolMenu.getByRole('option').allTextContents(), ['Codex', 'Antigravity', 'OpenCode', 'AI tools…']);
  await toolMenu.getByRole('option', { name: 'AI tools…', exact: true }).click();
  await toolDialog.getByText('v1.2.3', { exact: true }).nth(2).waitFor();
  assert.equal(await toolDialog.getByRole('button', { name: 'Connect', exact: true }).count(), 0);
  await page.keyboard.press('Escape');
  await showSidebar();
  monitor.servers = monitor.servers.filter(server => server.sshAccountId !== imported.id && server.sshAccountId !== sibling.id);
  db.deleteServer(sibling.id);
  db.deleteServer(imported.id);
  await page.getByRole('button', { name: 'Add server', exact: true }).click();
  await chooseOption(page.getByLabel('SSH host', { exact: true }), 'delayed');
  await page.getByRole('status').filter({ hasText: 'Reading connection settings' }).waitFor();
  await chooseOption(page.getByLabel('SSH host', { exact: true }), 'Enter manually…');
  await page.getByLabel('Host', { exact: true }).fill('manual.local');
  while (!releaseSshHost) await new Promise(resolve => setTimeout(resolve, 10));
  releaseSshHost(); await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(await page.getByLabel('Host', { exact: true }).inputValue(), 'manual.local', 'Late resolution must not overwrite manual input');
  await chooseOption(page.getByLabel('SSH host', { exact: true }), 'broken');
  await page.getByText('This host requires a proxy that Gate cannot import.', { exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Save server', exact: true }).isDisabled(), true);
  await page.keyboard.press('Escape');
  sshHostsUnavailable = true;
  await page.getByRole('button', { name: 'Add server', exact: true }).click();
  await page.getByText('Could not read SSH hosts. You can enter the connection manually.', { exact: true }).waitFor();
  await page.getByLabel('Host', { exact: true }).fill('fallback.local');
  assert.equal(await page.getByLabel('SSH host', { exact: true }).textContent(), 'Enter manually…');
  await page.keyboard.press('Escape');
  // Different agents can return the same native ID. Group only the presentation, never their action routes or drafts.
  const agy = db.createServer({ ...server, name: 'Development · Antigravity', tool: 'agy', executablePath: 'agy', defaultWorkingDir: '/work/agy' });
  const shared = { ...session('shared-native', 'Shared conversation', 'running', ''), cwd: '/home/alex/projects/shared' };
  monitor.servers[0].tool = 'codex'; monitor.servers[0].toolName = 'Codex'; monitor.servers[0].createdAt = 1;
  monitor.servers[0].sessions.push(shared);
  const agyMonitor = { ...agy, toolName: 'Antigravity', state: 'connected', sessions: [{ ...shared }], hasMore: false };
  monitor.servers.push(agyMonitor);
  for (const [connectionId, toolName] of [[server.id, 'Codex'], [agy.id, 'Antigravity']]) separateDetails.set(`${connectionId}/${shared.id}`,
    { ...detail, toolName, session: shared, turnId: 'shared-turn', requests: [], nextCursor: null, items: [{ id: 'native-output', kind: 'assistant', text: `${toolName} native context` }] });
  await page.reload();
  await showSidebar();
  const sharedCard = page.getByRole('region', { name: 'Development sessions', exact: true });
  const codexRow = page.getByRole('button', { name: 'Shared conversation Running · Codex', exact: true });
  const agyRow = page.getByRole('button', { name: 'Shared conversation Running · Antigravity', exact: true });
  await agyRow.waitFor();
  assert.equal(await page.locator('.server-group').count(), 2);
  assert.equal(await page.getByRole('region', { name: 'Development · Antigravity sessions', exact: true }).count(), 0);
  assert.match(await page.getByRole('button', { name: 'Servers', exact: true }).innerText(), /Servers\s*2/);
  assert.equal(await sharedCard.getByRole('group', { name: 'Project /home/alex/projects/shared', exact: true }).count(), 1);
  assert.equal(await codexRow.getByText('Codex', { exact: true }).isVisible(), true);
  assert.equal(await agyRow.getByText('Antigravity', { exact: true }).isVisible(), true);
  const expandServer = sharedCard.getByRole('button', { name: 'Expand Development', exact: true });
  await sharedCard.getByRole('button', { name: 'Collapse Development', exact: true }).press('Enter');
  assert.equal(await expandServer.getAttribute('aria-expanded'), 'false');
  assert.equal(await codexRow.isVisible(), false);
  assert.equal(await agyRow.isVisible(), false);
  assert.ok(await page.getByRole('button', { name: /^compiler Running/ }).isVisible());
  assert.ok(await sharedCard.getByRole('button', { name: 'New session on Development', exact: true }).isVisible());
  await page.reload();
  await showSidebar();
  await expandServer.waitFor();
  await (await searchGate('Shared conversation')).getByRole('option', { name: /^Shared conversation.*Antigravity/ }).waitFor();
  await page.keyboard.press('Escape');
  await expandServer.waitFor();
  await runningCard.click();
  await codexRow.waitFor();
  await runningCard.click();
  await expandServer.click();
  await agyRow.waitFor();
  const pinned = page.getByRole('region', { name: 'Pinned sessions', exact: true });
  await page.getByRole('button', { name: 'Servers', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Choose pinned sessions…', exact: true }).click();
  const pinPicker = page.getByRole('dialog', { name: 'Pin sessions', exact: true });
  const pinSearch = pinPicker.getByLabel('Search sessions to pin');
  await pinSearch.fill('Shared conversation');
  await pinPicker.getByRole('checkbox', { name: /^Shared conversation .*Antigravity/ }).check();
  assert.equal(await pinPicker.getByRole('checkbox', { name: /^Shared conversation .*Codex/ }).isChecked(), false);
  await page.keyboard.press('Escape');
  const compilerRow = page.getByRole('region', { name: 'Build server sessions', exact: true }).getByRole('button', { name: /^compiler Running/ });
  await compilerRow.locator('..').getByRole('button', { name: 'Pin compiler · Codex', exact: true }).click();
  const shortcutBounds = await pinned.getByRole('list', { name: 'Pinned shortcuts', exact: true }).boundingBox();
  assert.ok(shortcutBounds && shortcutBounds.height <= 68, 'Two pinned sessions fit within two compact rows');
  {
    // Show fewer whole rows by keyboard, persist the choice and restore the default on double-click.
    const shortcutList = pinned.getByRole('list', { name: 'Pinned shortcuts', exact: true });
    const rowsHandle = pinned.getByRole('separator', { name: 'Resize pinned sessions', exact: true });
    const rowHeight = (await shortcutList.locator('li').first().boundingBox()).height;
    await rowsHandle.focus();
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowUp');
    assert.equal(await rowsHandle.getAttribute('aria-valuenow'), '2', 'Pinned rows stop at the minimum');
    await page.keyboard.press('ArrowUp');
    assert.equal(await page.evaluate(() => localStorage.getItem('gate-pinned-rows')), '2');
    assert.ok(Math.abs((await shortcutList.boundingBox()).height - 2 * rowHeight) <= 2, 'The list shows whole rows only');
    await rowsHandle.dblclick();
    assert.equal(await rowsHandle.getAttribute('aria-valuenow'), '5', 'Double-click restores five pinned rows');
  }
  const pinnedAgy = pinned.getByRole('button', { name: 'Shared conversation Running · Antigravity · Development', exact: true });
  await pinnedAgy.waitFor();
  const pinBrowser = await browser.newContext();
  try {
    const url = new URL(page.url());
    await pinBrowser.request.post(new URL('/api/auth', url).href, { data: { token: accessToken } });
    const other = await pinBrowser.newPage();
    await other.addInitScript(key => localStorage.setItem('gate-pinned-sessions', JSON.stringify([key])),
      JSON.stringify([server.id, shared.id]));
    await other.goto(url.href);
    const otherPins = other.getByRole('region', { name: 'Pinned sessions' });
    await otherPins.getByRole('button', { name: /^Unpin compiler/ }).waitFor();
    assert.equal(await other.evaluate(() => localStorage.getItem('gate-pinned-sessions')), null);
    const migrated = pinned.getByRole('button', { name: /^Unpin Shared conversation · Codex/ });
    await migrated.waitFor();
    await otherPins.getByRole('button', { name: /^Unpin Shared conversation · Codex/ }).click();
    await migrated.waitFor({ state: 'detached' });
    await pinnedAgy.waitFor();
  } finally { await pinBrowser.close(); }
  await sharedCard.getByRole('button', { name: 'Collapse Development', exact: true }).click();
  await page.reload(); await showSidebar();
  await expandServer.waitFor();
  await pinnedAgy.waitFor();
  await waitingCard.click();
  assert.equal(await pinnedAgy.isVisible(), false);
  await waitingCard.click();
  await pinnedAgy.click();
  await page.waitForURL((url) => url.hash === `#session/${agy.id}/${shared.id}`);
  await page.getByRole('button', { name: 'Session details', exact: true }).click();
  await page.getByRole('button', { name: 'Unpin session', exact: true }).click();
  await page.getByRole('button', { name: 'Pin session', exact: true }).click();
  await page.keyboard.press('Escape');
  await showSidebar();
  await pinned.getByRole('button', { name: /^Unpin Shared conversation · Antigravity/ }).click();
  assert.equal(await pinnedAgy.isVisible(), false);
  await pinned.getByRole('button', { name: /^Unpin compiler/ }).click();
  await expandServer.click();
  for (const width of [1365, 390, 320]) { await page.setViewportSize({ width, height: 900 }); await bounded(); await shot(`grouped-server-${width}`); }
  // A refresh with a selected idle Codex session must also show saved ACP sessions in its folder.
  shared.state = 'idle'; agyMonitor.sessions[0].state = 'saved';
  await page.evaluate(hash => { location.hash = hash; }, `session/${server.id}/${shared.id}`);
  // Reproduce a slower tool: its saved session arrives on the next monitor poll.
  await page.route('**/api/monitor', async route => {
    const savedSessions = agyMonitor.sessions;
    agyMonitor.sessions = [];
    try { await route.fulfill({ response: await route.fetch() }); }
    finally { agyMonitor.sessions = savedSessions; }
  }, { times: 1 });
  await page.reload(); await showSidebar();
  const sharedProject = sharedCard.getByRole('group', { name: 'Project /home/alex/projects/shared', exact: true });
  const idleCodex = sharedProject.getByRole('button', { name: 'Shared conversation Idle · Codex', exact: true });
  const savedAgy = sharedProject.getByRole('button', { name: 'Shared conversation Saved · Antigravity', exact: true });
  await idleCodex.waitFor();
  assert.equal(await sharedProject.locator('.project-heading').getAttribute('aria-expanded'), 'true');
  await savedAgy.waitFor();
  assert.equal(await sharedProject.locator('.monitor-session').count(), 2, 'Saved tool sessions arriving later stay visible in the expanded folder');
  await page.reload(); await showSidebar(); await savedAgy.waitFor(); await idleCodex.waitFor();
  await sharedProject.locator('.project-heading').click();
  await page.waitForResponse(response => response.url().endsWith('/api/monitor'));
  assert.equal(await sharedProject.locator('.monitor-session').count(), 0, 'Polling respects an explicitly collapsed current folder');
  await sharedProject.locator('.project-heading').click(); await savedAgy.waitFor(); await idleCodex.waitFor();
  shared.state = 'running'; agyMonitor.sessions[0].state = 'running';
  await codexRow.waitFor(); await agyRow.waitFor();
  await codexRow.click(); await page.getByText('Codex native context', { exact: true }).waitFor();
  await page.setViewportSize({ width: 1365, height: 900 });
  await page.getByRole('button', { name: 'Open files', exact: true }).click();
  await filePanel.getByRole('button', { name: 'Open folder src', exact: true }).waitFor();
  assert.equal(directoryReads.at(-1).serverId, server.id);
  await agyRow.click(); await filePanel.getByRole('button', { name: 'Open folder src', exact: true }).waitFor();
  assert.equal(directoryReads.at(-1).serverId, agy.id, 'Files follow the owning connection even when native IDs collide');
  await filePanel.getByRole('button', { name: 'Close files', exact: true }).click();
  await codexRow.click();
  await page.setViewportSize({ width: 320, height: 900 });
  await page.getByLabel('Message', { exact: true }).fill('Codex-only draft');
  await showSidebar();
  await agyRow.click(); await page.getByText('Antigravity native context', { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, `#session/${agy.id}/${shared.id}`);
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), '');
  await page.getByLabel('Message', { exact: true }).fill('Antigravity-only draft');
  await showSidebar();
  await codexRow.click();
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), 'Codex-only draft');
  await page.getByRole('button', { name: 'Running sessions and teams', exact: true }).click();
  await page.getByRole('button', { name: /Shared conversation Antigravity Development/ }).click();
  await page.getByText('Antigravity native context', { exact: true }).waitFor();
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), 'Antigravity-only draft');
  await page.getByRole('button', { name: 'Return to Shared conversation', exact: true }).click();
  await showSidebar();
  const previousRenames = writes.filter(write => write.type === 'rename').length;
  await agyRow.click();
  await page.getByText('Antigravity native context', { exact: true }).waitFor();
  const sessionDetails = page.getByRole('button', { name: 'Session details', exact: true });
  const renameSession = page.getByRole('button', { name: 'Rename session', exact: true });
  await sessionDetails.click(); await renameSession.click();
  await page.getByText('Changes the name shown in Gate.', { exact: true }).waitFor();
  await page.getByLabel('Session name', { exact: true }).fill('Gate 别名');
  await page.getByRole('button', { name: 'Save name', exact: true }).click();
  await page.getByRole('heading', { name: 'Gate 别名', exact: true }).waitFor();
  assert.equal(db.sessionDisplayName(agy.id, shared.id), 'Gate 别名');
  assert.equal(writes.filter(write => write.type === 'rename').length, previousRenames);
  await page.reload();
  await page.getByRole('heading', { name: 'Gate 别名', exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, `#session/${agy.id}/${shared.id}`);
  await showSidebar();
  const aliasRow = page.getByRole('button', { name: 'Gate 别名 Running · Antigravity', exact: true });
  await aliasRow.waitFor(); await codexRow.waitFor();
  await aliasRow.click(); await sessionDetails.click(); await renameSession.click();
  await page.getByRole('button', { name: 'Use original name', exact: true }).click();
  await page.getByRole('heading', { name: 'Shared conversation', exact: true }).waitFor();
  assert.equal(db.sessionDisplayName(agy.id, shared.id), undefined);
  await showSidebar(); await codexRow.click(); await showSidebar();
  await agyRow.locator('..').getByRole('button', { name: 'Archive Shared conversation', exact: true }).click();
  await agyRow.waitFor({ state: 'hidden' }); await codexRow.waitFor();
  assert.ok(db.getVisibility(agy.id).archivedSessions.some(s => s.id === shared.id));
  assert.equal(db.getVisibility(server.id).archivedSessions.some(s => s.id === shared.id), false);
  await serverAction('Development', 'Filter sessions on Development');
  await chooseOption(page.getByLabel('Tool', { exact: true }), 'Antigravity');
  await page.getByText('Archived sessions (1)', { exact: true }).click();
  await page.getByRole('button', { name: 'Restore Shared conversation', exact: true }).click();
  await page.getByRole('button', { name: `Hide ${shared.cwd}`, exact: true }).click();
  await page.getByRole('button', { name: 'Save filters', exact: true }).click();
  await agyRow.waitFor({ state: 'hidden' }); await codexRow.waitFor();
  assert.deepEqual(db.getVisibility(agy.id).excludedDirectories, [shared.cwd]);
  assert.equal(db.getVisibility(server.id).excludedDirectories.includes(shared.cwd), false);
  await serverAction('Development', 'Filter sessions on Development');
  await chooseOption(page.getByLabel('Tool', { exact: true }), 'Antigravity');
  await page.getByText('Blocked directories (1)', { exact: true }).click();
  await page.getByRole('button', { name: `Show ${shared.cwd}`, exact: true }).click();
  await page.getByRole('button', { name: 'Save filters', exact: true }).click(); await agyRow.waitFor();
  await serverAction('Development', 'Edit Development');
  await chooseOption(page.getByLabel('Tool', { exact: true }), 'Antigravity');
  assert.equal(await page.getByLabel('Tool executable', { exact: true }).inputValue(), 'agy');
  const codexSettings = db.getServer(server.id);
  await page.getByLabel('Tool executable', { exact: true }).fill('/tools/agy');
  await page.getByRole('button', { name: 'Save server', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  assert.equal(db.getServer(agy.id).executablePath, '/tools/agy'); assert.deepEqual(db.getServer(server.id), codexSettings);
  await page.getByRole('button', { name: 'New session on Development', exact: true }).click();
  await page.getByLabel('Message', { exact: true }).fill('Create with the selected agent');
  await chooseOption(page.getByLabel('Tool', { exact: true }), 'Antigravity');
  assert.equal(await workingFolder.getAttribute('title'), '/work/agy');
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), 'Create with the selected agent');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await page.waitForURL((url) => url.hash === `#session/${agy.id}/created`);
  await page.getByText('Create with the selected agent', { exact: true }).waitFor();
  assert.equal(createdOn.at(-1), agy.id);
  assert.equal(await page.getByLabel('Message', { exact: true }).inputValue(), '');
  const narrowSettings = page.getByRole('button', { name: /^Model settings/ });
  if (page.viewportSize().width < 480) await narrowSettings.click();
  const weeklyRange = page.getByRole('button', { name: 'Usage', exact: true }).filter({ hasText: '7d 40–75% left' });
  await weeklyRange.click();
  assert.ok(usageReads.includes(agy.id), 'Read Antigravity quotas from the selected Antigravity connection');
  const groupedQuota = page.getByRole('dialog', { name: 'Usage', exact: true });
  for (const label of ['Gemini Models', 'Claude and GPT models', '75% left', '40% left', '5h window', '65% left', 'Resets']) {
    await groupedQuota.getByText(label, { exact: true }).waitFor();
  }
  await page.keyboard.press('Escape');
  await groupedQuota.waitFor({ state: 'hidden' });
  if (await page.getByRole('dialog', { name: 'Model settings', exact: true }).isVisible()) await page.keyboard.press('Escape');
  await showSidebar();
  agyMonitor.state = 'error'; agyMonitor.error = 'Fixture tool disconnected';
  await page.getByText('Antigravity · Fixture tool disconnected', { exact: true }).waitFor();
  await codexRow.waitFor(); await agyRow.waitFor({ state: 'hidden' });
  await page.getByRole('button', { name: 'Shared conversation Unknown · Antigravity', exact: true }).waitFor();
  assert.equal(await page.locator('.server-group').count(), 2, 'A failed tool remains in its existing server card');
  await (await searchGate('Shared conversation Antigravity')).getByText('No matching sessions.', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  sshHostsUnavailable = false;
  monitor.servers = [];
  await page.getByText('Your servers. Your sessions.', { exact: true }).waitFor();
  await page.locator('.monitor-empty').getByRole('button', { name: 'Add server', exact: true }).waitFor();
  await page.locator('.monitor-empty').getByRole('button', { name: 'Add server', exact: true }).click();
  await chooseOption(page.getByLabel('SSH host', { exact: true }), 'This machine (no SSH)');
  assert.equal(await page.getByLabel('Host', { exact: true }).count(), 0, 'Local machine option hides SSH host field');
  await page.getByLabel('Name', { exact: true }).fill('This box');
  await page.getByRole('button', { name: 'Save server', exact: true }).click();
  await page.getByRole('dialog').waitFor({ state: 'hidden' });
  const localAdded = db.listServers().find(s => s.tool === 'ssh' && s.authType === 'local');
  assert.ok(localAdded && localAdded.name === 'This box' && localAdded.host === 'localhost' && localAdded.port === 0);
  db.deleteServer(localAdded.id);
  await checkGateways();
  await checkGatewayUpdates();
  assert.deepEqual(errors, []);
  console.log('Browser smoke passed: sign-in, gateway aggregation and relay, sidebar, mobile, SSH import, filters, history, chat, approvals, files, terminal, reconnect.');
} catch (error) {
  await shot('failure').catch(() => undefined);
  console.error(await page.locator('body').innerText({ timeout: 1_000 }).catch(() => 'Page content unavailable'));
  console.error(errors);
  throw error;
} finally {
  gateways.close(); await browser.close();
  for (const hub of [wss, terminalWss]) {
    for (const socket of hub.clients) socket.terminate();
    await new Promise(resolve => hub.close(resolve));
  }
  await new Promise(resolve => http.close(resolve)); db.close();
}
