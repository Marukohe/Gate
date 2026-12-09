import type { GateSqlite } from '../../sqlite.js';

export interface SessionSettings { model?: string; effort?: string }
export interface SessionSettingsStore {
  get(serverId: string, sessionId: string): SessionSettings | undefined;
  save(serverId: string, sessionId: string, settings: SessionSettings): void;
}

// Claude Code keeps no per-session effort, so Gate remembers the model and effort chosen for each conversation.
export function createSessionSettingsStore(db: GateSqlite): SessionSettingsStore {
  db.exec(`CREATE TABLE IF NOT EXISTS session_settings (
    serverId TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    sessionId TEXT NOT NULL, model TEXT, effort TEXT,
    PRIMARY KEY (serverId, sessionId)
  )`);
  const select = db.prepare('SELECT model, effort FROM session_settings WHERE serverId = ? AND sessionId = ?');
  const upsert = db.prepare(`INSERT INTO session_settings (serverId, sessionId, model, effort) VALUES (?, ?, ?, ?)
    ON CONFLICT(serverId, sessionId) DO UPDATE SET model = COALESCE(excluded.model, model), effort = COALESCE(excluded.effort, effort)`);
  return {
    get(serverId, sessionId) {
      const row = select.get(serverId, sessionId) as { model: string | null; effort: string | null } | undefined;
      return row ? { ...(row.model ? { model: row.model } : {}), ...(row.effort ? { effort: row.effort } : {}) } : undefined;
    },
    save(serverId, sessionId, { model, effort }) {
      if (model || effort) upsert.run(serverId, sessionId, model ?? null, effort ?? null);
    },
  };
}
