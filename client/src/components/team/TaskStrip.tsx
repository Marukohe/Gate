import { useId, useState } from 'react';
import { Check, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useNow } from '@/hooks/use-now';
import type { TeamItem, TeamTask } from '@shared/types';
import { dayLabel, isOpen, itemStatusNames } from './labels';
import { MemberAvatar } from './MemberAvatar';
import { duration, minutesSince, progressText, type TaskProgress } from './progress';
import { TaskRing } from './TaskProgress';
import type { RowContext } from './TeamMessageRow';

/** The task that the chat is limited to, above its messages. */
export function TaskStrip({ task, items, progress, context, onStop, onClear }: {
  task: TeamTask; items: TeamItem[]; progress: TaskProgress; context: RowContext; onStop: () => void; onClear: () => void;
}) {
  const [open, setOpen] = useState(false), now = useNow(), steps = useId();
  const running = isOpen(task.phase), minutes = minutesSince(task.createdAt, now);
  const far = progress.total && progress.done < progress.total ? ` · ${progress.done} of ${progress.total} done` : '';
  const stop = (className: string) => <Button type="button" variant="ghost" size="sm" className={`text-muted-foreground ${className}`} onClick={onStop}>Stop task</Button>;
  return <section aria-label="Selected task" className="task-strip"><div className="team-column">
    <div className="task-strip-top">
      <TaskRing progress={progress} />
      <div className="task-strip-text"><p className="truncate font-medium" title={task.request}><span className="font-normal text-muted-foreground tabular-nums">#{task.number}</span> {task.title}</p>
        <p className="shrink-0 truncate text-xs text-muted-foreground tabular-nums">{progress.state === 'waiting' ? <><span className="monitor-waiting">Waiting for your answer</span>{far}</>
          : running ? `${progressText(task, progress)} · ${minutes < 1 ? 'just started' : duration(minutes)}`
            : `${task.phase === 'done' ? 'Finished' : 'Stopped'}${task.finishedAt ? ` ${dayLabel(task.finishedAt, now).replace(/^(To|Ye)/, (start) => start.toLowerCase())}` : ''}${task.phase === 'cancelled' ? far : ''}`}</p></div>
      {(running || items.length > 0) && <Button type="button" variant="ghost" size="sm" aria-expanded={open} aria-controls={open ? steps : undefined} aria-label={open ? 'Hide steps' : 'Show steps'} onClick={() => setOpen(!open)}>
        <span className="task-strip-wide">{open ? 'Hide steps' : 'Show steps'}</span><span className="task-strip-narrow">Steps</span></Button>}
      {running && stop('task-strip-wide')}
      <Button type="button" variant="ghost" size="icon-sm" className="-mr-2 text-muted-foreground" aria-label="Show all tasks" title="Show all tasks" onClick={onClear}><X /></Button>
    </div>
    {open && <div id={steps} className="task-steps" tabIndex={0} role="region" aria-label={`Steps of #${task.number}`}>
      {items.length ? <ol>{items.map((item) => <li key={item.id}>
        {item.status === 'done' ? <Check aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
          : <span aria-hidden="true" className="task-step" data-step={item.status === 'waiting' ? 'open' : 'active'} />}
        <span className={`min-w-0 flex-1 break-words ${item.status === 'waiting' ? 'text-muted-foreground' : ''}`}>{item.title}</span>
        <MemberAvatar member={context.members.get(item.assigneeId)} index={context.order.get(item.assigneeId)} size="size-5" />
        <span className="w-20 shrink-0 text-xs text-muted-foreground">{item.status === 'waiting' ? 'Up next' : itemStatusNames[item.status]}</span></li>)}</ol>
        : <p className="py-1.5 text-muted-foreground">The steps are still being planned.</p>}
      {running && stop('task-strip-narrow -ml-3')}
    </div>}
  </div></section>;
}
