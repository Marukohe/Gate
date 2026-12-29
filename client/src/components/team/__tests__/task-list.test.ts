import { describe, expect, it } from 'vitest';
import type { TeamActivity, TeamItem, TeamMember, TeamMessage, TeamTask } from '@shared/types';
import { progressText, taskProgress } from '../progress';
import { byDay, findTasks, groupTasks } from '../task-list';

const now = new Date(2026, 11, 29, 12).getTime(), day = 86_400_000;
const members = [['m', 'Mira', 'lead'], ['k', 'Kai', 'developer'], ['u', 'Uma', 'developer']].map(([id, handle, role]) => ({ id, handle, role })) as TeamMember[];
const task = (number: number, phase: TeamTask['phase'], more: Partial<TeamTask> = {}) => ({ id: `t${number}`, number, title: `Work ${number}`, phase, createdAt: now - day, ...more }) as TeamTask;
const item = (taskId: string, assigneeId: string, status: TeamItem['status']) => ({ id: `${taskId}${assigneeId}${status}`, taskId, assigneeId, status }) as TeamItem;

const tasks = [task(1, 'done', { finishedAt: now - 3 * day }), task(2, 'cancelled'), task(3, 'cancelled', { finishedAt: now - 1000 }), task(4, 'working'), task(5, 'working'), task(6, 'planning')];
const items = [item('t1', 'k', 'done'), item('t3', 'u', 'working'), item('t4', 'k', 'done'), item('t4', 'u', 'dropped'), item('t4', 'u', 'waiting'), item('t5', 'k', 'review'), item('t5', 'u', 'waiting')];
const questions = [{ taskId: 't4' }] as TeamMessage[];
const activity = [{ taskId: 't5', memberId: 'u', state: 'running' }, { taskId: 't5', memberId: 'k', state: 'queued' }] as TeamActivity[];
const groups = groupTasks(tasks, items, questions, activity, members);
const numbers = (list: { task: TeamTask }[]) => list.map((entry) => entry.task.number);

describe('the list of tasks', () => {
  it('puts waiting tasks first and leaves out those that stopped before there was a plan', () => {
    expect([groups.waiting, groups.open, groups.finished].map(numbers)).toEqual([[4], [6, 5], [3, 1]]);
  });
  it('shows who works on a task now, and the lead while it is planned', () => {
    expect(groups.open.map(({ who }) => who)).toEqual([['m'], ['u']]);
    expect(groupTasks(tasks, items, [], [], members).open.map(({ who }) => who)).toEqual([['m'], ['k'], ['m']]);
  });
  it('finds tasks by title, number and member', () => {
    const found = (query: string) => { const { waiting, open, finished } = findTasks(groups, query); return [waiting, open, finished].flatMap(numbers); };
    expect(found('#5')).toEqual([5]);
    expect(found('  WORK kai ')).toEqual([4, 5, 1]);
    expect(found('uma 3')).toEqual([3]);
    expect(found('nobody')).toEqual([]);
    expect(findTasks(groups, ' ')).toBe(groups);
  });
  it('has one heading for each day', () => {
    expect(byDay(groups.finished, now).map((entry) => [entry.day, numbers(entry.entries)])).toEqual([['Today', [3]], [new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' }).format(now - 3 * day), [1]]]);
  });
  it('counts only the steps that are still wanted', () => {
    const own = items.filter(({ taskId }) => taskId === 't4');
    expect(taskProgress(tasks[3], own, true)).toEqual({ state: 'waiting', done: 1, active: 1, total: 2 });
    expect(progressText(tasks[3], taskProgress(tasks[3], own, false))).toBe('1 of 2 done');
    expect(progressText(tasks[5], taskProgress(tasks[5], [], false))).toBe('Planning');
  });
});
