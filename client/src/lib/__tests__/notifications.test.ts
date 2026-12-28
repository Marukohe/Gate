import { describe, expect, it } from 'vitest';
import { detectSessionNotice, snapshotOf } from '../notifications';
import type { AttentionSession } from '../attention';

const makeItem = (overrides: Partial<AttentionSession['session']> = {}): AttentionSession => ({
  serverId: 'srv-1',
  threadId: 'thread-1',
  serverName: 'Dev',
  toolName: 'Codex',
  session: {
    id: 'thread-1',
    name: 'Refactor pipeline',
    cwd: '/repo',
    preview: '',
    updatedAt: 1000,
    state: 'running',
    canInput: true,
    ...overrides,
  },
});

describe('detectSessionNotice', () => {
  it('ignores compaction but still notifies for the next real turn even without an idle snapshot between them', () => {
    const compact = snapshotOf(makeItem({ compacting: true }));
    expect(detectSessionNotice(compact, makeItem({ state: 'idle' }))).toBeNull();
    expect(detectSessionNotice(compact, makeItem({ state: 'saved' }))).toBeNull();
    const next = makeItem();
    expect(detectSessionNotice(compact, next)).toBeNull();
    expect(detectSessionNotice(snapshotOf(next), makeItem({ state: 'idle' }))?.kind).toBe('completed');
  });

  it('fires a completed notice when a running session finishes to idle or saved', () => {
    const running = snapshotOf(makeItem({ state: 'running' }));
    const idleNotice = detectSessionNotice(running, makeItem({ state: 'idle', updatedAt: 2000 }));
    expect(idleNotice).toMatchObject({ kind: 'completed', message: 'Task completed' });

    const savedNotice = detectSessionNotice(running, makeItem({ state: 'saved', updatedAt: 3000 }));
    expect(savedNotice).toMatchObject({ kind: 'completed', message: 'Task completed' });
  });

  it('does not fire a completed notice on first observation, idle->saved, or unknown transitions', () => {
    expect(detectSessionNotice(undefined, makeItem({ state: 'idle' }))).toBeNull();
    expect(detectSessionNotice(snapshotOf(makeItem({ state: 'idle' })), makeItem({ state: 'saved' }))).toBeNull();
    expect(detectSessionNotice(snapshotOf(makeItem({ state: 'running' })), makeItem({ state: 'unknown' }))).toBeNull();
  });

  it('fires an attention notice for waiting, error, or async question and suppresses duplicates', () => {
    const running = snapshotOf(makeItem({ state: 'running' }));
    const waiting = makeItem({ state: 'waiting', attentionReason: 'Waiting for your answer' });
    expect(detectSessionNotice(running, waiting)).toMatchObject({ kind: 'attention', message: 'Waiting for your answer' });
    expect(detectSessionNotice(snapshotOf(waiting), waiting)).toBeNull();

    const errored = makeItem({ state: 'error' });
    expect(detectSessionNotice(running, errored)).toMatchObject({ kind: 'attention', message: 'Session error' });
  });
});
