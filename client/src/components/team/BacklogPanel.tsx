import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ChevronRight, LoaderCircle } from 'lucide-react';
import { Markdown } from '@/components/Markdown';
import { Button } from '@/components/ui/button';
import { useBacklogStore, type BacklogRow } from '@/stores/team-backlog-store';
import { shortDate } from './labels';
import type { RowContext } from './TeamMessageRow';
import { MemberAvatar } from './MemberAvatar';
import { SidePanel } from './SidePanel';

const full = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function Entry({ team, row, context, onView }: { team: string; row: BacklogRow; context: RowContext; onView: (task: string) => void }) {
  const { entry, state, busy, error, decidable } = row;
  const { start, dismiss, undo } = useBacklogStore.getState();
  const [open, setOpen] = useState(false);
  const title = useId(), body = useId();
  const main = useRef<HTMLButtonElement>(null), away = useRef<HTMLButtonElement>(null), follow = useRef<typeof start | null>(null);
  const settled = state === 'started' || state === 'dismissed';
  // The pressed button makes way for the next one, which keeps the keyboard in this row. After Undo that is Dismiss,
  // so that pressing Enter once too often starts nothing.
  useLayoutEffect(() => {
    if (!follow.current) return;
    const next = follow.current === undo ? away : main;
    if (!busy) follow.current = null;
    if (!document.activeElement || document.activeElement === document.body) next.current?.focus({ preventScroll: true });
  }, [state, busy, undo]);
  const act = (work: typeof start) => { if (busy) return; follow.current = work; void work(team, entry); };
  const member = context.members.get(entry.by);
  const task = entry.taskNumber ? [...context.tasks.values()].find(({ number }) => number === entry.taskNumber) : undefined;
  return <li className="team-backlog-entry" data-settled={settled || undefined}>
    <button type="button" className="team-backlog-title" aria-expanded={open} aria-controls={open ? body : undefined} onClick={() => setOpen(!open)}>
      <span id={title} className={`min-w-0 flex-1 text-sm font-medium break-words ${open ? '' : 'line-clamp-2'}`}>{entry.title}</span>
      <ChevronRight aria-hidden="true" className={`mt-[0.1875rem] size-3.5 shrink-0 text-muted-foreground ${open ? 'rotate-90' : ''}`} />
    </button>
    <p className="flex min-w-0 items-center gap-1 px-4 text-xs text-muted-foreground">
      <MemberAvatar member={member} index={context.order.get(entry.by)} size="size-5" />
      <span className="ml-0.5 truncate">{member?.handle ?? 'Former member'}</span>
      {entry.taskNumber && <span className="shrink-0 tabular-nums" title={task?.title}>· #{entry.taskNumber}</span>}
      <time className="shrink-0" dateTime={new Date(entry.createdAt).toISOString()} title={full.format(entry.createdAt)}>· {shortDate(entry.createdAt)}</time>
    </p>
    {open && <div id={body} className="px-4 pt-2 text-sm break-words">
      {entry.text ? <Markdown text={entry.text} fileEndpoint="" words={context.names} /> : <p className="text-muted-foreground">No more details.</p>}
      {task && <p className="mt-2 text-xs text-muted-foreground">Noticed during #{task.number} {task.title}</p>}
    </div>}
    {error && <p role="alert" className="px-4 pt-2 text-xs break-words text-destructive">{error}</p>}
    {(decidable || settled || busy) && <div role="group" aria-labelledby={title} className="team-backlog-actions">
      {state === 'dismissed' ? <Fragment key="dismissed">
        <span className="flex-1 text-xs text-muted-foreground">Dismissed</span>
        <Button ref={main} type="button" variant="ghost" size="sm" className="-mr-3" aria-disabled={busy} onClick={() => act(undo)}>Undo</Button></Fragment>
      : state === 'started' ? <Fragment key="started">
        <span className="flex-1 text-xs text-muted-foreground">Started{row.taskNumber ? ` as #${row.taskNumber}` : ''}</span>
        {row.taskId && <Button ref={main} type="button" variant="ghost" size="sm" className="-mr-3" onClick={() => onView(row.taskId!)}>View task</Button>}</Fragment>
      : <Fragment key="open">
        <Button ref={main} type="button" variant="outline" size="sm" aria-disabled={busy} onClick={() => act(start)}>
          {state === 'starting' ? <><LoaderCircle className="motion-safe:animate-spin" />Starting…</> : 'Start'}</Button>
        {state !== 'starting' && <Button ref={away} type="button" variant="ghost" size="sm" className="text-muted-foreground" aria-disabled={busy} onClick={() => act(dismiss)}>Dismiss</Button>}</Fragment>}
    </div>}
  </li>;
}

/** Problems that members noticed outside their task. Nothing here waits for an answer. */
export function BacklogPanel({ team, rows, docked, context, returnTo, onClose, onView }: {
  team: string; rows: BacklogRow[]; docked: boolean; context: RowContext; returnTo: RefObject<HTMLElement | null>; onClose: () => void; onView: (task: string) => void;
}) {
  const notice = useBacklogStore((state) => state.notice);
  useEffect(() => {
    useBacklogStore.getState().watch(team);
    return () => useBacklogStore.getState().tidy(team);
  }, [team]);
  return <SidePanel title="Backlog" docked={docked} wide takeFocus returnTo={returnTo} onClose={onClose}>
    {rows.length ? <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain">{rows.map((row) => <Entry key={row.entry.id} team={team} row={row} context={context} onView={onView} />)}</ul>
      : <p className="p-4 text-sm text-muted-foreground">Problems that members notice outside their current task are collected here, and only you decide which ones to start.</p>}
    <p role="status" className="sr-only">{notice}</p>
  </SidePanel>;
}
