import { randomUUID } from 'node:crypto';
import { openSqlite } from './sqlite.js';
import { migrateDatabase, SERVER_FIELDS } from './db-migrations.js';
import { createAccountGateStore } from './account/store.js';
import { createSessionSettingsStore } from './agents/sdk/settings-store.js';
import { adoptAccount, exportAccount, finishAdoption, type AdoptionBundle } from './account/adoption.js';
import { createTodoStore } from './todo-store.js';
import { createTeamStore } from './teams/store.js';
import type { Server, PublicServer, VisibilitySettings, ArchivedSession, Gateway, ScheduleSettings, ScheduledPrompt } from './types.js';
export type { Server } from './types.js';
export const publicServer = ({ password, passphrase, ...server }: Server): PublicServer =>
  ({ ...server, hasPassword: !!password, hasPassphrase: !!passphrase });
const sshSettings = ({ name, host, port, username, authType, password, privateKeyPath, passphrase }: Server) =>
  ({ name, host, port, username, authType, password, privateKeyPath, passphrase });
type SshSettings = Pick<Server, keyof ReturnType<typeof sshSettings>>;
const sshEndpoint = ({ host, port, username }: SshSettings) => JSON.stringify([host.toLowerCase(), port ?? 22, username]);
const sshProfile = (settings: SshSettings) =>
  JSON.stringify([sshEndpoint(settings), settings.authType, settings.password || '', settings.privateKeyPath || '', settings.passphrase || '']);
export type Database = ReturnType<typeof createDb>;
export type GatewayConnection = Gateway & { instanceId: string; token: string };

export function createDb(file: string) {
  const db = openSqlite(file);
  const instanceId = migrateDatabase(db);
  const readSimpleMode = db.prepare('SELECT simpleMode FROM gate_preferences WHERE singleton = 1');
  const saveSimpleMode = db.prepare(`INSERT INTO gate_preferences (singleton, simpleMode) VALUES (1, ?)
    ON CONFLICT(singleton) DO UPDATE SET simpleMode = excluded.simpleMode`);
  const readPins = db.prepare('SELECT sessionKey FROM session_pins WHERE pinned = 1 ORDER BY position DESC');
  const savePin = db.prepare(`INSERT INTO session_pins (sessionKey, pinned) VALUES (?, ?)
    ON CONFLICT(sessionKey) DO UPDATE SET pinned = excluded.pinned, position = excluded.position
    WHERE pinned <> excluded.pinned`);
  // Append unseen browser pins in their original order, behind existing Gate pins.
  const importPin = db.prepare(`INSERT OR IGNORE INTO session_pins (position, sessionKey, pinned)
    VALUES ((SELECT COALESCE(MIN(position), 0) - 1 FROM session_pins), ?, 1)`);
  const fields = SERVER_FIELDS;
  const serverFields = [...fields, 'sshAccountId'] as const;
  const selectServerById = db.prepare('SELECT * FROM servers WHERE id = ?');
  const selectAllServers = db.prepare('SELECT * FROM servers ORDER BY createdAt DESC, rowid DESC');
  const insertServerStmt = db.prepare(`INSERT INTO servers (id, createdAt, ${serverFields.join(', ')}) VALUES (${Array(serverFields.length + 2).fill('?').join(', ')})`);
  const deleteServerById = db.prepare('DELETE FROM servers WHERE id = ?');
  const rawServer = (id: string) => (selectServerById.get(id) ?? undefined) as Server | undefined;
  const inheritSsh = (server: Server, accounts?: Map<string, Server>) => {
    const account = server.sshAccountId ? (accounts ? accounts.get(server.sshAccountId) : rawServer(server.sshAccountId)) : undefined;
    return account ? { ...server, ...sshSettings(account) } : server;
  };
  const monitorAccounts = db.prepare("SELECT id, name, host, port, username, createdAt FROM servers WHERE tool = 'ssh' ORDER BY createdAt DESC, rowid DESC");
  const visibilityAccounts = db.prepare(`SELECT id FROM servers
    WHERE tool = 'ssh' AND host = ? COLLATE NOCASE AND COALESCE(port, 22) = ? AND username = ?
    ORDER BY id`);
  const directoryRules = db.prepare(`SELECT excludedDirectories FROM monitor_preferences
    WHERE serverId = ? OR serverId IN (SELECT id FROM servers WHERE sshAccountId = ?)`);
  const saveDirectoryRules = db.prepare(`INSERT INTO monitor_preferences (serverId, excludedDirectories) VALUES (?, ?)
    ON CONFLICT(serverId) DO UPDATE SET excludedDirectories = excluded.excludedDirectories`);
  const clearToolRules = db.prepare('DELETE FROM monitor_preferences WHERE serverId IN (SELECT id FROM servers WHERE sshAccountId = ?)');
  const archives = db.prepare('SELECT sessionId AS id, name, cwd, archivedAt FROM session_archives WHERE serverId = ? ORDER BY archivedAt DESC');
  const insertArchive = db.prepare(`INSERT INTO session_archives (serverId, sessionId, name, cwd, archivedAt) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(serverId, sessionId) DO NOTHING`);
  const deleteArchive = db.prepare('DELETE FROM session_archives WHERE serverId = ? AND sessionId = ?');
  const displayNames = db.prepare('SELECT sessionId, name FROM session_display_names WHERE serverId = ?');
  const selectDisplayName = db.prepare('SELECT name FROM session_display_names WHERE serverId = ? AND sessionId = ?');
  const deleteDisplayName = db.prepare('DELETE FROM session_display_names WHERE serverId = ? AND sessionId = ?');
  const upsertDisplayName = db.prepare(`INSERT INTO session_display_names (serverId, sessionId, name) VALUES (?, ?, ?)
    ON CONFLICT(serverId, sessionId) DO UPDATE SET name = excluded.name`);
  const selectSchedules = db.prepare('SELECT * FROM scheduled_prompts ORDER BY nextRunAt IS NULL, nextRunAt, rowid DESC');
  const selectScheduleById = db.prepare('SELECT * FROM scheduled_prompts WHERE serverId = ? AND id = ?');
  const insertScheduleStmt = db.prepare(`INSERT INTO scheduled_prompts (id, serverId, cwd, prompt, time, timeZone, weekday, nextRunAt, sessionId, intervalSeconds)
    VALUES (@id, @serverId, @cwd, @prompt, @time, @timeZone, @weekday, @nextRunAt, @sessionId, @intervalSeconds) RETURNING *`);
  const updateScheduleStmt = db.prepare(`UPDATE scheduled_prompts SET cwd = @cwd, prompt = @prompt, time = @time, timeZone = @timeZone,
    weekday = @weekday, intervalSeconds = @intervalSeconds, nextRunAt = @nextRunAt
    WHERE id = @id AND serverId = @serverId RETURNING *`);
  const deleteScheduleStmt = db.prepare('DELETE FROM scheduled_prompts WHERE serverId = ? AND id = ?');
  const selectDueSchedules = db.prepare('SELECT * FROM scheduled_prompts WHERE nextRunAt <= ? ORDER BY nextRunAt LIMIT 32');
  const selectNextScheduleAt = db.prepare('SELECT MIN(nextRunAt) AS nextRunAt FROM scheduled_prompts WHERE nextRunAt IS NOT NULL');
  const advanceScheduleStmt = db.prepare('UPDATE scheduled_prompts SET nextRunAt = ? WHERE id = ? AND nextRunAt = ?');
  const claimScheduleStmt = db.prepare(`UPDATE scheduled_prompts SET nextRunAt = ?, lastRunAt = ?,
    lastSessionId = CASE WHEN intervalSeconds IS NULL THEN NULL ELSE lastSessionId END,
    lastStatus = 'submitting', lastError = NULL WHERE id = ? AND nextRunAt = ?`);
  const recordScheduleStmt = db.prepare(`UPDATE scheduled_prompts SET lastSessionId = ?, lastStatus = ?, lastError = ? WHERE id = ? AND lastRunAt = ?`);
  const selectGateways = db.prepare('SELECT * FROM gateways ORDER BY name, id');
  const upsertGatewayStmt = db.prepare(`INSERT INTO gateways (id, name, url, instanceId, token) VALUES (@id, @name, @url, @instanceId, @token)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, url = excluded.url, token = excluded.token`);
  const deleteGatewayStmt = db.prepare('DELETE FROM gateways WHERE id = ?');

  // Read-through caches for hot monitor queries; invalidated on every write.
  let monitorRev = 1;
  let nextScheduleAt: number | null | undefined;
  const invalidateSchedules = () => { nextScheduleAt = undefined; };
  const todos = createTodoStore(db);
  const teams = createTeamStore(db, () => monitorRev++);
  let simpleModeCache: boolean | undefined;
  let pinsCache: string[] | undefined;
  let accountsCache: Pick<Server, 'id' | 'name' | 'host' | 'port' | 'username' | 'createdAt'>[] | undefined;
  let hostedLocalAccountId: string | undefined;
  const visibilityOwnersCache = new Map<string, string[]>();
  const visibilityCache = new Map<string, { settings: VisibilitySettings; archivedIds: ReadonlySet<string> }>();
  const displayNamesCache = new Map<string, Map<string, string>>();
  const invalidateServers = () => {
    monitorRev++;
    accountsCache = undefined;
    visibilityOwnersCache.clear();
    visibilityCache.clear();
    displayNamesCache.clear();
  };
  const visibilityOwners = (id: string) => {
    let owners = visibilityOwnersCache.get(id);
    if (owners) return owners;
    const server = rawServer(id);
    const account = server?.sshAccountId ? rawServer(server.sshAccountId) : server?.tool === 'ssh' ? server : undefined;
    // Several credential profiles can connect as the same user on the same endpoint.
    owners = account ? (visibilityAccounts.all(account.host, account.port ?? 22, account.username) as { id: string }[])
      .map(({ id }) => id) : [id];
    if (!owners.length) owners = [id];
    for (const owner of owners) visibilityOwnersCache.set(owner, owners);
    visibilityOwnersCache.set(id, owners);
    return owners;
  };
  const cachedVisibility = (serverId: string) => {
    let entry = visibilityCache.get(serverId);
    if (!entry) {
      // Retain exclusions saved under any matching profile or legacy tool until the next save.
      const rows = visibilityOwners(serverId).flatMap(owner =>
        directoryRules.all(owner, owner) as { excludedDirectories: string }[]);
      const directories = rows.length ? [...new Set(rows.flatMap(row => JSON.parse(row.excludedDirectories) as string[]))].sort() : [];
      const archivedSessions = archives.all(serverId) as ArchivedSession[];
      const settings: VisibilitySettings = { excludedDirectories: directories, archivedSessions };
      entry = { settings, archivedIds: new Set(archivedSessions.map(s => s.id)) };
      visibilityCache.set(serverId, entry);
    }
    return entry;
  };

  const store = {
    instanceId,
    monitorVersion: () => monitorRev,
    simpleMode: () => {
      if (simpleModeCache === undefined) simpleModeCache = (readSimpleMode.get() as { simpleMode: number } | undefined)?.simpleMode === 1;
      return simpleModeCache;
    },
    setSimpleMode: (enabled: boolean) => { saveSimpleMode.run(Number(enabled)); simpleModeCache = enabled; monitorRev++; },
    pinnedSessions: () => {
      if (pinsCache === undefined) pinsCache = (readPins.all() as { sessionKey: string }[]).map(row => row.sessionKey);
      return pinsCache;
    },
    setSessionPin: (key: string, pinned: boolean) => { savePin.run(key, Number(pinned)); pinsCache = undefined; monitorRev++; },
    importSessionPins(keys: string[]) {
      db.transaction(() => {
        for (const key of keys) importPin.run(key);
      })();
      pinsCache = undefined;
      monitorRev++;
    },
    todos,
    teams,
    accountGates: createAccountGateStore(db),
    sessionSettings: createSessionSettingsStore(db),
    // A Gate runs native tools only for its own hosted local account (when GATE_ACCOUNT=1);
    // every saved SSH or local-machine account on a parent Gate is served by its account Gate.
    hostedLocalAccountId: () => hostedLocalAccountId,
    agentServers() {
      if (!hostedLocalAccountId) return [];
      return store.listServers().filter((server) => server.tool !== 'ssh' && server.sshAccountId === hostedLocalAccountId);
    },
    exportAccount: (accountId: string) => exportAccount(db, accountId),
    adoptAccount(bundle: AdoptionBundle) {
      const account = hostedLocalAccountId ? store.getServer(hostedLocalAccountId) : undefined;
      if (!account) throw new Error('This Gate does not host an SSH account.');
      adoptAccount(db, account, bundle);
      invalidateServers();
      invalidateSchedules();
      todos.invalidate();
    },
    finishAdoption(accountId: string, ids: string[]) {
      finishAdoption(db, ids);
      store.accountGates.markAdopted(accountId);
      invalidateSchedules();
      todos.invalidate();
    },
    schedules: {
      list: () => selectSchedules.all() as ScheduledPrompt[],
      get: (serverId: string, id: string) => selectScheduleById.get(serverId, id) as ScheduledPrompt | null ?? undefined,
      create(serverId: string, settings: ScheduleSettings, nextRunAt: number, sessionId: string | null = null) {
        invalidateSchedules();
        return insertScheduleStmt.get({ id: randomUUID(), serverId, ...settings, intervalSeconds: settings.intervalSeconds ?? null, nextRunAt, sessionId }) as ScheduledPrompt;
      },
      update(serverId: string, id: string, settings: ScheduleSettings, nextRunAt: number | null) {
        invalidateSchedules();
        return updateScheduleStmt.get({ ...settings, intervalSeconds: settings.intervalSeconds ?? null, serverId, id, nextRunAt }) as ScheduledPrompt | null ?? undefined;
      },
      remove: (serverId: string, id: string) => { invalidateSchedules(); return deleteScheduleStmt.run(serverId, id); },
      due: (now: number) => {
        if (nextScheduleAt === null || (nextScheduleAt !== undefined && now < nextScheduleAt)) {
          return [] as (ScheduledPrompt & { nextRunAt: number })[];
        }
        const rows = selectDueSchedules.all(now) as (ScheduledPrompt & { nextRunAt: number })[];
        if (!rows.length) {
          const row = selectNextScheduleAt.get() as { nextRunAt: number | null } | undefined;
          nextScheduleAt = row?.nextRunAt ?? null;
        }
        return rows;
      },
      advance(id: string, dueAt: number, nextRunAt: number) {
        invalidateSchedules();
        advanceScheduleStmt.run(nextRunAt, id, dueAt);
      },
      claim(id: string, dueAt: number, nextRunAt: number) {
        invalidateSchedules();
        return claimScheduleStmt.run(nextRunAt, dueAt, id, dueAt).changes === 1;
      },
      record(id: string, dueAt: number, sessionId: string | null, status: ScheduledPrompt['lastStatus'], error: string | null) {
        recordScheduleStmt.run(sessionId, status, error, id, dueAt);
      },
    },
    listGateways: () => selectGateways.all() as GatewayConnection[],
    saveGateway(gateway: GatewayConnection) { upsertGatewayStmt.run(gateway); },
    deleteGateway(id: string) { deleteGatewayStmt.run(id); },
    monitorAccounts: () => {
      if (accountsCache === undefined) accountsCache = monitorAccounts.all() as Pick<Server, 'id' | 'name' | 'host' | 'port' | 'username' | 'createdAt'>[];
      return accountsCache;
    },
    visibilityOwner: (id: string) => visibilityOwners(id)[0],
    cachedVisibility,
    getVisibility(serverId: string): VisibilitySettings {
      return cachedVisibility(serverId).settings;
    },
    setExcludedDirectories(serverId: string, directories: string[]) {
      db.transaction(() => {
        const json = JSON.stringify(directories);
        for (const owner of visibilityOwners(serverId)) {
          saveDirectoryRules.run(owner, json);
          clearToolRules.run(owner);
        }
      }).immediate();
      visibilityCache.clear();
      monitorRev++;
    },
    archiveSession(serverId: string, session: Pick<ArchivedSession, 'id' | 'name' | 'cwd'>) {
      insertArchive.run(serverId, session.id, session.name, session.cwd, Date.now());
      visibilityCache.delete(serverId);
      monitorRev++;
    },
    restoreSession(serverId: string, id: string) {
      deleteArchive.run(serverId, id);
      visibilityCache.delete(serverId);
      monitorRev++;
    },
    sessionDisplayNames(serverId: string) {
      let map = displayNamesCache.get(serverId);
      if (!map) {
        const rows = displayNames.all(serverId) as { sessionId: string; name: string }[];
        map = new Map(rows.map(({ sessionId, name }) => [sessionId, name]));
        displayNamesCache.set(serverId, map);
      }
      return map;
    },
    sessionDisplayName(serverId: string, sessionId: string) {
      const cached = displayNamesCache.get(serverId);
      if (cached) return cached.get(sessionId);
      const row = selectDisplayName.get(serverId, sessionId) as { name: string } | undefined;
      return row?.name;
    },
    setSessionDisplayName(serverId: string, sessionId: string, name: string | null) {
      if (name === null) deleteDisplayName.run(serverId, sessionId);
      else upsertDisplayName.run(serverId, sessionId, name);
      displayNamesCache.delete(serverId);
      monitorRev++;
    },
    listServers: () => {
      const all = selectAllServers.all() as Server[];
      const accounts = new Map<string, Server>();
      for (let i = 0; i < all.length; i++) if (all[i].tool === 'ssh') accounts.set(all[i].id, all[i]);
      return all.map((server) => inheritSsh(server, accounts));
    },
    getServer(id: string) { const server = rawServer(id); return server && inheritSsh(server); },
    createServer(input: Omit<Server, 'id' | 'createdAt'>): Server {
      const server = { ...input, tool: input.tool || 'codex', executablePath: input.executablePath || input.codexPath,
        id: randomUUID(), createdAt: Date.now() };
      insertServerStmt.run(server.id, server.createdAt, ...serverFields.map((f) => server[f] ?? null));
      invalidateServers();
      return server;
    },
    updateServer(id: string, input: Partial<Server>) {
      const changed = fields.filter((field) => input[field] !== undefined);
      if (changed.length) {
        db.prepare(`UPDATE servers SET ${changed.map((field) => `${field} = ?`).join(', ')} WHERE id = ?`)
          .run(...changed.map((field) => input[field] ?? null), id);
        invalidateServers();
      }
    },
    deleteServer: (id: string) => { deleteServerById.run(id); invalidateServers(); invalidateSchedules(); todos.invalidate(); },
    close: () => { db.close(); },
  };

  const attach = db.prepare("UPDATE servers SET sshAccountId = ?, password = '', privateKeyPath = '', passphrase = '' WHERE id = ?");
  const queueDiscovery = db.prepare('INSERT OR IGNORE INTO ssh_discovery_pending (accountId) VALUES (?)');
  const finishDiscovery = db.prepare('DELETE FROM ssh_discovery_pending WHERE accountId = ?');
  function attachLegacyTools(account: Server, servers: Server[]) {
    const tools = new Set(servers.filter((server) => server.sshAccountId === account.id).map((server) => server.tool));
    const profile = sshProfile(account);
    let attached = false;
    // Prefer the oldest record per tool. Additional legacy connections keep their independent executable settings.
    for (const server of [...servers].reverse()) {
      if (server.tool === 'ssh' || server.sshAccountId || tools.has(server.tool) || sshProfile(server) !== profile) continue;
      attach.run(account.id, server.id);
      tools.add(server.tool);
      attached = true;
    }
    if (attached) invalidateServers();
    return attached;
  }

  function addDiscoveredTools(account: Server, executables: Map<string, string>, explicit = new Set<string>()) {
    const endpoint = sshEndpoint(account);
    // Distinct saved credentials for the same SSH user can reach the same native sessions.
    const servers = store.listServers();
    const connected = new Set(servers.filter((server) => sshEndpoint(server) === endpoint).map((server) => server.tool));
    const attached = new Set(servers.filter((server) => server.sshAccountId === account.id).map((server) => server.tool));
    for (const [tool, executablePath] of executables) {
      if (!attached.has(tool) && (!connected.has(tool) || explicit.has(tool))) {
        store.createServer({ ...sshSettings(account), password: '', privateKeyPath: '', passphrase: '',
          tool, executablePath, sshAccountId: account.id });
      }
    }
  }

  return {
    ...store,
    migrateSshAccounts() {
      db.transaction(() => {
        const servers = store.listServers();
        const accounts = new Map(servers.filter((server) => server.tool === 'ssh').map((server) => [sshProfile(server), server]));
        const legacyProfiles = new Map(servers.filter((server) => server.tool !== 'ssh' && !server.sshAccountId)
          .map((server) => [sshProfile(server), server]));
        for (const [profile, legacy] of legacyProfiles) {
          const account = accounts.get(profile) ?? store.createServer({ ...sshSettings(legacy), tool: 'ssh' });
          if (attachLegacyTools(account, servers)) queueDiscovery.run(account.id);
        }
      }).immediate();
    },
    // An account Gate hosts its own user's tools. Create that local account once and let discovery add the tools.
    ensureLocalAccount(name: string, username: string) {
      return db.transaction(() => {
        const existing = store.listServers().find((server) => server.tool === 'ssh' && server.authType === 'local');
        if (existing) {
          hostedLocalAccountId = existing.id;
          return existing;
        }
        const account = store.createServer({ name, host: 'localhost', port: 0, username, authType: 'local', tool: 'ssh' });
        hostedLocalAccountId = account.id;
        queueDiscovery.run(account.id);
        return account;
      }).immediate();
    },
    pendingSshDiscovery: () => db.prepare('SELECT servers.* FROM ssh_discovery_pending JOIN servers ON servers.id = accountId')
      .all() as Server[],
    queueNewToolDiscovery(toolIds: readonly string[]) {
      db.transaction(() => {
        const register = db.prepare('INSERT OR IGNORE INTO ssh_discovery_tools (toolId) VALUES (?)');
        const added = toolIds.map((id) => register.run(id)).some(({ changes }) => changes > 0);
        if (added) db.prepare("INSERT OR IGNORE INTO ssh_discovery_pending SELECT id FROM servers WHERE tool = 'ssh'").run();
      }).immediate();
    },
    attachInstalledTool(scanned: Server, tool: string, path: string, previous?: Server) {
      return db.transaction(() => {
        const account = rawServer(scanned.id);
        if (account?.tool !== 'ssh' || sshProfile(account) !== sshProfile(scanned)) {
          throw new Error('SSH account changed. Check tools again.');
        }
        const current = store.listServers().find(s => s.tool === tool && s.sshAccountId === account.id);
        if (current?.id !== previous?.id || current?.executablePath !== previous?.executablePath) {
          throw new Error('Tool settings changed. Check tools again.');
        }
        if (current) {
          store.updateServer(current.id, { executablePath: path });
          return current.id;
        }
        return store.createServer({ ...sshSettings(account), password: '', privateKeyPath: '', passphrase: '',
          tool, executablePath: path, sshAccountId: account.id }).id;
      }).immediate();
    },
    completeSshDiscovery(scanned: Server, executables: Map<string, string>) {
      return db.transaction(() => {
        const account = rawServer(scanned.id);
        if (account?.tool !== 'ssh' || sshProfile(account) !== sshProfile(scanned) || !finishDiscovery.run(scanned.id).changes) return false;
        addDiscoveredTools(account, executables);
        return true;
      }).immediate();
    },
    saveSshAccount(
      settings: SshSettings,
      executables: Map<string, string>,
      accountId?: string,
      overrides = new Map<string, string>(),
      explicit = new Set<string>(),
    ) {
      return db.transaction(() => {
        const servers = store.listServers();
        const profile = sshProfile(settings);
        if (accountId && rawServer(accountId)?.tool !== 'ssh') throw new Error('Server no longer exists');
        if (servers.some((server) => server.tool === 'ssh' && server.id !== accountId && sshProfile(server) === profile)) {
          throw new Error(settings.authType === 'local'
            ? 'This machine is already in Gate. Edit it from the sidebar.'
            : 'This SSH account is already in Gate. Edit it from the sidebar.');
        }
        const account = accountId ? rawServer(accountId)! : store.createServer({ ...settings, tool: 'ssh' });
        store.updateServer(account.id, settings);
        const updated = { ...account, ...settings };
        attachLegacyTools(updated, servers);
        addDiscoveredTools(updated, executables, explicit);
        for (const [id, executablePath] of overrides) {
          if (rawServer(id)?.sshAccountId === account.id) store.updateServer(id, { executablePath });
        }
        finishDiscovery.run(account.id);
        return store.getServer(account.id)!;
      }).immediate();
    },
  };
}
