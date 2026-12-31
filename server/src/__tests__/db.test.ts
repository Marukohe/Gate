import { expect, it, vi } from 'vitest';
import { openSqlite } from '../sqlite.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, publicServer } from '../db.js';
import { startToolDiscovery } from '../agents/discovery.js';

it('keeps server credentials private and ignores unexpected update fields', () => {
  const db = createDb(':memory:');
  try {
    const server = db.createServer({ name: 'Test', host: 'localhost', port: 22, username: 'user', authType: 'password', password: 'secret' });
    expect(publicServer(server)).toMatchObject({ hasPassword: true });
    expect(JSON.stringify(publicServer(server))).not.toContain('secret');
    db.updateServer(server.id, { name: 'Updated', id: 'another-id' });
    expect(db.getServer(server.id)?.name).toBe('Updated');
    db.deleteServer(server.id); expect(db.listServers()).toEqual([]);
  } finally { db.close(); }
});

it('migrates server settings once and preserves legacy history when a connection is removed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-db-'));
  const file = join(dir, 'gate.db');
  try {
    const old = openSqlite(file);
    old.exec(`CREATE TABLE servers (id TEXT PRIMARY KEY, name TEXT, host TEXT, port INTEGER, username TEXT,
      authType TEXT, password TEXT, privateKeyPath TEXT, createdAt INTEGER);
      INSERT INTO servers VALUES ('existing', 'Original', 'localhost', 22, 'user', 'password', 'secret', NULL, 1);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, serverId TEXT REFERENCES servers(id));
      INSERT INTO sessions VALUES ('history', 'existing');`);
    old.close();
    const db = createDb(file);
    expect(db.getServer('existing')).toMatchObject({ name: 'Original', password: 'secret', passphrase: null, tool: 'codex', executablePath: 'codex' });
    db.deleteServer('existing'); db.close();
    const reopened = createDb(file);
    expect(reopened.listServers()).toEqual([]); reopened.close();
    const archive = openSqlite(file, { readonly: true });
    expect(archive.prepare('SELECT * FROM sessions').all()).toEqual([{ id: 'history', serverId: 'existing' }]);
    expect(archive.prepare('PRAGMA foreign_key_check').all()).toEqual([]); archive.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('upgrades saved SSH keys and keeps each profile secret only on its account row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-keys-'));
  const file = join(dir, 'gate.db');
  try {
    const old = openSqlite(file);
    old.exec(`CREATE TABLE servers (id TEXT PRIMARY KEY, name TEXT, host TEXT, port INTEGER, username TEXT,
      authType TEXT, password TEXT, privateKeyPath TEXT, tool TEXT, createdAt INTEGER);
      INSERT INTO servers VALUES ('old', 'Dev', 'box', 22, 'me', 'privateKey', '', '/key', 'codex', 1);`);
    old.close();
    let db = createDb(file);
    db.migrateSshAccounts();
    const oldTool = db.getServer('old')!;
    expect(oldTool).toMatchObject({ privateKeyPath: '/key', passphrase: null });
    const profile = { name: 'Dev', host: 'box', port: 22, username: 'me', authType: 'privateKey' as const, privateKeyPath: '/key' };
    const account = db.saveSshAccount({ ...profile, passphrase: 'locked' }, new Map([['codex', 'codex'], ['pi', 'pi']]));
    expect(account.id).not.toBe(oldTool.sshAccountId);
    expect(db.listServers().filter(s => s.tool === 'codex')).toHaveLength(1);
    const toolId = db.attachInstalledTool(account, 'agy', 'agy');
    expect(JSON.stringify(db.exportAccount(account.id))).not.toContain('locked');
    db.close();
    db = createDb(file);
    expect(db.getServer('old')!.passphrase).toBeNull();
    expect(db.getServer(toolId)!.passphrase).toBe('locked');
    expect(db.listServers().find(s => s.tool === 'pi')!.passphrase).toBe('locked');
    db.queueNewToolDiscovery(['new-tool']);
    db.updateServer(account.id, { passphrase: 'new' });
    expect(db.completeSshDiscovery(account, new Map())).toBe(false);
    expect(db.completeSshDiscovery(db.getServer(account.id)!, new Map())).toBe(true);
    expect(db.getServer(toolId)!.passphrase).toBe('new');
    db.close();
    const raw = openSqlite(file, { readonly: true });
    expect(raw.prepare("SELECT id, passphrase FROM servers WHERE passphrase <> ''").all()).toEqual([{ id: account.id, passphrase: 'new' }]);
    raw.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('persists independent session display preferences across restarts, scoped to each server', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-visibility-'));
  const file = join(dir, 'gate.db');
  let db = createDb(file);
  try {
    const fields = { name: 'Test', host: 'localhost', port: 22, username: 'user', authType: 'password' as const };
    const a = db.createServer(fields); const b = db.createServer(fields);
    db.setExcludedDirectories(a.id, ['/repo']);
    db.archiveSession(a.id, { id: 'native', name: 'Work', cwd: '/other' });
    db.archiveSession(a.id, { id: 'native', name: 'Work', cwd: '/other' });
    db.setSessionDisplayName(a.id, 'native', 'Earlier name');
    db.setSessionDisplayName(a.id, 'native', 'Display name');
    db.close(); db = createDb(file);
    expect(db.getVisibility(a.id)).toMatchObject({ excludedDirectories: ['/repo'], archivedSessions: [{ id: 'native', name: 'Work' }] });
    expect(db.getVisibility(a.id).archivedSessions).toHaveLength(1);
    expect(db.getVisibility(b.id)).toEqual({ excludedDirectories: [], archivedSessions: [] });
    expect(db.sessionDisplayNames(a.id)).toEqual(new Map([['native', 'Display name']]));
    expect(db.sessionDisplayName(b.id, 'native')).toBeUndefined();
    db.setExcludedDirectories(a.id, []);
    expect(db.getVisibility(a.id).archivedSessions).toHaveLength(1);
    db.restoreSession(a.id, 'native');
    db.close(); db = createDb(file);
    expect(db.getVisibility(a.id)).toEqual({ excludedDirectories: [], archivedSessions: [] });
    db.setExcludedDirectories(a.id, ['/repo']); db.archiveSession(a.id, { id: 'native', name: 'Work', cwd: '/other' });
    db.deleteServer(a.id);
    expect(db.getVisibility(a.id)).toEqual({ excludedDirectories: [], archivedSessions: [] });
    expect(db.sessionDisplayNames(a.id).size).toBe(0);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('adopts legacy tools by exact SSH credentials and keeps discovery pending across restarts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-ssh-migration-'));
  const file = join(dir, 'gate.db');
  let db = createDb(file);
  try {
    const ssh = { name: 'Dev', host: 'example.test', port: 22, username: 'dev', authType: 'password' as const, password: 'first' };
    const account = db.saveSshAccount(ssh, new Map());
    const codex = db.createServer({ ...ssh, tool: 'codex', executablePath: '/opt/codex', defaultWorkingDir: '/repo' });
    const duplicate = db.createServer({ ...ssh, tool: 'codex', executablePath: '/opt/other-codex' });
    const agy = db.createServer({ ...ssh, password: 'second', tool: 'agy', executablePath: '/opt/agy' });
    db.setExcludedDirectories(codex.id, ['/excluded']);
    db.archiveSession(codex.id, { id: 'archived', name: 'Past work', cwd: '/repo' });
    db.setSessionDisplayName(agy.id, 'native', 'Named session');

    db.migrateSshAccounts();
    db.close();
    db = createDb(file);
    db.migrateSshAccounts();
    const pending = db.pendingSshDiscovery();
    expect(pending).toHaveLength(2);
    const second = pending.find(({ id }) => id !== account.id)!;
    expect(second.password).toBe('second');
    expect(db.getServer(codex.id)).toMatchObject({ sshAccountId: account.id, executablePath: '/opt/codex', defaultWorkingDir: '/repo' });
    expect(db.getServer(duplicate.id)).toMatchObject({ sshAccountId: null, executablePath: '/opt/other-codex' });
    expect(db.getServer(agy.id)).toMatchObject({ sshAccountId: second.id, password: 'second', executablePath: '/opt/agy' });
    expect(db.getVisibility(codex.id)).toMatchObject({ excludedDirectories: ['/excluded'], archivedSessions: [{ id: 'archived' }] });
    expect(db.sessionDisplayName(agy.id, 'native')).toBe('Named session');

    const tools = new Map([['codex', 'codex'], ['agy', 'agy'], ['pi', 'pi'], ['opencode', 'opencode']]);
    expect(db.completeSshDiscovery({ ...second, password: 'old' }, tools)).toBe(false);
    for (const scanned of pending) expect(db.completeSshDiscovery(scanned, tools)).toBe(true);
    expect(db.listServers().map(({ tool }) => tool).sort()).toEqual(['agy', 'codex', 'codex', 'opencode', 'pi', 'ssh', 'ssh']);
    db.migrateSshAccounts();
    expect(db.pendingSshDiscovery()).toEqual([]);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('retries failed migration discovery while a reachable SSH account gets its tools immediately', async () => {
  const db = createDb(':memory:');
  const ssh = { name: 'Dev', port: 22, username: 'dev', authType: 'privateKey' as const, privateKeyPath: '/key' };
  db.createServer({ ...ssh, host: 'online.test', tool: 'codex' });
  db.createServer({ ...ssh, host: 'offline.test', tool: 'codex' });
  db.migrateSshAccounts();
  const agents = { sync: vi.fn(), tools: () => [{ id: 'pi', executable: 'pi', name: 'Pi', description: '' }] };
  let online = false;
  const discover = vi.fn(async ({ host }: { host: string }) => {
    if (host === 'offline.test' && !online) throw new Error('Connection refused');
    return ['pi'];
  });
  vi.useFakeTimers();
  const stop = startToolDiscovery(db, agents, discover);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(db.pendingSshDiscovery().map(({ host }) => host)).toEqual(['offline.test']);
    expect(db.listServers().filter(({ tool }) => tool === 'pi').map(({ host }) => host)).toEqual(['online.test']);
    online = true;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(db.pendingSshDiscovery()).toEqual([]);
    expect(db.listServers().filter(({ tool }) => tool === 'pi').map(({ host }) => host).sort()).toEqual(['offline.test', 'online.test']);
    expect(discover).toHaveBeenCalledTimes(3);
  } finally { stop(); vi.useRealTimers(); db.close(); }
});

it('probes saved SSH accounts again when a tool is added to the registry', () => {
  const db = createDb(':memory:');
  try {
    const settings = { name: 'Dev', host: 'dev.example', port: 22, username: 'dev', authType: 'privateKey' as const, privateKeyPath: '/key' };
    const existing = new Map([['codex', '/opt/codex']]);
    const account = db.saveSshAccount(settings, existing);
    const codex = db.listServers().find(({ tool }) => tool === 'codex')!;
    db.queueNewToolDiscovery(['codex']);
    expect(db.pendingSshDiscovery().map(({ id }) => id)).toEqual([account.id]);
    expect(db.completeSshDiscovery(account, existing)).toBe(true);
    db.queueNewToolDiscovery(['codex']);
    expect(db.pendingSshDiscovery()).toEqual([]);
    db.queueNewToolDiscovery(['codex', 'claude']);
    expect(db.pendingSshDiscovery().map(({ id }) => id)).toEqual([account.id]);
    expect(db.completeSshDiscovery(account, new Map([['codex', 'codex'], ['claude', 'claude-agent-acp']]))).toBe(true);
    expect(db.getServer(codex.id)?.executablePath).toBe('/opt/codex');
    expect(db.listServers().find(({ tool }) => tool === 'claude')).toMatchObject({
      executablePath: 'claude-agent-acp', sshAccountId: account.id,
    });
  } finally { db.close(); }
});

it('creates one local account for an account Gate and queues its tool discovery', async () => {
  const db = createDb(':memory:');
  try {
    const account = db.ensureLocalAccount('host', 'me');
    expect(account).toMatchObject({ tool: 'ssh', authType: 'local', host: 'localhost', username: 'me' });
    expect(db.ensureLocalAccount('renamed', 'me').id).toBe(account.id);
    expect(db.pendingSshDiscovery().map(({ id }) => id)).toEqual([account.id]);
    const synced = vi.fn();
    const stop = startToolDiscovery(db, { tools: () => [{ id: 'codex', name: 'Codex', executable: 'codex', description: '' }], sync: synced },
      async (settings) => { expect(settings.authType).toBe('local'); return ['codex']; });
    await vi.waitFor(() => expect(synced).toHaveBeenCalled());
    stop();
    expect(db.listServers().find((server) => server.tool === 'codex')).toMatchObject({ authType: 'local', sshAccountId: account.id });
  } finally { db.close(); }
});
