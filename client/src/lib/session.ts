import type { Item, SessionDetail, SessionState } from '../../../server/src/types';

export const labels: Record<SessionState, string> = { running: 'Running', waiting: 'Needs you', idle: 'Idle', saved: 'Saved', error: 'Error', unknown: 'Unknown' };

// Claude's ACP bridge replays the generated context summary as a user message.
const continuation = /^This session is being continued from a previous conversation that ran out of context\. The summary below covers the earlier portion of the conversation\.\s+Summary:[ \t]*\r?\n\s*\S/;

export function isContextSummary(item: Item, toolName?: string) {
  return toolName === 'Claude Code' && item.kind === 'user' && !item.images?.length && continuation.test(item.text);
}

export function simpleMessages({ items, toolName }: SessionDetail) {
  return items.filter(item => item.kind !== 'tool' && !isContextSummary(item, toolName));
}

export interface PendingMessage {
  item: Item;
  afterId?: string;
}

export function pendingMessage(text: string, images?: string[], afterId?: string): PendingMessage {
  const id = `pending-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return { item: { id, kind: 'user', text, images }, afterId };
}

// A reply or a stale history page can arrive before the user's own message.
// Only match echoes after the send position, consuming each native item once.
export function reconcileMessages(items: Item[], pending: PendingMessage[]) {
  if (!pending.length) return { items, pending };
  const ordered = items.slice();
  const remaining: PendingMessage[] = [];
  let position = 0;
  let lastEcho = -1;
  for (const message of pending) {
    const { item, afterId } = message;
    const anchor = afterId ? ordered.findIndex(entry => entry.id === afterId) : -1;
    position = Math.max(position, anchor + 1);
    const index = ordered.findIndex((entry, i) => i >= position && entry.kind === 'user' &&
      entry.text.trim() === item.text.trim() && (entry.images?.length ?? 0) === (item.images?.length ?? 0) &&
      !entry.images?.some((src, i) => src.startsWith('data:') && src !== item.images?.[i]));
    if (index < 0) {
      // Two identical sends may share an anchor. Never reuse the first echo on the next render.
      remaining.push(lastEcho > anchor ? { item, afterId: ordered[lastEcho].id } : message);
      ordered.splice(position, 0, item);
    } else {
      lastEcho = position;
      if (index !== position) {
        const [echo] = ordered.splice(index, 1);
        ordered.splice(position, 0, echo);
      }
    }
    position++;
  }
  return { items: ordered, pending: remaining };
}
