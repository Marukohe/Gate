import { describe, expect, it } from 'vitest';
import type { TeamItem, TeamTask } from '@shared/types';
import { newsText, remark, taskProgress, workedText } from '../progress';

const task = (phase: TeamTask['phase'] = 'working') => ({ id: 't', phase }) as TeamTask;
const items = (...states: TeamItem['status'][]) => states.map((status) => ({ taskId: 't', status }) as TeamItem);
const minute = 60_000;

describe('progress of a member', () => {
  it('counts the steps of the task and leaves dropped ones out', () => {
    expect(taskProgress(task(), items('waiting', 'review', 'done', 'dropped', 'working'), false)).toEqual({ state: 'open', done: 1, active: 2, total: 4 });
    expect(taskProgress(task('planning'), [], false)).toEqual({ state: 'open', done: 0, active: 0, total: 0 });
    expect(taskProgress(task('done'), items('done', 'done'), true).state).toBe('done');
    expect(taskProgress(task('cancelled'), items('done', 'working'), true)).toEqual({ state: 'stopped', done: 1, active: 0, total: 2 });
  });
  it('shows a question even when no step is under way', () => {
    expect(taskProgress(task(), items('done', 'waiting', 'waiting'), true)).toEqual({ state: 'waiting', done: 1, active: 1, total: 3 });
    expect(taskProgress(task('reporting'), items('done'), true)).toMatchObject({ state: 'waiting', active: 1 });
  });
  it('says how long a turn runs or took', () => {
    expect(workedText(minute, minute + 100)).toBe('Just started');
    expect(workedText(minute, 17 * minute)).toBe('Working for 16 min');
    expect(workedText(minute, 900 * minute, 66 * minute)).toBe('Took 1 h 5 min');
    expect(workedText(minute, 900 * minute, minute + 1)).toBe('Took under a minute');
  });
  it('points out that there was no news for 45 minutes', () => {
    expect(newsText(minute, minute - 5)).toEqual({ late: false, text: 'Active just now' });
    expect(newsText(minute, 45 * minute)).toEqual({ late: false, text: 'Active 44 min ago' });
    expect(newsText(minute, 46 * minute)).toEqual({ late: true, text: 'No news for 45 min' });
  });
  it('puts a remark on one line without Markdown marks', () => {
    expect(remark('**Done:**\n\n`refund.ts` works.')).toBe('Done: refund.ts works.');
  });
});
