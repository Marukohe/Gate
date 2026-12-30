import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { isDirectTeamMessage } from '@shared/team-visibility';
import type { TeamMessage } from '@shared/types';
import { TeamLineRow } from './TeamLineRow';
import { openParts } from './open-parts';
import { TeamMessageRow, type RowContext } from './TeamMessageRow';
import { keepApart, lineKeys, rowIndex, senderName, type Line, type Row } from './simple';

// Rows this far outside the view are complete. New ones are added once the distance falls below MARGIN.
const OVERSCAN = 700;
const MARGIN = 500;
const LIGHT_MIN = 24;
// Short chats stay complete.
const SMALL = 40;
// Rows measured in one idle moment, and how far from the view that goes.
const PROBE = 3;
const PROBE_REACH = 80;

interface Height { width: number; value: number; measured: boolean }
interface Range { first: number; last: number | null; keep: number[] }
// Heights survive leaving the team, so that it opens again with the right scroll size. Each mode has its own.
const known = { full: new Map<number, Height>(), simple: new Map<number, Height>() };
const heightsOf = (simple: boolean) => simple ? known.simple : known.full;

// Lines of a text when `perLine` half-width characters fit on one.
function linesOf(text: string, perLine: number) {
  let lines = 0;
  for (const line of text.split('\n')) {
    let units = 0;
    for (let index = 0; index < line.length; index++) units += line.charCodeAt(index) > 0x2e80 ? 2 : 1;
    lines += line ? Math.ceil(units / perLine) : 0.5;
  }
  return lines;
}
function estimate(row: Row, width: number, simple: boolean) {
  if (row.line) return window.matchMedia('(max-width: 767px)').matches ? 46 : 34;
  const { kind, payload, from, text } = row.message;
  // 15px text beside the avatar. Notes and lists are 14px, with a sign before them.
  const perLine = Math.max(20, (width - 40) * (from === 'user' ? 0.85 : 1) / 7.5), perNote = Math.max(20, (width - 62) / 7);
  const notes = (entries: string[] = []) => entries.length ? 28 + entries.reduce((sum, entry) => sum + 4 + linesOf(entry, perNote) * 20, 0) : 0;
  // The bubble around the user's own words has a margin of its own.
  const extra = (from === 'user' ? 16 : 0) + (payload.images?.length ? 170 : 0) + (kind === 'question' && !payload.open ? 34 : 0);
  if (payload.leadSession) return window.matchMedia('(pointer: coarse)').matches ? 44 : 28;
  if (simple) return (row.alert ? 42 : 44) + linesOf(text, perLine) * (row.alert ? 22 : 24) + extra
    + (payload.items?.length || payload.evidence?.length || payload.unverified?.length || payload.reasons?.length ? 30 : 0);
  if (kind === 'system' || kind === 'handoff') return 12 + linesOf(text, perLine * (kind === 'system' ? 1.25 : 1.07)) * 20;
  const report = kind === 'report', foot = row.message.serverId && row.message.sessionId && window.matchMedia('(max-width: 639px)').matches ? 24 : 0;
  const folded = [payload.summary, payload.understanding, payload.evidence?.length || (!report && payload.unverified?.length), payload.earlier?.length, report && payload.workspaces?.length].filter(Boolean).length;
  return 44 + foot + linesOf(text, perLine) * 24 + folded * 30 + (kind === 'plan' ? 12 + (payload.items?.length ?? 0) * 58 : 0) + extra
    + notes(payload.reasons) + (report ? notes(payload.unverified) : 0) + (payload.commit ? 24 : 0);
}
function heightOf(row: Row, width: number, simple: boolean) {
  const heights = heightsOf(simple), entry = heights.get(row.id);
  if (entry?.width === width) return entry;
  const next = { width, value: Math.round(estimate(row, width, simple)), measured: false };
  heights.set(row.id, next);
  return next;
}
// Where a message starts below the top edge of the view. If it starts above, also the paragraph or code block at that edge.
// `left` is how much of it is below the edge.
interface Spot { id: number; at: number; left: number; block?: { index: number; at: number; left: number }; nested?: boolean }
const VISIBLE = 48;
function spotOf(message: Element, id: number, top: number): Spot {
  const own = message.getBoundingClientRect(), at = own.top - top, left = own.bottom - top;
  if (at < 0) for (const [index, child] of [...message.querySelector('.markdown-prose')?.children ?? []].entries()) {
    const box = child.getBoundingClientRect();
    if (box.bottom > top) return { id, at, left, block: { index, at: box.top - top, left: box.bottom - top } };
  }
  return { id, at, left };
}
// Text lines have fractional heights, but WebKit scrolls by whole pixels. With whole rows a correction leaves nothing over
// that would show as a tremble. `base` is the padding from the style sheet, `extra` what was added to it.
const paddings = new WeakMap<Element, { base: number; extra: number }>();
function paddingOf(row: HTMLElement) {
  let padding = paddings.get(row);
  if (!padding) paddings.set(row, padding = { base: parseFloat(getComputedStyle(row).paddingBottom) || 0, extra: 0 });
  return padding;
}
function snap(rows: HTMLElement[]) {
  const changes: [HTMLElement, number][] = [];
  for (const row of rows) {
    const natural = row.getBoundingClientRect().height - paddingOf(row).extra, extra = Math.ceil(natural - 0.001) - natural;
    if (Math.abs(extra - paddingOf(row).extra) > 0.001) changes.push([row, extra]);
  }
  for (const [row, extra] of changes) {
    const padding = paddingOf(row);
    padding.extra = extra;
    row.style.paddingBottom = extra > 0.001 ? `${padding.base + extra}px` : '';
  }
}
function fix(row: HTMLElement, height: number) { row.style.height = `${height}px`; row.style.overflow = 'clip'; }
function release(row: HTMLElement) {
  // A row that is plain text again has its height from React.
  if (!('light' in row.dataset)) row.style.height = '';
  row.style.overflow = '';
}
const completeHeights = (rows: HTMLCollection) => {
  const result = new Map<number, number>();
  for (const row of rows) if (row instanceof HTMLElement && !('light' in row.dataset)) result.set(Number(row.dataset.messageId), row.getBoundingClientRect().height);
  return result;
};
// Enough rows for one screen that ends with the newest message, or for a screen on either side of one message.
function rowsAround(list: Row[], width: number, simple: boolean, id?: number): Range {
  const reach = window.innerHeight * 1.1;
  let first = id === undefined ? list.length : rowIndex(list, id), last = first;
  for (let sum = 0; first > 0 && sum < reach;) sum += heightOf(list[--first], width, simple).value;
  for (let sum = 0; last < list.length - 1 && sum < reach;) sum += heightOf(list[++last], width, simple).value;
  return { first: list[first]?.id ?? 0, last: last >= list.length - 1 ? null : list[last].id, keep: [] };
}

// One element with the plain text: find in page, screen readers and jumps still reach the message.
const LightRow = memo(function LightRow({ id, kind, name, text, height }: { id: number; kind: string; name: string; text: string; height: number }) {
  return <article className="team-row-light" data-message-id={id} data-kind={kind} data-light="" style={{ height }}>{`${name}\n${text}`}</article>;
});

export const TeamMessageList = memo(function TeamMessageList({ rows: arranged, simple, context, showTask, filter, atBottom, onLeaveEnd, focusId, highlightedId }: {
  rows: Row[]; simple: boolean; filter?: string; context: RowContext; showTask: boolean; atBottom: RefObject<boolean>; onLeaveEnd: () => void;
  // The message a jump is about to show, and the one it has just shown.
  focusId: number | null; highlightedId: number | null;
}) {
  const box = useRef<HTMLDivElement>(null);
  // Lines the user opened, by the messages in them: a line may gain messages and get another first one.
  const [openLines, setOpenLines] = useState<ReadonlySet<number>>(() => new Set());
  // Lines opened in the chat itself stay there when newer ones would move them into "2 more".
  const [apart, setApart] = useState<ReadonlySet<number>>(() => new Set());
  const list = useMemo(() => keepApart(arranged, apart), [arranged, apart]);
  const toggle = useCallback((line: Line, open: boolean, nested: boolean) => {
    const keys = lineKeys(line);
    setOpenLines((current) => {
      if (keys.some((key) => current.has(key)) === open) return current;
      const next = new Set(current);
      for (const key of keys) if (open) next.add(key); else next.delete(key);
      return next;
    });
    if (open && !nested && line.type !== 'more') setApart((current) => keys.every((key) => current.has(key)) ? current : new Set([...current, ...keys]));
  }, []);
  const [width, setWidth] = useState(() => Math.min(720, window.innerWidth - (window.innerWidth < 768 ? 32 : 360)));
  const [range, setRange] = useState<Range>(() => rowsAround(list, width, simple));
  const [shownFocus, setShownFocus] = useState<number | null>(null);
  // Rows the user clicked in stay complete: opened details or a chosen table view live in the row.
  const [touched, setTouched] = useState<ReadonlySet<number>>(() => new Set());
  const [shownFilter, setShownFilter] = useState(filter);
  if (filter !== shownFilter) {
    setShownFilter(filter);
    setRange(rowsAround(list, width, simple));
  }
  const focus = focusId !== null && list.length && list[0].id <= focusId ? focusId : null;
  // The target of a jump is complete before the view measures and centres it.
  if (focus !== shownFocus) {
    setShownFocus(focus);
    if (focus !== null) setRange({ ...rowsAround(list, width, simple, focus), keep: range.keep });
  }
  const small = list.length <= SMALL;
  const from = small ? 0 : rowIndex(list, range.first);
  const to = small || range.last === null ? list.length - 1 : Math.min(list.length - 1, rowIndex(list, range.last));
  // Rows shown complete for a moment to learn their real height.
  const [probe, setProbe] = useState<number[]>([]);
  // Those rows keep the height they had, so nothing on the page changes while they are measured.
  const held = useRef(new Map<number, HTMLElement>());
  // What was learned so far. It is applied all at once.
  const learned = useRef(new Map<number, Height>());
  const scrolledAt = useRef(0);
  const latest = useRef({ list, simple, from, to, width });
  // Where the first visible row was, so that rows which change above it do not move it.
  // WebKit scrolls by whole pixels; `rest` carries what a correction left over, so that many small ones do not add up.
  const anchor = useRef<{ id: number; position: number; scroll: number; rest: number; gap: number; oldest: number; width: number; rows: Map<number, number>;
    // Every row in view, for the switch between the modes: the first one that both modes show stays in place.
    newest: number; simple: boolean; view: Spot[] } | null>(null);

  // The last switch of the mode, until the user scrolls: what it holds in place while rows around it get their real heights,
  // and what was there before. Switching back returns to that.
  const pivot = useRef<{ hold: Spot | null; back: Spot } | null>(null);

  const remember = useCallback((scroller: HTMLElement, rows: HTMLCollection) => {
    const { list, simple, width } = latest.current;
    const top = scroller.getBoundingClientRect().top;
    const find = (offset: number) => {
      let low = 0, high = rows.length - 1;
      while (low < high) { const middle = (low + high) >> 1; if (rows[middle].getBoundingClientRect().bottom > top + offset) high = middle; else low = middle + 1; }
      return low;
    };
    const index = find(0), view: Spot[] = [];
    for (let row = index; row < rows.length; row++) {
      const at = rows[row].getBoundingClientRect().top - top;
      if (at > scroller.clientHeight) break;
      const own = spotOf(rows[row], list[row].id, top), inner: Spot[] = [];
      // Inside an opened line the reader is at one of its messages.
      if (list[row].line) for (const article of rows[row].querySelectorAll('article[data-message-id]')) {
        const { top: start, bottom } = article.getBoundingClientRect();
        if (bottom > top && start < top + scroller.clientHeight) inner.push({ ...spotOf(article, Number((article as HTMLElement).dataset.messageId), top), nested: true });
      }
      view.push(...at < 0 ? [...inner, own] : [own, ...inner]);
    }
    anchor.current = { id: list[index].id, simple, view, position: rows[index].getBoundingClientRect().top - top + scroller.scrollTop, scroll: scroller.scrollTop, rest: anchor.current?.rest ?? 0,
      gap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight, oldest: list[0].id, newest: list[list.length - 1].id, width, rows: completeHeights(rows) };
    return find;
  }, []);

  const measure = useCallback(() => {
    const { list, simple, width } = latest.current, rows = box.current?.children, heights = heightsOf(simple);
    if (!rows || !rows.length || rows.length !== list.length || !(rows[0] as HTMLElement).offsetHeight) return;
    for (const [id, height] of learned.current) heights.set(id, height);
    learned.current.clear();
    list.forEach(({ id }, index) => {
      if (!('light' in (rows[index] as HTMLElement).dataset) && !held.current.has(id)) heights.set(id, { width, value: Math.ceil(rows[index].getBoundingClientRect().height - 0.001), measured: true });
    });
  }, []);

  const learn = useCallback(() => {
    const element = box.current, { width } = latest.current;
    if (!element?.offsetHeight || !held.current.size) return;
    const rows = [...held.current], kept = rows.map(([, row]) => row.style.height);
    // The list keeps its size meanwhile. If it became shorter, the browser would scroll.
    element.style.height = `${element.getBoundingClientRect().height}px`;
    for (const [, row] of rows) row.style.height = '';
    for (const [id, row] of rows) learned.current.set(id, { width, value: Math.ceil(row.getBoundingClientRect().height - paddingOf(row).extra - 0.001), measured: true });
    rows.forEach(([, row], index) => { row.style.height = kept[index]; });
    element.style.height = '';
  }, []);

  const update = useCallback(() => {
    const element = box.current, scroller = element?.closest<HTMLElement>('.team-scroller');
    const { list, from, to } = latest.current;
    if (!element || !scroller?.clientHeight || !list.length || element.children.length !== list.length) return;
    const rows = element.children, view = scroller.clientHeight;
    const find = remember(scroller, rows);
    const extent = from < rows.length ? rows[to].getBoundingClientRect().bottom - rows[from].getBoundingClientRect().top : 0;
    if (find(-MARGIN) >= from && find(view + MARGIN) <= to && extent < view + OVERSCAN * 4) return;
    let first = find(-OVERSCAN), last = find(view + OVERSCAN);
    // Replacing rows inside a selection would clear it.
    const selection = document.getSelection();
    if (selection && !selection.isCollapsed && element.contains(selection.anchorNode)) { first = Math.min(first, from); last = Math.max(last, to); }
    measure();
    const keep: number[] = [];
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index] as HTMLElement;
      if ('light' in row.dataset) continue;
      const { id } = list[index];
      if (row.contains(document.activeElement)) keep.push(id);
    }
    setRange({ first: list[first].id, last: last >= list.length - 1 ? null : list[last].id, keep });
  }, [measure, remember]);

  // Rows above the view that turn out taller or shorter than estimated must not move what the user reads.
  const settle = useCallback(() => {
    const element = box.current, scroller = element?.closest<HTMLElement>('.team-scroller');
    const before = anchor.current, { list, simple, width } = latest.current, heights = heightsOf(simple);
    if (!element || !scroller?.clientHeight || !list.length) return;
    const rows = element.children;
    // Only a scroll moves the view while nobody corrects it, except that shorter content pulls it up to the new end.
    // Look before the rows get their whole heights, which can add some pixels below. The end can be a rounded pixel away.
    const pulled = !!before && scroller.scrollTop < before.scroll && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2;
    snap(([...rows] as HTMLElement[]).filter((row) => !('light' in row.dataset) && !held.current.has(Number(row.dataset.messageId))));
    const gap = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    const moved = !!before && before.simple !== simple;
    if (before && Math.abs(scroller.scrollTop - before.scroll) >= 1 && !pulled) pivot.current = null;
    const newest = list[list.length - 1];
    if (moved) {
      const undo = pivot.current?.back;
      // Folding a long message may have brought the end into view. That is not where the reader was.
      if (undo) onLeaveEnd();
      // Without a row that both modes show, the line that now holds the message starts where the message was, or at the top edge.
      const hold = undo ?? before.view.find(({ id }) => list[rowIndex(list, id)]?.id === id) ?? { id: before.id, at: Math.max(8, before.view[0]?.at ?? 0), left: VISIBLE };
      pivot.current = undo || !atBottom.current ? { hold, back: before.view[0] ?? hold } : null;
    } else if (pivot.current && before && newest.id > before.newest && atBottom.current) {
      // At the end new messages are followed. Switching back still finds the old place, unless the user has written something.
      pivot.current = newest.message?.from === 'user' ? null : { ...pivot.current, hold: null };
    }
    const hold = pivot.current?.hold;
    // A scroll whose event is still on its way already counts as leaving the end.
    if (!hold && atBottom.current && (!before || pulled || gap < 1 || Math.abs(scroller.scrollTop - before.scroll) < 1)) {
      // Details the user opens grow downwards. Only the other changes are followed.
      let opened = 0;
      // After a switch between the modes the end is simply the end.
      if (before && !moved) for (const [id, height] of completeHeights(rows)) {
        const row = rows[rowIndex(list, id)];
        if (before.rows.has(id) && (touched.has(id) || row?.querySelector('details[open]'))) opened += height - before.rows.get(id)!;
      }
      const change = gap - (moved ? 0 : before?.gap ?? 0) - opened;
      if (Math.abs(change) >= 1) scroller.scrollTop += change;
      if (opened && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight >= 60) onLeaveEnd();
    } else if (hold) {
      const row = rows[Math.min(rows.length - 1, rowIndex(list, hold.id))], top = scroller.getBoundingClientRect().top;
      const message = hold.nested && row.querySelector(`article[data-message-id="${hold.id}"]`) || row;
      const block = hold.block && message.querySelector('.markdown-prose')?.children[hold.block.index];
      const { top: start, height } = (block || message).getBoundingClientRect(), was = block ? hold.block! : hold;
      // What was long before may be a single line now: keep that line in view.
      const at = Math.max(was.at, Math.min(8, Math.min(VISIBLE, was.left) - height)), change = Math.round(start - top - at);
      if (change) scroller.scrollTop += change;
    } else if (before) {
      const index = rowIndex(list, before.id), row = rows[index];
      if (!row) return;
      let change = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - before.position + before.rest;
      // During a flick, rows above that still have an estimated height take the difference: writing scrollTop can stop it on iOS.
      if (performance.now() - scrolledAt.current < 250 && list[0].id === before.oldest && width === before.width) for (let above = index - 1; above >= 0 && Math.abs(change) >= 1; above--) {
        const light = rows[above] as HTMLElement, height = heights.get(list[above].id);
        if (!('light' in light.dataset) || !height || height.measured) continue;
        const value = Math.max(LIGHT_MIN, Math.round(height.value - change));
        change -= height.value - value;
        height.value = value;
        light.style.height = `${value}px`;
      }
      // Where the browser pulled the view up, the change already contains that.
      const target = (pulled ? before.scroll : scroller.scrollTop) + change;
      if (pulled || Math.abs(change) >= 1) scroller.scrollTop = Math.round(target);
      const rest = target - scroller.scrollTop;
      before.rest = Math.abs(rest) < 1 ? rest : 0;
    }
    remember(scroller, rows);
  }, [atBottom, onLeaveEnd, remember, touched]);

  useLayoutEffect(() => {
    const element = box.current, switched = latest.current.simple !== simple, first = !anchor.current;
    if (switched || latest.current.width !== width) learned.current.clear();
    latest.current = { list, simple, from, to, width };
    // Rows that are only measured stay as high as their plain text was.
    const hold = new Map<number, HTMLElement>();
    if (element?.children.length === list.length) for (const id of probe) {
      const index = rowIndex(list, id);
      if (list[index]?.id === id && (index < from || index > to) && !range.keep.includes(id) && !touched.has(id)) hold.set(id, element.children[index] as HTMLElement);
    }
    for (const [id, row] of held.current) if (hold.get(id) !== row) release(row);
    for (const [id, row] of hold) fix(row, heightOf(list[rowIndex(list, id)], width, simple).value);
    held.current = hold;
    settle();
    // Complete all rows near the view before the browser paints for the first time. The other mode also has other rows there.
    if (first || switched) update();
  });

  // Also know the real width before that.
  useLayoutEffect(() => { if (box.current?.clientWidth) setWidth(Math.round(box.current.clientWidth)); }, []);

  useEffect(() => {
    const element = box.current, scroller = element?.closest<HTMLElement>('.team-scroller');
    if (!element || !scroller) return;
    const scrolled = () => {
      // Corrections made here also send this event.
      if (Math.abs(scroller.scrollTop - (anchor.current?.scroll ?? -1)) >= 1) { scrolledAt.current = performance.now(); pivot.current = null; }
      update();
    };
    scroller.addEventListener('scroll', scrolled, { passive: true });
    const observer = new ResizeObserver(() => {
      if (!scroller.clientHeight) return;
      setWidth(Math.round(element.clientWidth));
      settle();
      update();
    });
    observer.observe(element); observer.observe(scroller);
    return () => { scroller.removeEventListener('scroll', scrolled); observer.disconnect(); };
  }, [settle, update]);

  useEffect(() => {
    const element = box.current;
    const touch = ({ target, type }: Event) => {
      let row = target as HTMLElement | null;
      while (row && row.parentElement !== element) row = row.parentElement;
      const id = Number(row?.dataset.messageId);
      // What the user opens or closes grows and shrinks from where it is now.
      const scroller = element?.closest('.team-scroller');
      if (row && id && scroller && type === 'click' && pivot.current?.hold) pivot.current.hold = spotOf(row, id, scroller.getBoundingClientRect().top);
      if (id) setTouched((current) => current.has(id) ? current : new Set(current).add(id));
    };
    // Find in page opens details without a click.
    element?.addEventListener('click', touch, true); element?.addEventListener('toggle', touch, true);
    return () => { element?.removeEventListener('click', touch, true); element?.removeEventListener('toggle', touch, true); };
  }, []);

  // Leaving early keeps what is known.
  useEffect(() => { const pending = learned.current; return () => { for (const [id, height] of pending) heightsOf(latest.current.simple).set(id, height); }; }, []);

  // The details that are open belong to this visit.
  useEffect(() => () => openParts.clear(), []);

  // Real heights make later scrolling and jumps exact. Learn them a few rows at a time while nothing else happens.
  useEffect(() => {
    const next: number[] = [];
    if (!small) for (let step = 1; step <= PROBE_REACH && next.length < PROBE; step++) for (const index of [from - step, to + step]) {
      if (list[index] && !list[index].message?.payload.leadSession && !learned.current.has(list[index].id) && !probe.includes(list[index].id) && !heightOf(list[index], width, simple).measured) next.push(list[index].id);
    }
    if (!next.length && !probe.length) return;
    let timer: ReturnType<typeof setTimeout>;
    const attempt = () => {
      const hidden = document.hidden || !box.current?.offsetHeight;
      if (hidden || performance.now() - scrolledAt.current < 250) { timer = setTimeout(attempt, hidden ? 2000 : 250); return; }
      learn();
      // One change of the scroll size at the end, not one for every few rows.
      if (!next.length) measure();
      setProbe(next);
    };
    timer = setTimeout(attempt, probe.length ? 16 : 400);
    return () => clearTimeout(timer);
  }, [from, learn, list, measure, probe, simple, small, to, width]);

  const complete = new Set([...range.keep, ...probe]);
  for (const id of touched) { const row = list[rowIndex(list, id)]; if (row) complete.add(row.id); }
  const name = senderName(context.members);
  return <div ref={box} data-simple={simple || undefined}>{list.map((row, index) => {
    const whole = (index >= from && index <= to) || complete.has(row.id);
    if (row.line) return <TeamLineRow key={row.id} line={row.line} context={context} opened={openLines} onToggle={toggle} height={whole ? undefined : heightOf(row, width, simple).value} />;
    const { message } = row;
    const prevMessage = list[index - 1]?.message;
    // Keep the origin link as its full button row even when scrolled away so keyboard and screen readers always find it.
    return (whole || message.payload.leadSession)
      ? <TeamMessageRow key={row.id} message={message} previous={prevMessage?.payload.leadSession ? undefined : prevMessage} context={context} showTask={showTask} highlighted={message.id === highlightedId}
          simple={simple} alert={row.alert} routine={row.routine} />
      : <LightRow key={row.id} id={message.id} kind={message.kind} name={name(message.from)} text={message.text} height={heightOf(row, width, simple).value} />;
  })}</div>;
});

// Rows are exchanged while scrolling, so the log itself must stay quiet. This reads out every message that arrives, once.
// Simple mode does not read out what it folds away.
export function NewMessageNotice({ messages, members, simple }: { messages: TeamMessage[]; members: RowContext['members']; simple: boolean }) {
  const last = useRef(messages.at(-1)?.id ?? 0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const [notices, setNotices] = useState<{ id: number; text: string }[]>([]);
  useEffect(() => {
    const arrived = messages.filter(({ id }) => id > last.current);
    if (!arrived.length) return;
    last.current = arrived.at(-1)!.id;
    const fresh = arrived.filter((message) => !simple || isDirectTeamMessage(message)).map(({ id, from, text }) => ({ id,
      text: `${from === 'user' ? 'You' : members.get(from)?.handle ?? 'Gate'}: ${text.slice(0, 300)}` }));
    if (!fresh.length) return;
    const later = (work: () => void, delay: number) => {
      const timer = setTimeout(() => { timers.current.delete(timer); work(); }, delay);
      timers.current.add(timer);
    };
    later(() => setNotices((current) => [...current, ...fresh]), 50);
    later(() => setNotices((current) => current.filter(({ id }) => !fresh.some((entry) => entry.id === id))), 2000);
  }, [messages, members, simple]);
  useEffect(() => { const pending = timers.current; return () => pending.forEach(clearTimeout); }, []);
  return <div aria-live="polite" className="sr-only">{notices.map(({ id, text }) => <p key={id}>{text}</p>)}</div>;
}
