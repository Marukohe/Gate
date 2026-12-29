import { memo, useCallback, useDeferredValue, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { MessagesSquare, Search } from 'lucide-react';
import { useNow } from '@/hooks/use-now';
import type { TeamTask } from '@shared/types';
import { MemberAvatar } from './MemberAvatar';
import { duration, minutesSince, progressText, type TaskProgress } from './progress';
import { SidePanel, type PanelPlace } from './SidePanel';
import { TaskRing } from './TaskProgress';
import type { RowContext } from './TeamMessageRow';
import { byDay, findTasks, type TaskEntry, type TaskGroups } from './task-list';

type People = Pick<RowContext, 'members' | 'order'>;
const FIRST = 8, MORE = 30;

const Faces = ({ who, people }: { who: string; people: People }) => <span className="team-faces">{who.split(' ').filter(Boolean).slice(0, 3)
  .map((id) => <MemberAvatar key={id} member={people.members.get(id)} index={people.order.get(id)} size="size-5" />)}</span>;

interface RowProps { task: TeamTask; done: number; active: number; total: number; state: TaskProgress['state']; selected: boolean; onSelect: (task: string) => void }
/** A task that is not finished. Text and numbers only, so that a row changes only with what it shows. */
const OpenRow = memo(function OpenRow({ task, selected, onSelect, minutes, who, people, ...progress }: RowProps & { minutes: number; who: string; people: People }) {
  const waiting = progress.state === 'waiting';
  return <button type="button" className="task-row" data-task={task.number} aria-current={selected || undefined} title={task.request} onClick={() => onSelect(task.id)}>
    <TaskRing progress={progress} />
    <span className="min-w-0 flex-1"><span className="task-row-title">{task.title}</span>
      <span className="task-row-note"><span className="min-w-0 truncate">{waiting && <span className="monitor-waiting">Waiting for your answer</span>}
        {waiting ? progress.total > 0 && ` · ${progress.done} of ${progress.total} done` : `${progressText(task, progress)} · ${minutes < 1 ? 'just started' : duration(minutes)}`}</span>
        <Faces who={who} people={people} /></span></span>
  </button>;
});
const FinishedRow = memo(function FinishedRow({ task, selected, onSelect, ...progress }: RowProps) {
  return <button type="button" className="task-row items-center" data-short="" data-task={task.number} aria-current={selected || undefined} title={task.request} onClick={() => onSelect(task.id)}>
    <TaskRing progress={progress} /><span className="min-w-0 flex-1 truncate">{task.title}</span>
    <small>{progress.state === 'stopped' && 'Stopped '}<span className="tabular-nums">#{task.number}</span></small></button>;
});

/** All tasks of the team. Choosing one limits the chat to it. */
export function TasksPanel({ groups, selected, context, onSelect, ...place }: PanelPlace & {
  groups: TaskGroups; selected?: string; context: RowContext; onSelect: (task?: string) => void;
}) {
  const [query, setQuery] = useState(''), [shown, setShown] = useState(FIRST);
  const now = useNow(), wanted = useDeferredValue(query.trim());
  const { waiting, open, finished } = useMemo(() => findTasks(groups, wanted), [groups, wanted]);
  // The context changes with every step of a member; the rows need only the names and faces.
  const { members, order } = context, people = useMemo(() => ({ members, order }), [members, order]);
  const limit = wanted ? shown + MORE : shown, listed = useMemo(() => byDay(finished.slice(0, limit), now), [finished, limit, now]);
  const choose = (task?: string) => { onSelect(task); if (!place.docked) place.onClose(); };
  // Rows keep this handler while the team page draws itself again with every message.
  const latest = useRef(choose);
  useLayoutEffect(() => { latest.current = choose; });
  const select = useCallback((task?: string) => latest.current(task), []);
  const row = ({ task, progress }: TaskEntry) => ({ task, ...progress, selected: task.id === selected, onSelect: select });
  const openRow = (entry: TaskEntry) => <OpenRow key={entry.task.id} {...row(entry)} minutes={minutesSince(entry.task.createdAt, now)} who={entry.who.join(' ')} people={people} />;
  // Arrow keys go from the search field through the rows. Tab works as usual.
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.nativeEvent.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === 'Escape' && query && event.target instanceof HTMLInputElement) { event.preventDefault(); event.stopPropagation(); setQuery(''); return; }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const stops = [...event.currentTarget.querySelectorAll<HTMLElement>('input, button')], at = stops.indexOf(document.activeElement as HTMLElement);
    const next = stops[at + (event.key === 'ArrowDown' ? 1 : -1)];
    if (at < 0 || !next) return;
    event.preventDefault(); next.focus();
  };
  const active = groups.waiting.length + groups.open.length;
  return <SidePanel title="Tasks" count={active ? `${active} open` : undefined} {...place} holdsEscape={(event) => event.isComposing || (!!query && event.target instanceof HTMLInputElement)}>
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      <label className="task-find"><Search aria-hidden="true" />
        <input type="search" aria-label="Find a task, number or member" placeholder="Find a task, number or member" autoComplete="off" value={query}
          onChange={(event) => { setQuery(event.target.value); setShown(FIRST); }} /></label>
      <div className="task-list" role="group" aria-label="Tasks">
        {!wanted && <button type="button" className="task-row items-center" data-short="" aria-current={!selected || undefined} onClick={() => select()}>
          <MessagesSquare aria-hidden="true" className="size-4 shrink-0 mx-px text-muted-foreground" /><span className="min-w-0 flex-1">All tasks</span><small>Everything in the chat</small></button>}
        {waiting.length > 0 && <section aria-label="Needs you"><h3 className="monitor-waiting">Needs you<span>{waiting.length}</span></h3>{waiting.map(openRow)}</section>}
        {open.length > 0 && <section aria-label="In progress"><h3>In progress<span>{open.length}</span></h3>{open.map(openRow)}</section>}
        {finished.length > 0 && <section aria-label="Finished" className="task-finished"><h3>Finished<span>{finished.length}</span></h3>
          {listed.map(({ day, entries }) => <div key={day} role="group" aria-label={day}><h4>{day}</h4>
            {entries.map((entry) => <FinishedRow key={entry.task.id} {...row(entry)} />)}</div>)}
          {finished.length > limit && <button type="button" className="task-row items-center text-muted-foreground" data-short="" onClick={() => setShown(shown + MORE)}>
            <span className="w-[1.125rem] shrink-0" />Show {Math.min(MORE, finished.length - limit)} more</button>}</section>}
        {!waiting.length && !open.length && !finished.length && <p role="status" className="px-2 pt-6 text-center text-xs break-words text-muted-foreground">
          {wanted ? `No task matches “${wanted}”.` : 'No tasks yet. Write what you want in the chat.'}</p>}
      </div>
    </div>
  </SidePanel>;
}
