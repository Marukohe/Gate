import { beforeEach, describe, expect, it } from 'vitest';
import { emptyDraft, sessionKey, useSessionViewStore } from '../session-view-store';

describe('useSessionViewStore', () => {
  beforeEach(() => {
    useSessionViewStore.setState({ views: {}, drafts: {} });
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
});
