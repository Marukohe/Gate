import type { GateSqlite } from './sqlite.js';
import type { SessionTodo } from './types.js';

interface TodoRow {
  id: number;
  serverId: string;
  sessionId: string;
  prompt: string;
  images: string | null;
  status: SessionTodo['status'];
  turnId: string | null;
  error: string | null;
}

function hydrate(row: TodoRow): SessionTodo {
  let images: string[] | undefined;
  if (row.images) {
    try {
      const parsed: unknown = JSON.parse(row.images);
      if (Array.isArray(parsed) && parsed.length) images = parsed.filter((value): value is string => typeof value === 'string');
    } catch { /* Ignore corrupt image metadata rather than breaking the queue. */ }
  }
  const { images: _raw, ...rest } = row;
  return images?.length ? { ...rest, images } : rest;
}

export function createTodoStore(db: GateSqlite) {
  db.exec(`CREATE TABLE IF NOT EXISTS session_todos (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    serverId TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    sessionId TEXT NOT NULL, prompt TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
    turnId TEXT, error TEXT, images TEXT
  );
  CREATE INDEX IF NOT EXISTS session_todos_queue ON session_todos(serverId, sessionId, id);
  CREATE UNIQUE INDEX IF NOT EXISTS session_todos_one_active ON session_todos(serverId, sessionId)
    WHERE status IN ('sending', 'running')`);
  const columns = (db.prepare('PRAGMA table_info(session_todos)').all() as { name: string }[]).map((column) => column.name);
  if (!columns.includes('images')) db.exec('ALTER TABLE session_todos ADD COLUMN images TEXT');
  const insert = db.prepare('INSERT INTO session_todos (serverId, sessionId, prompt, images) VALUES (?, ?, ?, ?) RETURNING *');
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
  let hasPending: boolean | undefined;
  const invalidate = () => { hasPending = undefined; };
  const add = (serverId: string, sessionId: string, prompt: string, images?: string[]) => {
    hasPending = true;
    const serialized = images?.length ? JSON.stringify(images) : null;
    return hydrate(insert.get(serverId, sessionId, prompt, serialized) as TodoRow);
  };
  const insertMany = db.transaction((serverId: string, sessionId: string, prompts: string[]) =>
    prompts.map((prompt) => add(serverId, sessionId, prompt)));
  return {
    list: (serverId: string, sessionId: string) => (selectList.all(serverId, sessionId) as TodoRow[]).map(hydrate),
    add,
    addMany: (serverId: string, sessionId: string, prompts: string[]) => insertMany(serverId, sessionId, prompts),
    remove: (serverId: string, sessionId: string, id: number) => {
      const removed = deleteQueued.run(serverId, sessionId, id).changes === 1;
      if (removed) invalidate();
      return removed;
    },
    heads: () => {
      if (hasPending === false) return [] as SessionTodo[];
      const rows = (selectHeads.all() as TodoRow[]).map(hydrate);
      hasPending = rows.length > 0;
      return rows;
    },
    claim: (id: number) => { invalidate(); return updateClaim.run(id).changes === 1; },
    started: (id: number, turnId: string) => { hasPending = true; updateStarted.run(turnId, id); },
    finish: (id: number, status: 'done' | 'needs_review', error: string | null) => { invalidate(); updateFinish.run(status, error, id); },
    recover: () => { invalidate(); updateRecover.run('Gate restarted before it could confirm that the task was sent. Check the conversation before continuing.'); },
    busy: () => hasPending === false ? false : !!selectBusy.get(),
    invalidate,
  };
}
