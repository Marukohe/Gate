import type { TaskProgress } from './progress';

const CENTRE = 9, RADIUS = 7, LENGTH = 2 * Math.PI * RADIUS;

/** How far a task is as a ring without gaps: done, under way, not started. A finished task has a tick, a stopped one a dash.
    There is always text beside it that says the same. */
export function TaskRing({ progress: { state, done, active, total } }: { progress: TaskProgress }) {
  if (state === 'done' || state === 'stopped') return <svg aria-hidden="true" viewBox="0 0 18 18" className="task-ring" data-state={state}>
    <path d={state === 'done' ? 'm4.5 9.5 3 3 6-6.5' : 'M5.5 9h7'} /></svg>;
  const parts = Math.max(1, total, done + active), arc = (from: number, count: number, step: string) => count > 0 && <circle cx={CENTRE} cy={CENTRE} r={RADIUS} data-step={step}
    strokeDasharray={`${LENGTH * count / parts} ${LENGTH}`} transform={`rotate(${360 * from / parts - 90} ${CENTRE} ${CENTRE})`} />;
  return <svg aria-hidden="true" viewBox="0 0 18 18" className="task-ring"><circle cx={CENTRE} cy={CENTRE} r={RADIUS} />
    {arc(done, active, state === 'waiting' ? 'waiting' : 'active')}{arc(0, done, 'done')}</svg>;
}
