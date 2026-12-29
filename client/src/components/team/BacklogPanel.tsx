import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown, LoaderCircle } from 'lucide-react';
import { Markdown } from '@/components/Markdown';
import { Button } from '@/components/ui/button';
import { useBacklogStore, type BacklogRow } from '@/stores/team-backlog-store';
import { shortDate } from './labels';
import type { RowContext } from './TeamMessageRow';
import { MemberAvatar } from './MemberAvatar';
import { SidePanel, type PanelPlace } from './SidePanel';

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
  const acting = decidable || settled || busy;
  return <li data-settled={settled || undefined}>
    <button type="button" className="panel-row" aria-expanded={open} aria-controls={open ? body : undefined} onClick={() => setOpen(!open)}>
      <MemberAvatar member={member} index={context.order.get(entry.by)} size="size-5" />
      <span className="min-w-0 flex-1">
        <span id={title} className={`block text-sm break-words ${open ? '' : 'line-clamp-2'}`}>{entry.title}</span>
        <span className="mt-0.5 flex min-w-0 gap-1 text-xs text-muted-foreground tabular-nums">
          {!open && settled && <span className="shrink-0 text-foreground">{state === 'started' ? 'Started' : 'Dismissed'} ·</span>}
          <span className="truncate">{member?.handle ?? 'Former member'}</span>
          {entry.taskNumber && <span className="shrink-0" title={task?.title}>· #{entry.taskNumber}</span>}
          <time className="shrink-0" dateTime={new Date(entry.createdAt).toISOString()} title={full.format(entry.createdAt)}>· {shortDate(entry.createdAt)}</time>
        </span>
      </span>
      <ChevronDown aria-hidden="true" className={`mt-0.5 size-4 shrink-0 text-muted-foreground ${open ? 'rotate-180' : ''}`} />
    </button>
    {error && <p role="alert" className="team-backlog-body pb-2 text-xs break-words text-destructive">{error}</p>}
    {open && <div id={body} className="team-backlog-body pb-3 text-[0.8125rem] leading-[1.3125rem] break-words">
      {entry.text ? <Markdown text={entry.text} fileEndpoint="" words={context.names} /> : <p className="text-muted-foreground">No more details.</p>}
      {task && <p className="mt-2 text-xs text-muted-foreground">Noticed during #{task.number} {task.title}</p>}
      {/* The buttons change in place, so that a second click at the same spot reaches nothing else. */}
      {acting && <div role="group" aria-labelledby={title} className="team-backlog-actions">
        {state === 'dismissed' ? <Fragment key="dismissed">
          <span className="flex-1 text-muted-foreground">Dismissed</span>
          <Button ref={main} type="button" variant="ghost" size="sm" aria-disabled={busy} onClick={() => act(undo)}>Undo</Button></Fragment>
        : state === 'started' ? <Fragment key="started">
          <span className="flex-1 text-muted-foreground">Started{row.taskNumber ? ` as #${row.taskNumber}` : ''}</span>
          {row.taskId && <Button ref={main} type="button" variant="ghost" size="sm" onClick={() => onView(row.taskId!)}>View task</Button>}</Fragment>
        : <Fragment key="open">
          <Button ref={main} type="button" size="sm" aria-disabled={busy} onClick={() => act(start)}>
            {state === 'starting' ? <><LoaderCircle className="motion-safe:animate-spin" />Starting…</> : 'Start'}</Button>
          {state !== 'starting' && <Button ref={away} type="button" variant="ghost" size="sm" className="text-muted-foreground" aria-disabled={busy} onClick={() => act(dismiss)}>Dismiss</Button>}</Fragment>}
      </div>}
    </div>}
  </li>;
}

/** Problems that members noticed outside their task. Nothing here waits for an answer. */
export function BacklogPanel({ team, rows, context, onView, ...place }: PanelPlace & {
  team: string; rows: BacklogRow[]; context: RowContext; onView: (task: string) => void;
}) {
  const notice = useBacklogStore((state) => state.notice);
  useEffect(() => {
    useBacklogStore.getState().watch(team);
    return () => useBacklogStore.getState().tidy(team);
  }, [team]);
  const open = rows.filter(({ state, decidable }) => decidable && (state === 'open' || state === 'starting')).length;
  return <SidePanel title="Backlog" count={open ? `${open} open` : undefined} {...place}>
    <p className="px-4 pb-2 text-xs leading-[1.125rem] text-muted-foreground">Problems that members notice outside their current task are collected here, and only you decide which ones to start.</p>
    {rows.length ? <ul className="panel-list">{rows.map((row) => <Entry key={row.entry.id} team={team} row={row} context={context} onView={onView} />)}</ul>
      : <p className="px-4 pt-6 text-center text-xs text-muted-foreground">Nothing is waiting here.</p>}
    <p role="status" className="sr-only">{notice}</p>
  </SidePanel>;
}
