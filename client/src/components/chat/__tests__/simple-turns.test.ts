import { expect, it } from 'vitest';
import type { Item, SessionState } from '@shared/types';
import { simpleRowCount, simpleTurns } from '../simple-turns';
import cases from './simple-cases.json';

it.each(cases)('$name', ({ input, expected }) => {
  const turns = simpleTurns(input.items as Item[], input.toolName, input.state as SessionState, input.hasMore);
  const actual = turns.flatMap(({ items, updates, answerStart, foldId, partial }) => {
    const ids = (rows: Item[]) => rows.filter(row => row.kind === 'assistant' && row.text.trim()).map(row => row.id);
    const fold = foldId ? ids([...updates]) : [];
    const keep = ids(items.slice(0, answerStart)).filter(id => !fold.includes(id));
    const answer = ids(items.slice(answerStart));
    return fold.length || keep.length || answer.length
      ? [{ fold, keep, answer, count: partial && fold.length ? null : fold.length }] : [];
  });
  expect(actual).toEqual(expected);
});

it('counts a disclosure as one visible row and keeps its identity across prepends', () => {
  const items = cases[0].input.items as Item[];
  const partial = simpleTurns(items.slice(1), 'Codex', 'idle', true);
  const complete = simpleTurns(items, 'Codex', 'idle', false);
  expect(simpleRowCount(partial, new Set())).toBe(2);
  expect(simpleRowCount(complete, new Set())).toBe(3);
  expect(simpleRowCount(complete, new Set([partial[0].foldId!]))).toBe(4);
});

it('keeps locally interrupted turns open after a new user message', () => {
  const { items } = cases[0].input;
  const turn = simpleTurns([...items, { kind: 'user', text: 'Next', id: 'next' }] as Item[],
    'Codex', 'running', false, new Set([items[0].id]))[0];
  expect(turn.foldId).toBeUndefined();
});

it('does not group unprompted output at the very start of history', () => {
  const rows = cases[0].input.items.slice(1) as Item[];
  expect(simpleTurns(rows, 'Codex', 'idle', false)[0].foldId).toBeUndefined();
  expect(simpleTurns(rows, 'Codex', 'idle', true)[0].partial).toBe(true);
});

it('only dims short messages followed by another step while streaming', () => {
  const { items } = cases[0].input;
  const turn = simpleTurns(items as Item[], 'Codex', 'running', false)[0];
  expect([...turn.updates].map(x => x.id)).toEqual(['1', '3']);
  expect(turn.foldId).toBeUndefined();
});
