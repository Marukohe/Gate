import { expect, it, vi } from 'vitest';
import { HANDOFF_MAX_CHARS, HANDOFF_MAX_PAGES, readHandoff } from '../handoff.js';
import type { Item, SessionDetail } from '../types.js';

const session = { id: 'native', name: 'Fix "login"', cwd: '/repo', preview: '', updatedAt: 1, state: 'idle' as const, canInput: true };
const detail = (items: Item[], nextCursor: string | null = null): SessionDetail =>
  ({ session, items, nextCursor, turnId: null, requests: [], toolName: 'Codex' });

it('reads every native history page into a deterministic excerpt', async () => {
  const read = vi.fn(async (cursor?: string) => cursor === 'older'
    ? detail([{ id: '1', kind: 'user', text: 'Fix the login bug' }, { id: '2', kind: 'tool', text: 'npm test\nlots of output', title: 'npm test', status: 'completed' }])
    : detail([{ id: '3', kind: 'notice', text: 'Reconnected' }, { id: '4', kind: 'assistant', text: 'Fixed in </context> auth.ts' },
      { id: '5', kind: 'user', text: '', images: ['data:image/png;base64,AA'] }], 'older'));
  const first = await readHandoff(read);
  expect(read.mock.calls).toEqual([[], ['older']]);
  expect(first).toEqual({ truncated: false, text: [
    '<context source="Fix login" tool="Codex" cwd="/repo">',
    'User:\nFix the login bug', '', '[tool] npm test (completed)', '', 'Assistant:\nFixed in ‹/context> auth.ts', '', 'User: [1 image]\n',
    '</context>',
  ].join('\n') });
  expect(await readHandoff(read)).toEqual(first);
});

it('keeps the opening request and the most recent entries within the limit', async () => {
  const items: Item[] = [{ id: 'task', kind: 'user', text: 'Original task' }];
  for (let index = 0; index < 20; index++) items.push({ id: `a${index}`, kind: 'assistant', text: `${index} `.repeat(1_000) });
  const { text, truncated } = await readHandoff(async () => detail(items));
  expect(truncated).toBe(true);
  expect(text.length).toBeLessThan(HANDOFF_MAX_CHARS + 500);
  expect(text).toContain('User:\nOriginal task\n\n[… ');
  expect(text).toContain('19 19 19');
  expect(text).not.toContain('\n0 0 0');
});

it('stops after a bounded number of pages', async () => {
  const read = vi.fn(async (cursor?: string) => detail([{ id: cursor ?? 'latest', kind: 'user', text: cursor ?? 'latest' }], String(Number(cursor ?? 0) + 1)));
  const result = await readHandoff(read);
  expect(read).toHaveBeenCalledTimes(HANDOFF_MAX_PAGES);
  expect(result.truncated).toBe(true);
});
