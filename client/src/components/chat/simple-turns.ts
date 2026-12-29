import type { Item, SessionState } from '@shared/types';
import { isContextSummary } from '@/lib/session';

export interface SimpleTurn {
  key: string;
  items: Item[];
  updates: Set<Item>;
  answerStart: number;
  partial: boolean;
  foldId?: string;
  active: boolean;
}

// Items are immutable. Streaming replaces the last item, without invalidating
// length and Markdown checks for the rest of a long conversation.
const eligible = new WeakMap<Item, boolean>();
const block = /^(?: {0,3}(?:#{1,6}(?:\s|$)|[-*+]\s|\d{1,9}[.)]\s|>|\x60{3}|~{3}|\|)|(?: {4}|\t)\S)|^.+\n {0,3}(?:=+|-+)\s*$|^.*\|.*\n *:?-+:? *\|/m;
const link = /!?\[[^\]\n]*\]\s*(?:\(|\[)|https?:\/\/|www\.|<mailto:|[\w.+-]+@[\w.-]+\.\w+/i;

function shortUpdate(item: Item) {
  if (item.images?.length) return false;
  let width = 0;
  for (const c of item.text) {
    if (/\s/.test(c)) continue;
    width += c.charCodeAt(0) < 128 ? 1 : 2;
    if (width > 240) return false;
  }
  return width > 0 && !/[?？]\s*$/.test(item.text) && !block.test(item.text) && !link.test(item.text);
}

export function simpleRowCount(turns: SimpleTurn[], opened: ReadonlySet<string>) {
  return turns.reduce((n, turn) => n + turn.items.length -
    (turn.foldId && !opened.has(turn.foldId) ? turn.updates.size - 1 : 0), 0);
}

export function simpleTurns(items: Item[], toolName: string | undefined, state: SessionState,
  hasMore: boolean, interrupted?: ReadonlySet<string>) {
  const turns: SimpleTurn[] = [];
  let rows: Item[] = [];
  let partial = hasMore;
  // If the complete history starts with tools or assistant output, there is
  // no user turn to group yet. A paged-in fragment has a known missing start.
  let inTurn = hasMore;
  let tool: string | undefined;
  let after = 0;
  let failed = false;

  function finish(active: boolean) {
    if (rows.length) {
      const updates = new Set<Item>();
      for (let i = 0; inTurn && i < after; i++) {
        const row = rows[i];
        if (row.kind !== 'assistant') continue;
        if (!eligible.has(row)) eligible.set(row, shortUpdate(row));
        if (eligible.get(row)) updates.add(row);
      }
      const answered = tool && !active && !failed && updates.size >= 2 &&
        rows.slice(after).some(row => row.kind === 'assistant' && row.text.trim());
      turns.push({ key: rows[0].id, items: rows, updates, answerStart: after, partial, active,
        // The last tool is stable when an older page adds more updates to this turn.
        foldId: answered ? tool : undefined });
    }
    rows = [];
    partial = false;
    tool = undefined;
    after = 0;
    failed = false;
  }

  for (const item of items) {
    if (item.kind === 'user' || (item.kind === 'tool' && item.title === 'contextCompaction')) {
      finish(false);
      inTurn = true;
      if (item.kind === 'tool' || isContextSummary(item, toolName)) continue;
    }
    if (item.kind === 'notice' || interrupted?.has(item.id)) failed = true;
    if (item.kind === 'tool') {
      tool = item.id;
      after = rows.length;
    } else {
      rows.push(item);
    }
  }
  finish(state !== 'idle' && state !== 'saved');
  return turns;
}
