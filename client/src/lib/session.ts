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
