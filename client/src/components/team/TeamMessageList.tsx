import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { TeamMessage } from '@shared/types';
import { TeamMessageRow, type RowContext } from './TeamMessageRow';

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
// Heights survive leaving the team, so that it opens again with the right scroll size.
const heights = new Map<number, Height>();

function estimate(message: TeamMessage, width: number) {
  const { kind, payload, from, text } = message;
  // Half-width characters per line of 14px text, beside the avatar.
  const perLine = Math.max(20, (width - 44) * (from === 'user' ? 0.85 : 1) / 7);
  let lines = 0;
  for (const line of text.split('\n')) {
    let units = 0;
    for (let index = 0; index < line.length; index++) units += line.charCodeAt(index) > 0x2e80 ? 2 : 1;
    lines += line ? Math.ceil(units / perLine) : 0.5;
  }
  if (kind === 'system' || kind === 'handoff') return 12 + lines * 20;
  const folded = [payload.summary, payload.understanding, payload.evidence?.length || payload.unverified?.length, payload.workspaces?.length].filter(Boolean).length;
  return 40 + lines * 21 + folded * 22 + (kind === 'plan' ? (payload.items?.length ?? 0) * 58 : 0)
    + (payload.reasons?.length ?? 0) * 44 + (payload.images?.length ? 170 : 0) + (payload.commit ? 24 : 0);
}
function heightOf(message: TeamMessage, width: number) {
  const known = heights.get(message.id);
  if (known?.width === width) return known;
  const entry = { width, value: Math.round(estimate(message, width)), measured: false };
  heights.set(message.id, entry);
  return entry;
}
const completeHeights = (rows: HTMLCollection) => {
  const result = new Map<number, number>();
  for (const row of rows) if (row instanceof HTMLElement && !('light' in row.dataset)) result.set(Number(row.dataset.messageId), row.getBoundingClientRect().height);
  return result;
};
const indexFrom = (messages: TeamMessage[], id: number) => {
  const index = messages.findIndex((message) => message.id >= id);
  return index < 0 ? messages.length : index;
};
// Enough rows for one screen that ends with the newest message, or for a screen on either side of one message.
function rowsAround(messages: TeamMessage[], width: number, id?: number): Range {
  const reach = window.innerHeight * 1.1;
  let first = id === undefined ? messages.length : indexFrom(messages, id), last = first;
  for (let sum = 0; first > 0 && sum < reach;) sum += heightOf(messages[--first], width).value;
  for (let sum = 0; last < messages.length - 1 && sum < reach;) sum += heightOf(messages[++last], width).value;
  return { first: messages[first]?.id ?? 0, last: last >= messages.length - 1 ? null : messages[last].id, keep: [] };
}

// One element with the plain text: find in page, screen readers and jumps still reach the message.
const LightRow = memo(function LightRow({ id, kind, name, text, height }: { id: number; kind: string; name: string; text: string; height: number }) {
  return <article className="team-row-light" data-message-id={id} data-kind={kind} data-light="" style={{ height }}>{`${name}\n${text}`}</article>;
});

export const TeamMessageList = memo(function TeamMessageList({ messages, context, showTask, filter, atBottom, onLeaveEnd, focusId, highlightedId }: {
  messages: TeamMessage[]; filter?: string; context: RowContext; showTask: boolean; atBottom: RefObject<boolean>; onLeaveEnd: () => void;
  // The message a jump is about to show, and the one it has just shown.
  focusId: number | null; highlightedId: number | null;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(() => Math.min(720, window.innerWidth - (window.innerWidth < 768 ? 32 : 360)));
  const [range, setRange] = useState<Range>(() => rowsAround(messages, width));
  const [shownFocus, setShownFocus] = useState<number | null>(null);
  // Rows the user clicked in stay complete: opened details or a chosen table view live in the row.
  const [touched, setTouched] = useState<ReadonlySet<number>>(() => new Set());
  const [shownFilter, setShownFilter] = useState(filter);
  if (filter !== shownFilter) {
    setShownFilter(filter);
    setRange(rowsAround(messages, width));
  }
  const focus = focusId !== null && messages.some(({ id }) => id === focusId) ? focusId : null;
  // The target of a jump is complete before the view measures and centres it.
  if (focus !== shownFocus) {
    setShownFocus(focus);
    if (focus !== null) setRange({ ...rowsAround(messages, width, focus), keep: range.keep });
  }
  const small = messages.length <= SMALL;
  const from = small ? 0 : indexFrom(messages, range.first);
  const to = small || range.last === null ? messages.length - 1 : indexFrom(messages, range.last);
  // Rows shown complete for a moment to learn their real height.
  const [probe, setProbe] = useState<number[]>([]);
  const scrolledAt = useRef(0);
  const latest = useRef({ messages, from, to, width });
  // Where the first visible row was, so that rows which change above it do not move it.
  // WebKit scrolls by whole pixels; `rest` carries what a correction left over, so that many small ones do not add up.
  const anchor = useRef<{ id: number; position: number; scroll: number; rest: number; gap: number; oldest: number; width: number; rows: Map<number, number> } | null>(null);

  const remember = useCallback((scroller: HTMLElement, rows: HTMLCollection) => {
    const { messages, width } = latest.current;
    const top = scroller.getBoundingClientRect().top;
    const find = (offset: number) => {
      let low = 0, high = rows.length - 1;
      while (low < high) { const middle = (low + high) >> 1; if (rows[middle].getBoundingClientRect().bottom > top + offset) high = middle; else low = middle + 1; }
      return low;
    };
    const index = find(0);
    anchor.current = { id: messages[index].id, position: rows[index].getBoundingClientRect().top - top + scroller.scrollTop, scroll: scroller.scrollTop, rest: anchor.current?.rest ?? 0,
      gap: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight, oldest: messages[0].id, width, rows: completeHeights(rows) };
    return find;
  }, []);

  const measure = useCallback(() => {
    const { messages, width } = latest.current, rows = box.current?.children;
    if (!rows || rows.length !== messages.length || !(rows[0] as HTMLElement).offsetHeight) return;
    messages.forEach(({ id }, index) => {
      if (!('light' in (rows[index] as HTMLElement).dataset)) heights.set(id, { width, value: rows[index].getBoundingClientRect().height, measured: true });
    });
  }, []);

  const update = useCallback(() => {
    const element = box.current, scroller = element?.closest<HTMLElement>('.team-scroller');
    const { messages, from, to } = latest.current;
    if (!element || !scroller?.clientHeight || !messages.length || element.children.length !== messages.length) return;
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
      const { id } = messages[index];
      if (row.contains(document.activeElement)) keep.push(id);
    }
    setRange({ first: messages[first].id, last: last >= messages.length - 1 ? null : messages[last].id, keep });
  }, [measure, remember]);

  // Rows above the view that turn out taller or shorter than estimated must not move what the user reads.
  const settle = useCallback(() => {
    const element = box.current, scroller = element?.closest<HTMLElement>('.team-scroller');
    const before = anchor.current, { messages, width } = latest.current;
    if (!element || !scroller?.clientHeight || !messages.length) return;
    const rows = element.children;
    const gap = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
    // A scroll whose event is still on its way already counts as leaving the end.
    if (atBottom.current && (!before || gap < 1 || Math.abs(scroller.scrollTop - before.scroll) < 1)) {
      // Details the user opens grow downwards. Only the other changes are followed.
      let opened = 0;
      if (before) for (const [id, height] of completeHeights(rows)) {
        const row = rows[indexFrom(messages, id)];
        if (before.rows.has(id) && (touched.has(id) || row?.querySelector('details[open]'))) opened += height - before.rows.get(id)!;
      }
      const change = gap - (before?.gap ?? 0) - opened;
      if (Math.abs(change) >= 1) scroller.scrollTop += change;
      if (opened && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight >= 60) onLeaveEnd();
    } else if (before) {
      const index = indexFrom(messages, before.id), row = rows[index];
      if (!row) return;
      let change = row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - before.position + before.rest;
      // During a flick, rows above that still have an estimated height take the difference: writing scrollTop can stop it on iOS.
      if (performance.now() - scrolledAt.current < 250 && messages[0].id === before.oldest && width === before.width) for (let above = index - 1; above >= 0 && Math.abs(change) >= 1; above--) {
        const light = rows[above] as HTMLElement, height = heights.get(messages[above].id);
        if (!('light' in light.dataset) || !height || height.measured) continue;
        const value = Math.max(LIGHT_MIN, height.value - change);
        change -= height.value - value;
        height.value = value;
        light.style.height = `${value}px`;
      }
      const target = scroller.scrollTop + change;
      if (Math.abs(change) >= 1) scroller.scrollTop = Math.round(target);
      const rest = target - scroller.scrollTop;
      before.rest = Math.abs(rest) < 1 ? rest : 0;
    }
    remember(scroller, rows);
  }, [atBottom, onLeaveEnd, remember, touched]);

  useLayoutEffect(() => {
    latest.current = { messages, from, to, width };
    settle();
  });

  useEffect(() => {
    const element = box.current, scroller = element?.closest<HTMLElement>('.team-scroller');
    if (!element || !scroller) return;
    const scrolled = () => {
      // Corrections made here also send this event.
      if (Math.abs(scroller.scrollTop - (anchor.current?.scroll ?? -1)) >= 1) scrolledAt.current = performance.now();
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
    const touch = ({ target }: Event) => {
      const id = Number((target as Element).closest<HTMLElement>('[data-message-id]')?.dataset.messageId);
      if (id) setTouched((current) => current.has(id) ? current : new Set(current).add(id));
    };
    // Find in page opens details without a click.
    element?.addEventListener('click', touch, true); element?.addEventListener('toggle', touch, true);
    return () => { element?.removeEventListener('click', touch, true); element?.removeEventListener('toggle', touch, true); };
  }, []);

  // Real heights make later scrolling and jumps exact. Learn them a few rows at a time while nothing else happens.
  useEffect(() => {
    const next: number[] = [];
    if (!small) for (let step = 1; step <= PROBE_REACH && next.length < PROBE; step++) for (const index of [from - step, to + step]) {
      if (messages[index] && !heightOf(messages[index], width).measured) next.push(messages[index].id);
    }
    if (!next.length && !probe.length) return;
    let timer: ReturnType<typeof setTimeout>;
    const attempt = () => {
      const hidden = document.hidden || !box.current?.offsetHeight;
      if (hidden || performance.now() - scrolledAt.current < 250) { timer = setTimeout(attempt, hidden ? 2000 : 250); return; }
      measure();
      setProbe(next);
    };
    timer = setTimeout(attempt, probe.length ? 16 : 400);
    return () => clearTimeout(timer);
  }, [from, measure, messages, probe, small, to, width]);

  const complete = new Set([...range.keep, ...probe, ...touched]);
  return <div ref={box}>{messages.map((message, index) => (index >= from && index <= to) || complete.has(message.id)
    ? <TeamMessageRow key={message.id} message={message} previous={messages[index - 1]} context={context} showTask={showTask} highlighted={message.id === highlightedId} />
    : <LightRow key={message.id} id={message.id} kind={message.kind} name={message.from === 'user' ? 'You' : context.members.get(message.from)?.handle ?? 'Gate'}
        text={message.text} height={heightOf(message, width).value} />)}</div>;
});

// Rows are exchanged while scrolling, so the log itself must stay quiet. This reads out every message that arrives, once.
export function NewMessageNotice({ messages, members }: { messages: TeamMessage[]; members: RowContext['members'] }) {
  const last = useRef(messages.at(-1)?.id ?? 0);
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>());
  const [notices, setNotices] = useState<{ id: number; text: string }[]>([]);
  useEffect(() => {
    const fresh = messages.filter(({ id }) => id > last.current).map(({ id, from, text }) => ({ id,
      text: `${from === 'user' ? 'You' : members.get(from)?.handle ?? 'Gate'}: ${text.slice(0, 300)}` }));
    if (!fresh.length) return;
    last.current = fresh.at(-1)!.id;
    const later = (work: () => void, delay: number) => {
      const timer = setTimeout(() => { timers.current.delete(timer); work(); }, delay);
      timers.current.add(timer);
    };
    later(() => setNotices((current) => [...current, ...fresh]), 50);
    later(() => setNotices((current) => current.filter(({ id }) => !fresh.some((entry) => entry.id === id))), 2000);
  }, [messages, members]);
  useEffect(() => { const pending = timers.current; return () => pending.forEach(clearTimeout); }, []);
  return <div aria-live="polite" className="sr-only">{notices.map(({ id, text }) => <p key={id}>{text}</p>)}</div>;
}
