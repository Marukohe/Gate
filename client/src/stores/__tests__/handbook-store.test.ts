import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useHandbookStore } from '../handbook-store';
import { useTeamStore } from '../team-store';
import { settingsDraft, useSettingsDrafts } from '../team-settings-store';

const { setEditor, leave, save } = useHandbookStore.getState();
const editor = (id = 'a') => useHandbookStore.getState().editors[id];
const edit = { before: '* First\r\n- Second', target: 1, initial: 'Second', draft: 'Changed' };
const guarded = () => !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
const team = { id: 'a', name: 'Harbor', goal: 'Ship', handbook: edit.before, paused: true, createdAt: 1, running: 0, needsUser: 0, activeTasks: 0 };

describe('handbook editors in this tab', () => {
  beforeEach(() => {
    vi.stubGlobal('window', new EventTarget());
    vi.stubGlobal('fetch', vi.fn());
  });
  afterEach(() => {
    setEditor('a'); setEditor('b');
    useSettingsDrafts.getState().drop('b');
    useTeamStore.setState({ teams: null });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('drops untouched or reverted edits on leaving, including empty additions', () => {
    for (const original of [edit, { ...edit, target: 'text' as const, initial: edit.before }, { ...edit, target: 'add' as const, initial: '' }]) {
      setEditor('a', { edit: original });
      expect(guarded()).toBe(true);
      setEditor('a', { edit: { ...original, draft: original.initial } });
      expect(guarded()).toBe(false);
      leave('a');
      expect(editor()).toBeUndefined();
    }
  });

  it('keeps a conflict reference and shares one warning across teams and settings', () => {
    const add = vi.spyOn(window, 'addEventListener');
    const settings = useSettingsDrafts.getState();
    settings.keep('b', { ...settingsDraft(team, []), goal: 'Test' });
    const comparison = { reference: edit.draft, edit: { ...edit, target: 'text' as const, draft: edit.before, initial: edit.before } };
    setEditor('a', comparison);
    setEditor('b', { edit });
    leave('a');
    expect(editor()).toEqual(comparison);
    expect(add).toHaveBeenCalledTimes(1);
    settings.drop('b');
    setEditor('b');
    expect(guarded()).toBe(true);
    setEditor('a');
    expect(guarded()).toBe(false);
  });

  it('keeps one request, the original text, and a failure while away', async () => {
    let release!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
    setEditor('a', { edit });
    const pending = save('a');
    leave('a');
    await save('a');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body))).toEqual({ handbook: '* First\r\n- Changed', handbookBefore: edit.before });
    expect(editor()).toMatchObject({ busy: true, edit });
    release(Response.json({ error: 'Write failed' }, { status: 500 }));
    await pending;
    expect(editor()).toEqual({ edit, error: 'Write failed' });
    expect(guarded()).toBe(true);
  });

  it('drops a deleted team without reviving it when its request fails', async () => {
    useTeamStore.setState({ teams: [team, { ...team, id: 'b' }] });
    setEditor('a', { edit });
    setEditor('b', { edit });
    vi.mocked(fetch).mockRejectedValueOnce(new Error('Gone'));
    const pending = save('a');
    useTeamStore.setState({ teams: [{ ...team, id: 'b' }] });
    await pending;
    expect(editor()).toBeUndefined();
    expect(editor('b')).toEqual({ edit });
  });

  it('does not let a late success or refresh replace a newer edit', async () => {
    const next = { edit: { ...edit, draft: 'New draft' } };
    const reload = vi.spyOn(useTeamStore.getState(), 'reload').mockImplementation(async () => {
      expect(guarded()).toBe(false);
      setEditor('a', next);
      throw new Error('Refresh failed');
    });
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({}));
    setEditor('a', { edit });
    const pending = save('a');
    setEditor('a', next);
    await pending;
    expect(reload).not.toHaveBeenCalled();
    expect(editor()).toBe(next);
    setEditor('a', { edit });
    await save('a');
    expect(reload).toHaveBeenCalledTimes(1);
    expect(editor()).toBe(next);
    expect(guarded()).toBe(true);
  });
});
