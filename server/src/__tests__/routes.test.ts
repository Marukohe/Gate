import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import os from 'node:os';
import express from 'express';
import type { Server as HttpServer } from 'node:http';
import { createDb } from '../db.js';
import { routes } from '../routes.js';
import type { AgentService } from '../agents/service.js';
import { ToolManager } from '../agents/installer.js';
import { SignedOutError } from '../agents/backend.js';
import { httpErrorBody } from '../http-error.js';
import { INPUT_BODY_LIMIT } from '../images.js';

let db: ReturnType<typeof createDb>;
let http: HttpServer;
let origin: string;
const codex = { defaultToolId: 'codex', tools: () => [
  { id: 'codex', name: 'Codex', executable: 'codex', description: '' },
  { id: 'agy', name: 'Antigravity', executable: 'agy', description: '' },
], sync: vi.fn(), monitor: vi.fn(), detail: vi.fn(), workingDirectory: vi.fn(), create: vi.fn(), input: vi.fn(),
  supportsNativeRename: vi.fn(), supportsTodos: vi.fn(), rename: vi.fn(), emit: vi.fn(), models: vi.fn(), file: vi.fn(),
  directory: vi.fn(), folders: vi.fn(), shell: vi.fn(), sideQuestion: vi.fn(), fork: vi.fn() };
const hosts = { list: vi.fn(), resolve: vi.fn() };
const discover = vi.fn();
beforeEach(async () => {
  vi.resetAllMocks(); db = createDb(':memory:');
  codex.supportsNativeRename.mockReturnValue(true);
  const app = express(); app.use(express.json({ limit: INPUT_BODY_LIMIT })); app.use(routes(db, codex as unknown as AgentService, hosts, discover));
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(400).json(httpErrorBody(error)));
  http = app.listen(0, '127.0.0.1'); await new Promise<void>((resolve) => http.once('listening', resolve));
  const address = http.address(); origin = `http://127.0.0.1:${typeof address === 'object' && address?.port}`;
});
afterEach(async () => { await new Promise<void>((resolve) => http.close(() => resolve())); db.close(); });
const send = (path: string, body: object, method = 'POST') => fetch(origin + path,
  { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

it('reports the client protocol independently of the release version', async () => {
  expect(await (await fetch(origin + '/info')).json()).toEqual({
    version: expect.stringMatching(/^\d+\.\d+\.\d+/), apiVersion: 1,
    capabilities: { events: true, files: true, git: true, terminal: true },
  });
});

it('lists local SSH hosts and imports resolved fields without connecting to a tool', async () => {
  hosts.list.mockResolvedValue(['development']);
  hosts.resolve.mockResolvedValue({ alias: 'development', host: '127.0.0.1', port: 2222, username: 'tester', identityFiles: ['/keys/test'] });
  expect(await (await fetch(origin + '/ssh/hosts')).json()).toEqual({
    hosts: ['development'],
    local: process.platform === 'linux' || process.platform === 'darwin'
      ? { hostname: os.hostname(), username: os.userInfo().username, added: false }
      : null,
  });
  expect(await (await fetch(origin + '/ssh/hosts/development')).json()).toMatchObject({ port: 2222, identityFiles: ['/keys/test'] });
  expect(hosts.resolve).toHaveBeenCalledWith('development'); expect(codex.create).not.toHaveBeenCalled();
  hosts.resolve.mockRejectedValue(new Error('Host is no longer configured'));
  expect((await fetch(origin + '/ssh/hosts/deleted')).status).toBe(400);
  expect(db.listServers()).toEqual([]);
});

it('adds and edits this machine without SSH via the account Gate path while keeping /servers SSH-only', async () => {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return;
  discover.mockResolvedValue(['codex']);
  // Direct tool connections on /servers must still reject authType: 'local'.
  expect((await send('/servers', { name: 'Bad', host: 'localhost', port: 0, username: 'root', authType: 'local', tool: 'codex' })).status).toBe(400);

  // Client-supplied host/port/username are ignored for local machine accounts.
  const created = await send('/ssh/accounts', { name: 'This Mac', authType: 'local', host: 'evil.example', port: 2222, username: 'root' });
  expect(created.status).toBe(201);
  const account = await created.json();
  expect(account).toMatchObject({
    tool: 'ssh', name: 'This Mac', authType: 'local', host: 'localhost', port: 0, username: os.userInfo().username, hasPassword: false,
  });
  // Parent Gate never runs tools in-process for a local machine account; its account Gate hosts them.
  expect(codex.sync.mock.lastCall?.[0]).toEqual([]);
  expect(db.agentServers()).toEqual([]);
  hosts.list.mockResolvedValue([]);
  expect((await (await fetch(origin + '/ssh/hosts')).json()).local).toMatchObject({ added: true });

  // Duplicate local account is rejected.
  const dup = await send('/ssh/accounts', { name: 'Again', authType: 'local' });
  expect(dup.status).toBe(400);
  expect((await dup.json()).error).toContain('already in Gate');

  // Renaming works without SSH fields, and changing authType is rejected.
  const renamed = await send(`/ssh/accounts/${account.id}`, { name: 'Workstation', authType: 'local' }, 'PUT');
  expect(renamed.status).toBe(200);
  expect(await renamed.json()).toMatchObject({ name: 'Workstation', authType: 'local', host: 'localhost', port: 0 });
  expect((await send(`/ssh/accounts/${account.id}`, { name: 'Switch', authType: 'password', host: 'a', port: 22, username: 'u', password: 'p' }, 'PUT')).status).toBe(400);

  // Inside an account Gate (ensureLocalAccount called), local host addition is unavailable.
  expect((await fetch(origin + `/servers/${account.id}`, { method: 'DELETE' })).status).toBe(204);
  db.ensureLocalAccount('Box', os.userInfo().username);
  expect((await (await fetch(origin + '/ssh/hosts')).json()).local).toBeNull();
  expect((await send('/ssh/accounts', { name: 'Nested', authType: 'local' })).status).toBe(400);
});

it('exposes registered tools, persists separate tool connections, and preserves legacy executable settings', async () => {
  expect((await (await fetch(origin + '/tools')).json()).tools.map((tool: any) => tool.id)).toEqual(['codex', 'agy']);
  const fields = { name: 'Same server', host: 'localhost', username: 'user', authType: 'password', password: 'private', port: 22 };
  const legacy = await (await send('/servers', { ...fields, codexPath: '/old/codex' })).json();
  expect(legacy).toMatchObject({ tool: 'codex', executablePath: '/old/codex', hasPassword: true });
  const agy = await (await send('/servers', { ...fields, tool: 'agy', executablePath: '/tools/agy' })).json();
  expect(agy).toMatchObject({ tool: 'agy', executablePath: '/tools/agy', hasPassword: true });
  expect(agy.password).toBeUndefined(); expect(agy.id).not.toBe(legacy.id);
  expect((await send(`/servers/${agy.id}`, { ...fields, password: '', tool: 'agy', executablePath: '/new/agy' }, 'PUT')).status).toBe(200);
  expect(db.getServer(agy.id)).toMatchObject({ password: 'private', executablePath: '/new/agy' });
  expect((await send(`/servers/${legacy.id}`, { ...fields, tool: 'agy' }, 'PUT')).status).toBe(400);
  expect((await send('/servers', { ...fields, tool: 'unknown' })).status).toBe(400);
});

it('finds both tools from one SSH account and keeps a matching legacy connection and archive', async () => {
  const fields = { name: 'Dev', host: 'localhost', username: 'user', authType: 'password' as const, password: 'fixture-secret', port: 22 };
  const legacy = db.createServer({ ...fields, tool: 'codex', executablePath: '/tools/codex', defaultWorkingDir: '/work' });
  db.archiveSession(legacy.id, { id: 'native', name: 'Past work', cwd: '/work' });
  discover.mockResolvedValue(['codex', 'agy']);
  const response = await send('/ssh/accounts', fields);
  expect(response.status).toBe(201);
  const account = await response.json();
  expect(account).toMatchObject({ tool: 'ssh', hasPassword: true });
  expect(account.password).toBeUndefined();
  expect(db.getServer(legacy.id)).toMatchObject({ sshAccountId: account.id, executablePath: '/tools/codex', defaultWorkingDir: '/work' });
  const agy = db.listServers().find((server) => server.tool === 'agy')!;
  expect(agy).toMatchObject({ sshAccountId: account.id, executablePath: 'agy' });
  expect(db.getVisibility(legacy.id).archivedSessions[0].id).toBe('native');
  // SSH accounts are served by their account Gates; this Gate runs no tools for them.
  expect(codex.sync.mock.lastCall?.[0]).toEqual([]);
  expect((await send('/ssh/accounts', fields)).status).toBe(400);
  expect((await send(`/ssh/accounts/${account.id}`, { ...fields, name: 'New name', password: '', executables: { agy: '/custom/agy' } }, 'PUT')).status).toBe(200);
  expect(db.getServer(agy.id)).toMatchObject({ name: 'New name', executablePath: '/custom/agy', password: 'fixture-secret' });
  expect(db.getServer(legacy.id)).toMatchObject({ name: 'New name', executablePath: '/tools/codex' });
  expect(await (await fetch(origin + '/servers')).text()).not.toContain('fixture-secret');
});

it('saves a reachable account without tools and can add a custom executable later', async () => {
  const fields = { name: 'No tools', host: 'localhost', username: 'new', authType: 'privateKey', privateKeyPath: '/keys/test' };
  discover.mockRejectedValueOnce(new Error('SSH connection failed'));
  expect((await send('/ssh/accounts', fields)).status).toBe(400);
  expect(db.listServers()).toEqual([]);
  discover.mockResolvedValue([]);
  const account = await (await send('/ssh/accounts', fields)).json();
  codex.monitor.mockReturnValue({ servers: [] });
  expect((await (await fetch(origin + '/monitor')).json()).servers).toMatchObject([{ id: account.id, tool: 'ssh', sessions: [] }]);
  expect((await send(`/ssh/accounts/${account.id}`, { ...fields, executables: { agy: 'relative' } }, 'PUT')).status).toBe(400);
  expect((await send(`/ssh/accounts/${account.id}`, { ...fields, executables: { agy: '/custom/agy' } }, 'PUT')).status).toBe(200);
  expect(db.listServers().find((server) => server.tool === 'agy')).toMatchObject({ sshAccountId: account.id, executablePath: '/custom/agy' });
  expect((await fetch(origin + `/servers/${account.id}`, { method: 'DELETE' })).status).toBe(204);
  expect(db.listServers()).toEqual([]);
});

it('validates session names before sending a native rename and surfaces failures', async () => {
  const path = '/servers/server/sessions/native/rename';
  for (const name of ['', '  ', 'x'.repeat(1001), 'bad\0name', 42, null]) {
    expect((await send(path, { name })).status).toBe(400);
  }
  expect(codex.rename).not.toHaveBeenCalled();
  expect((await send(path, { name: '  Fix login  ' })).status).toBe(200);
  expect(codex.rename).toHaveBeenCalledWith('server', 'native', 'Fix login');
  codex.rename.mockRejectedValueOnce(new Error('Disconnected'));
  expect(await (await send(path, { name: 'Retry later' })).json()).toEqual({ error: 'Disconnected' });
});

it('saves and clears a Gate display name on the owning connection without changing native session identity', async () => {
  const settings = { name: 'Dev', host: 'localhost', username: 'test', authType: 'password' as const, port: 22 };
  const agy = db.createServer({ ...settings, tool: 'agy' });
  const other = db.createServer(settings);
  const session = { id: 'native', name: 'Original title', cwd: '/repo', state: 'saved' };
  const detail = { session, items: [], requests: [], capabilities: { rename: false } };
  codex.supportsNativeRename.mockImplementation((id: string) => id !== agy.id);
  codex.monitor.mockReturnValue({ servers: [agy, other].map(({ id }) => ({ id, sessions: [session] })) });
  codex.detail.mockResolvedValue(detail);
  codex.workingDirectory.mockResolvedValue(session.cwd);
  const path = `/servers/${agy.id}/sessions/${session.id}`;
  expect(await (await fetch(origin + path)).json()).toMatchObject({ renameScope: 'display', session });
  expect((await send(path + '/rename', { name: '' })).status).toBe(400);
  expect((await send(path + '/rename', { name: ' Gate title ' })).status).toBe(200);
  expect(codex.workingDirectory).toHaveBeenCalledWith(agy.id, session.id);
  expect(codex.rename).not.toHaveBeenCalled();
  expect(codex.emit).toHaveBeenCalledWith('event', { serverId: agy.id, threadId: session.id, type: 'changed' });
  expect(await (await fetch(origin + path)).json()).toMatchObject({ nativeName: session.name, session: { ...session, name: 'Gate title' } });
  expect((await (await fetch(origin + '/monitor')).json()).servers.map((s: any) => s.sessions[0].name)).toEqual(['Gate title', 'Original title']);
  expect(session.name).toBe('Original title');
  expect((await send(path + '/input', { text: 'Continue' })).status).toBe(200);
  expect(codex.input).toHaveBeenCalledWith(agy.id, session.id, 'Continue', undefined, undefined, undefined, undefined, undefined);
  expect((await send(path + '/rename', { name: null })).status).toBe(200);
  expect(db.sessionDisplayName(agy.id, session.id)).toBeUndefined();
  expect(await (await fetch(origin + path)).json()).toMatchObject({ renameScope: 'display', session });
});

it('keeps a saved Gate name after a tool gains native rename until the session is renamed natively', async () => {
  const claude = db.createServer({ name: 'Dev', host: 'localhost', username: 'test', authType: 'password', port: 22, tool: 'claude' });
  const session = { id: 'native', name: 'Native title', cwd: '/repo', state: 'saved' };
  codex.monitor.mockReturnValue({ servers: [{ id: claude.id, sessions: [session] }] });
  codex.detail.mockResolvedValue({ session, items: [], requests: [], capabilities: { rename: true } });
  db.setSessionDisplayName(claude.id, session.id, 'Saved before');
  const path = `/servers/${claude.id}/sessions/${session.id}`;
  const detail = await (await fetch(origin + path)).json();
  expect(detail).toMatchObject({ session: { name: 'Saved before' } });
  expect(detail.renameScope).toBeUndefined();
  expect((await (await fetch(origin + '/monitor')).json()).servers.at(-1).sessions[0].name).toBe('Saved before');
  expect((await send(path + '/rename', { name: 'New native' })).status).toBe(200);
  expect(codex.rename).toHaveBeenCalledWith(claude.id, session.id, 'New native');
  expect(db.sessionDisplayName(claude.id, session.id)).toBeUndefined();
});

it('forks a session and builds its handoff with Gate display names', async () => {
  const agy = db.createServer({ name: 'Dev', host: 'localhost', username: 'test', authType: 'password', port: 22, tool: 'agy' });
  codex.supportsNativeRename.mockReturnValue(false);
  db.setSessionDisplayName(agy.id, 'native', 'Gate title');
  const session = { id: 'native', name: 'Original title', cwd: '/repo', state: 'saved' };
  codex.detail.mockResolvedValue({ session, items: [{ id: '1', kind: 'user', text: 'Task' }], nextCursor: null, requests: [], toolName: 'Antigravity' });
  const handoff = await (await fetch(origin + `/servers/${agy.id}/sessions/native/handoff`)).json();
  expect(handoff).toEqual({ truncated: false, text: '<context source="Gate title" tool="Antigravity" cwd="/repo">\nUser:\nTask\n</context>' });

  codex.fork.mockResolvedValue({ id: 'copy', name: 'Original title', cwd: '/repo', state: 'idle' });
  const response = await send(`/servers/${agy.id}/sessions/native/fork`, {});
  expect(response.status).toBe(201);
  expect(await response.json()).toMatchObject({ session: { id: 'copy', name: 'Gate title' } });
  expect(codex.fork).toHaveBeenCalledWith(agy.id, 'native');
  expect(db.sessionDisplayName(agy.id, 'copy')).toBe('Gate title');
  codex.fork.mockRejectedValueOnce(new Error('This tool cannot fork conversations.'));
  expect(await (await send(`/servers/${agy.id}/sessions/native/fork`, {})).json()).toEqual({ error: 'This tool cannot fork conversations.' });
});

it('validates an entire todo batch before saving it in order and accepts single-task clients', async () => {
  const server = db.createServer({ name: 'Dev', host: 'localhost', port: 22, username: 'test', authType: 'privateKey' });
  const path = `/servers/${server.id}/sessions/native/todos`;
  codex.supportsTodos.mockReturnValue(true);
  codex.workingDirectory.mockResolvedValue('/work');
  expect((await send(path, { prompts: ['First', ' !pwd', 'Third'] })).status).toBe(400);
  expect(db.todos.list(server.id, 'native')).toEqual([]);
  const batch = await send(path, { prompts: [' First ', 'Second', 'Third'] });
  expect(batch.status).toBe(201);
  const payload = await batch.json();
  expect(payload.todos.map((row: { prompt: string }) => row.prompt)).toEqual(['First', 'Second', 'Third']);
  expect((await (await send(path, { prompt: 'One task\nwith details' })).json()).prompt).toBe('One task\nwith details');
  const list = await (await fetch(origin + path)).json();
  expect(list.acceptsBatch).toBe(true);
  expect(list.todos.slice(0, 3)).toEqual(payload.todos);

  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  expect((await send(path, { prompts: ['One', 'Two'], images: [png] })).status).toBe(400);
  expect((await send(path, { prompt: 'Bad image', images: ['data:image/png;base64,AAAA'] })).status).toBe(400);
  const withImage = await send(path, { prompt: 'Check screenshot', images: [png] });
  expect(withImage.status).toBe(201);
  expect(await withImage.json()).toMatchObject({ prompt: 'Check screenshot', images: [png] });
  const imageOnly = await send(path, { prompt: '', images: [png] });
  expect(imageOnly.status).toBe(201);
  expect(await imageOnly.json()).toMatchObject({ prompt: '', images: [png] });
  const updatedList = await (await fetch(origin + path)).json();
  expect(updatedList.todos.at(-2)).toMatchObject({ prompt: 'Check screenshot', images: [png] });
  expect(updatedList.todos.at(-1)).toMatchObject({ prompt: '', images: [png] });
});

it('creates, edits, pauses, and removes validated schedules on the owning tool connection', async () => {
  const fields = { name: 'Dev', host: 'localhost', port: 22, username: 'user', authType: 'password' as const };
  const owner = db.createServer({ ...fields, tool: 'agy' });
  const other = db.createServer({ ...fields, tool: 'codex' });
  const base = `/servers/${owner.id}/schedules`;
  const settings = { cwd: '/work/repo', prompt: 'Review recent changes.', time: '09:00', timeZone: 'Asia/Shanghai', weekday: null };
  for (const override of [{ prompt: '!pwd' }, { prompt: '' }, { time: '24:00' }, { weekday: 7 },
    { timeZone: 'Unknown/Time' }, { cwd: 'relative' }]) expect((await send(base, { ...settings, ...override })).status).toBe(400);
  const response = await send(base, settings);
  expect(response.status).toBe(201);
  const entry = await response.json();
  expect(entry).toMatchObject({ ...settings, serverId: owner.id, lastRunAt: null });
  expect(entry.nextRunAt).toBeGreaterThan(Date.now());
  expect(await (await fetch(origin + '/schedules?local=1')).json()).toEqual({ schedules: [entry], unavailable: [] });
  expect((await send(`/servers/${other.id}/schedules/${entry.id}`, { ...settings, enabled: false }, 'PUT')).status).toBe(404);
  const paused = await send(`${base}/${entry.id}`, { ...settings, weekday: 2, enabled: false }, 'PUT');
  expect(await paused.json()).toMatchObject({ nextRunAt: null, weekday: 2 });
  const resumed = await send(`${base}/${entry.id}`, { ...settings, weekday: 2, enabled: true }, 'PUT');
  expect((await resumed.json()).nextRunAt).toBeGreaterThan(Date.now());
  expect((await fetch(`${origin}${base}/${entry.id}`, { method: 'DELETE' })).status).toBe(204);
  expect(db.schedules.list()).toEqual([]);
  expect(codex.create).not.toHaveBeenCalled();
  expect(codex.input).not.toHaveBeenCalled();
});

it('binds a schedule to the selected native session and preserves the target on edit', async () => {
  const server = db.createServer({ name: 'Dev', host: 'localhost', port: 22, username: 'user', authType: 'password' });
  const settings = { prompt: 'Review this conversation.', time: '09:15', timeZone: 'Asia/Shanghai', weekday: null };
  codex.workingDirectory.mockResolvedValueOnce('/original/cwd').mockRejectedValueOnce(new Error('Session not found'));
  const response = await send(`/servers/${server.id}/sessions/native/schedules`, { ...settings, cwd: '/requested/cwd' });
  expect(response.status).toBe(201);
  const entry = await response.json();
  expect(entry).toMatchObject({ ...settings, serverId: server.id, sessionId: 'native', cwd: '/original/cwd' });
  expect(codex.workingDirectory).toHaveBeenCalledWith(server.id, 'native');
  const edited = await send(`/servers/${server.id}/schedules/${entry.id}`, { ...settings, sessionId: 'wrong',
    cwd: '/requested/cwd', time: '10:15', enabled: true }, 'PUT');
  expect(await edited.json()).toMatchObject({ sessionId: 'native', cwd: '/original/cwd', time: '10:15' });
  expect((await send(`/servers/${server.id}/sessions/missing/schedules`, settings)).status).toBe(400);
  expect(db.schedules.list()).toHaveLength(1);
  expect(codex.create).not.toHaveBeenCalled();
  expect(codex.input).not.toHaveBeenCalled();
});

it('accepts elapsed intervals without a clock time and validates their units', async () => {
  const server = db.createServer({ name: 'Dev', host: 'localhost', port: 22, username: 'user', authType: 'password' });
  const base = `/servers/${server.id}/schedules`;
  const settings = { cwd: '/work/repo', prompt: 'Review recent changes.', timeZone: 'Asia/Shanghai' };
  for (const intervalSeconds of [0, -1, 0.5, '1', 1e14]) {
    expect((await send(base, { ...settings, intervalSeconds })).status).toBe(400);
  }
  const start = Date.now();
  const response = await send(base, { ...settings, intervalSeconds: 1 });
  expect(response.status).toBe(201);
  const schedule = await response.json();
  expect(schedule).toMatchObject({ intervalSeconds: 1, time: '00:00', weekday: null });
  expect(schedule.nextRunAt).toBeGreaterThanOrEqual(start + 1000);
  const paused = await send(`${base}/${schedule.id}`, { ...settings, intervalSeconds: 600, enabled: false }, 'PUT');
  expect(await paused.json()).toMatchObject({ intervalSeconds: 600, nextRunAt: null });
  const reverted = await send(`${base}/${schedule.id}`, { ...settings, time: '10:00', weekday: 1, enabled: true }, 'PUT');
  expect(await reverted.json()).toMatchObject({ intervalSeconds: null, time: '10:00', weekday: 1 });
});

it('lists server models and validates optional model overrides before input', async () => {
  codex.models.mockResolvedValue([{ id: 'model-two', name: 'Model Two' }]);
  expect(await (await fetch(origin + '/servers/server/models')).json()).toEqual({ models: [{ id: 'model-two', name: 'Model Two' }] });
  expect(codex.models).toHaveBeenCalledWith('server', undefined);
  const path = '/servers/server/sessions/native/input';
  for (const model of ['', ' ', 42, 'bad\0model', 'x'.repeat(201)]) {
    expect((await send(path, { text: 'Work', model })).status).toBe(400);
  }
  expect(codex.input).not.toHaveBeenCalled();
  expect((await send(path, { text: 'Work', model: 'model-two' })).status).toBe(200);
  expect(codex.input).toHaveBeenCalledWith('server', 'native', 'Work', undefined, 'model-two', undefined, undefined, undefined);
  codex.input.mockClear();
  for (const effort of ['', ' ', 42, 'bad\0effort', 'x'.repeat(51)]) {
    expect((await send(path, { text: 'Work', effort })).status).toBe(400);
  }
  expect(codex.input).not.toHaveBeenCalled();
  expect((await send(path, { text: 'Work', serviceTier: 42 })).status).toBe(400);
  expect((await send(path, { text: 'Work', effort: 'high', serviceTier: 'priority' })).status).toBe(200);
  expect(codex.input).toHaveBeenCalledWith('server', 'native', 'Work', undefined, undefined, 'high', undefined, 'priority');
});

it('accepts image-only input above the old JSON body limit and retains text validation', async () => {
  const path = '/servers/server/sessions/native/input';
  const images = ['data:image/png;base64,' + Buffer.alloc(1024 * 1024).toString('base64')];
  expect((await send(path, { images })).status).toBe(200);
  expect(codex.input).toHaveBeenCalledWith('server', 'native', '', undefined, undefined, undefined, images, undefined);
  for (const text of [42, null, 'bad\0text', 'x'.repeat(200001)]) expect((await send(path, { text, images: [] })).status).toBe(400);
  codex.input.mockRejectedValueOnce(new Error('Invalid image data.'));
  expect(await (await send(path, { text: '', images: ['bad'] })).json()).toEqual({ error: 'Invalid image data.' });
});

it('preserves a saved password on edit without exposing it in any settings response', async () => {
  const fields = { name: 'Local', host: 'localhost', username: 'test', authType: 'password', port: 22 };
  const created = await (await send('/servers', { ...fields, password: 'private-test-value' })).json();
  expect(created.password).toBeUndefined(); expect(created.hasPassword).toBe(true);
  const updated = await (await send(`/servers/${created.id}`, { ...fields, name: 'Renamed', password: '' }, 'PUT')).json();
  expect(updated.password).toBeUndefined(); expect(updated.hasPassword).toBe(true);
  expect(db.getServer(created.id)?.password).toBe('private-test-value');
  expect(await (await fetch(origin + '/servers')).text()).not.toContain('private-test-value');
  expect((await send('/servers', { ...fields, port: 0 })).status).toBe(400);
});

it('limits draft Git creation to a selected absolute directory and an explicit action and base', async () => {
  const path = '/servers/connection/git/branches';
  const body = { cwd: '/repo/src', branch: 'feature/test', head: 'b'.repeat(40), fromBranch: 'main', mode: 'branch' };
  for (const patch of [{ cwd: '.' }, { mode: 'worktree' }, { mode: 'other' }, { head: undefined }, { branch: '-B' }]) {
    expect((await send(path, { ...body, ...patch })).status).toBe(400);
  }
  expect(codex.shell).not.toHaveBeenCalled();
  codex.shell.mockResolvedValue({ stdout: '\0/repo\0', stderr: '', exitCode: 0, timedOut: false, truncated: false });
  expect((await send(path, body)).status).toBe(204);
  expect(codex.shell).toHaveBeenCalledWith('connection', { cwd: '/repo/src' }, expect.stringContaining("checkout -b 'feature/test' HEAD"));
  expect(codex.create).not.toHaveBeenCalled();
  expect(codex.input).not.toHaveBeenCalled();
});

it('lists folders on the selected connection before any native session is created', async () => {
  const endpoint = origin + '/servers/connection/folders';
  codex.folders.mockResolvedValueOnce({ path: '/home/test', folders: ['project '], truncated: false });
  const home = await fetch(endpoint);
  expect(home.headers.get('cache-control')).toBe('no-store');
  expect(await home.json()).toEqual({ path: '/home/test', folders: ['project '], truncated: false });
  expect(codex.folders).toHaveBeenCalledWith('connection', '.');
  codex.folders.mockResolvedValueOnce({ path: '/home/test/project ', folders: [], truncated: false });
  expect((await fetch(endpoint + '?path=%2Fhome%2Ftest%2Fproject%20')).status).toBe(200);
  expect(codex.folders).toHaveBeenLastCalledWith('connection', '/home/test/project ');
  expect((await fetch(endpoint + '?path=../other')).status).toBe(400);
  expect(codex.folders).toHaveBeenCalledTimes(2);
  expect(codex.create).not.toHaveBeenCalled();
  expect(codex.input).not.toHaveBeenCalled();
});

it.each([{ turnId: 'first-turn' }, { turn: { id: 'first-turn' } }])('returns the native turn ID when creating a session from %j', async (result) => {
  codex.create.mockResolvedValue({ id: 'native' });
  codex.input.mockResolvedValue(result);
  const response = await send('/servers/server/sessions', { cwd: '/repo', prompt: 'Work' });
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ session: { id: 'native' }, turnId: 'first-turn' });
});

it('selects read-only login inventory while retaining legacy setup mode', async () => {
  const inventory = vi.spyOn(ToolManager.prototype, 'inventory').mockResolvedValue({ platform: 'linux-x64', tools: [] });
  try {
    for (const [query, setup, login] of [['?login=1', false, true], ['?setup=1', true, false], ['', false, false]] as const) {
      const response = await fetch(origin + '/servers/account/ai-tools' + query);
      expect(response.status).toBe(200);
      expect(inventory).toHaveBeenLastCalledWith('account', setup, login);
      expect(response.headers.get('cache-control')).toContain('no-store');
    }
  } finally { inventory.mockRestore(); }
});

it('preserves typed authentication errors on first input and later sends', async () => {
  codex.create.mockResolvedValue({ id: 'native' });
  codex.input.mockRejectedValue(new SignedOutError('Expired'));
  const created = await send('/servers/server/sessions', { cwd: '/repo', prompt: 'Work' });
  expect(created.status).toBe(201);
  expect(await created.json()).toEqual({ session: { id: 'native' }, error: 'Expired', errorCode: 'signed_out' });
  const sent = await send('/servers/server/sessions/native/input', { text: 'Work' });
  expect(sent.status).toBe(400);
  expect(await sent.json()).toEqual({ error: 'Expired', errorCode: 'signed_out' });
});

it('validates before creation and returns the created native thread when its first input fails', async () => {
  expect((await send('/servers/server/sessions', { cwd: '/repo', prompt: ' ' })).status).toBe(400);
  expect((await send('/servers/server/sessions', { cwd: 'relative', prompt: 'Work' })).status).toBe(400);
  expect(codex.create).not.toHaveBeenCalled();
  codex.create.mockResolvedValue({ id: 'native' });
  codex.input.mockRejectedValue(new Error('Connection lost; check before retrying'));
  const response = await send('/servers/server/sessions', { cwd: '/repo', prompt: 'Work' });
  expect(response.status).toBe(201);
  expect(await response.json()).toEqual({ session: { id: 'native' }, error: 'Connection lost; check before retrying' });
  expect(codex.create).toHaveBeenCalledTimes(1); expect(codex.input).toHaveBeenCalledTimes(1);

  codex.create.mockResolvedValue({ id: 'native-2' });
  codex.input.mockResolvedValue({ ok: true });
  const withMedia = await send('/servers/server/sessions', {
    cwd: '/repo', prompt: '', images: ['data:image/png;base64,AA=='],
    model: 'gpt-5', effort: 'high', serviceTier: 'fast',
  });
  expect(withMedia.status).toBe(201);
  expect(codex.input).toHaveBeenLastCalledWith('server', 'native-2', '', undefined, 'gpt-5', 'high', ['data:image/png;base64,AA=='], 'fast');
});


it('applies persistent filters and archives to monitor responses without invoking Codex mutations', async () => {
  const fields = { name: 'Local', host: 'localhost', port: 22, username: 'test', authType: 'password' as const };
  const a = db.createServer(fields); const b = db.createServer(fields);
  codex.monitor.mockReturnValue({ servers: [a, b].map((server) => ({ id: server.id, sessions: [
    { id: 'inside', cwd: '/repo/src', name: 'Inside', state: 'running' },
    { id: 'outside', cwd: '/repo-other', name: 'Outside', state: 'idle' },
  ] })) });
  const visibility = `/servers/${a.id}/visibility`;
  expect((await send(visibility, { excludedDirectories: ['/repo/'] }, 'PUT')).status).toBe(200);
  const snapshot = async () => (await (await fetch(origin + '/monitor')).json()).servers;
  expect((await snapshot())[0].sessions.map((s: any) => s.id)).toEqual(['outside']);
  expect((await snapshot())[1].sessions).toHaveLength(2);
  const archive = `/servers/${a.id}/sessions/outside/archive`;
  expect((await send(archive, { name: 'Outside', cwd: '/repo-other' })).status).toBe(200);
  expect((await snapshot())[0]).toMatchObject({ sessions: [], hasFilters: true });
  expect(await (await fetch(origin + visibility)).json()).toMatchObject({
    directories: ['/repo', '/repo-other', '/repo/src'], excludedDirectories: ['/repo'], archivedSessions: [{ id: 'outside' }],
  });
  await send(visibility, { excludedDirectories: [] }, 'PUT');
  expect((await snapshot())[0].sessions.map((s: any) => s.id)).toEqual(['inside']);
  expect((await fetch(origin + archive, { method: 'DELETE' })).status).toBe(204);
  expect((await snapshot())[0]).toMatchObject({ hasFilters: false });
  expect((await snapshot())[0].sessions).toHaveLength(2);
  expect((await send(visibility, { excludedDirectories: ['relative'] }, 'PUT')).status).toBe(400);
  expect((await fetch(origin + '/servers/missing/visibility')).status).toBe(404);
  expect(codex.sync).toHaveBeenCalledTimes(1);
  expect(codex.create).not.toHaveBeenCalled(); expect(codex.input).not.toHaveBeenCalled();
});

it('shares blocked directories across an SSH account even when a tool is unavailable', async () => {
  const fields = { name: 'Development', host: 'localhost', port: 22, username: 'test', authType: 'password' as const };
  const legacy = db.createServer({ ...fields, tool: 'codex' });
  db.setExcludedDirectories(legacy.id, ['/private']);
  const opencode = db.createServer({ ...fields, tool: 'opencode' });
  db.setExcludedDirectories(opencode.id, ['/scratch']);
  const account = db.saveSshAccount(fields, new Map([['codex', 'codex'], ['opencode', 'opencode']]));
  const other = db.createServer({ ...fields, username: 'another', tool: 'opencode' });
  const sessions = [{ id: 'hidden', cwd: '/private/sub', name: 'Hidden' }, { id: 'public', cwd: '/public', name: 'Public' }];
  const companions = [legacy, opencode, other].map(({ id }) => ({ id, state: 'connected', sessions }));
  codex.monitor.mockReturnValue({ servers: companions });
  const read = async () => (await (await fetch(origin + '/monitor')).json()).servers;
  for (const state of ['connected', 'error', 'connected']) {
    companions[1].state = state;
    const snapshot = await read();
    expect(snapshot.find((server: any) => server.id === opencode.id)).toMatchObject({ state, sessions: [sessions[1]], hasFilters: true });
    expect(snapshot.find((server: any) => server.id === other.id).sessions).toHaveLength(2);
  }
  const path = `/servers/${opencode.id}/visibility`;
  expect(await (await fetch(origin + path)).json()).toMatchObject({ directoryScope: 'account', excludedDirectories: ['/private', '/scratch'] });
  expect((await send(path, { excludedDirectories: [] }, 'PUT')).status).toBe(200);
  expect(db.getVisibility(account.id).excludedDirectories).toEqual([]);
  expect(db.getVisibility(legacy.id).excludedDirectories).toEqual([]);
});

it('shares directory rules across credential profiles for the same SSH login', async () => {
  const fields = { name: 'Dev', host: 'localhost', port: 22, username: 'test', authType: 'password' as const };
  const primary = db.saveSshAccount(fields, new Map([['codex', 'codex']]));
  const secondary = db.saveSshAccount({ ...fields, host: 'other-host', password: 'other-profile' },
    new Map([['claude', 'claude-agent-acp'], ['agy', 'agy']]));
  const otherAccount = db.saveSshAccount({ ...fields, username: 'another' }, new Map([['agy', 'agy']]));
  const otherPort = db.saveSshAccount({ ...fields, port: 2222 }, new Map([['agy', 'agy']]));
  const connections = db.listServers().filter(server => server.sshAccountId);
  const codexConnection = connections.find(server => server.tool === 'codex')!;
  const claude = connections.find(server => server.tool === 'claude')!;
  const agy = connections.find(server => server.tool === 'agy' && server.sshAccountId === secondary.id)!;
  const otherConnections = connections.filter(server => [otherAccount.id, otherPort.id].includes(server.sshAccountId!));
  const sessions = [{ id: 'inside', cwd: '/proj/src' }, { id: 'outside', cwd: '/project' }];
  codex.monitor.mockReturnValue({ servers: connections.map(({ id }) => ({
    id, sessions: id === agy.id ? [...sessions, { id: 'agy-only', cwd: '/another-project' }] : sessions,
  })) });

  db.setExcludedDirectories(primary.id, ['/proj']);
  db.setExcludedDirectories(secondary.id, ['/scratch']);
  db.updateServer(secondary.id, { host: 'LOCALHOST' });
  db.archiveSession(claude.id, { ...sessions[1], name: 'Archived only in Claude' });

  const path = `/servers/${codexConnection.id}/visibility`;
  const readMonitor = async () => (await (await fetch(origin + '/monitor')).json()).servers;
  const rows = await readMonitor();
  expect(rows.find((server: any) => server.id === claude.id)).toMatchObject({ sessions: [], hasFilters: true });
  expect(rows.find((server: any) => server.id === agy.id).sessions.map((session: any) => session.id)).toEqual(['outside', 'agy-only']);
  for (const { id } of otherConnections) expect(rows.find((server: any) => server.id === id).sessions).toHaveLength(2);
  expect(await (await fetch(origin + path)).json()).toMatchObject({
    directoryScope: 'account', excludedDirectories: ['/proj', '/scratch'],
    directories: ['/another-project', '/proj', '/proj/src', '/project', '/scratch'],
  });
  expect((await send(path, { excludedDirectories: [] }, 'PUT')).status).toBe(200);
  expect(db.getVisibility(secondary.id).excludedDirectories).toEqual([]);
  expect((await readMonitor()).find((server: any) => server.id === claude.id).sessions).toEqual([sessions[0]]);
});

it('says that it marks team sessions, also without a team or a session', async () => {
  codex.monitor.mockReturnValue({ servers: [] });
  for (const query of ['', '?local=1']) expect(await (await fetch(`${origin}/monitor${query}`)).json()).toMatchObject({ servers: [], teamSessions: true });
});

it('exposes the same simple mode preference on monitor snapshots for all browsers', async () => {
  codex.monitor.mockReturnValue({ servers: [] });
  const preference = '/preferences/simple-mode';
  expect(await (await fetch(origin + '/monitor')).json()).toMatchObject({ simpleMode: false });
  expect((await send(preference, { enabled: 'true' }, 'PUT')).status).toBe(400);
  expect(await (await send(preference, { enabled: true }, 'PUT')).json()).toEqual({ simpleMode: true });
  expect(await (await fetch(origin + '/monitor')).json()).toMatchObject({ simpleMode: true });
  expect(await (await send(preference, { enabled: false }, 'PUT')).json()).toEqual({ simpleMode: false });
});

it('merges browser pins without reviving unpins or overwriting other connections', async () => {
  codex.monitor.mockReturnValue({ servers: [] });
  const path = '/preferences/pins';
  const first = JSON.stringify(['local', 'thread']);
  const second = JSON.stringify(['peer~local', 'thread']);
  const third = JSON.stringify(['other', 'thread']);
  const change = async (key: string, pinned: boolean) => (await send(path, { key, pinned }, 'PUT')).json();
  const migrate = async (keys: string[]) => (await send(path + '/import', { keys })).json();
  expect(await migrate([first, second, first, 'bad'])).toEqual({ pinnedSessions: [first, second] });
  expect(await change(first, false)).toEqual({ pinnedSessions: [second] });
  expect(await migrate([first, third, second])).toEqual({ pinnedSessions: [second, third] });
  expect(await change(first, true)).toEqual({ pinnedSessions: [first, second, third] });
  expect(await change(second, true)).toEqual({ pinnedSessions: [first, second, third] });
  expect((await send(path, { key: 'invalid', pinned: true }, 'PUT')).status).toBe(400);
  expect((await send(path, { key: first, pinned: 'false' }, 'PUT')).status).toBe(400);
  expect(await (await fetch(origin + '/monitor')).json()).toMatchObject({ pinnedSessions: [first, second, third] });
  expect(await (await fetch(origin + '/monitor?local=1')).json()).not.toHaveProperty('pinnedSessions');
});

it('serves inert text with line anchors, images, downloads, and readable file errors', async () => {
  const path = '/servers/remote/sessions/native/file?path=src%2Ffile.ts';
  codex.file.mockResolvedValue({ path: '/remote/src/file.ts', data: Buffer.from('/*\n<script>window.bad = true</script>\n*/\nexport const x = 1;\n') });
  const response = await fetch(origin + path);
  expect(codex.file).toHaveBeenCalledWith('remote', 'native', 'src/file.ts');
  const html = await response.text();
  expect(html).toContain('id="L2"');
  expect(html).toContain('id="L5"');
  expect(html).toContain('<span class="token comment">&lt;script&gt;window.bad = true&lt;/script&gt;</span>');
  expect(html).toContain('<span class="token keyword">export</span>');
  expect(html).toContain('&lt;script&gt;');
  expect(html).not.toContain('<script>');
  expect(response.headers.get('content-security-policy')).toContain('sandbox');
  expect(response.headers.get('cache-control')).toBe('no-store');
  const large = 'const x = 1;\n'.repeat(12_000);
  codex.file.mockResolvedValue({ path: '/remote/src/file.ts', data: Buffer.from(large) });
  expect(await (await fetch(origin + path)).text()).not.toContain('<span class="token keyword">');
  codex.file.mockResolvedValue({ path: '/tmp/chart.png', data: Buffer.from([137, 80, 78, 71]) });
  const image = await fetch(origin + path);
  expect(image.headers.get('content-type')).toBe('image/png');
  expect(Buffer.from(await image.arrayBuffer())).toEqual(Buffer.from([137, 80, 78, 71]));
  codex.file.mockResolvedValue({ path: '/tmp/archive.bin', data: Buffer.from([0, 255]) });
  const download = await fetch(origin + path);
  expect(download.headers.get('content-disposition')).toContain('attachment');
  codex.file.mockRejectedValueOnce(new Error('No such file'));
  const missing = await fetch(origin + path);
  expect(missing.status).toBe(400);
  expect(await missing.text()).toContain('Cannot open file. No such file');
});

it('validates direct shell commands and never forwards them to model input', async () => {
  const path = '/servers/server/sessions/native/shell';
  for (const command of ['', '  ', 42, 'bad\0command', 'x'.repeat(32001)]) {
    expect((await send(path, { command })).status).toBe(400);
  }
  expect(codex.shell).not.toHaveBeenCalled();
  codex.shell.mockResolvedValue({ stdout: 'ok', stderr: '', exitCode: 0, timedOut: false, truncated: false });
  expect(await (await send(path, { command: 'pwd | head' })).json()).toMatchObject({ stdout: 'ok', exitCode: 0 });
  expect(codex.shell).toHaveBeenCalledWith('server', 'native', 'pwd | head');
  expect(codex.input).not.toHaveBeenCalled(); expect(codex.create).not.toHaveBeenCalled();
});


it('lists and previews session files without mutating native sessions, preserving exact path bytes', async () => {
  const path = '/servers/remote/sessions/native';
  codex.directory.mockResolvedValue({ path: '/repo', cwd: '/repo', entries: [], truncated: false });
  const listing = await fetch(origin + path + '/files');
  expect(listing.headers.get('cache-control')).toBe('no-store');
  expect(codex.directory).toHaveBeenCalledWith('remote', 'native', '.');
  expect(await listing.json()).toMatchObject({ path: '/repo', entries: [] });
  for (const query of ['?path=', '?path=a&path=b', '?path=bad%00path']) {
    expect((await fetch(origin + path + '/files' + query)).status).toBe(400);
  }
  const filename = '/repo/ 文档 #1 %.html ';
  const query = new URLSearchParams({ path: filename, view: 'preview' });
  codex.file.mockResolvedValue({ path: filename, data: Buffer.from('<script>window.bad = true</script>') });
  const preview = await fetch(origin + path + '/file?' + query);
  expect(await preview.json()).toMatchObject({ path: filename, kind: 'text', text: '<script>window.bad = true</script>' });
  expect(codex.file).toHaveBeenCalledWith('remote', 'native', filename);
  const download = await fetch(origin + path + '/file?' + new URLSearchParams({ path: filename, download: '1' }));
  expect(download.headers.get('content-disposition')).toMatch(/^attachment/);
  expect(download.headers.get('content-security-policy')).toContain('sandbox');
  codex.file.mockRejectedValueOnce(new Error('Permission denied'));
  expect(await (await fetch(origin + path + '/file?' + query)).json()).toEqual({ error: 'Cannot open file. Permission denied' });
  expect(codex.input).not.toHaveBeenCalled(); expect(codex.create).not.toHaveBeenCalled(); expect(codex.shell).not.toHaveBeenCalled();
});

it('validates and forwards ephemeral side questions without mutating main session turns', async () => {
  const path = '/servers/server/sessions/native/side-question';
  for (const body of [{ question: '' }, { question: '   ' }, { question: 42 }, { question: 'ok', history: 'bad' }, { question: 'ok', history: [{ question: '', response: 'a' }] }]) {
    expect((await send(path, body)).status).toBe(400);
  }
  expect(codex.sideQuestion).not.toHaveBeenCalled();
  codex.sideQuestion.mockResolvedValue({ response: 'Short answer', fallbackNotice: 'Answered by fallback model sonnet.' });
  const history = [{ question: 'First?', response: 'First answer.' }];
  const res = await send(path, { question: 'Second?', history });
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ response: 'Short answer', fallbackNotice: 'Answered by fallback model sonnet.' });
  expect(codex.sideQuestion).toHaveBeenCalledWith('server', 'native', 'Second?', history, expect.any(AbortSignal));
  expect(codex.input).not.toHaveBeenCalled();
});
