import type { TeamItem, TeamMessage, TeamTask } from '@shared/types';
import { isOpen } from './labels';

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

/** The parts of a task in the order done, under way, not started. The iOS app draws the same bar above the chat. */
export function taskSteps(task: TeamTask, items: Iterable<TeamItem>, questions: TeamMessage[]) {
  const states = [...items].filter((item) => item.taskId === task.id && item.status !== 'dropped').map(({ status }) => status);
  const total = states.length, done = states.filter((status) => status === 'done').length, open = isOpen(task.phase);
  const waiting = open && questions.some(({ taskId }) => taskId === task.id);
  const underWay = open ? states.filter((status) => status !== 'done' && status !== 'waiting').length : 0;
  // A question has to show, also when no step is under way.
  const active = waiting ? Math.max(1, underWay) : underWay;
  const steps: Step[] = task.phase === 'done' ? ['done'] : [
    ...Array<Step>(done).fill('done'), ...Array<Step>(active).fill(waiting ? 'waiting' : 'active'), ...Array<Step>(Math.max(0, total - done - active)).fill('open'),
  ];
  return { done, total, steps: steps.length ? steps : ['open' as Step] };
}
