import type { GateSqlite } from './sqlite.js';
import type { SessionTodo } from './types.js';

export function createTodoStore(db: GateSqlite) {
  db.exec(`CREATE TABLE IF NOT EXISTS session_todos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    serverId TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    sessionId TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
    turnId TEXT, error TEXT
  );
  CREATE INDEX IF NOT EXISTS session_todos_queue ON session_todos(serverId, sessionId, id);
  CREATE UNIQUE INDEX IF NOT EXISTS session_todos_one_active ON session_todos(serverId, sessionId)
    WHERE status IN ('sending', 'running')`);
  const insert = db.prepare('INSERT INTO session_todos (serverId, sessionId, prompt) VALUES (?, ?, ?) RETURNING *');
  const selectList = db.prepare('SELECT * FROM session_todos WHERE serverId = ? AND sessionId = ? ORDER BY id');
  const deleteQueued = db.prepare("DELETE FROM session_todos WHERE serverId = ? AND sessionId = ? AND id = ? AND status NOT IN ('sending', 'running')");
  const selectHeads = db.prepare(`
      SELECT * FROM session_todos
      WHERE id IN (SELECT min(id) FROM session_todos WHERE status != 'done' GROUP BY serverId, sessionId)
      AND status IN ('queued', 'running')
      ORDER BY id`);
  const updateClaim = db.prepare("UPDATE session_todos SET status = 'sending' WHERE id = ? AND status = 'queued'");
  const updateStarted = db.prepare("UPDATE session_todos SET status = 'running', turnId = ? WHERE id = ? AND status = 'sending'");
  const updateFinish = db.prepare("UPDATE session_todos SET status = ?, error = ? WHERE id = ? AND status IN ('sending', 'running')");
  const updateRecover = db.prepare("UPDATE session_todos SET status = 'needs_review', error = ? WHERE status = 'sending'");
  const selectBusy = db.prepare("SELECT 1 FROM session_todos WHERE status IN ('sending', 'running') LIMIT 1");
  const add = (serverId: string, sessionId: string, prompt: string) => insert.get(serverId, sessionId, prompt) as SessionTodo;
  const insertMany = db.transaction((serverId: string, sessionId: string, prompts: string[]) =>
    prompts.map((prompt) => add(serverId, sessionId, prompt)));
  return {
    list: (serverId: string, sessionId: string) => selectList.all(serverId, sessionId) as SessionTodo[],
    add,
    addMany: (serverId: string, sessionId: string, prompts: string[]) => insertMany(serverId, sessionId, prompts),
    remove: (serverId: string, sessionId: string, id: number) => deleteQueued.run(serverId, sessionId, id).changes === 1,
    heads: () => selectHeads.all() as SessionTodo[],
    claim: (id: number) => updateClaim.run(id).changes === 1,
    started: (id: number, turnId: string) => updateStarted.run(turnId, id),
    finish: (id: number, status: 'done' | 'needs_review', error: string | null) => updateFinish.run(status, error, id),
    recover: () => updateRecover.run('Gate restarted before it could confirm that the task was sent. Check the conversation before continuing.'),
    busy: () => !!selectBusy.get(),
  };
}
