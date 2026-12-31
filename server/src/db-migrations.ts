import { randomUUID } from 'node:crypto';
import type { GateSqlite } from './sqlite.js';

export const SERVER_FIELDS = [
  'name', 'host', 'port', 'username', 'authType', 'password', 'privateKeyPath', 'passphrase',
  'defaultWorkingDir', 'codexPath', 'tool', 'executablePath',
] as const;

const SCHEMA_VERSION = 1;

export function migrateDatabase(db: GateSqlite): string {
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA cache_size = -512');
  db.exec('PRAGMA wal_autocheckpoint = 200');
  db.exec('PRAGMA temp_store = MEMORY');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('CREATE TABLE IF NOT EXISTS gate_identity (singleton INTEGER PRIMARY KEY, id TEXT NOT NULL)');
  db.exec(`CREATE TABLE IF NOT EXISTS gateways (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL UNIQUE,
    instanceId TEXT NOT NULL UNIQUE, token TEXT NOT NULL
  )`);
  db.prepare('INSERT OR IGNORE INTO gate_identity (singleton, id) VALUES (1, ?)').run(randomUUID());
  const instanceId = (db.prepare('SELECT id FROM gate_identity WHERE singleton = 1').get() as { id: string }).id;
  db.exec(`CREATE TABLE IF NOT EXISTS gate_preferences (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    simpleMode INTEGER NOT NULL CHECK (simpleMode IN (0, 1))
  )`);
  // Keep unpins so a later import from another browser cannot bring them back.
  db.exec(`CREATE TABLE IF NOT EXISTS session_pins (
    position INTEGER PRIMARY KEY, sessionKey TEXT NOT NULL UNIQUE,
    pinned INTEGER NOT NULL CHECK (pinned IN (0, 1))
  )`);
  const serversSchema = `CREATE TABLE IF NOT EXISTS servers (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL, port INTEGER DEFAULT 22,
    username TEXT NOT NULL, authType TEXT NOT NULL, password TEXT, privateKeyPath TEXT, passphrase TEXT,
    defaultWorkingDir TEXT, codexPath TEXT, createdAt INTEGER NOT NULL
  )`;
  db.exec(serversSchema);
  const columns = db.prepare('PRAGMA table_info(servers)').all() as { name: string }[];
  for (const column of ['defaultWorkingDir', 'codexPath', 'passphrase']) {
    if (!columns.some((c) => c.name === column)) db.exec(`ALTER TABLE servers ADD COLUMN ${column} TEXT`);
  }
  if (!columns.some((c) => c.name === 'tool')) db.exec("ALTER TABLE servers ADD COLUMN tool TEXT NOT NULL DEFAULT 'codex'");
  if (!columns.some((c) => c.name === 'executablePath')) {
    db.exec('ALTER TABLE servers ADD COLUMN executablePath TEXT');
    db.exec("UPDATE servers SET executablePath = COALESCE(NULLIF(codexPath, ''), 'codex')");
  }
  const hasTable = (name: string) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  if (hasTable('sessions') && !hasTable('archived_servers')) {
    // Keep old foreign keys and history together; removing a connection must not erase the archive.
    db.transaction(() => {
      db.exec('ALTER TABLE servers RENAME TO archived_servers');
      db.exec(serversSchema);
      db.exec("ALTER TABLE servers ADD COLUMN tool TEXT NOT NULL DEFAULT 'codex'");
      db.exec('ALTER TABLE servers ADD COLUMN executablePath TEXT');
      const names = ['id', ...SERVER_FIELDS, 'createdAt'].join(', ');
      db.exec(`INSERT INTO servers (${names}) SELECT ${names} FROM archived_servers`);
    })();
  }
  if (!columns.some((c) => c.name === 'sshAccountId')) {
    db.exec('ALTER TABLE servers ADD COLUMN sshAccountId TEXT REFERENCES servers(id) ON DELETE CASCADE');
  }
  // Kept for older databases; the Mac desktop child it pointed to was replaced by account Gates.
  if (!columns.some((c) => c.name === 'desktopSocket')) db.exec('ALTER TABLE servers ADD COLUMN desktopSocket TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS monitor_preferences (
    serverId TEXT PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE,
    excludedDirectories TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE IF NOT EXISTS session_archives (
    serverId TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    sessionId TEXT NOT NULL, name TEXT NOT NULL, cwd TEXT NOT NULL, archivedAt INTEGER NOT NULL,
    PRIMARY KEY (serverId, sessionId)
  );
  CREATE TABLE IF NOT EXISTS session_display_names (
    serverId TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    sessionId TEXT NOT NULL, name TEXT NOT NULL,
    PRIMARY KEY (serverId, sessionId)
  );
  CREATE TABLE IF NOT EXISTS qoder_session_directories (
    serverId TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    sessionId TEXT NOT NULL, cwd TEXT NOT NULL,
    PRIMARY KEY (serverId, sessionId)
  );
  CREATE TABLE IF NOT EXISTS ssh_discovery_pending (
    accountId TEXT PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS ssh_discovery_tools (
    toolId TEXT PRIMARY KEY
  );
  CREATE TABLE IF NOT EXISTS scheduled_prompts (
    id TEXT PRIMARY KEY, serverId TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    cwd TEXT NOT NULL, prompt TEXT NOT NULL, time TEXT NOT NULL, timeZone TEXT NOT NULL, weekday INTEGER,
    nextRunAt INTEGER, lastRunAt INTEGER, lastSessionId TEXT, lastStatus TEXT, lastError TEXT, sessionId TEXT, intervalSeconds INTEGER
  );
  CREATE INDEX IF NOT EXISTS scheduled_prompts_due ON scheduled_prompts(nextRunAt) WHERE nextRunAt IS NOT NULL;
  CREATE INDEX IF NOT EXISTS servers_ssh_account ON servers(sshAccountId) WHERE sshAccountId IS NOT NULL;
  CREATE INDEX IF NOT EXISTS servers_ssh_endpoint ON servers(tool, host COLLATE NOCASE, username)`);
  const scheduleColumns = db.prepare('PRAGMA table_info(scheduled_prompts)').all() as { name: string }[];
  if (!scheduleColumns.some(({ name }) => name === 'sessionId')) db.exec('ALTER TABLE scheduled_prompts ADD COLUMN sessionId TEXT');
  if (!scheduleColumns.some(({ name }) => name === 'intervalSeconds')) db.exec('ALTER TABLE scheduled_prompts ADD COLUMN intervalSeconds INTEGER');
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  return instanceId;
}
