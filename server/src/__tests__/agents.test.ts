import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { AgentService } from '../agents/service.js';
import type { AgentBackend } from '../agents/backend.js';
import type { Server } from '../types.js';

it('routes connections and events by tool without mixing native session IDs or replaying input', async () => {
  const backend = (name: string) => Object.assign(new EventEmitter(), {
    sync: vi.fn(), close: vi.fn(), monitor: () => ({ servers: [{ id: name }] }),
    input: vi.fn(async () => ({ name })), detail: vi.fn(async () => ({ name })),
  });
  const codex = backend('one'); const another = backend('two');
  const service = new AgentService([
    { tool: { id: 'another', name: 'Another', executable: 'agent', description: '' }, createBackend: () => another as unknown as AgentBackend },
    { tool: { id: 'codex', name: 'Codex', executable: 'codex', description: '' }, createBackend: () => codex as unknown as AgentBackend },
  ], 'codex');
  const servers = [{ id: 'one' }, { id: 'two', tool: 'another' }] as Server[];
  service.sync(servers);
  expect(codex.sync).toHaveBeenCalledWith([servers[0]]);
  expect(another.sync).toHaveBeenCalledWith([servers[1]]);
  expect(service.monitor().servers.map((server) => server.id)).toEqual(['two', 'one']);
  expect(await service.input('two', 'same-native-id', 'Once')).toEqual({ name: 'two' });
  expect(codex.input).not.toHaveBeenCalled(); expect(another.input).toHaveBeenCalledOnce();
  const received = vi.fn(); service.on('event', received);
  another.emit('event', { serverId: 'two', threadId: 'same-native-id', type: 'changed' });
  codex.emit('event', { serverId: 'two', threadId: 'same-native-id', type: 'changed' });
  expect(received).toHaveBeenCalledOnce();
  service.sync([servers[0]]);
  expect(another.sync).toHaveBeenLastCalledWith([]);
  another.emit('event', { serverId: 'two', type: 'disconnected' });
  expect(received).toHaveBeenCalledOnce();
  expect(() => service.sync([{ id: 'missing', tool: 'missing' } as Server])).toThrow('Unsupported tool');
  expect(another.input).toHaveBeenCalledOnce();
  service.close(); expect(codex.close).toHaveBeenCalledOnce(); expect(another.close).toHaveBeenCalledOnce();
});

it('checks native idle state and coordinates scheduled submissions with concurrent Gate messages', async () => {
  const idle = { session: { state: 'idle', canInput: true }, turnId: null, requests: [] };
  const backend = Object.assign(new EventEmitter(), { sync: vi.fn(), close: vi.fn(),
    detail: vi.fn().mockResolvedValue(idle), input: vi.fn().mockResolvedValue({}),
    startTrackedTurn: vi.fn().mockResolvedValue({ turnId: 'todo-turn' }),
    turnProgress: vi.fn().mockResolvedValue({ status: 'done' }) });
  const service = new AgentService([{ tool: { id: 'codex', name: 'Codex', executable: 'codex', description: '' },
    createBackend: () => backend as unknown as AgentBackend }], 'codex');
  service.sync([{ id: 'server' } as Server]);
  backend.detail.mockResolvedValueOnce({ ...idle, turnId: 'in-progress' });
  expect(await service.scheduledInput('server', 'native', 'Scheduled')).toBe('busy');
  backend.detail.mockResolvedValueOnce({ ...idle, requests: [{ id: 'approval' }] });
  expect(await service.scheduledInput('server', 'native', 'Scheduled')).toBe('busy');
  backend.detail.mockResolvedValueOnce({ ...idle, session: { state: 'unknown', canInput: true } });
  expect(await service.scheduledInput('server', 'native', 'Scheduled')).toBe('unavailable');
  expect(backend.input).not.toHaveBeenCalled();

  let completeCheck!: (detail: typeof idle) => void;
  backend.detail.mockReturnValueOnce(new Promise(resolve => { completeCheck = resolve; }));
  const scheduled = service.scheduledInput('server', 'native', 'Scheduled');
  await expect(service.input('server', 'native', 'Manual')).rejects.toThrow('submitting a scheduled prompt');
  expect(await service.scheduledInput('server', 'native', 'Another schedule')).toBe('busy');
  const claim = vi.fn(() => true);
  expect(await service.todoInput('server', 'native', 'Todo', claim)).toBe('busy');
  expect(claim).not.toHaveBeenCalled();
  completeCheck(idle);
  expect(await scheduled).toBe('submitted');
  expect(backend.input).toHaveBeenCalledExactlyOnceWith('server', 'native', 'Scheduled');

  let completeManual!: () => void;
  backend.input.mockReturnValueOnce(new Promise<void>(resolve => { completeManual = resolve; }));
  const manual = service.input('server', 'native', 'Manual');
  expect(await service.scheduledInput('server', 'native', 'Scheduled')).toBe('busy');
  completeManual(); await manual;
  expect(await service.todoInput('server', 'native', 'Todo', claim)).toEqual({ turnId: 'todo-turn' });
  expect(claim).toHaveBeenCalledOnce();
  service.close();
});

it('caches and deduplicates accountUsage reads, supports force refresh, and pre-warms connected tools', async () => {
  let resolveFirst!: (buckets: { id: string; windows: { usedPercent: number }[] }[]) => void;
  const accountUsage = vi.fn()
    .mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))
    .mockResolvedValueOnce([{ id: 'codex', windows: [{ usedPercent: 10 }] }])
    .mockResolvedValueOnce([{ id: 'codex', windows: [{ usedPercent: 5 }] }]);
  const backend = Object.assign(new EventEmitter(), {
    sync: vi.fn(),
    close: vi.fn(),
    signedIn: vi.fn(),
    monitor: () => ({ servers: [{ id: 's1', state: 'connected', sessions: [], hasMore: false }] }),
    accountUsage,
  });
  const service = new AgentService([{
    tool: { id: 'codex', name: 'Codex', executable: 'codex', description: '' },
    createBackend: () => backend as unknown as AgentBackend,
  }], 'codex');
  try {
    service.sync([{ id: 's1' } as Server]);
    // Concurrent reads share one in-flight call.
    const a = service.accountUsage('s1');
    const b = service.accountUsage('s1');
    expect(accountUsage).toHaveBeenCalledTimes(1);
    resolveFirst([{ id: 'codex', windows: [{ usedPercent: 25 }] }]);
    expect(await a).toEqual([{ id: 'codex', windows: [{ usedPercent: 25 }] }]);
    expect(await b).toEqual([{ id: 'codex', windows: [{ usedPercent: 25 }] }]);

    // Subsequent normal read and warmAccountUsage hit cache without spawning another read.
    expect(await service.accountUsage('s1')).toEqual([{ id: 'codex', windows: [{ usedPercent: 25 }] }]);
    await service.warmAccountUsage();
    expect(accountUsage).toHaveBeenCalledTimes(1);

    // Explicit force refresh bypasses cache.
    expect(await service.accountUsage('s1', { force: true })).toEqual([{ id: 'codex', windows: [{ usedPercent: 10 }] }]);
    expect(accountUsage).toHaveBeenCalledTimes(2);

    // signedIn invalidates the cached usage so the next read fetches fresh data.
    service.signedIn('s1');
    expect(await service.accountUsage('s1')).toEqual([{ id: 'codex', windows: [{ usedPercent: 5 }] }]);
    expect(accountUsage).toHaveBeenCalledTimes(3);
  } finally {
    service.close();
  }
});
