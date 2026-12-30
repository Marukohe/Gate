import { HttpError } from '../http-error.js';
import type { GateSqlite } from '../sqlite.js';
import type { Team, TeamBacklogEntry, TeamBacklogStatus, TeamMember, TeamMessage, TeamTask } from '../types.js';

export interface StoredBacklogEntry extends TeamBacklogEntry {
  teamId: string;
  taskId?: string;
  status: TeamBacklogStatus;
  closedReason?: string;
  startedTaskId?: string;
  updatedAt: number;
}

export interface AddBacklogInput {
  teamId: string;
  title: string;
  text: string;
  memberId: string;
  taskId?: string;
  taskNumber?: number;
}

export interface BacklogActionInput {
  type: string;
  title?: string;
  text?: string;
  entry?: number;
}

export const BACKLOG_PROMPT_LIMIT = 10;

export const LATER_GUIDE_MEMBER =
  'You may also add {"type":"later","title":"short title","text":"what you saw, where it is, and why it matters"} for an unrelated problem noticed along the way; never put issues required for the current task there, and keep unverified items in "unverified".';

const closeAction = '{"type":"later","entry":n,"text":"reason"}';
export const LATER_GUIDE_LEAD =
  `- {"type":"later","title":"short title","text":"what you saw, where it is, and why it matters"} — log unrelated problems only. Keep required work in this task and unverified checks in "unverified". Only the user can start backlog items. Refer to them by title. Close done or duplicate items with ${closeAction}.`;

type Row = Record<string, string | number | null>;

export function normalizeBacklogTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ').toLowerCase();
}

export function parseBacklogEntryId(raw: string): number {
  if (!/^\d+$/.test(raw)) throw new HttpError(400, 'Invalid backlog entry ID.');
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, 'Invalid backlog entry ID.');
  return id;
}

const toStored = (row: Row): StoredBacklogEntry => ({
  id: Number(row.id),
  teamId: String(row.teamId),
  title: String(row.title),
  text: String(row.text),
  by: String(row.memberId),
  ...(row.taskId !== null && { taskId: String(row.taskId) }),
  ...(row.taskNumber !== null && { taskNumber: Number(row.taskNumber) }),
  status: String(row.status) as TeamBacklogStatus,
  ...(row.closedReason !== null && { closedReason: String(row.closedReason) }),
  ...(row.startedTaskId !== null && { startedTaskId: String(row.startedTaskId) }),
  createdAt: Number(row.createdAt),
  updatedAt: Number(row.updatedAt),
});

const toPublic = (row: Row): TeamBacklogEntry => ({
  id: Number(row.id),
  title: String(row.title),
  text: String(row.text),
  by: String(row.memberId),
  ...(row.taskNumber !== null && { taskNumber: Number(row.taskNumber) }),
  createdAt: Number(row.createdAt),
});

export function createBacklogStore(db: GateSqlite) {
  db.exec(`CREATE TABLE IF NOT EXISTS team_backlog (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    titleKey TEXT NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    memberId TEXT NOT NULL,
    taskId TEXT REFERENCES team_tasks(id) ON DELETE SET NULL,
    taskNumber INTEGER,
    status TEXT NOT NULL DEFAULT 'open',
    closedReason TEXT,
    startedTaskId TEXT REFERENCES team_tasks(id) ON DELETE SET NULL,
    createdAt INTEGER NOT NULL,
    updatedAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS team_backlog_team ON team_backlog(teamId, status, id);
  CREATE UNIQUE INDEX IF NOT EXISTS team_backlog_open_title ON team_backlog(teamId, titleKey) WHERE status = 'open'`);

  const one = (sql: string, ...args: (string | number | null)[]) => {
    const row = db.prepare(sql).get(...args) as Row | null | undefined;
    return row ? toStored(row) : undefined;
  };

  return {
    open: (teamId: string): TeamBacklogEntry[] =>
      (db.prepare("SELECT * FROM team_backlog WHERE teamId = ? AND status = 'open' ORDER BY createdAt, id").all(teamId) as Row[]).map(toPublic),

    all: (teamId: string): StoredBacklogEntry[] =>
      (db.prepare('SELECT * FROM team_backlog WHERE teamId = ? ORDER BY id').all(teamId) as Row[]).map(toStored),

    get: (teamId: string, id: number): StoredBacklogEntry | undefined =>
      one('SELECT * FROM team_backlog WHERE teamId = ? AND id = ?', teamId, id),

    add(input: AddBacklogInput): { entry: StoredBacklogEntry; created: boolean } {
      const title = input.title.trim().replace(/\s+/g, ' ').slice(0, 200);
      const titleKey = normalizeBacklogTitle(title);
      if (!titleKey) throw new Error('Invalid backlog title.');
      const existing = one("SELECT * FROM team_backlog WHERE teamId = ? AND titleKey = ? AND status = 'open'", input.teamId, titleKey);
      if (existing) return { entry: existing, created: false };
      const now = Date.now();
      const text = input.text.trim().slice(0, 8000);
      const created = one(
        `INSERT INTO team_backlog (teamId, title, titleKey, text, memberId, taskId, taskNumber, status, createdAt, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?) RETURNING *`,
        input.teamId, title, titleKey, text, input.memberId, input.taskId ?? null, input.taskNumber ?? null, now, now,
      )!;
      return { entry: created, created: true };
    },

    close(teamId: string, id: number, reason: string): StoredBacklogEntry | undefined {
      if (!Number.isSafeInteger(id) || id <= 0) return undefined;
      const text = typeof reason === 'string' ? reason.trim().slice(0, 2000) : '';
      if (!text) return undefined;
      return one(
        `UPDATE team_backlog SET status = 'done', closedReason = ?, updatedAt = ?
         WHERE teamId = ? AND id = ? AND status = 'open' RETURNING *`,
        text, Date.now(), teamId, id,
      );
    },

    dismiss(teamId: string, id: number): StoredBacklogEntry {
      const entry = one('SELECT * FROM team_backlog WHERE teamId = ? AND id = ?', teamId, id);
      if (!entry) throw new HttpError(404, 'Backlog entry not found.');
      if (entry.status === 'dismissed') return entry;
      if (entry.status !== 'open') throw new HttpError(409, 'Only an open backlog entry can be dismissed.');
      return one(
        "UPDATE team_backlog SET status = 'dismissed', updatedAt = ? WHERE teamId = ? AND id = ? RETURNING *",
        Date.now(), teamId, id,
      )!;
    },

    reopen(teamId: string, id: number): StoredBacklogEntry {
      const entry = one('SELECT * FROM team_backlog WHERE teamId = ? AND id = ?', teamId, id);
      if (!entry) throw new HttpError(404, 'Backlog entry not found.');
      if (entry.status === 'open') return entry;
      if (entry.status !== 'dismissed') throw new HttpError(409, 'Only a dismissed backlog entry can be reopened.');
      const conflict = one(
        "SELECT * FROM team_backlog WHERE teamId = ? AND titleKey = ? AND status = 'open' AND id <> ?",
        teamId, normalizeBacklogTitle(entry.title), id,
      );
      if (conflict) throw new HttpError(409, 'An open backlog entry with the same title already exists.');
      return one(
        "UPDATE team_backlog SET status = 'open', updatedAt = ? WHERE teamId = ? AND id = ? RETURNING *",
        Date.now(), teamId, id,
      )!;
    },

    markStarted(teamId: string, id: number, taskId: string): boolean {
      return db.prepare(
        "UPDATE team_backlog SET status = 'started', startedTaskId = ?, updatedAt = ? WHERE teamId = ? AND id = ? AND status = 'open'",
      ).run(taskId, Date.now(), teamId, id).changes === 1;
    },

    completeForTask(taskId: string): number {
      return db.prepare(
        "UPDATE team_backlog SET status = 'done', updatedAt = ? WHERE startedTaskId = ? AND status = 'started'",
      ).run(Date.now(), taskId).changes;
    },
  };
}

export type BacklogStore = ReturnType<typeof createBacklogStore>;

export function applyBacklogActions(
  backlog: BacklogStore,
  task: TeamTask,
  member: TeamMember,
  actions: BacklogActionInput[],
  canClose = !member.removed && !member.taskId && member.role === 'lead',
) {
  for (const action of actions) {
    if (action.type !== 'later') continue;
    if (action.entry !== undefined) {
      const reason = typeof action.text === 'string' ? action.text.trim() : '';
      if (canClose && typeof action.entry === 'number' && Number.isSafeInteger(action.entry) && action.entry > 0 && reason) {
        backlog.close(task.teamId, action.entry, reason);
      }
      continue;
    }
    if (action.title) {
      backlog.add({
        teamId: task.teamId,
        title: action.title,
        text: action.text ?? '',
        memberId: member.id,
        taskId: task.id,
        taskNumber: task.number,
      });
    }
  }
}

export function formatLeadBacklog(entries: TeamBacklogEntry[] | undefined, limit = BACKLOG_PROMPT_LIMIT): string | undefined {
  if (!entries?.length) return undefined;
  const shown = entries.length > limit ? entries.slice(-limit) : entries;
  const count = entries.length > limit ? ` (showing the ${shown.length} most recent of ${entries.length} total)` : '';
  const header = `Open backlog items${count}. Only the user can start them. Use titles in say, report, ask_user and all user-facing text. Users cannot see entry IDs. Use them only in ${closeAction} to close done or duplicate items.`;
  return `${header}\n${shown.map((entry) => `- ${entry.title} [entry=${entry.id}]`).join('\n')}`;
}

export interface StartBacklogDeps {
  backlog: BacklogStore;
  transaction: <T>(work: () => T) => T;
  task: (id: string) => TeamTask | undefined;
  taskMessages: (taskId: string) => TeamMessage[];
}

export interface StartBacklogResult {
  taskId: string;
  taskNumber?: number;
  message?: TeamMessage;
  created: boolean;
}

export function startBacklogEntry(
  store: StartBacklogDeps,
  sayAsUser: (team: Team, text: string) => { message: TeamMessage; taskId: string },
  team: Team,
  entryId: number,
): StartBacklogResult {
  return store.transaction(() => {
    const entry = store.backlog.get(team.id, entryId);
    if (!entry) throw new HttpError(404, 'Backlog entry not found.');
    if ((entry.status === 'started' || entry.status === 'done') && entry.startedTaskId) {
      const existing = store.task(entry.startedTaskId);
      const message = store.taskMessages(entry.startedTaskId).find((row) => row.from === 'user');
      return {
        taskId: entry.startedTaskId,
        ...(existing && { taskNumber: existing.number }),
        ...(message && { message }),
        created: false,
      };
    }
    if (entry.status === 'dismissed') {
      throw new HttpError(409, 'Backlog entry was dismissed. Reopen it before starting.');
    }
    if (entry.status !== 'open') {
      throw new HttpError(409, 'Backlog entry is already closed.');
    }
    const requestText = entry.text ? `${entry.title}\n\n${entry.text}` : entry.title;
    const result = sayAsUser(team, requestText);
    store.backlog.markStarted(team.id, entry.id, result.taskId);
    const createdTask = store.task(result.taskId);
    return {
      taskId: result.taskId,
      ...(createdTask && { taskNumber: createdTask.number }),
      message: result.message,
      created: true,
    };
  });
}
