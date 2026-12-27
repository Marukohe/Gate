import { beforeEach, describe, expect, it } from 'vitest';
import type { SessionDetail } from '@shared/types';
import { emptyDraft, MAX_CACHED_DETAILS, sessionKey, useSessionViewStore } from '../session-view-store';

function makeDetail(id: string): SessionDetail {
  return {
    session: { id, name: `Session ${id}`, cwd: '/repo', preview: '', state: 'idle', updatedAt: 1, canInput: true },
    items: [{ id: `item-${id}`, kind: 'assistant', text: `Reply ${id}` }],
    nextCursor: null,
    turnId: null,
    requests: [],
    historyVersion: 'v1',
  };
}

describe('useSessionViewStore', () => {
  beforeEach(() => {
    useSessionViewStore.setState({ views: {}, detailOrder: [], drafts: {} });
  });

  it('isolates view state and shell runs per (serverId, threadId) key', () => {
    const k1 = sessionKey('srv-a', 'shared-id');
    const k2 = sessionKey('srv-b', 'shared-id');
    expect(k1).not.toBe(k2);

    const store = useSessionViewStore.getState();
    store.update(k1, { text: 'draft one', model: 'gpt-5' });
    store.update(k2, { text: 'draft two' });
    store.shellRun(k1, { id: 'run-1', command: 'ls', afterItemId: 'm1' });
    store.shellRun(k1, { id: 'run-1', command: 'ls', afterItemId: 'm1', error: 'timeout' });

    const state = useSessionViewStore.getState();
    expect(state.views[k1].text).toBe('draft one');
    expect(state.views[k1].model).toBe('gpt-5');
    expect(state.views[k1].shellRuns).toEqual([{ id: 'run-1', command: 'ls', afterItemId: 'm1', error: 'timeout' }]);
    expect(state.views[k2].text).toBe('draft two');
    expect(state.views[k2].shellRuns).toEqual([]);
  });

  it('updates and clears server-group conversation drafts independently', () => {
    const store = useSessionViewStore.getState();
    store.updateDraft('group-1', { text: 'hello', directory: '/repo' });
    expect(useSessionViewStore.getState().drafts['group-1']).toMatchObject({ ...emptyDraft, text: 'hello', directory: '/repo' });
    store.clearDraft('group-1');
    expect(useSessionViewStore.getState().drafts['group-1']).toBeUndefined();
  });

  it('evicts oldest cached SessionDetail snapshots beyond MAX_CACHED_DETAILS while preserving drafts and scroll state', () => {
    const store = useSessionViewStore.getState();
    const total = MAX_CACHED_DETAILS + 12;
    for (let i = 0; i < total; i++) {
      const key = sessionKey('srv-a', `t-${i}`);
      store.update(key, {
        text: `draft-${i}`,
        scrollTop: i * 100,
        scrollAnchor: { itemId: `item-${i}`, offset: -12, historyVersion: 'v1' },
        follow: false,
        files: { directory: `/repo/${i}`, file: null },
        detail: makeDetail(`t-${i}`),
      });
    }

    const state = useSessionViewStore.getState();
    const cachedKeys = Object.entries(state.views).filter(([, v]) => v.detail !== null).map(([k]) => k);
    expect(cachedKeys).toHaveLength(MAX_CACHED_DETAILS);

    // Oldest entries have detail evicted, while drafts, scrollTop, scrollAnchor, follow and files remain intact.
    const oldestKey = sessionKey('srv-a', 't-0');
    expect(state.views[oldestKey].detail).toBeNull();
    expect(state.views[oldestKey].text).toBe('draft-0');
    expect(state.views[oldestKey].scrollTop).toBe(0);
    expect(state.views[oldestKey].scrollAnchor).toEqual({ itemId: 'item-0', offset: -12, historyVersion: 'v1' });
    expect(state.views[oldestKey].follow).toBe(false);
    expect(state.views[oldestKey].files).toEqual({ directory: '/repo/0', file: null });

    const evictedWithScroll = sessionKey('srv-a', 't-3');
    expect(state.views[evictedWithScroll].detail).toBeNull();
    expect(state.views[evictedWithScroll].scrollTop).toBe(300);
    expect(state.views[evictedWithScroll].scrollAnchor).toEqual({ itemId: 'item-3', offset: -12, historyVersion: 'v1' });
    expect(state.views[evictedWithScroll].text).toBe('draft-3');

    // Most recent MAX_CACHED_DETAILS entries retain detail.
    const newestKey = sessionKey('srv-a', `t-${total - 1}`);
    expect(state.views[newestKey].detail?.session.id).toBe(`t-${total - 1}`);
  });

  it('bounds retained histories across repeated visits without losing per-session drafts', () => {
    const { update } = useSessionViewStore.getState();
    const keys = Array.from({ length: MAX_CACHED_DETAILS + 3 }, (_, n) => sessionKey('server', String(n)));
    for (const key of keys) update(key, { text: key });
    for (let round = 0; round < 5; round++) {
      for (const key of keys) update(key, { detail: makeDetail(key) });
      const { views, detailOrder } = useSessionViewStore.getState();
      expect(detailOrder).toEqual(keys.slice(-MAX_CACHED_DETAILS));
      expect(Object.values(views).filter(view => view.detail)).toHaveLength(MAX_CACHED_DETAILS);
      expect(keys.map(key => views[key].text)).toEqual(keys);
    }
  });

  it('refreshes LRU recency when a cached session detail is updated again', () => {
    const store = useSessionViewStore.getState();
    for (let i = 0; i < MAX_CACHED_DETAILS; i++) {
      store.update(sessionKey('srv-a', `t-${i}`), { detail: makeDetail(`t-${i}`) });
    }
    // Revisit t-0 so t-1 becomes the oldest cached detail.
    store.update(sessionKey('srv-a', 't-0'), { detail: makeDetail('t-0') });
    store.update(sessionKey('srv-a', 't-new'), { detail: makeDetail('t-new') });

    const state = useSessionViewStore.getState();
    expect(state.views[sessionKey('srv-a', 't-0')].detail).not.toBeNull();
    expect(state.views[sessionKey('srv-a', 't-1')].detail).toBeNull();
    expect(state.views[sessionKey('srv-a', 't-new')].detail).not.toBeNull();
  });
});
