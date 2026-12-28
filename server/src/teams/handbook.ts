import type { GateSqlite } from '../sqlite.js';
import type { Team, TeamMember, TeamTask } from '../types.js';
import type { TeamAction } from './protocol.js';
import type { Delivery, Told } from './store.js';

const LIMIT = 4000;
const MAX_CHANGES = 8;
const size = (text: string) => Array.from(text).length;
export const handbookActions = ['remember', 'forget', 'decline'];
export const handbookGuide = `- {"type":"remember","text":"..."} — add one team agreement. Optional "entry":2 replaces entry 2. Optional "suggestion":7 accepts suggestion 7 using your own final wording.
- {"type":"forget","entry":2,"text":"reason"} — delete an agreement.
- {"type":"decline","suggestion":7,"text":"reason"} — dismiss a suggestion.
Only the lead writes the handbook. For every edit in this reply, use N from the [entry N] label before applying any edits. Lines prefixed with | continue the same entry, even if numbered. Keep the result within ${LIMIT} characters. Preserve the user's authorizations and limits.`;
export const suggestGuide = 'You may add {"type":"suggest","text":"..."} to propose a lasting agreement. Only the lead can change the handbook.';

// A malformed entry number must never silently turn a rewrite into an append.
export function parseHandbookAction(type: string, source: Record<string, unknown>):
    { problem: string } | { text: string; entry?: number; suggestion?: number } {
  const text = typeof source.text === 'string' && source.text.trim();
  if (!text) return { problem: type + ' requires non-empty text.' };
  const number = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
  const entry = number(source.entry);
  const suggestion = number(source.suggestion);
  if ((type === 'forget' || 'entry' in source) && (!entry || !['forget', 'remember'].includes(type))) {
    return { problem: 'Use a positive entry number only with remember or forget.' };
  }
  if ((type === 'decline' || 'suggestion' in source) && (!suggestion || !['decline', 'remember'].includes(type))) {
    return { problem: 'Use a positive suggestion number only with remember or decline.' };
  }
  return { text, entry, suggestion };
}

export const isHandbookRecord = (text: string) => /^(User edit: )?(Added to the handbook:|Removed from the handbook:|Updated the handbook:)/.test(text);

// Keep the settings text as the source of truth. Only top-level bullets start
// entries. A plain-text preamble and any continuation lines stay together.
const entries = (text: string) => text.trim() ? text.split(/\n(?=[-*+] [^\n])/).filter(s => s.trim()) : [];
const body = (entry: string) => entry.replace(/^[-*+] /, '');
const bullet = (text: string) => '- ' + text.replace(/\n(?=[-*+] )/g, '\n  ');
// Distinguish editable numbers from lists and even literal entry labels in
// the body. These markers belong only in prompts, never in settings or logs.
const promptBody = (entry: string) => body(entry).replace(/\r\n|[\r\n\u0085\u2028\u2029]/g, '\n  | ');
const numbered = (entry: string, index: number) => `[entry ${index + 1}] ${promptBody(entry)}`;

type Change = { before?: string; after?: string; oldIndex: number; index: number };
function changes(old: string[], current: string[]) {
  // Match unchanged entries in order, consuming each occurrence once. Inserting
  // at the top should not turn the rest of the handbook into replacements.
  const positions = new Map<string, number[]>();
  for (let i = current.length - 1; i >= 0; i--) {
    const list = positions.get(current[i]) ?? [];
    list.push(i);
    positions.set(current[i], list);
  }
  const result: Change[] = [];
  const shifts: string[] = [];
  let oldIndex = 0, index = 0;
  for (let i = 0; i <= old.length; i++) {
    const matches = positions.get(old[i]);
    while (matches?.length && matches.at(-1)! < index) matches.pop();
    const j = i === old.length ? current.length : matches?.pop();
    if (j === undefined) continue;
    const gap = oldIndex < i || index < j;
    // Pair replacements inside the gap between unchanged entries. Extra
    // entries on either side are removals or additions.
    while (oldIndex < i || index < j) {
      const difference = (i - oldIndex) - (j - index);
      const before = difference >= 0 ? old[oldIndex] : undefined;
      const after = difference <= 0 ? current[index] : undefined;
      result.push({ oldIndex, index, before, after });
      if (before !== undefined) oldIndex++;
      if (after !== undefined) index++;
    }
    if (i === old.length) break;
    // Give the lead explicit new indices without repeating unchanged text.
    if (gap && i !== j) {
      shifts.push('old #' + (i + 1) + ' → #' + (j + 1));
    }
    oldIndex = i + 1;
    index = j + 1;
  }
  return { result, shifts };
}

function record(before?: string, after?: string, reason?: string) {
  if (before === undefined) return `Added to the handbook: ${body(after!)}`;
  if (after === undefined) return `Removed from the handbook: ${body(before)}` + (reason ? `\nReason: ${reason}` : '');
  return `Updated the handbook:\nBefore: ${body(before)}\nAfter: ${body(after)}`;
}

export function userHandbookRecords(before: string, after: string) {
  return changes(entries(before), entries(after)).result.map(change => 'User edit: ' + record(change.before, change.after));
}

export function handbookPrompt(text: string, previous: string | undefined, lead: boolean) {
  const parts: string[] = [];
  if (previous !== text) {
    const current = entries(text);
    const diff = previous === undefined ? undefined : changes(entries(previous), current);
    if (diff?.result.length && diff.result.length <= MAX_CHANGES) {
      parts.push(`Team handbook changes (old numbers refer to the previous version, new numbers to the result, ${current.length} entries):\n` +
        diff.result.map(({ before, after, oldIndex, index }) => {
          if (after === undefined) return `Removed #${oldIndex + 1}: ${promptBody(before!)}`;
          const label = before === undefined ? 'Added' : `Replaced old #${oldIndex + 1} with`;
          return `${label} ${numbered(after, index)}`;
        }).join('\n'));
      if (lead && diff.shifts.length) parts.push('Renumber unchanged runs starting at ' + diff.shifts.join(', ') + '.');
    } else if (current.length || previous || lead) {
      parts.push('Team handbook (replaces any previous version):\n' + (current.map(numbered).join('\n') || '(empty)'));
    }
  }
  if (lead && size(text) > LIMIT) parts.push(`The handbook exceeds ${LIMIT} characters. Shorten it first. Only changes reducing its total length can be saved.`);
  return parts;
}

export interface HandbookInbox { pending: number[]; receipts: number[]; lines: string[] }

export function createHandbook(db: GateSqlite) {
  db.exec(`CREATE TABLE IF NOT EXISTS team_handbook_suggestions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, teamId TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
    memberId TEXT NOT NULL, handle TEXT NOT NULL, taskNumber INTEGER NOT NULL, text TEXT NOT NULL,
    decision TEXT, notified INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS team_handbook_pending ON team_handbook_suggestions(teamId, memberId) WHERE notified = 0`);
  return {
    suggest(task: TeamTask, member: TeamMember, text: string) {
      db.prepare('INSERT INTO team_handbook_suggestions (teamId, memberId, handle, taskNumber, text) VALUES (?, ?, ?, ?, ?)')
        .run(task.teamId, member.id, member.handle, task.number, text);
    },
    inbox(member: TeamMember, delivery: Delivery): HandbookInbox {
      const lead = member.role === 'lead' && (delivery.purpose === 'lead' || delivery.purpose === 'report');
      const rows = db.prepare(`SELECT id, handle, taskNumber, text, decision FROM team_handbook_suggestions
        WHERE teamId = ? AND notified = 0 AND ((? AND decision IS NULL) OR (memberId = ? AND decision IS NOT NULL)) ORDER BY id`)
        .all(delivery.teamId, Number(lead), member.id) as { id: number; handle: string; taskNumber: number; text: string; decision: string | null }[];
      const inbox: HandbookInbox = { pending: [], receipts: [], lines: [] };
      for (const row of rows) {
        if (row.decision) {
          inbox.receipts.push(row.id);
          inbox.lines.push(`Suggestion #${row.id} ${row.decision}\n  Your proposal (task #${row.taskNumber}): ${row.text}`);
        } else {
          inbox.pending.push(row.id);
          inbox.lines.push(`Suggestion #${row.id} from @${row.handle} (task #${row.taskNumber}): ${row.text}`);
        }
      }
      return inbox;
    },
    // A decision arriving while this prompt is in flight belongs to the next turn.
    acknowledge(inbox: HandbookInbox) {
      if (inbox.receipts.length) db.prepare('UPDATE team_handbook_suggestions SET notified = 1 WHERE id IN (SELECT value FROM json_each(?))')
        .run(JSON.stringify(inbox.receipts));
    },
    // Validate before applying other actions, but defer all writes until the
    // reply needs no correction. Both steps run in the same reply transaction.
    prepare(team: Team, member: TeamMember, told: Partial<Told>, actions: TeamAction[], log: (text: string) => void) {
      const edits = actions.filter(a => handbookActions.includes(a.type));
      if (!edits.length) return;
      if (member.role !== 'lead' || member.removed || member.teamId !== team.id) return 'Only the current lead may edit the handbook.';
      const original = entries(team.handbook);
      const next = [...original];
      const touched = new Set<number>();
      const decisions = new Map<number, string>();
      const records: string[] = [];
      for (const { type, entry, suggestion, text } of edits) {
        if (!text) return `${type} needs text.`;
        if (suggestion !== undefined) {
          if (!told.suggestions?.includes(suggestion) || decisions.has(suggestion) ||
              !db.prepare('SELECT 1 FROM team_handbook_suggestions WHERE id = ? AND teamId = ? AND decision IS NULL').get(suggestion, team.id)) {
            return `Check the pending handbook suggestions. Suggestion #${suggestion} is unavailable or repeated.`;
          }
          decisions.set(suggestion, `${type === 'decline' ? 'declined' : 'accepted'}: ${text}`);
        }
        if (type === 'decline') continue;
        const after = type === 'forget' ? undefined : bullet(text);
        if (entry !== undefined) {
          if (told.handbook !== team.handbook) return 'The handbook changed. Reread it and use the new entry numbers. No edits were saved.';
          if (!original[entry - 1] || touched.has(entry)) return `Check the handbook. Entry #${entry} is unavailable or repeated.`;
          touched.add(entry);
          next[entry - 1] = after ?? '';
          records.push(record(original[entry - 1], after, text));
        } else if (after) {
          next.push(after);
          records.push(record(undefined, after));
        }
      }
      const result = next.filter(Boolean).join('\n');
      const total = size(result);
      if (records.length && total > LIMIT && total >= size(team.handbook)) {
        return `Shorten the handbook first. The proposed ${total} characters exceed ${LIMIT}. No edits or decisions were saved.`;
      }
      return () => {
        if (records.length) db.prepare('UPDATE teams SET handbook = ? WHERE id = ?').run(result, team.id);
        for (const [id, decision] of decisions) db.prepare('UPDATE team_handbook_suggestions SET decision = ? WHERE id = ?').run(decision, id);
        for (const message of records) log(message);
      };
    },
  };
}
