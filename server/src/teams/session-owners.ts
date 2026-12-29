import type { GateSqlite } from '../sqlite.js';

// A native session can outlive its assignment. Keep origin separate from told (a
// replaceable prompt cursor) and from the current binding, which renewal deletes.
export function createSessionOwners(db: GateSqlite, onChange: () => void) {
  db.exec(`CREATE TABLE IF NOT EXISTS team_session_origins (
    teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    serverId TEXT NOT NULL, sessionId TEXT NOT NULL, adopted INTEGER NOT NULL,
    PRIMARY KEY (teamId, serverId, sessionId)
  )`);
  const adopted = (row: string) =>
    `CASE WHEN json_valid(${row}.told) THEN coalesce(json_extract(${row}.told, '$.adopted'), 0) ELSE 0 END`;
  // Record the first binding atomically, even if an older Gate runs this
  // database during rollback. Re-selecting a team-created thread isn't adoption.
  for (const [name, op] of [['insert', 'INSERT'], ['replace', 'UPDATE OF serverId, sessionId']]) {
    db.exec(`CREATE TRIGGER IF NOT EXISTS team_session_origin_${name} AFTER ${op} ON team_sessions
      ${name === 'replace' ? 'WHEN OLD.serverId != NEW.serverId OR OLD.sessionId != NEW.sessionId' : ''}
      BEGIN
        INSERT INTO team_session_origins (teamId, serverId, sessionId, adopted)
          SELECT teamId, NEW.serverId, NEW.sessionId, ${adopted('NEW')}
          FROM team_members WHERE id = NEW.memberId ON CONFLICT DO NOTHING;
      END`);
  }
  if (!db.prepare("SELECT 1 FROM team_migrations WHERE name = 'session-origins-v1'").get()) {
    // Existing adopted bindings take precedence over the corresponding delivery history.
    db.transaction(() => db.exec(`
      INSERT OR IGNORE INTO team_session_origins
        SELECT m.teamId, s.serverId, s.sessionId, ${adopted('s')}
        FROM team_sessions s JOIN team_members m ON m.id = s.memberId;
      INSERT OR IGNORE INTO team_session_origins
        SELECT DISTINCT d.teamId, d.serverId, d.sessionId, 0 FROM team_deliveries d
        WHERE d.serverId IS NOT NULL AND d.sessionId IS NOT NULL;
      INSERT INTO team_migrations (name) VALUES ('session-origins-v1');
    `))();
  }

  type Owners = Map<string, Map<string, string>>;
  let cache: Owners | undefined;
  const read = db.prepare(`
    SELECT teamId, serverId, sessionId FROM team_session_origins WHERE NOT adopted
    UNION ALL
    SELECT m.teamId, s.serverId, s.sessionId FROM team_sessions s JOIN team_members m ON m.id = s.memberId
      WHERE NOT m.removed AND s.serverId = m.serverId AND s.cwd = m.cwd`);
  const rememberTurn = db.prepare(`INSERT OR IGNORE INTO team_session_origins
    SELECT teamId, serverId, sessionId, 0 FROM team_deliveries
    WHERE id = ? AND serverId IS NOT NULL AND sessionId IS NOT NULL`);
  return {
    // A delivery can also identify an older thread no longer in the current bindings.
    rememberTurn(id: string) {
      if (rememberTurn.run(id).changes) this.invalidate();
    },
    invalidate() {
      cache = undefined;
      onChange();
    },
    get(): ReadonlyMap<string, ReadonlyMap<string, string>> {
      if (cache) return cache;
      const owners: Owners = new Map();
      // A current binding wins over a previous team on the same connection.
      for (const row of read.all() as { teamId: string; serverId: string; sessionId: string }[]) {
        const sessions = owners.get(row.serverId) ?? new Map<string, string>();
        sessions.set(row.sessionId, row.teamId);
        owners.set(row.serverId, sessions);
      }
      cache = owners;
      return owners;
    },
  };
}
