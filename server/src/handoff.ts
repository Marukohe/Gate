import type { Item, SessionDetail } from './types.js';

// A deterministic, bounded excerpt of a native conversation for starting a new task elsewhere.
// It is read through the tool's own history pages and never stored by Gate.
export const HANDOFF_MAX_PAGES = 40;
export const HANDOFF_MAX_CHARS = 24_000;
const MESSAGE_MAX = 4_000;
const TOOL_MAX = 160;

export interface Handoff { text: string; truncated: boolean }

const clip = (text: string, max: number) => text.length > max ? `${text.slice(0, max)} […]` : text;
const line = (text: string) => text.replace(/\s+/g, ' ').trim();
// Keep the excerpt from closing its own wrapper.
const escape = (text: string) => text.replace(/<\/?context\b/gi, match => match.replace('<', '‹'));
const attribute = (text: string) => line(text).replace(/["<>&]/g, '').slice(0, 300);

function entry(item: Item) {
  const images = item.images?.length ? ` [${item.images.length} image${item.images.length > 1 ? 's' : ''}]` : '';
  if (item.kind === 'user') return `User:${images}\n${clip(item.text.trim(), MESSAGE_MAX)}`;
  if (item.kind === 'assistant') return `Assistant:\n${clip(item.text.trim(), MESSAGE_MAX)}`;
  if (item.kind === 'tool') {
    const title = line(item.title || item.text.split('\n')[0] || 'Tool');
    return `[tool] ${clip(title, TOOL_MAX)}${item.status ? ` (${line(item.status)})` : ''}`;
  }
  return undefined;
}

export async function readHandoff(read: (cursor?: string) => Promise<SessionDetail>): Promise<Handoff> {
  let detail = await read();
  const head = detail;
  let items = detail.items;
  let truncated = false;
  for (let page = 1; detail.nextCursor; page++) {
    if (page >= HANDOFF_MAX_PAGES) { truncated = true; break; }
    detail = await read(detail.nextCursor);
    items = [...detail.items, ...items];
  }
  const entries = items.filter(item => item.kind !== 'notice' && (item.text.trim() || item.images?.length || item.kind === 'tool'))
    .map(entry).filter((value): value is string => !!value).map(escape);
  // Keep the opening request and as many recent entries as fit.
  const first = entries.findIndex(value => value.startsWith('User:'));
  const opening = first >= 0 ? entries[first] : undefined;
  const kept: string[] = [];
  let size = opening?.length ?? 0;
  for (let index = entries.length - 1; index > first; index--) {
    if (size + entries[index].length + 2 > HANDOFF_MAX_CHARS) break;
    kept.unshift(entries[index]); size += entries[index].length + 2;
  }
  const omitted = entries.length - kept.length - (opening ? 1 : 0);
  if (omitted > 0) truncated = true;
  const { session, toolName } = head;
  const body = [
    ...opening ? [opening] : [],
    ...omitted > 0 ? [`[… ${omitted} earlier entr${omitted === 1 ? 'y' : 'ies'} omitted …]`] : [],
    ...kept,
  ];
  const text = [
    `<context source="${attribute(session.name || session.id)}" tool="${attribute(toolName ?? '')}" cwd="${attribute(session.cwd)}">`,
    body.join('\n\n') || '(No messages)',
    '</context>',
  ].join('\n');
  return { text, truncated };
}
