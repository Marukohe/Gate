import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamDetail, TeamMessage } from '@shared/types';
import { useTeamStore } from '../team-store';

const row = (id: number): TeamMessage => ({ id, teamId: 't', from: 'user', kind: 'message', text: 'Hello', payload: {}, createdAt: id });
const question = { ...row(1), kind: 'question' as const, payload: { open: true } };
const full = {
  team: { id: 't', name: 'Team', goal: '', handbook: '', paused: false, createdAt: 1 },
  members: [], tasks: [], items: [], messages: [row(3), row(4)], questions: [question], activity: [], hasMore: true,
} satisfies TeamDetail;
const state = useTeamStore.getState;
const detail = () => state().details.t;
const fetchTeam = vi.fn<typeof fetch>();
const respond = (data: unknown) => fetchTeam.mockResolvedValueOnce(Response.json(data));
const token = (index: number) => new Headers(fetchTeam.mock.calls[index][1]?.headers).get('X-Gate-Team-Version');

describe('incremental team reads', () => {
  beforeEach(async () => {
    vi.stubGlobal('fetch', fetchTeam);
    useTeamStore.setState({ details: {}, errors: {} });
    respond({ ...full, version: 'start' });
    await state().load('t');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchTeam.mockReset();
  });

  it('leaves subscribers alone when unchanged and keeps the original objects for unchanged rows', async () => {
    const initial = detail();
    const listener = vi.fn();
    const unsubscribe = useTeamStore.subscribe(listener);
    respond({ delta: true, version: 'next', messages: [] });
    await state().load('t');
    unsubscribe();
    expect(listener).not.toHaveBeenCalled();
    expect(detail()).toBe(initial);
    respond({ delta: true, version: 'updated', messages: [{ ...row(3), text: 'Edited' }, row(5)] });
    await state().load('t');
    expect([token(0), token(1), token(2)]).toEqual(['0', 'start', 'next']);
    expect(detail().messages.map(m => m.id)).toEqual([3, 4, 5]);
    expect(detail().messages[0].text).toBe('Edited');
    expect(detail().messages[1]).toBe(initial.messages[1]);
    expect(detail().members).toBe(initial.members);
  });

  it('updates an unloaded question and applies later changes to an already loaded history page', async () => {
    const messages = detail().messages;
    const closed = { ...question, payload: { open: false, answer: 'Yes' } };
    respond({ delta: true, version: 'closed', messages: [closed] });
    await state().load('t');
    expect(detail().questions).toEqual([]);
    expect(detail().messages).toBe(messages);
    respond({ ...full, questions: [], messages: [closed, row(2)], hasMore: false });
    expect(await state().loadOlder('t')).toBe(true);
    expect(fetchTeam.mock.calls[2][0]).toBe('/api/teams/t?before=3');
    respond({ delta: true, version: 'moved', messages: [{ ...row(2), taskId: 'other' }] });
    await state().load('t');
    expect(token(3)).toBe('closed');
    expect(detail().messages[1].taskId).toBe('other');
    expect(detail().messages[3]).toBe(messages[1]);
    expect(detail().hasMore).toBe(false);
  });

  it('publishes live changes immediately and overlays edits when a delayed history page arrives', async () => {
    let release!: (response: Response) => void;
    fetchTeam.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const older = state().loadOlder('t');
    const duplicate = state().loadOlder('t');
    respond({ delta: true, version: 'closed', messages: [
      { ...question, payload: { open: false, answer: 'No' } }, { ...row(2), taskId: 'a' }, row(5),
    ] });
    const refresh = state().load('t');
    try {
      await vi.waitFor(() => expect(detail().messages.map(m => m.id)).toEqual([3, 4, 5]));
      expect(detail().questions).toEqual([]);
      respond({ delta: true, version: 'edited', messages: [{ ...row(2), taskId: 'b' }] });
      await state().load('t');
      expect(token(3)).toBe('closed');
    } finally {
      release(Response.json({ ...full, messages: [question, row(2)], hasMore: false }));
      await Promise.all([refresh, older, duplicate]);
    }
    expect(fetchTeam).toHaveBeenCalledTimes(4);
    expect(detail().questions).toEqual([]);
    expect(detail().messages[0].payload.answer).toBe('No');
    expect(detail().messages[1].taskId).toBe('b');
    expect(detail().messages.map(m => m.id)).toEqual([1, 2, 3, 4, 5]);
  });

  it('replaces changed rows, keeps task order and removes stale member fields', async () => {
    const member = { id: 'dev', handle: 'dev', role: 'developer' };
    const task = { id: 'a', number: 1, phase: 'working' };
    const item = { id: 'first', taskId: 'a', status: 'review' };
    respond({ delta: true, version: 'assigned', members: [{ ...member, model: 'old' }],
      tasks: [task, { id: 'b', number: 2 }], items: [item, { id: 'second', taskId: 'b' }], messages: [] });
    await state().load('t');
    const before = detail();
    respond({ delta: true, version: 'changed', members: [{ ...member, removed: true }],
      tasks: [{ ...task, phase: 'done' }], items: [{ ...item, status: 'done' }, { id: 'extra', taskId: 'a' }], messages: [] });
    await state().load('t');
    expect(detail().members).toEqual([{ ...member, removed: true }]);
    expect(detail().items.map(i => i.id)).toEqual(['first', 'extra', 'second']);
    expect(detail().items[0].status).toBe('done');
    expect(detail().tasks[0].phase).toBe('done');
    expect(detail().tasks[1]).toBe(before.tasks[1]);
    expect(detail().items[2]).toBe(before.items[1]);
    expect(detail().messages).toBe(before.messages);
  });

  it.each(['during', 'after'])('revalidates a page arriving %s a full refresh on cursor expiry', async order => {
    const doubt = { ...row(1), kind: 'doubt', payload: { open: true } };
    const closed = { ...doubt, payload: { open: false, answer: 'Verified' } };
    let releaseHistory!: (response: Response) => void;
    let releaseRebuild!: (response: Response) => void;
    fetchTeam.mockImplementationOnce(() => new Promise(resolve => { releaseHistory = resolve; }));
    const history = state().loadOlder('t');
    respond({ ...full, version: 'reset', messages: [row(4), row(5)], questions: [] });
    fetchTeam.mockImplementationOnce(() => new Promise(resolve => { releaseRebuild = resolve; }));
    respond({ ...full, messages: [closed], questions: [], hasMore: false });
    const refresh = state().load('t');
    await vi.waitFor(() => expect(fetchTeam).toHaveBeenCalledTimes(4));
    const stale = Response.json({ ...full, messages: [doubt, row(2)], questions: [], hasMore: false });
    if (order === 'during') {
      releaseHistory(stale);
      await history;
    }
    releaseRebuild(Response.json({ ...full, messages: [row(2), row(3)], questions: [] }));
    await refresh;
    expect(detail().messages.at(-1)?.id).toBe(5);
    if (order === 'after') {
      releaseHistory(stale);
      await history;
    }
    expect(detail().messages[0]).toEqual(closed);
    expect(detail().messages.map(m => m.id)).toEqual([1, 2, 3, 4, 5]);
    expect(detail().hasMore).toBe(false);
    respond({ delta: true, version: 'reset', messages: [] });
    await state().load('t');
    expect(token(5)).toBe('reset');
    expect(detail().messages[0]).toEqual(closed);
  });

  it('restores the loaded range on a full reset and handles a legacy Gate without versions', async () => {
    respond({ ...full, messages: [question, row(2)], hasMore: false });
    await state().loadOlder('t');
    const unchanged = detail().messages[1];
    respond({ ...full, version: 'restarted', questions: [] });
    respond({ ...full, messages: [{ ...question, payload: { open: false, answer: 'No' } }, row(2)], hasMore: false });
    await state().load('t');
    expect(detail().messages[0].payload.answer).toBe('No');
    expect(detail().messages[1]).toBe(unchanged);
    expect(detail().hasMore).toBe(false);
    respond({ ...full, questions: undefined });
    await state().load('t');
    expect(detail().messages).toHaveLength(4);
    respond(full);
    await state().load('t');
    expect(token(5)).toBe('0');
  });

  it('coalesces overlapping events into one trailing read with the latest cursor', async () => {
    let release!: (response: Response) => void;
    fetchTeam.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const first = state().load('t');
    await Promise.resolve();
    const more = Array.from({ length: 20 }, () => state().load('t'));
    expect(fetchTeam).toHaveBeenCalledTimes(2);
    respond({ delta: true, version: 'third', messages: [row(6)] });
    release(Response.json({ delta: true, version: 'second', messages: [row(5)] }));
    await Promise.all([first, ...more]);
    expect(fetchTeam).toHaveBeenCalledTimes(3);
    expect(token(2)).toBe('second');
    expect(detail().messages.map(m => m.id)).toEqual([3, 4, 5, 6]);
  });

  it('does not let a delayed delta undo a post-write reload or rewind its version', async () => {
    let release!: (response: Response) => void;
    fetchTeam.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const pending = state().load('t');
    await Promise.resolve();
    respond({ delta: true, version: 'saved', team: { ...full.team, name: 'Saved' }, messages: [] });
    await state().reload('t');
    release(Response.json({ delta: true, version: 'old', team: full.team, messages: [] }));
    await pending;
    expect(detail().team.name).toBe('Saved');
    respond({ delta: true, version: 'saved', messages: [] });
    await state().load('t');
    expect(token(3)).toBe('saved');
  });

  it('replaces and clears waitingSessions on incremental deltas without disturbing unchanged reads', async () => {
    const kit = { memberId: 'm1', handle: 'Kit', serverId: 's1', sessionId: 'sess-1' };
    respond({ delta: true, version: 'wait-1', waitingSessions: [kit], messages: [] });
    await state().load('t');
    expect(detail().waitingSessions).toEqual([kit]);

    const before = detail();
    respond({ delta: true, version: 'wait-same', messages: [] });
    await state().load('t');
    expect(detail()).toBe(before);

    respond({ delta: true, version: 'wait-clear', waitingSessions: [], messages: [] });
    await state().load('t');
    expect(detail().waitingSessions).toBeUndefined();
  });
});

describe('team list refresh retry state', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchTeam);
    useTeamStore.setState({ teams: null, listFailed: false, listStale: false, sessions: new Set(), supportsImages: false, roles: undefined });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fetchTeam.mockReset();
  });

  it('marks transient failures stale on initial load and after an empty list, but not on 404', async () => {
    fetchTeam.mockResolvedValueOnce(Response.json({ error: 'Not found' }, { status: 404 }));
    await state().refresh();
    expect(state().listFailed).toBe(true);
    expect(state().listStale).toBe(false);

    useTeamStore.setState({ teams: null, listFailed: false, listStale: false });
    fetchTeam.mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503 }));
    await state().refresh();
    expect(state().listFailed).toBe(true);
    expect(state().listStale).toBe(true);

    respond({ teams: [], sessions: [] });
    await state().refresh();
    expect(state().teams).toEqual([]);
    expect(state().listFailed).toBe(false);
    expect(state().listStale).toBe(false);

    // A transient 503 after an empty list was already confirmed still schedules recovery.
    fetchTeam.mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503 }));
    await state().refresh();
    expect(state().teams).toEqual([]);
    expect(state().listStale).toBe(true);

    // Recovering with an unchanged empty list clears listStale so polling stops again.
    respond({ teams: [], sessions: [] });
    await state().refresh();
    expect(state().listStale).toBe(false);

    // A 503 followed by 404 clears listStale so polling stops for older Gates without teams.
    useTeamStore.setState({ teams: null, listFailed: false, listStale: false });
    fetchTeam.mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503 }));
    await state().refresh();
    expect(state().listStale).toBe(true);
    fetchTeam.mockResolvedValueOnce(Response.json({ error: 'Not found' }, { status: 404 }));
    await state().refresh();
    expect(state().listFailed).toBe(true);
    expect(state().listStale).toBe(false);
  });
});
