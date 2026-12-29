import type { TeamHandbookConflict, TeamUpdate } from '@shared/types';
import { api, ApiError } from '@/lib/api';

// PUT /teams/:id uses string.length. The smaller limit for the lead's
// automated edits does not apply to the user's editor.
export const editorLimit = 20_000;

interface Entry { start: number; raw: string; body: string }

/** Only top-level bullets start entries (server/src/teams/handbook.ts).
 * Keep offsets into the original so that even line endings outside an edit survive. */
export function splitHandbook(text: string) {
  const rows: Entry[] = [];
  let start = /^[-*+] /.test(text) ? 0 : undefined, preamble = '';
  function take(end: number) {
    if (start === undefined) { preamble = text.slice(0, end); return; }
    const raw = text.slice(start, end);
    rows.push({ start, raw, body: raw.slice(2) });
  }
  for (const match of text.matchAll(/\r?\n(?=[-*+] [^\n])/g)) {
    take(match.index);
    start = match.index + match[0].length;
  }
  take(text.length);
  return { preamble, rows };
}

export const entryCount = (n: number) => n === 1 ? '1 entry' : `${n} entries`;

export type HandbookTarget = number | 'add' | 'text';
export interface HandbookEdit { before: string; target: HandbookTarget; draft: string }

// Without text after the bullet on the same line, the server treats the
// entire entry as a continuation of the previous one.
export function entryProblem({ target, draft }: HandbookEdit) {
  if (target !== 'text' && !draft.split(/[\r\n]/, 1)[0].trim()) return 'Enter text on the first line of this entry.';
}

/** Return null if the entry changed, disappeared or cannot be identified uniquely.
 * Never infer identity from the current row number after a conflict. */
export function editHandbook({ before, target, draft }: HandbookEdit, current = before, remove = false): string | null {
  if (target === 'text') return current === before ? draft : null;
  // As for a lead edit, pasted bullets in an individual entry are continuations.
  const body = draft.replace(/\n(?=[-*+] )/g, '\n  ');
  if (target === 'add') return current + (current && !current.endsWith('\n') ? '\n' : '') + '- ' + body;
  const { rows } = splitHandbook(before);
  let entry = rows[target];
  if (current !== before) {
    const same = (row: Entry) => row.raw === entry.raw;
    const matches = splitHandbook(current).rows.filter(same);
    if (matches.length !== 1 || rows.filter(same).length !== 1) return null;
    entry = matches[0];
  }
  const left = current.slice(0, entry.start), right = current.slice(entry.start + entry.raw.length);
  if (remove) return right ? left + right.replace(/^\r?\n/, '') : left.replace(/\r?\n$/, '');
  return left + entry.raw.slice(0, 2) + body + right;
}

/** The server compares and writes atomically. Reapply at most once, only
 * after an explicit rejection. Never replay a request with unknown outcome. */
export async function saveHandbook(id: string, edit: HandbookEdit, remove = false) {
  const problem = entryProblem(edit);
  if (!remove && problem) throw new Error(problem);
  let handbookBefore = edit.before;
  for (let attempt = 0; ; attempt++) {
    const handbook = editHandbook(edit, handbookBefore, remove);
    if (handbook === null || attempt > 1) return { conflict: handbookBefore };
    if (handbook.length > Math.max(editorLimit, handbookBefore.length)) {
      throw new Error('The combined handbook exceeds 20,000 characters. Shorten your draft and try again.');
    }
    try {
      await api(`/teams/${encodeURIComponent(id)}`, {
        method: 'PUT', body: JSON.stringify({ handbook, handbookBefore } satisfies TeamUpdate),
      });
      return;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
      const current = (error.body as TeamHandbookConflict | null)?.handbook;
      if (typeof current !== 'string') throw error;
      handbookBefore = current;
    }
  }
}
