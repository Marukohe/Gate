import { expect, it } from 'vitest';
import { createDb } from '../db.js';

it('moves an SSH account to its account Gate with the same connection IDs and data, once', () => {
  const parent = createDb(':memory:');
  const remote = createDb(':memory:');
  try {
    const account = parent.saveSshAccount({ name: 'Box', host: 'box', port: 22, username: 'me', authType: 'privateKey' },
      new Map([['codex', '/opt/codex'], ['claude', 'claude-agent-acp']]));
    const [codex, claude] = ['codex', 'claude'].map((tool) => parent.listServers().find((server) => server.tool === tool)!);
    parent.setExcludedDirectories(codex.id, ['/hidden']);
    parent.archiveSession(codex.id, { id: 'old', name: 'Old', cwd: '/w' });
    parent.setSessionDisplayName(claude.id, 'c1', 'Named');
    const schedule = parent.schedules.create(codex.id, { cwd: '/w', prompt: 'daily', time: '09:00', timeZone: 'UTC', weekday: null }, 123);
    parent.todos.add(claude.id, 'c1', 'next task');
    expect(parent.agentServers()).toEqual([]);

    const local = remote.ensureLocalAccount('box', 'me');
    // The account Gate discovered Codex on its own before adoption; that empty duplicate is replaced.
    remote.completeSshDiscovery(local, new Map([['codex', 'codex']]));
    const bundle = JSON.parse(JSON.stringify(parent.exportAccount(account.id)));
    remote.adoptAccount(bundle);
    remote.adoptAccount(bundle);
    const hosted = remote.agentServers();
    expect(hosted.map(({ id }) => id).sort()).toEqual([codex.id, claude.id].sort());
    expect(hosted.find(({ id }) => id === codex.id)).toMatchObject({ authType: 'local', executablePath: '/opt/codex', sshAccountId: local.id });
    expect(remote.getVisibility(codex.id)).toMatchObject({ excludedDirectories: ['/hidden'], archivedSessions: [expect.objectContaining({ id: 'old' })] });
    expect(remote.sessionDisplayNames(claude.id).get('c1')).toBe('Named');
    expect(remote.schedules.list().map(({ id }) => id)).toEqual([schedule.id]);
    expect(remote.todos.list(claude.id, 'c1').map(({ prompt }) => prompt)).toEqual(['next task']);

    parent.finishAdoption(account.id, bundle.connections.map(({ id }: { id: string }) => id));
    expect(parent.schedules.list()).toEqual([]);
    expect(parent.todos.list(claude.id, 'c1')).toEqual([]);
    // Display preferences stay in the parent database untouched.
    expect(parent.getVisibility(codex.id).archivedSessions).toHaveLength(1);
  } finally { parent.close(); remote.close(); }
});
