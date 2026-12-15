import { describe, expect, it } from 'vitest';
import { groupServers } from '../server-groups';
import { collectToolUpdates, serverToolUpdates, toolUpdateKey } from '../tool-updates';
import type { MonitorServer } from '@shared/types';

const baseServers: MonitorServer[] = [
  {
    id: 'acc-1', name: 'Dev', host: 'dev.local', port: 22, username: 'me', tool: 'ssh', state: 'connected',
    sessions: [], hasMore: false,
    installableTools: [
      { id: 'codex', name: 'Codex', version: '0.171.0', latest: '0.175.0', platform: 'linux-x64' },
      { id: 'claude', name: 'Claude Code', version: '2.1.300', latest: '2.1.337', platform: 'linux-x64' },
      { id: 'pi', name: 'Pi', version: '1.6.0', latest: '1.7.0', platform: 'linux-x64' },
    ],
  },
  {
    id: 'conn-codex', name: 'Dev', host: 'dev.local', port: 22, username: 'me', tool: 'codex', toolName: 'Codex',
    state: 'connected', hasMore: false,
    sessions: [{ id: 's1', name: 'Active task', cwd: '/repo', preview: '', updatedAt: 1, state: 'running', canInput: true }],
  },
  {
    id: 'conn-claude', name: 'Dev', host: 'dev.local', port: 22, username: 'me', tool: 'claude', toolName: 'Claude Code',
    state: 'connected', hasMore: false,
    sessions: [{ id: 's2', name: 'Saved task', cwd: '/repo', preview: '', updatedAt: 1, state: 'saved', canInput: true }],
  },
];

describe('tool updates aggregation', () => {
  it('collects only connected tools with newer releases and reports busy state accurately', () => {
    const groups = groupServers(baseServers);
    const updates = collectToolUpdates(groups, {});
    expect(updates.map((item) => [item.toolId, item.busy, item.version, item.latest])).toEqual([
      ['codex', true, '0.171.0', '0.175.0'],
      ['claude', false, '2.1.300', '2.1.337'],
    ]);
  });

  it('respects skipped versions and resurfaces when a newer version arrives', () => {
    const groups = groupServers(baseServers);
    const skipped = { [toolUpdateKey('acc-1', 'claude')]: '2.1.337' };
    expect(serverToolUpdates(groups[0], skipped).map((item) => item.toolId)).toEqual(['codex']);

    const nextGroups = groupServers(baseServers.map((server) => server.id === 'acc-1' ? {
      ...server,
      installableTools: server.installableTools?.map((tool) => tool.id === 'claude' ? { ...tool, latest: '2.1.340' } : tool),
    } : server));
    expect(serverToolUpdates(nextGroups[0], skipped).map((item) => item.toolId)).toEqual(['codex', 'claude']);
  });
});
