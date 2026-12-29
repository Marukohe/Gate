import { randomUUID } from 'node:crypto';
import { encodeImageDataUrl, type DecodedImage } from '../images.js';
import { createHandbook } from './handbook.js';
import { mentions } from './protocol.js';
import type { GateSqlite } from '../sqlite.js';
import { isDirectTeamMessage, ROUTINE_SYSTEM_TEXT } from '../team-visibility.js';
import type { Team, FullTeamItem as TeamItem, TeamMember, TeamMemberInput, TeamMessage, TeamMessageImage, TeamMessagePayload, TeamSummary, TeamTask, TeamWaitingSession, TeamWorkspace } from '../types.js';
import { ensureMemberTitleColumn } from './roles.js';
import { createBacklogStore } from './backlog.js';
import { createSessionOwners } from './session-owners.js';

// Shared wording for Gate's native member-session wait notice: kept in group history,
// skipped by `lastDirectMessage` because `waitingSessions` reports active waits directly.
const SESSION_WAIT_NOTICE_SUFFIX = ' is waiting for an answer inside its session. Open the session to reply.';
const sessionWaitNoticeText = (handle: string) => `@${handle}${SESSION_WAIT_NOTICE_SUFFIX}`;
function isSessionWaitNotice(entry: Pick<TeamMessage, 'from' | 'kind' | 'text'>): boolean {
  if (entry.from !== 'gate' || entry.kind !== 'system') return false;
  if (!entry.text.startsWith('@') || !entry.text.endsWith(SESSION_WAIT_NOTICE_SUFFIX)) return false;
  const handle = entry.text.slice(1, -SESSION_WAIT_NOTICE_SUFFIX.length);
  return handle.length > 0 && !/\s/.test(handle);
}

// What a delivery asks the member to do. It decides which replies are accepted.
export type DeliveryPurpose = 'lead' | 'work' | 'review' | 'accept' | 'chat' | 'report';
// What a member's session already heard, so that later turns only bring what is new.
export interface Told {
  // Turns since the last full introduction, the team as introduced, and the purposes explained so far.
  turns: number; team: string; guides: string[];
  // Member IDs and native session IDs aligned with the roster inside `team`, kept separate so older Gates still parse `team`.
  // A null entry marks an already-stale legacy row whose pre-upgrade member could not be identified.
  rosterIds?: (string | null)[];
  rosterSessions?: (string | null)[];
  // Assignment snapshots expire on reintroduction, reading positions last for the session.
  assignments?: Record<string, { length: number; hash: string }>;
  discussion?: Record<string, number>;
  // User messages or mentions seen before their discussion or group cursor caught up.
  readAhead?: number[];
  lastNotice?: number;
  tasks: string[]; directory: string; message: number; settings: string;
  // Leads can hear about direct starts during review without reading the group discussion.
  lastDirectStart?: number;
  // Exact text and pending numbers sent to this session, absent on older Gates.
  handbook?: string;
  suggestions?: number[];
  // Image IDs already sent to (or noted as unviewable for) this session. Cleared on re-introduction or session renewal.
  images?: string[];
  notedImages?: string[];
  // The user's own session that joined the team. It keeps its name.
  adopted?: boolean;
  // Only until the first team send is acknowledged.
  leadSession?: boolean;
}
export interface DirectStart { id: number; number: number; handle: string; key: string; title: string }
export interface StoredTeamImage { id: string; teamId: string; messageId: number; type: string; data: Buffer; size: number }
export interface MemberSession { serverId: string; cwd: string; sessionId: string; told: Partial<Told> }
export interface Delivery {
  id: string; teamId: string; taskId: string; itemId?: string; memberId: string; purpose: DeliveryPurpose;
  event: string; replyTo?: number; nudged: boolean; priority?: number;
  // Only a first, automatically assigned check can move. Clear its pointer on transfer.
  checkMessage?: number; checkEndpoint?: string;
  // A superseded send still occupies its slot until its outcome is known.
  superseded?: boolean;
  // A recheck reads machine or Git state only. Never send its prompt to a member.
  status: 'queued' | 'sending' | 'running' | 'done' | 'failed' | 'dropped' | 'recheck';
  serverId?: string; sessionId?: string; startedAt?: number;
}

type Row = Record<string, string | number | null>;
const json = <T>(value: unknown, fallback: T): T => {
  try { return typeof value === 'string' ? JSON.parse(value) as T : fallback; } catch { return fallback; }
};
// SQLite returns null for unset columns; shared types leave those fields out.
const present = (row: Row) => {
  const fields: Row = {};
  for (const key in row) if (row[key] !== null) fields[key] = row[key];
  return fields;
};

const team = (row: Row): Team => ({ ...row, paused: !!row.paused }) as unknown as Team;
const member = (row: Row): TeamMember => {
  const { removed, ...rest } = present(row);
  return { ...rest, paused: !!row.paused, ...(removed ? { removed: true } : {}) } as unknown as TeamMember;
};
const task = (row: Row): TeamTask => ({ ...present(row), workspaces: json(row.workspaces, []) }) as unknown as TeamTask;
const item = (row: Row): TeamItem => {
  const { dependsOn, autoReview: _autoReview, ...rest } = present(row);
  return { ...rest, review: !!row.review, files: !!row.files, after: json(dependsOn, []), evidence: json(row.evidence, []), unverified: json(row.unverified, []) } as unknown as TeamItem;
};
const message = (row: Row): TeamMessage => {
  const { sender, recipient, ...rest } = present(row);
  return { ...rest, from: sender, to: recipient, payload: json(row.payload, {}) } as unknown as TeamMessage;
};
const delivery = (row: Row): Delivery => ({ ...present(row), nudged: !!row.nudged, superseded: !!row.superseded, priority: Number(row.priority ?? 0) }) as unknown as Delivery;

export type NewMessage = Omit<TeamMessage, 'id' | 'createdAt' | 'payload'> & { payload?: TeamMessagePayload };
export type TaskNotice = { taskId: string; questionId?: number };

export interface MergeJob {
  commit: string;
  before?: string;
  target?: string;
  paused?: boolean;
}

export interface LeadAcceptance {
  commit: string;
  reason: string;
  leadId: string;
  summary?: string;
  conflictBase?: string;
  conflictFiles?: string[];
  conflictTree?: string;
  extraFiles?: string[];
  unchangedConflictFiles?: string[];
}

export interface MemberWork {
  id: string;
  taskId: string;
  itemId: string;
  memberId: string;
  workspace: TeamWorkspace;
  serverId: string;
  checkoutRoot: string;
  directory: string;
  branch: string;
  base: string;
  active: boolean;
  ready: boolean;
  sessionId?: string;
  merge?: MergeJob;
}

const memberWork = (row: Row): MemberWork => ({
  ...present(row), workspace: json(row.workspace, null), active: !!row.active, ready: !!row.ready, merge: json(row.merge, undefined),
}) as unknown as MemberWork;

// The old engine posted one handoff per machine, in workspace order. Check both
// that order and the generated scope: different machines may use identical paths.
function restoreCheckTargets(db: GateSqlite) {
  const rows = db.prepare(`WITH handoffs AS (
      SELECT id, taskId, recipient, json_extract(payload, '$.checks') AS total,
        row_number() OVER checks AS position, count(*) OVER checks AS count
      FROM team_messages WHERE sender = 'gate' AND kind = 'handoff' AND json_extract(payload, '$.acceptance')
      WINDOW checks AS (PARTITION BY taskId, json_extract(payload, '$.check') ORDER BY id
        ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
    )
    SELECT d.id, d.event, d.replyTo, d.memberId, t.workspaces, h.total, h.position, h.count
    FROM team_deliveries d JOIN handoffs h ON h.id = d.replyTo AND h.taskId = d.taskId AND h.recipient = d.memberId
    JOIN team_tasks t ON t.id = d.taskId
    WHERE d.purpose = 'accept' AND NOT d.nudged AND NOT d.priority`).all() as Row[];
  const restore = db.prepare(`UPDATE team_deliveries SET checkEndpoint = ?,
    checkMessage = CASE WHEN status = 'queued' AND NOT superseded AND id = ? THEN replyTo END
    WHERE purpose = 'accept' AND replyTo = ? AND memberId = ?`);
  for (const row of rows) {
    const workspaces = json<TeamWorkspace[]>(row.workspaces, []);
    const endpoints = [...new Set(workspaces.map(w => w.endpoint))];
    const endpoint = endpoints[Number(row.position) - 1];
    if (workspaces.length && (!endpoint || endpoints.length !== row.total || row.count !== row.total ||
        !String(row.event).endsWith('\n\n' + checkScope(workspaces, endpoint)))) continue;
    restore.run(endpoint ?? null, row.id, row.replyTo, row.memberId);
  }
}

export function checkScope(workspaces: TeamWorkspace[], endpoint?: string) {
  const places = workspaces.filter(w => w.endpoint === endpoint);
  const elsewhere = workspaces.filter(w => w.endpoint !== endpoint);
  return [
    places.length ? `On your machine:\n${places.map((entry) => `- ${entry.directory}${entry.branch ? ` (branch ${entry.branch})` : ''}`).join('\n')}` : '',
    elsewhere.length ? `Another member checks the part on other machines (${elsewhere.map(({ directory }) => directory).join(', ')}). Judge your part, and list under unverified what only works together.` : '',
  ].filter(Boolean).join('\n\n');
}

export function createTeamStore(db: GateSqlite, onSessionsChanged = () => {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS teams (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL, handbook TEXT NOT NULL DEFAULT '',
    paused INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS team_members (
    id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, handle TEXT NOT NULL, role TEXT NOT NULL,
    title TEXT, duty TEXT NOT NULL, serverId TEXT NOT NULL, cwd TEXT NOT NULL, model TEXT, effort TEXT,
    paused INTEGER NOT NULL DEFAULT 0, removed INTEGER NOT NULL DEFAULT 0, taskId TEXT
  );
  CREATE TABLE IF NOT EXISTS team_tasks (
    id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, number INTEGER NOT NULL,
    title TEXT NOT NULL, request TEXT NOT NULL, understanding TEXT NOT NULL DEFAULT '', phase TEXT NOT NULL DEFAULT 'planning',
    turns INTEGER NOT NULL DEFAULT 0, turnLimit INTEGER NOT NULL, acceptRounds INTEGER NOT NULL DEFAULT 0,
    workspaces TEXT NOT NULL DEFAULT '[]', createdAt INTEGER NOT NULL, finishedAt INTEGER, UNIQUE (teamId, number)
  );
  CREATE TABLE IF NOT EXISTS team_items (
    id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES team_tasks(id) ON DELETE CASCADE, key TEXT NOT NULL, title TEXT NOT NULL,
    detail TEXT NOT NULL, assigneeId TEXT NOT NULL, dependsOn TEXT NOT NULL DEFAULT '[]', review INTEGER NOT NULL DEFAULT 1,
    files INTEGER NOT NULL DEFAULT 1, autoReview INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'waiting', rounds INTEGER NOT NULL DEFAULT 0, reviewerId TEXT, summary TEXT, base TEXT, "commit" TEXT,
    evidence TEXT NOT NULL DEFAULT '[]', unverified TEXT NOT NULL DEFAULT '[]', UNIQUE (taskId, key)
  );
  CREATE TABLE IF NOT EXISTS team_small_reviews (
    itemId TEXT PRIMARY KEY REFERENCES team_items(id) ON DELETE CASCADE,
    requests TEXT, approval INTEGER
  );
  CREATE TABLE IF NOT EXISTS team_lead_acceptances (
    itemId TEXT PRIMARY KEY REFERENCES team_items(id) ON DELETE CASCADE,
    "commit" TEXT NOT NULL, reason TEXT NOT NULL, leadId TEXT NOT NULL, summary TEXT,
    conflictBase TEXT, conflictFiles TEXT, conflictTree TEXT, extraFiles TEXT, unchangedConflictFiles TEXT
  );
  CREATE TABLE IF NOT EXISTS team_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, taskId TEXT, itemId TEXT,
    sender TEXT NOT NULL, recipient TEXT, kind TEXT NOT NULL, text TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}',
    serverId TEXT, sessionId TEXT, createdAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS team_messages_timeline ON team_messages(teamId, id);
  CREATE INDEX IF NOT EXISTS team_questions ON team_messages(teamId, createdAt) WHERE kind = 'question';
  CREATE TABLE IF NOT EXISTS team_deliveries (
    id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE, taskId TEXT NOT NULL, itemId TEXT,
    memberId TEXT NOT NULL, purpose TEXT NOT NULL, event TEXT NOT NULL, replyTo INTEGER,
    nudged INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'queued', serverId TEXT, sessionId TEXT, startedAt INTEGER,
    superseded INTEGER NOT NULL DEFAULT 0, priority INTEGER NOT NULL DEFAULT 0, checkMessage INTEGER, checkEndpoint TEXT
  );
  CREATE INDEX IF NOT EXISTS team_deliveries_status ON team_deliveries(status);
  CREATE TABLE IF NOT EXISTS team_sessions (
    memberId TEXT PRIMARY KEY REFERENCES team_members(id) ON DELETE CASCADE, serverId TEXT NOT NULL, cwd TEXT NOT NULL,
    sessionId TEXT NOT NULL, told TEXT NOT NULL DEFAULT '{}'
  );
  CREATE TABLE IF NOT EXISTS team_session_waits (
    memberId TEXT PRIMARY KEY REFERENCES team_sessions(memberId) ON DELETE CASCADE,
    serverId TEXT NOT NULL, sessionId TEXT NOT NULL, createdAt INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS team_member_work (
    id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES team_tasks(id) ON DELETE CASCADE,
    itemId TEXT NOT NULL REFERENCES team_items(id) ON DELETE CASCADE, memberId TEXT NOT NULL,
    workspace TEXT NOT NULL, serverId TEXT NOT NULL, checkoutRoot TEXT NOT NULL, directory TEXT NOT NULL, branch TEXT NOT NULL, base TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1, ready INTEGER NOT NULL DEFAULT 0, sessionId TEXT, merge TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS team_member_work_active ON team_member_work(itemId) WHERE active = 1;
  CREATE INDEX IF NOT EXISTS team_member_work_task ON team_member_work(taskId);
  CREATE TABLE IF NOT EXISTS team_cleanup (
    taskId TEXT PRIMARY KEY REFERENCES team_tasks(id) ON DELETE CASCADE, finishedAt INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS team_images (
    id TEXT PRIMARY KEY, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    messageId INTEGER NOT NULL REFERENCES team_messages(id) ON DELETE CASCADE,
    mimeType TEXT NOT NULL, data BLOB NOT NULL, size INTEGER NOT NULL, createdAt INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS team_images_message ON team_images(messageId);
  CREATE TABLE IF NOT EXISTS team_migrations (name TEXT PRIMARY KEY)`);
  ensureMemberTitleColumn(db);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('team_session_waits') WHERE name = 'createdAt'").get()) {
    db.exec('ALTER TABLE team_session_waits ADD COLUMN createdAt INTEGER NOT NULL DEFAULT 0');
  }
  const acceptanceColumns = (db.prepare('PRAGMA table_info(team_lead_acceptances)').all() as { name: string }[]).map((column) => column.name);
  if (!acceptanceColumns.includes('unchangedConflictFiles')) {
    db.exec('ALTER TABLE team_lead_acceptances ADD COLUMN unchangedConflictFiles TEXT');
  }
  const deliveryColumns = (db.prepare('PRAGMA table_info(team_deliveries)').all() as { name: string }[]).map((column) => column.name);
  if (!deliveryColumns.includes('superseded')) {
    db.exec('ALTER TABLE team_deliveries ADD COLUMN superseded INTEGER NOT NULL DEFAULT 0');
  }
  if (!deliveryColumns.includes('priority')) {
    db.transaction(() => {
      db.exec('ALTER TABLE team_deliveries ADD COLUMN priority INTEGER NOT NULL DEFAULT 0');
      // Restore priority for queued/active turns that were triggered by a user message or answer before this column existed.
      db.exec(`UPDATE team_deliveries SET priority = 1
        WHERE status IN ('queued', 'sending', 'running') AND (
          (purpose IN ('lead', 'chat') AND EXISTS (
            SELECT 1 FROM team_messages m WHERE m.id = team_deliveries.replyTo AND m.sender = 'user'
          ))
          OR EXISTS (
            SELECT 1 FROM team_messages m WHERE m.id = team_deliveries.replyTo
              AND m.kind = 'question' AND m.recipient = 'user'
          )
          OR event LIKE 'The user wrote to %'
          OR event LIKE 'This is a new request.%'
          OR event LIKE 'The user added to this task:%'
          OR event LIKE 'The user answered your hiring proposal for %'
          OR event LIKE 'The user accepted the result although the final check failed.%'
          OR event LIKE 'You asked the user:%'
          OR instr(event, char(10) || 'The user decided: ') > 0
          OR EXISTS (
            SELECT 1 FROM team_deliveries old
            JOIN team_messages q ON q.taskId = old.taskId AND q.kind = 'question' AND q.recipient = 'user'
            WHERE old.status IN ('failed', 'dropped') AND old.taskId = team_deliveries.taskId
              AND old.itemId IS team_deliveries.itemId AND old.memberId = team_deliveries.memberId
              AND old.purpose = team_deliveries.purpose AND old.event = team_deliveries.event
              AND old.rowid < team_deliveries.rowid
              AND json_extract(q.payload, '$.deliveryId') = old.id
              AND json_extract(q.payload, '$.answer') = 'Try again'
          )
        )`);
    })();
  }
  if (!deliveryColumns.includes('checkMessage')) {
    db.transaction(() => {
      db.exec('ALTER TABLE team_deliveries ADD COLUMN checkMessage INTEGER');
      db.exec('ALTER TABLE team_deliveries ADD COLUMN checkEndpoint TEXT');
      restoreCheckTargets(db);
      // Before checkMessage, automatic reviews were addressed directly by the author.
      // A reviewer hired later had an unaddressed first completion, even if subsequent
      // rounds named them. Never infer an automatic assignment from a later round alone.
      db.exec(`WITH completions AS (
          SELECT i.id AS itemId, i.reviewerId, max(m.id) AS messageId
          FROM team_messages m JOIN team_items i ON i.id = m.itemId AND i.taskId = m.taskId
          WHERE m.kind = 'done' AND m.sender = i.assigneeId
          GROUP BY i.id HAVING count(m.recipient) = count(*)
        )
        UPDATE team_deliveries AS d SET checkMessage = c.messageId FROM completions c
        JOIN team_messages m ON m.id = c.messageId AND m.recipient = c.reviewerId
        WHERE d.itemId = c.itemId AND d.memberId = c.reviewerId AND d.taskId = m.taskId
          AND d.status IN ('queued', 'done') AND d.rowid IN (
            SELECT max(rowid) FROM team_deliveries WHERE purpose = 'review' AND NOT nudged
              AND NOT priority AND replyTo IS NULL AND event LIKE 'Review [%' GROUP BY itemId
          )`);
    })();
  }
  if (!db.prepare("SELECT 1 FROM pragma_table_info('team_items') WHERE name = 'autoReview'").get()) {
    db.transaction(() => {
      db.exec('ALTER TABLE team_items ADD COLUMN autoReview INTEGER NOT NULL DEFAULT 0');
      // Keep old named reviewers pinned. A recorded automatic handoff identifies a previous selection.
      db.exec(`UPDATE team_items SET autoReview = 1 WHERE (id, reviewerId) IN
        (SELECT itemId, memberId FROM team_deliveries WHERE purpose = 'review' AND checkMessage IS NOT NULL)`);
    })();
  }
  if (!db.prepare("SELECT 1 FROM team_migrations WHERE name = 'simple-chat-fields-v1'").get()) {
    db.transaction(() => {
      // 1. Backfill blocked notifications from persisted lead deliveries without guessing from message text.
      const blockedRows = db.prepare(`SELECT m.id, m.taskId, m.itemId, m.sender, m.payload, d.rowid AS deliveryRowId, d.itemId AS deliveryItemId
        FROM team_messages m
        JOIN team_deliveries d ON d.replyTo = m.id
        WHERE m.kind = 'notify'
          AND json_extract(m.payload, '$.blocked') IS NULL
          AND d.purpose = 'lead'
          AND d.event LIKE '% is blocked on [%'
        ORDER BY m.id, d.rowid`).all() as Row[];
      const seenBlocked = new Set<number>();
      for (const row of blockedRows) {
        const id = Number(row.id);
        if (seenBlocked.has(id)) continue;
        seenBlocked.add(id);
        const taskId = row.taskId === null ? null : String(row.taskId);
        const sender = String(row.sender);
        const itemId = row.itemId !== null ? String(row.itemId) : row.deliveryItemId !== null ? String(row.deliveryItemId) : null;
        const deliveryRowId = Number(row.deliveryRowId);
        const taskRow = taskId ? db.prepare('SELECT phase FROM team_tasks WHERE id = ?').get(taskId) as { phase: string } | undefined : undefined;
        let open = false;
        if (taskRow && taskRow.phase !== 'done' && taskRow.phase !== 'cancelled') {
          if (itemId) {
            const itemRow = db.prepare('SELECT status FROM team_items WHERE id = ?').get(itemId) as { status: string } | undefined;
            if (itemRow && itemRow.status !== 'done' && itemRow.status !== 'dropped') {
              const resumed = !!db.prepare(`SELECT 1 FROM team_deliveries
                WHERE taskId = ? AND itemId = ? AND purpose IN ('work', 'review') AND rowid > ? LIMIT 1`).get(taskId, itemId, deliveryRowId)
                || !!db.prepare(`SELECT 1 FROM team_messages
                  WHERE taskId = ? AND id > ? AND (
                    (kind IN ('done', 'approve', 'reject') AND itemId = ?)
                    OR (kind = 'plan' AND json_type(payload, '$.items') = 'array'
                      AND EXISTS (SELECT 1 FROM json_each(payload, '$.items') WHERE value = ?))
                  ) LIMIT 1`).get(taskId, id, itemId, itemId);
              open = !resumed;
            }
          } else if (taskRow.phase === 'accepting') {
            const checkRow = db.prepare(`SELECT json_extract(payload, '$.check') AS checkNum FROM team_messages
              WHERE taskId = ? AND id < ? AND kind = 'handoff' AND json_extract(payload, '$.acceptance') = 1
              ORDER BY (recipient = ?) DESC, id DESC LIMIT 1`).get(taskId, id, sender) as { checkNum: number | null } | undefined;
            const blockedCheck = typeof checkRow?.checkNum === 'number' ? checkRow.checkNum : null;
            const resumed = !!db.prepare(`SELECT 1 FROM team_deliveries
              WHERE taskId = ? AND memberId = ? AND purpose = 'accept' AND rowid > ? LIMIT 1`).get(taskId, sender, deliveryRowId)
              || !!db.prepare(`SELECT 1 FROM team_messages
                WHERE taskId = ? AND id > ? AND json_extract(payload, '$.acceptance') = 1 AND (
                  (kind = 'approve' AND sender = ?)
                  OR kind = 'reject'
                  OR (kind = 'handoff' AND (
                    (? IS NOT NULL AND json_type(payload, '$.check') = 'integer' AND json_extract(payload, '$.check') > ?)
                    OR (? IS NULL AND recipient = ?)
                  ))
                ) LIMIT 1`).get(taskId, id, sender, blockedCheck, blockedCheck, blockedCheck, sender);
            open = !resumed;
          }
        }
        const nextPayload: TeamMessagePayload = { ...json<TeamMessagePayload>(row.payload, {}), blocked: true, open };
        if (row.itemId === null && itemId) {
          db.prepare('UPDATE team_messages SET itemId = ?, payload = ? WHERE id = ?').run(itemId, JSON.stringify(nextPayload), id);
        } else {
          db.prepare('UPDATE team_messages SET payload = ? WHERE id = ?').run(JSON.stringify(nextPayload), id);
        }
      }

      // 2. Backfill acceptance check totals per (taskId, check) round when handoffs are present.
      const checkRows = db.prepare(`SELECT id, taskId, kind, payload
        FROM team_messages
        WHERE kind IN ('handoff', 'approve')
          AND taskId IS NOT NULL
          AND json_extract(payload, '$.acceptance') = 1
          AND json_type(payload, '$.check') = 'integer'`).all() as Row[];
      const groups = new Map<string, { id: number; kind: string; payload: TeamMessagePayload }[]>();
      for (const row of checkRows) {
        const parsed = json<TeamMessagePayload>(row.payload, {});
        if (typeof parsed.check !== 'number') continue;
        const key = `${String(row.taskId)}\0${parsed.check}`;
        const list = groups.get(key) ?? [];
        list.push({ id: Number(row.id), kind: String(row.kind), payload: parsed });
        groups.set(key, list);
      }
      for (const group of groups.values()) {
        const total = group.filter(({ kind }) => kind === 'handoff').length;
        if (!total) continue;
        for (const entry of group) {
          if (entry.payload.checks !== undefined) continue;
          db.prepare('UPDATE team_messages SET payload = ? WHERE id = ?')
            .run(JSON.stringify({ ...entry.payload, checks: total }), entry.id);
        }
      }

      // 3. Backfill routine flag on recognizable historical system records without changing text.
      const systemRows = db.prepare(`SELECT id, sender, recipient, text, payload
        FROM team_messages
        WHERE kind = 'system' AND json_extract(payload, '$.routine') IS NULL`).all() as Row[];
      for (const row of systemRows) {
        if (row.sender === 'user' || row.recipient === 'user') continue;
        if (!ROUTINE_SYSTEM_TEXT.test(String(row.text))) continue;
        const nextPayload: TeamMessagePayload = { ...json<TeamMessagePayload>(row.payload, {}), routine: true };
        db.prepare('UPDATE team_messages SET payload = ? WHERE id = ?').run(JSON.stringify(nextPayload), Number(row.id));
      }

      db.prepare("INSERT INTO team_migrations (name) VALUES ('simple-chat-fields-v1')").run();
    })();
  }

  // Old questions have no record of when work was assigned. Only infer intent
  // for tasks that never had an item, and follow the exact reply link. A member
  // can change roles, so prefer the original turn over today's roster.
  if (!db.prepare("SELECT 1 FROM team_migrations WHERE name = 'chat-answers-v1'").get()) {
    db.transaction(() => db.exec(`
      UPDATE team_messages SET payload = json_set(payload, '$.forUser', json('true'))
      WHERE id IN (
        SELECT q.id FROM team_messages q
        JOIN team_members m ON m.id = q.sender AND m.teamId = q.teamId
        JOIN team_tasks t ON t.id = q.taskId AND t.teamId = q.teamId
        LEFT JOIN team_deliveries d ON d.id = json_extract(q.payload, '$.turn') AND d.memberId = q.sender AND d.taskId = q.taskId
        WHERE q.kind = 'ask' AND coalesce(d.purpose IN ('lead', 'report'), m.role = 'lead')
          AND NOT EXISTS (SELECT 1 FROM team_items i WHERE i.taskId = t.id)
      );
      UPDATE team_messages AS a SET payload = json_set(payload, '$.forUser', json('true'))
      WHERE a.kind = 'answer' AND EXISTS (
        SELECT 1 FROM team_messages q WHERE q.id = json_extract(a.payload, '$.replyTo')
          AND q.kind = 'ask' AND q.teamId = a.teamId AND q.taskId = a.taskId
          AND json_extract(q.payload, '$.forUser') = 1
      );
      INSERT INTO team_migrations (name) VALUES ('chat-answers-v1');
    `))();
  }

  let txDepth = 0;
  let listener: ((notice: TaskNotice) => void) | undefined;
  const pendingNotices: TaskNotice[] = [];
  const notice = (event: TaskNotice) => {
    if (txDepth) pendingNotices.push(event);
    else listener?.(event);
  };
  const backlog = createBacklogStore(db);
  const owners = createSessionOwners(db, onSessionsChanged);
  const sessionBindings = `FROM team_sessions s JOIN team_members m ON m.id = s.memberId
    LEFT JOIN team_session_waits w ON w.memberId = s.memberId AND w.serverId = s.serverId AND w.sessionId = s.sessionId
    WHERE NOT m.removed`;
  const matchesSettings = 's.serverId = m.serverId AND s.cwd = m.cwd';
  const unobserved = db.prepare(`SELECT s.memberId, s.serverId, s.sessionId, w.memberId IS NOT NULL AS waiting
    ${sessionBindings} AND ${matchesSettings} AND NOT EXISTS (SELECT 1 FROM team_deliveries d
      WHERE d.memberId = s.memberId AND d.status IN ('sending','running'))`);
  // A directory or connection edit applies to the next turn. The running one still owns its original session.
  const binding = db.prepare(`SELECT m.teamId, m.handle, w.memberId IS NOT NULL AS waiting
    ${sessionBindings} AND s.memberId = ? AND s.serverId = ? AND s.sessionId = ?
    AND ((${matchesSettings}) OR EXISTS (SELECT 1 FROM team_deliveries d WHERE d.id = ? AND d.status = 'running'
      AND d.memberId = s.memberId AND d.serverId = s.serverId AND d.sessionId = s.sessionId))`);
  const activeWaitJoin = `FROM team_session_waits w
    JOIN team_sessions s ON s.memberId = w.memberId AND s.serverId = w.serverId AND s.sessionId = w.sessionId
    JOIN team_members m ON m.id = w.memberId
    WHERE NOT m.removed AND ((${matchesSettings}) OR EXISTS (SELECT 1 FROM team_deliveries d
      WHERE d.memberId = s.memberId AND d.status = 'running' AND d.serverId = s.serverId AND d.sessionId = s.sessionId))`;
  const allWaitingStmt = db.prepare(`SELECT m.teamId, w.memberId, m.handle, w.serverId, w.sessionId ${activeWaitJoin} ORDER BY m.rowid`);
  const teamWaitingStmt = db.prepare(`SELECT w.memberId, m.handle, w.serverId, w.sessionId ${activeWaitJoin} AND m.teamId = ? ORDER BY m.rowid`);
  const pruneWaitStmt = db.prepare(`DELETE FROM team_session_waits WHERE memberId = ? AND NOT EXISTS (
    SELECT 1 FROM team_sessions s JOIN team_members m ON m.id = s.memberId
    WHERE s.memberId = team_session_waits.memberId AND s.serverId = team_session_waits.serverId AND s.sessionId = team_session_waits.sessionId
      AND NOT m.removed AND ((${matchesSettings}) OR EXISTS (SELECT 1 FROM team_deliveries d
        WHERE d.memberId = s.memberId AND d.status = 'running' AND d.serverId = s.serverId AND d.sessionId = s.sessionId)))`);

  const all = <T>(map: (row: Row) => T, sql: string, ...args: (string | number | null)[]) => (db.prepare(sql).all(...args) as Row[]).map(map);
  const one = <T>(map: (row: Row) => T, sql: string, ...args: (string | number | null)[]) => {
    const row = db.prepare(sql).get(...args) as Row | null | undefined;
    return row ? map(row) : undefined;
  };
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args).changes;
  // Column names come from the callers' typed patches, never from requests.
  const patch = (table: string, id: string | number, values: Record<string, unknown>) => {
    const entries = Object.entries(values);
    if (!entries.length) return;
    run(`UPDATE ${table} SET ${entries.map(([key]) => `"${key}" = ?`).join(', ')} WHERE id = ?`, ...entries.map(([, value]) =>
      value === undefined || value === null ? null : typeof value === 'boolean' ? Number(value)
        : typeof value === 'object' ? JSON.stringify(value) : value as string | number), id);
  };

  // A lead revising a blocked item also posts a plan with an itemId. Only a direct
  // start by a non-lead links the plan to the user's request.
  const directPlanWhere = "p.kind = 'plan' AND m.role <> 'lead' AND json_type(p.payload, '$.replyTo') = 'integer'";

  const backfillLegacyRoster = (teamId?: string, excludeMemberId?: string) => {
    const rows = (teamId
      ? db.prepare(`SELECT s.memberId, s.told, m.teamId FROM team_sessions s JOIN team_members m ON m.id = s.memberId
          WHERE m.teamId = ? AND instr(s.told, '"team":') > 0 AND instr(s.told, '"rosterIds":') = 0`).all(teamId)
      : db.prepare(`SELECT s.memberId, s.told, m.teamId FROM team_sessions s JOIN team_members m ON m.id = s.memberId
          WHERE instr(s.told, '"team":') > 0 AND instr(s.told, '"rosterIds":') = 0`).all()
    ) as { memberId: string; told: string; teamId: string }[];
    if (!rows.length) return;
    type RosterMember = { id: string; handle: string; serverId: string; cwd: string; removed: number; sessionId: string | null };
    const membersByTeam = new Map<string, RosterMember[]>();
    const loadMembers = (tid: string) => {
      let list = membersByTeam.get(tid);
      if (!list) {
        list = db.prepare(`SELECT m.id, m.handle, m.serverId, m.cwd, m.removed, s.sessionId
          FROM team_members m LEFT JOIN team_sessions s ON s.memberId = m.id AND s.serverId = m.serverId AND s.cwd = m.cwd
          WHERE m.teamId = ? ORDER BY m.removed ASC, m.rowid DESC`).all(tid) as RosterMember[];
        membersByTeam.set(tid, list);
      }
      return list;
    };
    const update = db.prepare('UPDATE team_sessions SET told = ? WHERE memberId = ?');
    for (const row of rows) {
      if (excludeMemberId && row.memberId === excludeMemberId) continue;
      const told = json<Partial<Told>>(row.told, {});
      if (!told.team || told.rosterIds !== undefined) continue;
      let profile: unknown;
      try { profile = JSON.parse(told.team); } catch { continue; }
      if (!Array.isArray(profile) || profile.length !== 4 || !Array.isArray(profile[3])) continue;
      const roster = profile[3];
      if (!roster.every((entry: unknown) => Array.isArray(entry) && entry.length === 5)) continue;
      const candidates = loadMembers(row.teamId);
      const used = new Set<string>();
      const ids: (string | null)[] = [];
      const sessions: (string | null)[] = [];
      for (const [handle, , , serverId, cwd] of roster as [string, string, string, string, string][]) {
        const pool = candidates.filter((m) => m.handle === handle && !used.has(m.id));
        const pick =
          pool.find((m) => m.removed === 0 && m.serverId === serverId && m.cwd === cwd) ??
          pool.find((m) => m.removed === 0) ??
          pool.find((m) => m.serverId === serverId && m.cwd === cwd) ??
          (pool.length === 1 ? pool[0] : undefined);
        if (pick) {
          used.add(pick.id);
          ids.push(pick.id);
          sessions.push(pick.sessionId ?? null);
        } else {
          ids.push(null);
          sessions.push(null);
        }
      }
      update.run(JSON.stringify({ ...told, rosterIds: ids, rosterSessions: sessions }), row.memberId);
    }
  };
  backfillLegacyRoster();

  const store = {
    handbook: createHandbook(db),
    // The log contains IDs only. TEMP triggers share the write transaction, including
    // its rollback, and vanish with this Gate connection. Team rows are never hard
    // deleted individually: removed members and dropped items remain in the detail.
    trackChanges() {
      const limit = 1024;
      db.exec(`CREATE TEMP TABLE IF NOT EXISTS team_changes (
        seq INTEGER PRIMARY KEY, teamId TEXT NOT NULL, kind TEXT NOT NULL, record NOT NULL
      )`);
      for (const kind of ['messages', 'tasks', 'items']) {
        const owner = kind === 'items' ? '(SELECT teamId FROM team_tasks WHERE id = NEW.taskId)' : 'NEW.teamId';
        for (const op of ['INSERT', 'UPDATE']) {
          db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS track_team_${kind}_${op} AFTER ${op} ON main.team_${kind}
            BEGIN
              INSERT INTO team_changes (teamId, kind, record) VALUES (${owner}, '${kind}', NEW.id);
              DELETE FROM team_changes WHERE seq <= last_insert_rowid() - ${limit};
            END`);
        }
      }
      const latest = db.prepare('SELECT coalesce(max(seq), 0) AS seq FROM team_changes');
      const ids = (kind: string) => `SELECT record FROM team_changes WHERE seq > ? AND teamId = ? AND kind = '${kind}'`;
      return {
        limit,
        sequence: () => (latest.get() as { seq: number }).seq,
        since: (teamId: string, seq: number) => ({
          messages: all(message, `SELECT * FROM team_messages WHERE id IN (${ids('messages')}) ORDER BY id`, seq, teamId),
          tasks: all(task, `SELECT * FROM team_tasks WHERE id IN (${ids('tasks')}) ORDER BY number`, seq, teamId),
          items: all(item, `SELECT * FROM team_items WHERE id IN (${ids('items')}) ORDER BY rowid`, seq, teamId),
        }),
      };
    },
    // Observe new decisions and transitions only. A rollback must never wake a
    // device, even when SQLite later reuses the same message ID.
    onTaskNotice(callback?: (event: TaskNotice) => void) { listener = callback; },
    transaction: <T>(work: () => T): T => {
      if (txDepth > 0) return work();
      let result: T;
      txDepth++;
      try {
        result = db.transaction(work)();
      } catch (error) {
        pendingNotices.length = 0;
        owners.invalidate();
        throw error;
      } finally { txDepth--; }
      if (pendingNotices.length) for (const event of pendingNotices.splice(0)) listener?.(event);
      return result;
    },
    backlog,
    hasTeams: () => Boolean(db.prepare('SELECT 1 FROM teams LIMIT 1').get()),
    teams: () => all(team, 'SELECT * FROM teams ORDER BY createdAt'),
    team: (id: string) => one(team, 'SELECT * FROM teams WHERE id = ?', id),
    createTeam(name: string, goal: string, members: TeamMemberInput[]) {
      const id = randomUUID();
      return store.transaction(() => {
        run('INSERT INTO teams (id, name, goal, createdAt) VALUES (?, ?, ?, ?)', id, name, goal, Date.now());
        for (const entry of members) store.addMember(id, entry);
        return store.team(id)!;
      });
    },
    updateTeam: (id: string, values: Partial<Pick<Team, 'name' | 'goal' | 'handbook' | 'paused'>>) => patch('teams', id, values),
    deleteTeam(id: string) {
      const deleted = run('DELETE FROM teams WHERE id = ?', id);
      if (deleted) owners.invalidate();
      return deleted;
    },
    // One projection for the whole sidebar. Keep the same row order as members(id, true).
    summaryMembers() {
      type SummaryMember = Pick<TeamMember, 'id' | 'teamId' | 'handle' | 'role' | 'duty'> & { title: string | null; removed: number; taskId: string | null };
      const rows = db.prepare('SELECT id, teamId, handle, role, title, duty, removed, taskId FROM team_members ORDER BY rowid').all() as SummaryMember[];
      const byTeam = new Map<string, SummaryMember[]>();
      for (const row of rows) {
        const list = byTeam.get(row.teamId) ?? [];
        list.push(row);
        byTeam.set(row.teamId, list);
      }
      return byTeam;
    },
    // Removed members keep their name on earlier messages.
    members: (teamId: string, includeRemoved = false) =>
      all(member, `SELECT m.*, s.sessionId FROM team_members m LEFT JOIN team_sessions s ON s.memberId = m.id AND s.serverId = m.serverId AND s.cwd = m.cwd
        WHERE m.teamId = ? ${includeRemoved ? '' : 'AND m.removed = 0'} ORDER BY m.rowid`, teamId),
    member: (id: string) => one(member, 'SELECT * FROM team_members WHERE id = ?', id),
    addMember(teamId: string, value: TeamMemberInput, taskId?: string) {
      const id = randomUUID();
      run('INSERT INTO team_members (id, teamId, handle, role, title, duty, serverId, cwd, model, effort, taskId) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id, teamId, value.handle, value.role, value.title ?? null, value.duty, value.serverId, value.cwd, value.model ?? null, value.effort ?? null, taskId ?? null);
      return store.member(id)!;
    },
    updateMember(id: string, values: Partial<TeamMember>) {
      if (values.handle !== undefined || values.removed !== undefined || values.paused !== undefined ||
          values.serverId !== undefined || values.cwd !== undefined) {
        const current = store.member(id);
        if (current) backfillLegacyRoster(current.teamId);
      }
      const changed = patch('team_members', id, values);
      if ('serverId' in values || 'cwd' in values || 'removed' in values) {
        pruneWaitStmt.run(id);
        owners.invalidate();
      }
      return changed;
    },
    tasks: (teamId: string) => all(task, 'SELECT * FROM team_tasks WHERE teamId = ? ORDER BY number', teamId),
    task: (id: string) => one(task, 'SELECT * FROM team_tasks WHERE id = ?', id),
    openTasks: () => all(task, "SELECT * FROM team_tasks WHERE phase NOT IN ('done', 'cancelled') ORDER BY createdAt"),
    // A new completion time makes a reopened task eligible again. Old databases need no backfill.
    cleanupCandidates: (cutoff: number) => all(task, `SELECT t.* FROM team_tasks t
      WHERE phase = 'done' AND finishedAt <= ? AND workspaces <> '[]'
      AND NOT EXISTS (SELECT 1 FROM team_cleanup c WHERE c.taskId = t.id AND c.finishedAt = t.finishedAt)
      ORDER BY finishedAt`, cutoff),
    cleanupComplete: (id: string, finishedAt: number) =>
      run('INSERT OR REPLACE INTO team_cleanup (taskId, finishedAt) VALUES (?, ?)', id, finishedAt),
    taskSession: (taskId: string, serverId: string) => one((row) => String(row.sessionId),
      'SELECT sessionId FROM team_deliveries WHERE taskId = ? AND serverId = ? AND sessionId IS NOT NULL ORDER BY rowid DESC LIMIT 1',
      taskId, serverId),
    memberDirectories: () => all(row => ({ serverId: String(row.serverId), cwd: String(row.cwd) }),
      'SELECT DISTINCT serverId, cwd FROM team_members WHERE removed = 0'),
    createTask(teamId: string, request: string, turnLimit: number, fallbackTitle = '') {
      const id = randomUUID();
      const number = Number((db.prepare('SELECT coalesce(max(number), 0) + 1 AS next FROM team_tasks WHERE teamId = ?').get(teamId) as { next: number }).next);
      const title = (request.replace(/\s+/g, ' ').trim() || fallbackTitle).slice(0, 60);
      run('INSERT INTO team_tasks (id, teamId, number, title, request, turnLimit, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)',
        id, teamId, number, title, request, turnLimit, Date.now());
      return store.task(id)!;
    },
    updateTask(id: string, values: Partial<TeamTask>, options?: { amendingReport: boolean }) {
      const completed = listener && !options?.amendingReport && values.phase === 'done' && store.task(id)?.phase !== 'done';
      patch('team_tasks', id, values);
      if (values.phase === 'done') backlog.completeForTask(id);
      if (completed) notice({ taskId: id });
    },
    // Called inside the reply transaction after the engine has checked that the
    // source can close. Preserve message IDs (including images) and item links.
    foldTask(source: TeamTask, target: TeamTask) {
      const items = store.items(source.id);
      if (items.length) {
        const used = new Set(store.items(target.id).map(i => i.key));
        const keys = new Map<string, string>();
        for (const item of items) {
          let key = item.key;
          for (let n = 1; used.has(key); n++) key = `from-${source.number}-${n}`;
          used.add(key);
          keys.set(item.key, key);
        }
        for (const item of items) {
          store.updateItem(item.id, { taskId: target.id, key: keys.get(item.key)!, after: item.after.map(k => keys.get(k) ?? k) });
        }
      }
      // Preserve participation for independent reviewer selection. Final checks
      // belong to the old plan and must never count as approval of the target.
      run("UPDATE team_deliveries SET taskId = ? WHERE taskId = ? AND purpose IN ('work','review')", target.id, source.id);
      run(`UPDATE team_messages SET taskId = ? WHERE taskId = ?
        AND json_extract(payload, '$.acceptance') IS NOT 1`, target.id, source.id);
      run('UPDATE team_backlog SET startedTaskId = ? WHERE startedTaskId = ?', target.id, source.id);
      if (target.phase === 'done') backlog.completeForTask(target.id);
      store.updateTask(source.id, { phase: 'cancelled', finishedAt: Date.now() });
    },
    items: (taskId: string) => all(item, 'SELECT * FROM team_items WHERE taskId = ? ORDER BY rowid', taskId),
    teamItems: (teamId: string) => all(item, `SELECT i.* FROM team_tasks t JOIN team_items i ON i.taskId = t.id
      WHERE t.teamId = ? ORDER BY t.number, i.rowid`, teamId),
    item: (id: string) => one(item, 'SELECT * FROM team_items WHERE id = ?', id),
    addItem(taskId: string, value: Pick<TeamItem, 'key' | 'title' | 'detail' | 'assigneeId' | 'after' | 'review' | 'files'>) {
      const id = randomUUID();
      run('INSERT INTO team_items (id, taskId, key, title, detail, assigneeId, dependsOn, review, files) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        id, taskId, value.key, value.title, value.detail, value.assigneeId, JSON.stringify(value.after), Number(value.review), Number(value.files));
      return store.item(id)!;
    },
    updateItem(id: string, { after, autoReview = false, ...values }: Partial<TeamItem> & { autoReview?: boolean }) {
      patch('team_items', id, { ...values, ...(after && { dependsOn: after }), ...('reviewerId' in values && { autoReview }) });
    },
    // Keep the opt-in and the exact user messages shown to this reviewer private to the scheduler.
    setSmall(id: string, small: boolean) {
      if (small) run('INSERT OR REPLACE INTO team_small_reviews (itemId) VALUES (?)', id);
      else run('DELETE FROM team_small_reviews WHERE itemId = ?', id);
    },
    smallReview: (id: string) => one(row => ({ requests: row.requests, approval: row.approval }),
      'SELECT requests, approval FROM team_small_reviews WHERE itemId = ?', id),
    startSmallReview: (id: string, requests: string) =>
      run('UPDATE team_small_reviews SET requests = ?, approval = NULL WHERE itemId = ?', requests, id),
    approveSmall: (id: string, approval: number) =>
      run('UPDATE team_small_reviews SET approval = ? WHERE itemId = ? AND requests IS NOT NULL', approval, id),
    leadAcceptance: (id: string) => one((row): LeadAcceptance => ({
      commit: String(row.commit),
      reason: String(row.reason),
      leadId: String(row.leadId),
      ...(row.summary !== null ? { summary: String(row.summary) } : {}),
      ...(row.conflictBase !== null ? { conflictBase: String(row.conflictBase) } : {}),
      ...(row.conflictFiles !== null ? { conflictFiles: json<string[]>(row.conflictFiles, []) } : {}),
      ...(row.conflictTree !== null ? { conflictTree: String(row.conflictTree) } : {}),
      ...(row.extraFiles !== null ? { extraFiles: json<string[]>(row.extraFiles, []) } : {}),
      ...(row.unchangedConflictFiles !== null ? { unchangedConflictFiles: json<string[]>(row.unchangedConflictFiles, []) } : {}),
    }), 'SELECT * FROM team_lead_acceptances WHERE itemId = ?', id),
    setLeadAcceptance: (id: string, value: LeadAcceptance) => run(
      `INSERT OR REPLACE INTO team_lead_acceptances
        (itemId, "commit", reason, leadId, summary, conflictBase, conflictFiles, conflictTree, extraFiles, unchangedConflictFiles)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, value.commit, value.reason, value.leadId, value.summary ?? null,
      value.conflictBase ?? null,
      value.conflictFiles ? JSON.stringify(value.conflictFiles) : null,
      value.conflictTree ?? null,
      value.extraFiles ? JSON.stringify(value.extraFiles) : null,
      value.unchangedConflictFiles ? JSON.stringify(value.unchangedConflictFiles) : null,
    ),
    clearLeadAcceptance: (id: string) => run('DELETE FROM team_lead_acceptances WHERE itemId = ?', id),
    autoReview: (id: string) => !!db.prepare('SELECT 1 FROM team_items WHERE id = ? AND autoReview').get(id),
    itemWork: (itemId: string) => one(memberWork, 'SELECT * FROM team_member_work WHERE itemId = ? AND active = 1', itemId),
    work: (id: string) => one(memberWork, 'SELECT * FROM team_member_work WHERE id = ?', id),
    taskWork: (taskId: string) => all(memberWork, 'SELECT * FROM team_member_work WHERE taskId = ? ORDER BY rowid', taskId),
    merges: () => all(memberWork, 'SELECT * FROM team_member_work WHERE merge IS NOT NULL ORDER BY rowid'),
    addWork(value: Pick<MemberWork, 'id' | 'taskId' | 'itemId' | 'memberId' | 'workspace' | 'serverId' | 'checkoutRoot' | 'directory' | 'branch' | 'base'>) {
      run('INSERT INTO team_member_work (id, taskId, itemId, memberId, workspace, serverId, checkoutRoot, directory, branch, base) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        value.id, value.taskId, value.itemId, value.memberId, JSON.stringify(value.workspace), value.serverId,
        value.checkoutRoot, value.directory, value.branch, value.base);
      return store.work(value.id)!;
    },
    updateWork: (id: string, values: Partial<Pick<MemberWork, 'active' | 'ready' | 'sessionId' | 'merge' | 'base'>>) =>
      patch('team_member_work', id, values),
    addMessage(value: NewMessage, images?: DecodedImage[]) {
      const insert = () => {
        const now = Date.now();
        const records = images?.length ? images.map((entry) => ({ id: randomUUID(), type: entry.type, data: entry.data })) : [];
        const refs: TeamMessageImage[] | undefined = records.length ? records.map(({ id, type }) => ({ id, type })) : undefined;
        const payload: TeamMessagePayload = refs ? { ...(value.payload ?? {}), images: refs } : value.payload ?? {};
        const created = one(message, `INSERT INTO team_messages (teamId, taskId, itemId, sender, recipient, kind, text, payload, serverId, sessionId, createdAt)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`, value.teamId, value.taskId ?? null, value.itemId ?? null, value.from, value.to ?? null,
        value.kind, value.text, JSON.stringify(payload), value.serverId ?? null, value.sessionId ?? null, now)!;
        for (const record of records) {
          db.prepare('INSERT INTO team_images (id, teamId, messageId, mimeType, data, size, createdAt) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(record.id, value.teamId, created.id, record.type, record.data, record.data.byteLength, now);
        }
        if (listener && created.kind === 'question' && created.to === 'user' && created.taskId && payload.open) {
          notice({ taskId: created.taskId, questionId: created.id });
        }
        return created;
      };
      return images?.length ? store.transaction(insert) : insert();
    },
    image(teamId: string, id: string): StoredTeamImage | undefined {
      const row = db.prepare('SELECT id, teamId, messageId, mimeType, data, size FROM team_images WHERE id = ? AND teamId = ?')
        .get(id, teamId) as { id: string; teamId: string; messageId: number; mimeType: string; data: Buffer | Uint8Array; size: number } | undefined;
      if (!row) return undefined;
      return { id: row.id, teamId: row.teamId, messageId: row.messageId, type: row.mimeType,
        data: Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data), size: row.size };
    },
    imageSizes(teamId: string, ids: string[]): Map<string, number> {
      if (!ids.length) return new Map();
      const rows = db.prepare(`SELECT id, size FROM team_images WHERE teamId = ? AND id IN (${ids.map(() => '?').join(', ')})`)
        .all(teamId, ...ids) as { id: string; size: number }[];
      return new Map(rows.map(({ id, size }) => [id, size]));
    },
    imageDataUrls(teamId: string, ids: string[]): Map<string, string> {
      if (!ids.length) return new Map();
      const rows = db.prepare(`SELECT id, mimeType, data FROM team_images WHERE teamId = ? AND id IN (${ids.map(() => '?').join(', ')})`)
        .all(teamId, ...ids) as { id: string; mimeType: string; data: Buffer | Uint8Array }[];
      return new Map(rows.map(({ id, mimeType, data }) => [id, encodeImageDataUrl(mimeType, data)]));
    },
    message: (id: number) => one(message, 'SELECT * FROM team_messages WHERE id = ?', id),
    updateMessage: (id: number, values: Partial<Pick<TeamMessage, 'payload' | 'taskId' | 'text' | 'serverId' | 'sessionId'>> &
      { recipient?: string }) => patch('team_messages', id, values),
    messages: (teamId: string, limit: number, before = Number.MAX_SAFE_INTEGER) =>
      all(message, 'SELECT * FROM team_messages WHERE teamId = ? AND id < ? ORDER BY id DESC LIMIT ?', teamId, before, limit).reverse(),
    latestForUser: (teamId: string) => one(message, "SELECT * FROM team_messages WHERE teamId = ? AND kind IN ('question', 'report') ORDER BY id DESC LIMIT 1", teamId),
    lastDirectMessage: (teamId: string): TeamSummary['last'] => {
      let before = Number.MAX_SAFE_INTEGER;
      const stmt = db.prepare(`SELECT id, sender, recipient, kind, substr(text, 1, 200) AS text, payload, createdAt
        FROM team_messages WHERE teamId = ? AND id < ? ORDER BY id DESC LIMIT 32`);
      for (;;) {
        const rows = stmt.all(teamId, before) as Row[];
        if (!rows.length) return undefined;
        for (const row of rows) {
          const candidate = {
            id: Number(row.id),
            from: String(row.sender),
            to: row.recipient === null ? undefined : String(row.recipient),
            kind: String(row.kind) as TeamMessage['kind'],
            text: String(row.text),
            payload: json<TeamMessagePayload>(row.payload, {}),
            createdAt: Number(row.createdAt),
          };
          if (!candidate.payload.leadSession && isDirectTeamMessage(candidate) && !isSessionWaitNotice(candidate)) {
            return { id: candidate.id, from: candidate.from, kind: candidate.kind, text: candidate.text, createdAt: candidate.createdAt };
          }
        }
        if (rows.length < 32) return undefined;
        before = Number(rows[rows.length - 1].id);
      }
    },
    messagesAfter: (teamId: string, id: number, limit: number) =>
      all(message, 'SELECT * FROM team_messages WHERE teamId = ? AND id > ? ORDER BY id DESC LIMIT ?', teamId, id, limit).reverse(),
    // A check skips discussion, but still needs its notices even behind a backlog of mentions.
    noticesAfter: (teamId: string, id: number, memberId: string) =>
      all(message, `SELECT * FROM team_messages WHERE teamId = ? AND id > ? AND kind = 'notify'
        AND recipient = ? ORDER BY id LIMIT 60`, teamId, id, memberId),
    // SQLite lower() misses non-ASCII case pairs. Filter candidates with the prompt's
    // matcher before limiting the batch. The prompt also checks longer active handles.
    addressedAfter(teamId: string, id: number, member: TeamMember) {
      const candidates = db.prepare(`SELECT * FROM team_messages WHERE teamId = ? AND id > ? AND
        (recipient = ? OR EXISTS (SELECT 1 FROM json_each(payload, '$.asked') WHERE json_extract(value, '$.id') = ?)
          OR (kind = 'message' AND (instr(text, '@') OR instr(text, '＠'))))
        ORDER BY id`);
      const result: TeamMessage[] = [];
      for (const row of candidates.iterate(teamId, id, member.id, member.id)) {
        const entry = message(row as Row);
        if (mentions(entry, member)) result.push(entry);
        if (result.length === 60) break;
      }
      return result;
    },
    // Direct plans must reach the lead even when the normal group history window has rolled past them.
    directStarts: (teamId: string, after: number) => all((row) => row as unknown as DirectStart,
      `SELECT p.id, t.number, m.handle, i.key, i.title FROM team_messages p
       JOIN team_tasks t ON t.id = p.taskId JOIN team_items i ON i.id = p.itemId JOIN team_members m ON m.id = p.sender
       WHERE p.teamId = ? AND p.id > ? AND ${directPlanWhere} ORDER BY p.id`, teamId, after),
    directPlan: (task: TeamTask, item: TeamItem) => one(message,
      `SELECT p.* FROM team_messages p JOIN team_members m ON m.id = p.sender
       WHERE p.teamId = ? AND p.taskId = ? AND p.itemId = ? AND p.sender = ? AND ${directPlanWhere} LIMIT 1`,
      task.teamId, task.id, item.id, item.assigneeId),
    taskMessages: (taskId: string) => all(message, 'SELECT * FROM team_messages WHERE taskId = ? ORDER BY id', taskId),
    openMessages: (taskId: string, kind: 'doubt' | 'question' | 'ask' | 'notify') =>
      all(message, 'SELECT * FROM team_messages WHERE taskId = ? AND kind = ? ORDER BY id', taskId, kind).filter(({ payload }) => payload.open),
    participants: (taskId: string) => all(row => ({ id: String(row.memberId), built: row.purpose === 'work' }),
      `SELECT DISTINCT memberId, purpose FROM team_deliveries WHERE taskId = ? AND purpose IN ('work','review')
        AND (startedAt IS NOT NULL OR status = 'done')`, taskId),
    pendingCheckDecision: (memberId: string) => !!db.prepare(`SELECT 1 FROM team_deliveries d
      JOIN team_messages m ON m.taskId = d.taskId AND m.kind = 'question'
      WHERE d.memberId = ? AND d.purpose = 'accept' AND d.status IN ('failed', 'dropped')
        AND json_extract(m.payload, '$.deliveryId') = d.id AND json_extract(m.payload, '$.open')
        AND json_extract(m.payload, '$.checkOutcome') IS NOT 'ended' LIMIT 1`).get(memberId),
    openQuestions: (teamId: string) =>
      all(message, `SELECT * FROM team_messages WHERE teamId = ? AND kind = 'question'
        AND json_extract(payload, '$.open') ORDER BY createdAt, id`, teamId),
    addDelivery(value: Omit<Delivery, 'id' | 'status' | 'nudged'> & { nudged?: boolean }) {
      const id = randomUUID();
      run(`INSERT INTO team_deliveries (id, teamId, taskId, itemId, memberId, purpose, event, replyTo, nudged, priority, checkMessage, checkEndpoint)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, value.teamId, value.taskId, value.itemId ?? null, value.memberId, value.purpose,
      value.event, value.replyTo ?? null, Number(!!value.nudged), Number(value.priority ?? 0), value.checkMessage ?? null, value.checkEndpoint ?? null);
      return store.delivery(id)!;
    },
    turnsIn: (serverId: string, sessionId: string) => all(delivery, "SELECT * FROM team_deliveries WHERE serverId = ? AND sessionId = ? AND status != 'failed'", serverId, sessionId),
    checkEndpoint: (handoff: number) => one(row => String(row.checkEndpoint),
      "SELECT checkEndpoint FROM team_deliveries WHERE purpose = 'accept' AND replyTo = ? AND checkEndpoint IS NOT NULL LIMIT 1", handoff),
    delivery: (id: string) => one(delivery, 'SELECT * FROM team_deliveries WHERE id = ?', id),
    deliveries: (...statuses: Delivery['status'][]) =>
      all(delivery, `SELECT * FROM team_deliveries WHERE status IN (${statuses.map(() => '?').join(', ')}) ORDER BY priority DESC, rowid`, ...statuses),
    updateDelivery(id: string, values: Partial<Delivery>) {
      patch('team_deliveries', id, values);
      if (values.sessionId) owners.rememberTurn(id);
      if (values.status && values.status !== 'running') {
        const row = db.prepare('SELECT memberId FROM team_deliveries WHERE id = ?').get(id) as { memberId: string } | undefined;
        if (row) pruneWaitStmt.run(row.memberId);
      }
    },
    claim: (id: string) => run("UPDATE team_deliveries SET status = 'sending' WHERE id = ? AND status = 'queued'", id) === 1,
    session: (memberId: string) => one((row) => ({ ...row, told: json(row.told, {}) }) as unknown as MemberSession, 'SELECT * FROM team_sessions WHERE memberId = ?', memberId),
    sessionOwners: owners.get,
    // Running turns already read native detail. For the rest, check only current bindings, including paused ones.
    unobservedSessions: () => unobserved.all() as { memberId: string; serverId: string; sessionId: string; waiting: number }[],
    // One waiting interval can span a queue, a turn, a pause and a restart. Record it with the chat notice.
    observeSessionQuestion(memberId: string, serverId: string, sessionId: string, asking: boolean, delivery?: Delivery): string | undefined {
      const current = binding.get(memberId, serverId, sessionId, delivery?.id ?? null) as { teamId: string; handle: string; waiting: number } | undefined;
      if (!current || Boolean(current.waiting) === asking) return;
      const { teamId, handle } = current;
      if (!asking) {
        run('DELETE FROM team_session_waits WHERE memberId = ?', memberId);
        return teamId;
      }
      store.transaction(() => {
        run('INSERT OR REPLACE INTO team_session_waits (memberId, serverId, sessionId, createdAt) VALUES (?, ?, ?, ?)', memberId, serverId, sessionId, Date.now());
        store.addMessage({ teamId, taskId: delivery?.taskId, itemId: delivery?.itemId, serverId, sessionId,
          from: 'gate', to: 'user', kind: 'system',
          text: sessionWaitNoticeText(handle) });
      });
      return teamId;
    },
    waitingSessions() {
      const rows = allWaitingStmt.all() as (TeamWaitingSession & { teamId: string })[];
      const byTeam = new Map<string, TeamWaitingSession[]>();
      for (const { teamId, ...entry } of rows) {
        const list = byTeam.get(teamId) ?? [];
        list.push(entry);
        byTeam.set(teamId, list);
      }
      return byTeam;
    },
    teamWaitingSessions: (teamId: string) => teamWaitingStmt.all(teamId) as TeamWaitingSession[],
    saveSession(memberId: string, { serverId, cwd, sessionId, told }: MemberSession) {
      const current = store.member(memberId);
      if (current) backfillLegacyRoster(current.teamId, memberId);
      const changed = run(`INSERT INTO team_sessions (memberId, serverId, cwd, sessionId, told) VALUES (?, ?, ?, ?, ?) ON CONFLICT (memberId)
        DO UPDATE SET serverId = excluded.serverId, cwd = excluded.cwd, sessionId = excluded.sessionId, told = excluded.told`,
      memberId, serverId, cwd, sessionId, JSON.stringify(told));
      pruneWaitStmt.run(memberId);
      owners.invalidate();
      return changed;
    },
    sessionTaken: (serverId: string, sessionId: string, exceptMemberId?: string) =>
      !!one((row) => row, `SELECT 1 FROM team_sessions s JOIN team_members m ON m.id = s.memberId
        WHERE s.serverId = ? AND s.sessionId = ? AND s.memberId IS NOT ? AND m.removed = 0`, serverId, sessionId, exceptMemberId ?? null),
    forgetSession(memberId: string) {
      const current = store.member(memberId);
      if (current) backfillLegacyRoster(current.teamId, memberId);
      run('DELETE FROM team_session_waits WHERE memberId = ?', memberId);
      const deleted = run('DELETE FROM team_sessions WHERE memberId = ?', memberId);
      if (deleted) owners.invalidate();
      return deleted;
    },
    // Legacy /teams clients use this short-lived list to suppress individual turn alerts.
    activeSessions: () => all((row) => JSON.stringify([row.serverId, row.sessionId]), `SELECT DISTINCT d.serverId, d.sessionId FROM team_deliveries d
      JOIN team_tasks t ON t.id = d.taskId WHERE d.sessionId IS NOT NULL AND (t.finishedAt IS NULL OR t.finishedAt > ?)`, Date.now() - 10 * 60_000),
    // Same sources as /teams. A question or native session wait may remain after every member has gone idle or paused.
    liveTeams: () => db.prepare(`WITH work AS (
        SELECT teamId, count(DISTINCT memberId) AS members, max(startedAt) AS startedAt
        FROM team_deliveries WHERE status IN ('sending','running') GROUP BY teamId
      ), questions AS (
        SELECT teamId, max(createdAt) AS askedAt FROM team_messages
        WHERE kind = 'question' AND json_extract(payload, '$.open') GROUP BY teamId
      ), session_waits AS (
        SELECT m.teamId, max(w.createdAt) AS waitedAt ${activeWaitJoin} GROUP BY m.teamId
      )
      SELECT t.id, t.name, coalesce(w.members, 0) AS members,
        (q.askedAt IS NOT NULL OR sw.teamId IS NOT NULL) AS waiting,
        max(coalesce(w.startedAt, t.createdAt), coalesce(q.askedAt, 0), coalesce(sw.waitedAt, 0)) AS updatedAt
      FROM teams t LEFT JOIN work w ON w.teamId = t.id LEFT JOIN questions q ON q.teamId = t.id
      LEFT JOIN session_waits sw ON sw.teamId = t.id
      WHERE w.teamId IS NOT NULL OR q.teamId IS NOT NULL OR sw.teamId IS NOT NULL`).all() as {
        id: string; name: string; members: number; waiting: number; updatedAt: number;
      }[],
  };
  return store;
}
export type TeamStore = ReturnType<typeof createTeamStore>;
