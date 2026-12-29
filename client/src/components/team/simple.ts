import { isDirectTeamMessage, placeTeamMessage } from '@shared/team-visibility';
import type { TeamItem, TeamMember, TeamMessage } from '@shared/types';

// Simple mode of the group chat. placeTeamMessage says where a message goes. Nothing is dropped: a message is shown, or it is inside a line or details.
export type LineType = 'rounds' | 'approved' | 'checked' | 'changes' | 'revised' | 'finished' | 'check-started' | 'check-passed' | 'check-part' | 'check-approved'
  | 'talk' | 'settled' | 'handed' | 'notes' | 'more';
export interface Line {
  type: LineType; messages: TeamMessage[]; taskId?: string; itemId?: string;
  // The member who did the work and the one who looked at it.
  a?: string; b?: string; count?: number; total?: number;
  // Talk lines keep participants in speaking and addressing order, even before replies arrive.
  people?: string[]; asked?: boolean;
  // The lines behind "2 more".
  lines?: Line[];
}
export type Row = { id: number; message: TeamMessage; alert: boolean; routine: TeamMessage[]; line?: undefined } | { id: number; line: Line; message?: undefined };

const isCheck = ({ kind, payload }: TeamMessage) => !!payload.acceptance && (kind === 'handoff' || kind === 'approve');

// "Passed" speaks for the whole check, so it needs proof that nothing is missing: the total from the server, or a history
// without older pages. Handoffs come before approvals: with every handoff loaded, every approval after them is loaded too.
function checkLine(group: TeamMessage[], loaded: TeamMessage[], complete: boolean): Line {
  const last = group.filter(({ kind }) => kind === 'approve').at(-1);
  const base = { messages: group, taskId: group[0].taskId };
  if (!last) return { ...base, type: 'check-started', a: group[0].to };
  const all = loaded.filter((message) => isCheck(message) && message.id <= last.id && message.taskId === last.taskId
    && message.payload.check !== undefined && message.payload.check === last.payload.check);
  const people = (kind: 'handoff' | 'approve') => new Set(all.filter((message) => message.kind === kind).map(({ from, to }) => kind === 'handoff' ? to : from)).size;
  const count = people('approve'), handoffs = people('handoff');
  const total = last.payload.checks ?? all.find(({ payload }) => payload.checks)?.payload.checks ?? (complete ? handoffs : 0);
  return { ...base, a: last.from, count, total, type: total && count >= total ? 'check-passed' : total && handoffs >= total ? 'check-part' : 'check-approved' };
}

function itemLine(itemId: string, group: TeamMessage[]): Line | undefined {
  const results = group.filter(({ kind }) => kind === 'done' || kind === 'approve' || kind === 'reject'), last = results.at(-1);
  if (!last) return undefined;
  const returned = results.filter(({ kind }) => kind === 'reject');
  // The stored round also counts returns on pages that are not loaded.
  const rejects = Math.max(0, returned.length, ...returned.map(({ payload }) => payload.round ?? 0));
  const done = results.find(({ kind }) => kind === 'done');
  const base = { itemId, taskId: last.taskId, messages: group, count: rejects + 1 };
  if (last.kind === 'done') return { ...base, type: rejects ? 'revised' : 'finished', a: last.from };
  return { ...base, a: done?.from ?? last.to, b: last.from, type: last.kind === 'reject' ? 'changes' : rejects ? 'rounds' : done ? 'approved' : 'checked' };
}

function participants(messages: TeamMessage[]) {
  const people = new Set<string>();
  for (const { from, to, payload } of messages) {
    if (from !== 'gate') people.add(from);
    for (const { id } of payload.asked ?? []) people.add(id);
    if (to) people.add(to);
  }
  return [...people];
}

function talkLine(messages: TeamMessage[]): Line {
  const [first] = messages;
  const base = { messages, taskId: first.taskId, itemId: first.itemId };
  if (messages.every(({ kind }) => kind === 'doubt' || kind === 'resolved')) return { ...base, type: 'settled', a: first.from, b: first.to };
  if (messages.every(({ kind }) => kind === 'handoff')) return { ...base, type: 'handed', a: first.to };
  const people = participants(messages);
  const questions = messages.filter(({ kind }) => kind === 'ask');
  if (questions.length && questions.every(({ from }) => from === questions[0].from)) {
    // An internal note can arrive before the answer. Keep the question's order
    // if its participants (a subset of the whole line) already cover everyone.
    const addressed = participants(questions);
    if (addressed.length === people.length) return { ...base, type: 'talk', people: addressed, asked: true };
  }
  return { ...base, type: 'talk', people };
}

const SHOWN_LINES = 3;
// One line for each piece of work between two messages that are shown.
function foldRun(run: TeamMessage[], loaded: TeamMessage[], complete: boolean): Line[] {
  const checks = new Map<string, TeamMessage[]>(), items = new Map<string, TeamMessage[]>(), rest: TeamMessage[] = [], quiet: TeamMessage[] = [];
  // A work summary names only its author and reviewer. Keep group questions with their own participants.
  const groupQuestions = new Set(run.filter(m => m.kind === 'ask' && (m.payload.forUser || (m.payload.asked?.length ?? 0) > 1)).map(m => m.taskId));
  const talk = new Map<string, TeamMessage[]>();
  const add = (groups: Map<string, TeamMessage[]>, key: string, message: TeamMessage) => {
    const group = groups.get(key);
    if (group) group.push(message); else groups.set(key, [message]);
  };
  for (const message of run) {
    if (placeTeamMessage(message) === 'routine') quiet.push(message);
    else if (groupQuestions.has(message.taskId) && ['ask', 'answer', 'notify', 'message'].includes(message.kind)) {
      add(talk, message.taskId ?? '', message);
    }
    // An old check without a number must not be mixed with another round.
    else if (isCheck(message)) add(checks, `${message.taskId}/${message.payload.check ?? `#${message.id}`}`, message);
    else if (message.itemId) add(items, message.itemId, message);
    else rest.push(message);
  }
  const lines = [...checks.values()].map((group) => checkLine(group, loaded, complete));
  for (const [itemId, group] of items) {
    const line = itemLine(itemId, group);
    if (line) lines.push(line); else rest.push(...group);
  }
  // Questions and notes between members join a line of their task, or get one of their own.
  for (const message of rest.sort((a, b) => a.id - b.id)) {
    const host = lines.filter((line) => line.taskId === message.taskId && !line.type.startsWith('check')).at(-1);
    if (host) host.messages = [...host.messages, message].sort((a, b) => a.id - b.id); else add(talk, message.taskId ?? '', message);
  }
  for (const group of talk.values()) lines.push(talkLine(group.sort((a, b) => a.id - b.id)));
  lines.sort((a, b) => a.messages[0].id - b.messages[0].id);
  if (quiet.length && lines.length) {
    const last = lines[lines.length - 1];
    last.messages = [...last.messages, ...quiet].sort((a, b) => a.id - b.id);
    lines.sort((a, b) => a.messages[0].id - b.messages[0].id);
  } else if (quiet.length) lines.push({ type: 'notes', count: quiet.length, messages: quiet });
  if (lines.length <= SHOWN_LINES) return lines;
  return [moreLine(lines.slice(0, -SHOWN_LINES)), ...lines.slice(-SHOWN_LINES)];
}
const moreLine = (lines: Line[]): Line => ({ type: 'more', count: lines.length, lines, messages: lines.flatMap(({ messages }) => messages).sort((a, b) => a.id - b.id) });

/** Takes the lines with these messages out of "2 more", so that nothing closes while it is being read. */
export function keepApart(list: Row[], apart: ReadonlySet<number>): Row[] {
  if (!apart.size) return list;
  const stays = (line: Line) => line.messages.some(({ id }) => apart.has(id));
  return list.flatMap((row) => {
    if (!row.line?.lines?.some(stays)) return [row];
    const result: Line[] = [];
    let folded: Line[] = [];
    const flush = () => { if (folded.length) result.push(moreLine(folded)); folded = []; };
    for (const line of row.line.lines) if (stays(line)) { flush(); result.push(line); } else folded.push(line);
    flush();
    return result.map((line) => ({ id: line.messages[0].id, line }));
  });
}

const rows = new WeakMap<TeamMessage, Row>();
/** Full mode: every message is a row. */
export const fullRows = (messages: TeamMessage[]) => messages.map((message) => {
  const known = rows.get(message);
  if (known) return known;
  const row: Row = { id: message.id, message, alert: false, routine: [] };
  rows.set(message, row);
  return row;
});

interface Part { start: number; end: number; rows: Row[] }
/** Simple mode. Keeps the rows before the first changed message, so an update only arranges the end of the chat. */
export function createArranger() {
  const parts: Part[] = [];
  let known: TeamMessage[] = [], wasComplete: boolean | undefined;
  return (messages: TeamMessage[], hasMore: boolean): Row[] => {
    let same = 0;
    if (wasComplete === !hasMore) while (same < messages.length && messages[same] === known[same]) same++;
    // The last part before a change is still open: a new message may join it.
    if (same < messages.length || same < known.length) while (parts.length && parts[parts.length - 1].end >= same) parts.pop();
    known = messages; wasComplete = !hasMore;
    let at = parts.at(-1)?.end ?? 0;
    while (at < messages.length) {
      const start = at, first = messages[at], where = placeTeamMessage(first);
      if (!isDirectTeamMessage(first)) {
        while (at < messages.length && !isDirectTeamMessage(messages[at])) at++;
        parts.push({ start, end: at, rows: foldRun(messages.slice(start, at), messages, !hasMore).map((line) => ({ id: line.messages[0].id, line })) });
        continue;
      }
      const routine: TeamMessage[] = [];
      at++;
      // The plan and the report have details that can hold what Gate noted right after them.
      if (first.from !== 'user' && (first.kind === 'plan' || first.kind === 'report')) while (at < messages.length && placeTeamMessage(messages[at]) === 'routine') routine.push(messages[at++]);
      parts.push({ start, end: at, rows: [{ id: first.id, message: first, alert: where === 'alert', routine }] });
    }
    return parts.flatMap((part) => part.rows);
  };
}

/** The row that holds a message: its own, or the line it was folded into. */
export function rowIndex(list: Row[], id: number) {
  let low = 0, high = list.length;
  while (low < high) { const middle = (low + high) >> 1; if (list[middle].id < id) low = middle + 1; else high = middle; }
  if (list[low]?.id === id) return low;
  for (let index = low - 1; index >= 0; index--) {
    const row = list[index];
    if (row.message) { if (row.routine.some((message) => message.id === id)) return index; break; }
    if (row.line.messages.some((message) => message.id === id)) return index;
  }
  return low;
}

export type Phrase = [before: string, title: string, after: string];
function names(ids: string[], name: (id?: string) => string, extra: number) {
  const list = ids.map(id => name(id));
  if (extra) list.push(`${extra} others`);
  return list.length < 2 ? list[0] : `${list.slice(0, -1).join(', ')} and ${list.at(-1)}`;
}

/** Avatars follow the same order and cutoff as the names, with the asker shown separately. */
export function lineFaces(line: Line) {
  if (!line.people) return { ids: [line.type === 'checked' ? undefined : line.a, line.b].filter((id): id is string => !!id), extra: 0 };
  const limit = line.asked ? 4 : 3;
  const ids = line.people.length > limit ? line.people.slice(0, limit - 1) : line.people;
  return { ids, extra: line.people.length - ids.length };
}

/** What a line says. The title of the work is set apart in the middle. */
export function describe(line: Line, name: (id?: string) => string, items: Map<string, TeamItem>, active: Pick<TeamMember, 'id' | 'taskId'>[] = []): Phrase {
  const a = name(line.a), b = name(line.b), item = line.itemId ? items.get(line.itemId) : undefined, title = item?.title ?? 'an assignment';
  // Only work that waits for its review now is in review; an old line must not say so for ever.
  const review = item?.status === 'review' ? ', in review' : '';
  switch (line.type) {
    case 'rounds': return [`${a} and ${b} went ${line.count} rounds on `, title, ''];
    case 'approved': return [`${a} finished `, title, `, ${b} checked it`];
    case 'checked': return [`${b} checked `, title, ''];
    case 'changes': return [`${b} asked ${a} for changes on `, title, ''];
    case 'revised': return [`${a} revised `, title, review];
    case 'finished': return [`${a} finished `, title, review];
    case 'check-started': return [`${a} started the final check`, '', ''];
    case 'check-passed': return [a, '', ''];
    case 'check-part': return [`${a} approved, ${line.count} of ${line.total} final checks`, '', ''];
    case 'check-approved': return [`${a} approved the final check`, '', ''];
    case 'talk': {
      const people = line.people ?? [];
      if (people.length < 2) return [`${name(people[0])} wrote to the team`, '', ''];
      const { ids, extra } = lineFaces(line);
      if (!line.asked) return [`${names(ids, name, extra)} talked`, '', ''];
      const [asker, ...targets] = people;
      const others = active.filter(m => m.id !== asker && (!m.taskId || m.taskId === line.taskId));
      const everyone = targets.length === others.length && others.every(m => targets.includes(m.id));
      return [`${name(asker)} asked ${everyone ? 'everyone' : names(ids.slice(1), name, extra)}`, '', ''];
    }
    case 'settled': return ['A concern was settled', '', ''];
    case 'handed': return item ? [`${a} took over `, title, ''] : [`${a} took over`, '', ''];
    case 'notes': return [`Gate notes · ${line.count}`, '', ''];
    case 'more': return [`${line.count} more`, '', ''];
  }
}
/** The green words at the end. Only the last result of the work decides. */
export const verdict = ({ type }: Line) => type === 'check-passed' ? 'Final check passed' : ['rounds', 'approved', 'checked'].includes(type) ? 'Approved' : '';

/** Heading of a message that must not be missed, and whether it is still a problem. */
export function alertHeading({ kind, from, to, text, payload }: TeamMessage, name: (id?: string) => string): { title: string; bad: boolean } {
  if (kind === 'reject') return { title: 'Final check found a problem', bad: true };
  if (kind === 'doubt') return { title: `${name(from)} raised a concern`, bad: true };
  if (payload.blocked) return payload.open === false ? { title: `${name(from)} was stuck, sorted out`, bad: false } : { title: `${name(from)} is stuck`, bad: true };
  if (kind === 'message') return { title: 'The lead needs to decide', bad: payload.open !== false };
  // Gate asks the user to look at a session that waits or makes no progress.
  if (kind === 'system' && to === 'user') return { title: 'Please have a look', bad: true };
  if (/^Integration conflict /.test(text)) return { title: 'Merge conflict', bad: true };
  if (/^The task was stopped/.test(text)) return { title: 'Task stopped', bad: false };
  if (/^Your own checkout /.test(text)) return { title: 'Your checkout changed', bad: false };
  return { title: 'Notice', bad: false };
}

type Members = Map<string, Pick<TeamMember, 'handle'>>;
export const senderName = (members: Members) => (id?: string) => id === 'user' ? 'You' : id === 'gate' ? 'Gate' : members.get(id ?? '')?.handle ?? 'A former member';
export const plainText = (messages: TeamMessage[], members: Members) => messages.map(({ from, text }) => `${senderName(members)(from)}: ${text}`).join('\n');

// A "2 more" line has the messages of its lines, so its own state uses the negative IDs.
const keyOf = (line: Line, id: number) => line.type === 'more' ? -id : id;
export const isOpened = (line: Line, opened: ReadonlySet<number>) => opened.size > 0 && line.messages.some(({ id }) => opened.has(keyOf(line, id)));
export const lineKeys = (line: Line) => line.messages.map(({ id }) => keyOf(line, id));
