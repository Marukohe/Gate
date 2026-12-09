import { describe, expect, it } from 'vitest';
import { isContextSummary, pendingMessage, reconcileMessages, simpleMessages } from '../session';
import type { Item, SessionDetail } from '@shared/types';

describe('session helpers', () => {
  it('detects Claude Code context compaction summaries and filters simple mode', () => {
    const summary: Item = {
      id: 'sum-1',
      kind: 'user',
      text: 'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\nWe refactored routes.',
    };
    const user: Item = { id: 'u-1', kind: 'user', text: 'Continue' };
    const tool: Item = { id: 't-1', kind: 'tool', title: 'npm test', text: 'ok' };
    const assistant: Item = { id: 'a-1', kind: 'assistant', text: 'Done.' };

    expect(isContextSummary(summary, 'Claude Code')).toBe(true);
    expect(isContextSummary(summary, 'Codex')).toBe(false);
    expect(isContextSummary({ ...summary, images: ['data:image/png;base64,AA=='] }, 'Claude Code')).toBe(false);

    const detail = { items: [summary, user, tool, assistant], toolName: 'Claude Code' } as SessionDetail;
    expect(simpleMessages(detail).map((i) => i.id)).toEqual(['u-1', 'a-1']);
  });

  it('reconciles pending optimistic sends with one native echo each after send anchor', () => {
    const base: Item[] = [
      { id: 'u1', kind: 'user', text: 'hello' },
      { id: 'a1', kind: 'assistant', text: 'hi' },
    ];
    const p1 = pendingMessage('hello', undefined, 'a1');
    const p2 = pendingMessage('hello', undefined, 'a1');

    // Before any native echo arrives, both pending sends stay visible after a1 (not matched against earlier u1).
    const beforeEcho = reconcileMessages(base, [p1, p2]);
    expect(beforeEcho.pending).toHaveLength(2);
    expect(beforeEcho.items.map((i) => i.id)).toEqual(['u1', 'a1', p1.item.id, p2.item.id]);

    // When one native echo arrives (even after an assistant reply), only p1 is consumed; p2 keeps waiting.
    const oneEcho = reconcileMessages(
      [...base, { id: 'a2', kind: 'assistant', text: 'working' }, { id: 'u2', kind: 'user', text: 'hello' }],
      [p1, p2],
    );
    expect(oneEcho.pending).toHaveLength(1);
    expect(oneEcho.pending[0].afterId).toBe('u2');
    expect(oneEcho.items.map((i) => i.id)).toEqual(['u1', 'a1', 'u2', p2.item.id, 'a2']);
  });
});
