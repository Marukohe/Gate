import type { TeamItem, TeamMessage, TeamTask } from '@shared/types';
import { isOpen, phaseNames } from './labels';

/** As long as the server waits before it tells the group that a member shows no progress. */
export const QUIET_MINUTES = 45;
export type Step = 'done' | 'active' | 'waiting' | 'open';

export const minutesSince = (from: number, now: number) => Math.floor(Math.max(0, now - from) / 60_000);
export const duration = (minutes: number) => minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
/** How long a turn has run, or how long it took. */
export function workedText(startedAt: number, now: number, endedAt?: number) {
  const minutes = minutesSince(startedAt, endedAt ?? now);
  if (endedAt) return minutes < 1 ? 'Took under a minute' : `Took ${duration(minutes)}`;
  return minutes < 1 ? 'Just started' : `Working for ${duration(minutes)}`;
}
/** When there was news, and whether that is unusually long ago. */
export function newsText(changedAt: number, now: number) {
  const minutes = minutesSince(changedAt, now), late = minutes >= QUIET_MINUTES;
  return { late, text: late ? `No news for ${duration(minutes)}` : minutes < 1 ? 'Active just now' : `Active ${duration(minutes)} ago` };
}
/** One remark on one line, without the Markdown marks that would only get in the way. */
export const remark = (text: string) => text.replace(/\*\*|`/g, '').replace(/\s+/g, ' ').trim();

export interface TaskProgress { state: 'waiting' | 'open' | 'done' | 'stopped'; done: number; active: number; total: number }
/** How far a task is. `items` are its own steps, `asked` says whether it waits for an answer of the user. */
export function taskProgress(task: TeamTask, items: TeamItem[], asked: boolean): TaskProgress {
  const states = items.filter(({ status }) => status !== 'dropped').map(({ status }) => status), open = isOpen(task.phase);
  const total = states.length, done = states.filter((status) => status === 'done').length, waiting = open && asked;
  const underWay = open ? states.filter((status) => status !== 'done' && status !== 'waiting').length : 0;
  // A question has to show, also when no step is under way.
  return { state: waiting ? 'waiting' : open ? 'open' : task.phase === 'done' ? 'done' : 'stopped', done, active: waiting ? Math.max(1, underWay) : underWay, total };
}
/** "3 of 6 done", or the phase while there is nothing to count. */
export const progressText = (task: TeamTask, { done, total }: TaskProgress) =>
  total && done < total ? `${done} of ${total} done` : task.phase === 'working' && total ? 'All steps done' : phaseNames[task.phase];

/** The parts of a task in the order done, under way, not started. The iOS app draws the same bar above the chat. */
export function taskSteps(task: TeamTask, items: Iterable<TeamItem>, questions: TeamMessage[]) {
  const { state, done, active, total } = taskProgress(task, [...items].filter((item) => item.taskId === task.id), questions.some(({ taskId }) => taskId === task.id));
  const steps: Step[] = state === 'done' ? ['done'] : [
    ...Array<Step>(done).fill('done'), ...Array<Step>(active).fill(state === 'waiting' ? 'waiting' : 'active'), ...Array<Step>(Math.max(0, total - done - active)).fill('open'),
  ];
  return { done, total, steps: steps.length ? steps : ['open' as Step] };
}
