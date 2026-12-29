import { describe, expect, it } from 'vitest';
import type { TeamItem, TeamMessage, TeamTask } from '@shared/types';
import { newsText, remark, taskSteps, workedText } from '../progress';

const task = (phase: TeamTask['phase'] = 'working') => ({ id: 't', phase }) as TeamTask;
const items = (...states: TeamItem['status'][]) => states.map((status) => ({ taskId: 't', status }) as TeamItem);
const asked = [{ taskId: 't' } as TeamMessage];
const minute = 60_000;

describe('progress of a member', () => {
  it('sorts the steps of the task and leaves dropped ones out', () => {
    expect(taskSteps(task(), [...items('waiting', 'review', 'done', 'dropped', 'working'), { taskId: 'other', status: 'done' } as TeamItem], []))
      .toEqual({ done: 1, total: 4, steps: ['done', 'active', 'active', 'open'] });
    expect(taskSteps(task('planning'), [], []).steps).toEqual(['open']);
    expect(taskSteps(task('done'), items('done', 'done'), asked).steps).toEqual(['done']);
    expect(taskSteps(task('cancelled'), items('done', 'working'), asked).steps).toEqual(['done', 'open']);
  });
  it('shows a question even when no step is under way', () => {
    expect(taskSteps(task(), items('done', 'waiting', 'waiting'), asked).steps).toEqual(['done', 'waiting', 'open']);
    expect(taskSteps(task('reporting'), items('done'), asked).steps).toEqual(['done', 'waiting']);
    expect(taskSteps(task('planning'), [], asked).steps).toEqual(['waiting']);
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
