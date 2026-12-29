import { afterEach, describe, expect, it, vi } from 'vitest';
import { draftRow, machineOf } from '@/components/team/roster';
import type { MonitorServer } from '@shared/types';
import { useMonitorStore } from '../monitor-store';
import { leadDraft, suggestionGap, useNewTeamStore } from '../new-team-store';

// The real store reads the browser's theme on import.
vi.mock('../monitor-store', async () => ({ useMonitorStore: (await import('zustand')).create(() => ({ servers: null })) }));

const server = (id: string, host: string, tool: string) => ({ id, host, tool, name: host, username: 'me', port: 22, state: 'connected', sessions: [], hasMore: false }) as unknown as MonitorServer;
const servers = [server('a1', 'one', 'claude'), server('a2', 'one', 'codex'), server('b1', 'two', 'claude'), server('b2', 'two', 'codex')];
const row = (handle: string, serverId: string, cwd = '') => draftRow({ handle, role: 'developer', title: '', duty: '', serverId, cwd });
const store = useNewTeamStore.getState;

describe('new team without a repository', () => {
  afterEach(() => { store().reset(); useMonitorStore.setState({ servers: null }); });

  it('moves members without their own directory to the same tool on the chosen server', () => {
    useMonitorStore.setState({ servers });
    store().edit({ directory: ' /src/v8 ', members: [row('a', 'a1'), row('b', 'a2'), row('c', 'a2', '/own')] });
    store().setMachine(machineOf(servers[2]));
    expect(store().members.map(({ serverId }) => serverId)).toEqual(['b1', 'b2', 'a2']);
    expect(store().members.map(store().directoryOf)).toEqual(['/src/v8', '/src/v8', '/own']);
  });

  it('leaves a tool alone that the user chose', () => {
    useMonitorStore.setState({ servers });
    store().edit({ directory: '/src/v8', members: [row('a', 'a1'), { ...row('b', 'a2'), keep: true, ownTool: true }] });
    store().setMachine(machineOf(servers[2]));
    expect(store().members.map(({ serverId }) => serverId)).toEqual(['b1', 'a2']);
    expect(store().members.map(store().directoryOf)).toEqual(['/src/v8', '']);
  });

  it('does not take a directory along to another server', () => {
    useMonitorStore.setState({ servers });
    expect(store().toolChange(row('a', 'a1', '/repo'), 'a2')).toEqual({});
    expect(store().toolChange(row('a', 'a1', '/repo'), 'b2')).toEqual({ cwd: '', projectKey: undefined });
  });
});

describe('why no AI plans a team', () => {
  const old = (id: string, name: string, tool: string, gatewayName?: string) => ({ ...server(id, name, tool), name,
    toolName: { claude: 'Claude Code', codex: 'Codex' }[tool] ?? tool, ...(gatewayName && { gatewayId: gatewayName, gatewayName }) }) as MonitorServer;

  it('stays quiet before the servers are known and when any tool can plan', () => {
    expect(suggestionGap(null)).toBeUndefined();
    expect(suggestionGap([old('a', 'Dev', 'claude'), { ...old('b', 'Lab', 'codex', 'home'), supportsSuggestions: true }])).toBeUndefined();
  });
  it('asks for Claude Code or Codex when neither is connected', () => {
    const none = /neither is connected/;
    expect(suggestionGap([])).toMatch(none);
    expect(suggestionGap([old('a', 'Dev', 'opencode')])).toMatch(none);
    expect(suggestionGap([{ ...old('a', 'Dev', 'claude'), state: 'error' }])).toMatch(none);
    // A tool that is offline cannot plan either, whatever its Gate supports.
    expect(suggestionGap([{ ...old('a', 'Dev', 'claude'), supportsSuggestions: true, state: 'error' }])).toMatch(none);
  });
  it('names the server or the linked Gate that is too old', () => {
    expect(suggestionGap([old('b', 'Dev', 'codex'), old('a', 'Dev', 'claude')]))
      .toBe('Gate on Dev is too old to ask Claude Code and Codex. It updates by itself once no conversation is running there.');
    expect(suggestionGap([old('a', 'Dev', 'claude', 'home'), old('b', 'Dev', 'codex', 'home')]))
      .toBe('Claude Code and Codex are connected through home, where Gate is too old for AI suggestions. Update it there, and Gate on Dev follows once no conversation is running.');
    const both = suggestionGap([old('a', 'Dev', 'claude'), old('b', 'Lab', 'codex', 'home')]);
    expect(both).toMatch(/^Gate on Dev is too old to ask Claude Code\..* Codex is connected through home/);
    expect(suggestionGap(['A', 'B', 'C', 'D'].map((name) => old(name, name, 'claude')))).toContain('Gate on A, B and 2 more is too old');
  });
});

describe('a team that starts from a conversation', () => {
  const from = { serverId: 'a1', sessionId: 's', name: 'Checkout', cwd: '/repo' };
  it('has a draft for each conversation, and a new one once its team let it go', () => {
    const draft = leadDraft(from, true);
    draft.getState().edit({ goal: 'Ship' });
    expect(leadDraft(from, true)).toBe(draft);
    expect(leadDraft({ ...from, sessionId: 't' }, true).getState().goal).toBe('');
    expect(store().goal).toBe('');
    draft.setState({ created: 'team' });
    expect(leadDraft(from, false)).toBe(draft);
    expect(leadDraft(from, true)).not.toBe(draft);
  });
  it('keeps the lead when starting over, and follows the conversation', () => {
    const draft = leadDraft({ ...from, sessionId: 'u' }, true), { getState } = draft;
    getState().edit({ goal: 'Ship', members: [{ ...row('Sam', 'a1', '/repo'), role: 'lead' }, row('Bo', 'a1')] });
    getState().reset();
    expect(getState()).toMatchObject({ goal: '', lead: { sessionId: 'u' }, members: [{ handle: 'Sam' }] });
    getState().follow({ name: 'Cart', cwd: '/moved' });
    expect(getState()).toMatchObject({ lead: { name: 'Cart', cwd: '/moved' }, members: [{ cwd: '/moved' }] });
  });
});
