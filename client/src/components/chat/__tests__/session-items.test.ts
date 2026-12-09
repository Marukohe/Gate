import { describe, expect, it } from 'vitest';
import { applyDeltas, mergeItems } from '../session-items';
import type { Item } from '@shared/types';

describe('session-items', () => {
  it('merges single streaming updates in place and preserves ordering on batch merges', () => {
    const base: Item[] = [
      { id: '1', kind: 'user', text: 'hi' },
      { id: '2', kind: 'assistant', text: 'a' },
    ];
    expect(mergeItems(base, [])).toBe(base);
    expect(mergeItems(base, [{ id: '2', kind: 'assistant', text: 'ab' }])).toEqual([
      { id: '1', kind: 'user', text: 'hi' },
      { id: '2', kind: 'assistant', text: 'ab' },
    ]);
    expect(mergeItems(base, [{ id: '3', kind: 'tool', title: 'ls', text: '' }])).toHaveLength(3);
    expect(mergeItems(
      [{ id: '0', kind: 'user', text: 'earlier' }],
      base,
    ).map((i) => i.id)).toEqual(['0', '1', '2']);
  });

  it('applies batched text deltas to tail and mid-list items while bounding text length', () => {
    const base: Item[] = [
      { id: '1', kind: 'assistant', text: 'start ' },
      { id: '2', kind: 'assistant', text: 'tail ' },
    ];
    expect(applyDeltas(base, new Map())).toBe(base);
    const tail = applyDeltas(base, new Map([['2', 'chunk']]));
    expect(tail[1].text).toBe('tail chunk');
    const multi = applyDeltas(base, new Map([['1', 'A'], ['2', 'B']]));
    expect(multi.map((i) => i.text)).toEqual(['start A', 'tail B']);
    expect(applyDeltas(base, new Map([['missing', 'x']]))).toBe(base);
  });
});
