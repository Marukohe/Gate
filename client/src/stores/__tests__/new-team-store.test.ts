import { afterEach, describe, expect, it, vi } from 'vitest';
import { draftRow, machineOf } from '@/components/team/roster';
import type { MonitorServer } from '@shared/types';
import { useMonitorStore } from '../monitor-store';
import { useNewTeamStore } from '../new-team-store';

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
