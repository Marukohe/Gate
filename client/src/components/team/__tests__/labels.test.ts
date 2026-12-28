import { describe, expect, it } from 'vitest';
import type { TeamActivity, TeamItem } from '@shared/types';
import { doingText } from '../labels';

describe('team activity doingText', () => {
  it('shows compacting context even when an item is in review', () => {
    const entry: TeamActivity = { memberId: 'm1', serverId: 's1', state: 'running', doing: 'compacting', note: 'compacting context' };
    const reviewItem = { id: 'i1', taskId: 't1', key: 'a', title: 'Fix API', assigneeId: 'm2', after: [], review: true, files: true, status: 'review', rounds: 0 } satisfies TeamItem;
    expect(doingText(entry)).toBe('compacting context');
    expect(doingText(entry, reviewItem)).toBe('compacting context · Fix API');
    expect(doingText({ ...entry, doing: 'reading' }, reviewItem)).toBe('reviewing · Fix API');
  });
});
