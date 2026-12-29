import { useEffect, useState } from 'react';
import { api, ApiError } from '@/lib/api';
import type { TeamActivity, TeamMemberProgress, TeamMessage } from '@shared/types';
import { itemStatusNames, phaseNames } from './labels';
import { newsText, remark, taskProgress, workedText } from './progress';
import { TaskRing } from './TaskProgress';
import type { RowContext } from './TeamMessageRow';

const REFRESH = 5_000;
type Known = { says: string[]; changedAt?: number; readAt: number } | 'loading' | 'unknown';

/** What the member said last in this turn. Read while the turn runs and the page is in view. */
function useProgress(path: string, reading: boolean) {
  const [known, setKnown] = useState<Known>('loading');
  useEffect(() => {
    if (!reading) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, busy = false, unsupported = false;
    const read = async () => {
      clearTimeout(timer);
      if (busy || unsupported || document.hidden) return;
      busy = true;
      try {
        const { says, changedAt } = await api<TeamMemberProgress>(path, { signal: stop.signal });
        if (stop.signal.aborted) return;
        const readAt = Date.now();
        // An answer without `says` means that nothing is known. What was shown before stays.
        setKnown((before) => says ? { says: says.map(remark).filter(Boolean), changedAt, readAt } : before === 'loading' ? 'unknown' : before);
      } catch (error) {
        if (stop.signal.aborted) return;
        // An older Gate has no such route.
        unsupported = error instanceof ApiError && error.status === 404;
        setKnown((before) => before === 'loading' ? 'unknown' : before);
      } finally { busy = false; }
      timer = setTimeout(() => void read(), REFRESH);
    };
    const shown = () => { if (!document.hidden) void read(); };
    void read();
    document.addEventListener('visibilitychange', shown);
    return () => { stop.abort(); clearTimeout(timer); document.removeEventListener('visibilitychange', shown); };
  }, [path, reading]);
  // The turn may end before the first answer.
  return !reading && known === 'loading' ? 'unknown' : known;
}

/** What a member works on, how far the task is and what the member said last. */
export function MemberProgress({ team, turn, ended, endedAt, offline, context, questions }: {
  team: string; turn: TeamActivity; ended: boolean; endedAt?: number; offline: boolean; context: RowContext; questions: TeamMessage[];
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const known = useProgress(`/teams/${encodeURIComponent(team)}/members/${encodeURIComponent(turn.memberId)}/progress`, !ended);
  const item = turn.itemId ? context.items.get(turn.itemId) : undefined, task = turn.taskId ? context.tasks.get(turn.taskId) : undefined;
  const progress = task && taskProgress(task, [...context.items.values()].filter(({ taskId }) => taskId === task.id), questions.some(({ taskId }) => taskId === task.id));
  const far = [ended && item && itemStatusNames[item.status], progress && (progress.total ? `${progress.done} of ${progress.total} done` : phaseNames[task.phase])].filter(Boolean).join(' · ');
  const news = typeof known === 'object' && known.changedAt && !ended && !offline ? newsText(known.changedAt, Math.max(now, known.readAt)) : undefined;
  return <div role="group" aria-label="Progress" className="text-xs text-muted-foreground">
    {(item ?? task) && <p className="text-sm break-words text-foreground">{(item ?? task)!.title}</p>}
    {item && task && <p className="mt-0.5 truncate" title={task.title}>Task: {task.title}</p>}
    <p className="mt-1.5 flex flex-wrap items-center gap-x-2 tabular-nums">{progress && <TaskRing progress={progress} />}<span className="flex-1 text-foreground">{far}</span>{turn.startedAt && (!ended || endedAt) && <span>{workedText(turn.startedAt, now, endedAt)}</span>}</p>
    {known !== 'unknown' && <div className="mt-3">
      <p className="flex flex-wrap justify-between gap-x-3 tabular-nums"><span>{typeof known === 'object' && !known.says.length ? 'Has not said anything yet' : 'Said last'}</span>
        {news && <span className={news.late ? 'font-semibold text-foreground' : ''}>{news.text}</span>}</p>
      {known === 'loading' ? <div role="status" aria-label="Loading what the member said last"><span className="team-says-placeholder" /><span className="team-says-placeholder w-3/5" /></div>
        : known.says.length > 0 && <ul className="mt-1 space-y-1">{known.says.map((text, index) => <li key={index} className={`break-words ${index ? '' : 'text-sm text-foreground'}`}>{text}</li>)}</ul>}
    </div>}
  </div>;
}
