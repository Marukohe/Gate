// Moving an SSH account's connections to its account Gate. The bundle keeps connection IDs, so browser
// drafts, pins and cached history still match. Only data keyed by those IDs travels with it.
import type { GateSqlite } from '../sqlite.js';
import type { Server } from '../types.js';

export interface AdoptionBundle {
  connections: Pick<Server, 'id' | 'name' | 'tool' | 'executablePath' | 'defaultWorkingDir' | 'createdAt'>[];
  excludedDirectories: string[];
  archives: { serverId: string; sessionId: string; name: string; cwd: string; archivedAt: number }[];
  displayNames: { serverId: string; sessionId: string; name: string }[];
  schedules: Record<string, unknown>[];
  todos: { serverId: string; sessionId: string; prompt: string; images?: string | null; status: string; turnId: string | null; error: string | null }[];
}

const scheduleColumns = ['id', 'serverId', 'cwd', 'prompt', 'time', 'timeZone', 'weekday', 'nextRunAt', 'lastRunAt',
  'lastSessionId', 'lastStatus', 'lastError', 'sessionId', 'intervalSeconds'] as const;
const identifier = /^[A-Za-z0-9_-]{1,128}$/;

export function exportAccount(db: GateSqlite, accountId: string): AdoptionBundle {
  const connections = db.prepare(`SELECT id, name, tool, executablePath, defaultWorkingDir, createdAt FROM servers
    WHERE sshAccountId = ? AND tool <> 'ssh' ORDER BY createdAt`).all(accountId) as AdoptionBundle['connections'];
  const ids = connections.map(({ id }) => id);
  const inIds = (table: string, columns: string, order = '') => ids.length
    ? db.prepare(`SELECT ${columns} FROM ${table} WHERE serverId IN (${ids.map(() => '?').join(',')}) ${order}`).all(...ids) : [];
  const rules = db.prepare(`SELECT excludedDirectories FROM monitor_preferences WHERE serverId = ? OR serverId IN
    (SELECT id FROM servers WHERE sshAccountId = ?)`).all(accountId, accountId) as { excludedDirectories: string }[];
  const excludedDirectories = [...new Set(rules.flatMap(({ excludedDirectories }) => {
    try { const list = JSON.parse(excludedDirectories); return Array.isArray(list) ? list.filter((path) => typeof path === 'string') : []; }
    catch { return []; }
  }))];
  return {
    connections, excludedDirectories,
    archives: inIds('session_archives', 'serverId, sessionId, name, cwd, archivedAt') as AdoptionBundle['archives'],
    displayNames: inIds('session_display_names', 'serverId, sessionId, name') as AdoptionBundle['displayNames'],
    schedules: inIds('scheduled_prompts', scheduleColumns.join(', ')) as Record<string, unknown>[],
    // Only settled or waiting todos move; the parent refuses to migrate while a turn is active.
    todos: inIds('session_todos', 'serverId, sessionId, prompt, images, status, turnId, error', 'ORDER BY id') as AdoptionBundle['todos'],
  };
}

// Runs on the account Gate. Existing rows win, so retrying an interrupted adoption never duplicates data.
export function adoptAccount(db: GateSqlite, account: Server, bundle: AdoptionBundle) {
  if (!Array.isArray(bundle?.connections) || bundle.connections.some((c) => !identifier.test(String(c?.id)) || typeof c.tool !== 'string')) {
    throw new Error('Invalid adoption bundle.');
  }
  const ids = new Set(bundle.connections.map(({ id }) => id));
  const owned = (row: { serverId?: unknown }) => ids.has(String(row?.serverId));
  db.transaction(() => {
    const existing = db.prepare("SELECT id, tool FROM servers WHERE sshAccountId = ? AND tool <> 'ssh'").all(account.id) as { id: string; tool: string }[];
    const hasData = db.prepare(`SELECT 1 FROM servers s WHERE s.id = ? AND (
      EXISTS (SELECT 1 FROM session_archives WHERE serverId = s.id) OR EXISTS (SELECT 1 FROM session_display_names WHERE serverId = s.id) OR
      EXISTS (SELECT 1 FROM scheduled_prompts WHERE serverId = s.id) OR EXISTS (SELECT 1 FROM session_todos WHERE serverId = s.id))`);
    const remove = db.prepare('DELETE FROM servers WHERE id = ?');
    const insert = db.prepare(`INSERT OR IGNORE INTO servers (id, name, host, port, username, authType, password, privateKeyPath,
      defaultWorkingDir, tool, executablePath, sshAccountId, createdAt) VALUES (?, ?, ?, ?, ?, 'local', '', '', ?, ?, ?, ?, ?)`);
    for (const connection of bundle.connections) {
      // Replace a connection this Gate discovered on its own for the same tool, unless it already holds data.
      for (const found of existing) if (found.tool === connection.tool && found.id !== connection.id && !hasData.get(found.id)) remove.run(found.id);
      insert.run(connection.id, String(connection.name ?? account.name), account.host, account.port, account.username,
        connection.defaultWorkingDir ?? null, connection.tool, connection.executablePath ?? null, account.id, Number(connection.createdAt) || Date.now());
    }
    const rules = (db.prepare('SELECT excludedDirectories FROM monitor_preferences WHERE serverId = ?').get(account.id) as { excludedDirectories?: string } | undefined)?.excludedDirectories;
    const merged = [...new Set([...(rules ? JSON.parse(rules) as string[] : []), ...(bundle.excludedDirectories ?? []).filter((path) => typeof path === 'string')])];
    db.prepare(`INSERT INTO monitor_preferences (serverId, excludedDirectories) VALUES (?, ?)
      ON CONFLICT(serverId) DO UPDATE SET excludedDirectories = excluded.excludedDirectories`).run(account.id, JSON.stringify(merged));
    const archive = db.prepare('INSERT OR IGNORE INTO session_archives (serverId, sessionId, name, cwd, archivedAt) VALUES (?, ?, ?, ?, ?)');
    for (const row of (bundle.archives ?? []).filter(owned)) archive.run(row.serverId, row.sessionId, row.name, row.cwd, row.archivedAt);
    const name = db.prepare('INSERT OR IGNORE INTO session_display_names (serverId, sessionId, name) VALUES (?, ?, ?)');
    for (const row of (bundle.displayNames ?? []).filter(owned)) name.run(row.serverId, row.sessionId, row.name);
    const schedule = db.prepare(`INSERT OR IGNORE INTO scheduled_prompts (${scheduleColumns.join(', ')}) VALUES (${scheduleColumns.map(() => '?').join(', ')})`);
    for (const row of (bundle.schedules ?? []).filter(owned)) schedule.run(...scheduleColumns.map((column) => row[column] ?? null));
    const todo = db.prepare(`INSERT INTO session_todos (serverId, sessionId, prompt, images, status, turnId, error)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM session_todos WHERE serverId = ? AND sessionId = ? AND prompt = ? AND COALESCE(images, '') = COALESCE(?, ''))`);
    for (const row of (bundle.todos ?? []).filter(owned)) {
      const images = typeof row.images === 'string' ? row.images : null;
      todo.run(row.serverId, row.sessionId, row.prompt, images, row.status, row.turnId, row.error, row.serverId, row.sessionId, row.prompt, images);
    }
  }).immediate();
}

// After the account Gate confirms, schedules and todos run only there.
export function finishAdoption(db: GateSqlite, ids: string[]) {
  if (!ids.length) return;
  const list = ids.map(() => '?').join(',');
  db.transaction(() => {
    db.prepare(`DELETE FROM scheduled_prompts WHERE serverId IN (${list})`).run(...ids);
    db.prepare(`DELETE FROM session_todos WHERE serverId IN (${list})`).run(...ids);
  }).immediate();
}
