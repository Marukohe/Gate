import type { TeamActivity, TeamItem, TeamMember, TeamMessage, TeamTask } from '@shared/types';
import { dayLabel, isOpen } from './labels';
import { taskProgress, type TaskProgress } from './progress';

export interface TaskEntry { task: TeamTask; progress: TaskProgress; items: TeamItem[]; who: string[]; endedAt: number; search: string }
export interface TaskGroups { waiting: TaskEntry[]; open: TaskEntry[]; finished: TaskEntry[] }

/** Everybody who works on the task now. While it is planned that is the lead. */
function people(task: TeamTask, items: TeamItem[], running: string[], lead?: string) {
  if (!isOpen(task.phase)) return [...new Set(items.map(({ assigneeId }) => assigneeId))];
  if (running.length) return running;
  const busy = items.filter(({ status }) => status !== 'done' && status !== 'waiting').map(({ assigneeId }) => assigneeId);
  return busy.length ? [...new Set(busy)] : lead ? [lead] : [];
}

/** The tasks for the panel: those that wait for the user, those under way and the finished ones, each with the newest first. */
export function groupTasks(tasks: TeamTask[], items: TeamItem[], questions: TeamMessage[], activity: TeamActivity[], members: TeamMember[]): TaskGroups {
  const parts = new Map<string, TeamItem[]>(), running = new Map<string, string[]>(), asked = new Set(questions.map(({ taskId }) => taskId));
  for (const item of items) if (item.status !== 'dropped') {
    const list = parts.get(item.taskId);
    if (list) list.push(item); else parts.set(item.taskId, [item]);
  }
  for (const { state, taskId, memberId } of activity) if (state === 'running' && taskId) {
    const list = running.get(taskId) ?? [];
    if (!list.includes(memberId)) running.set(taskId, [...list, memberId]);
  }
  const names = new Map(members.map(({ id, handle }) => [id, handle])), lead = members.find(({ role, removed }) => role === 'lead' && !removed)?.id;
  const groups: TaskGroups = { waiting: [], open: [], finished: [] };
  for (const task of tasks) {
    const own = parts.get(task.id) ?? [];
    // Stopped before anything was planned.
    if (task.phase === 'cancelled' && !own.length) continue;
    const progress = taskProgress(task, own, asked.has(task.id)), who = people(task, own, running.get(task.id) ?? [], lead);
    const everybody = new Set([...who, ...own.map(({ assigneeId }) => assigneeId)]);
    const entry = { task, progress, items: own, who, endedAt: task.finishedAt ?? task.createdAt,
      search: `${task.title} #${task.number} ${[...everybody].map((id) => names.get(id) ?? '').join(' ')}`.toLowerCase() };
    groups[progress.state === 'waiting' ? 'waiting' : progress.state === 'open' ? 'open' : 'finished'].push(entry);
  }
  for (const list of [groups.waiting, groups.open]) list.sort((a, b) => b.task.number - a.task.number);
  groups.finished.sort((a, b) => b.endedAt - a.endedAt || b.task.number - a.task.number);
  return groups;
}

/** Every word has to appear in the title, the number or the name of a member. */
export function findTasks(groups: TaskGroups, query: string): TaskGroups {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return groups;
  const matches = ({ search }: TaskEntry) => words.every((word) => search.includes(word));
  return { waiting: groups.waiting.filter(matches), open: groups.open.filter(matches), finished: groups.finished.filter(matches) };
}

/** Neighbouring entries of one day under one heading. */
export function byDay(entries: TaskEntry[], now: number) {
  const days: { day: string; entries: TaskEntry[] }[] = [];
  for (const entry of entries) {
    const day = dayLabel(entry.endedAt, now);
    if (days.at(-1)?.day === day) days.at(-1)!.entries.push(entry); else days.push({ day, entries: [entry] });
  }
  return days;
}
