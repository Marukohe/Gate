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

function quotas(accountUsage: ReturnType<typeof vi.fn>) {
  const backend = Object.assign(new EventEmitter(), {
    sync: vi.fn(), close: vi.fn(), signedIn: vi.fn(),
    monitor: () => ({ servers: [{ id: 's1', state: 'connected', sessions: [], hasMore: false }] }),
    accountUsage,
  });
  const service = new AgentService([{
    tool: { id: 'codex', name: 'Codex', executable: 'codex', description: '' },
    createBackend: () => backend as unknown as AgentBackend,
  }], 'codex');
  service.sync([{ id: 's1' } as Server]);
  return service;
}

const sample = (usedPercent: number, key?: string) => ({
  buckets: [{ id: 'codex', windows: [{ usedPercent }] }],
  ...(key && { account: { key, label: key + '@example.com' } }),
});

it('caches and deduplicates account and usage together, ages stale snapshots and refreshes anonymously', async () => {
  vi.useFakeTimers();
  const read = vi.fn().mockResolvedValueOnce(sample(25, 'one')).mockResolvedValueOnce(sample(10, 'two')).mockResolvedValueOnce(sample(5));
  const service = quotas(read);
  try {
    const events = vi.fn();
    service.on('event', events);
    const first = { ...sample(25, 'one'), ageMs: 0 };
    expect(await Promise.all([service.accountUsage('s1'), service.accountUsage('s1')])).toEqual([first, first]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await service.accountUsage('s1')).toEqual({ ...first, ageMs: 5000 });
    await service.warmAccountUsage();
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(300000);
    expect(await service.accountUsage('s1')).toEqual({ ...first, ageMs: 305000 });
    await vi.advanceTimersByTimeAsync(10);
    expect(await service.accountUsage('s1')).toEqual({ ...sample(10, 'two'), ageMs: 10 });
    expect(read).toHaveBeenCalledTimes(2);
    expect(await service.accountUsage('s1', { force: true })).toEqual({ ...sample(5), ageMs: 0 });
    expect(await service.accountUsage('s1')).toEqual({ ...sample(5), ageMs: 0 });
    expect(read).toHaveBeenCalledTimes(3);
    expect(events).not.toHaveBeenCalled();
    expect(JSON.stringify(service.monitor())).not.toContain('account');
  } finally { service.close(); vi.useRealTimers(); }
});

it('discards a late pre-login refresh without erasing the new account and its limits', async () => {
  let finish!: (value: ReturnType<typeof sample>) => void;
  const late = new Promise(resolve => { finish = resolve; });
  const read = vi.fn().mockResolvedValueOnce(sample(10, 'original')).mockReturnValueOnce(late).mockResolvedValueOnce(sample(90, 'new'));
  const service = quotas(read);
  try {
    await service.accountUsage('s1');
    const pending = service.accountUsage('s1', { force: true });
    service.signedIn('s1');
    expect(await service.accountUsage('s1')).toMatchObject(sample(90, 'new'));
    finish(sample(12, 'original'));
    await expect(pending).rejects.toThrow('superseded');
    expect(await service.accountUsage('s1')).toMatchObject(sample(90, 'new'));
    expect(read).toHaveBeenCalledTimes(3);
  } finally { service.close(); }
});
