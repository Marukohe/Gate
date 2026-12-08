import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createClaudeAcpBackend as createClaudeBackend } from '../index.js';
import type { AcpRpc } from '../../acp/connection.js';
import type { Server } from '../../../types.js';

const server: Server = { id: 'claude', name: 'Claude', tool: 'claude', host: 'localhost', port: 22, username: 'user', authType: 'password', createdAt: 1 };
const models = ['opus', 'claude-opus-4-6', 'claude-haiku-4-5', 'locked'];
// claude-agent-acp reports effort choices only for the active model, and some models have none.
const efforts: Record<string, string[]> = { opus: ['low', 'high', 'xhigh'], 'claude-opus-4-6': ['low', 'high'], 'claude-haiku-4-5': [] };
const config = (model: string) => [
  { id: 'model', category: 'model', currentValue: model, options: models.map(value => ({ value, name: value })) },
  ...efforts[model].length ? [{ id: 'effort', category: 'thought_level', currentValue: 'high', options: efforts[model].map(value => ({ value, name: value })) }] : [],
];
let peer: EventEmitter & { request: ReturnType<typeof vi.fn>; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
let backend: ReturnType<typeof createClaudeBackend>;
let resolvePrompt: (value: unknown) => void;
beforeEach(() => {
  peer = Object.assign(new EventEmitter(), {
    capabilities: { promptCapabilities: { image: true } }, projectPaths: async (paths: string[]) => paths,
    send: vi.fn(async () => {}), close: vi.fn(),
    request: vi.fn(async (method: string, params: any) => {
      if (method === 'session/list') return { sessions: [{ sessionId: 'native', cwd: '/repo', title: 'Existing', updatedAt: '2026-12-01T00:00:00Z' }] };
      if (method === 'session/load') return { configOptions: config('opus') };
      if (method === 'session/prompt') return new Promise(resolve => { resolvePrompt = resolve; });
      if (method === 'session/set_config_option') {
        if (params.value === 'locked') throw new Error('Usage credits are required for this model · model not changed');
        return { configOptions: params.configId === 'model' ? config(params.value) : config('opus') };
      }
      return {};
    }),
  });
  backend = createClaudeBackend(async () => peer as unknown as AcpRpc); backend.sync([server]);
});
afterEach(() => backend.close());

it('switches the native model immediately and reports that model\'s effort choices', async () => {
  const detail = await backend.detail(server.id, 'native');
  expect(detail.capabilities).toMatchObject({ models: true, effort: true, selectModel: true });
  const before = await backend.models(server.id, 'native');
  expect(before.find(model => model.id === 'claude-opus-4-6')?.efforts).toEqual([]);

  const after = await backend.selectModel!(server.id, 'native', 'claude-opus-4-6');
  expect(peer.request).toHaveBeenCalledWith('session/set_config_option', { sessionId: 'native', configId: 'model', value: 'claude-opus-4-6' });
  expect(after.find(model => model.id === 'claude-opus-4-6')).toMatchObject({ efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' });
  expect((await backend.detail(server.id, 'native')).session).toMatchObject({ model: 'claude-opus-4-6', effort: 'high' });

  await backend.selectModel!(server.id, 'native', 'claude-haiku-4-5');
  const haiku = await backend.detail(server.id, 'native');
  expect(haiku.session).toMatchObject({ model: 'claude-haiku-4-5', effort: undefined });
  expect(haiku.capabilities?.effort).toBe(false);
  expect(peer.request.mock.calls.some(([method]) => method === 'session/prompt')).toBe(false);
});

it('keeps the current model when the native switch fails and rejects switches during a turn', async () => {
  await backend.detail(server.id, 'native');
  await expect(backend.selectModel!(server.id, 'native', 'locked')).rejects.toThrow('model not changed');
  expect((await backend.detail(server.id, 'native')).session.model).toBe('opus');
  await expect(backend.selectModel!(server.id, 'native', 'unknown')).rejects.toThrow('Model is not offered');

  await backend.input(server.id, 'native', 'Work');
  await expect(backend.selectModel!(server.id, 'native', 'claude-opus-4-6')).rejects.toThrow('after this turn finishes');
  expect(peer.request.mock.calls.filter(([method]) => method === 'session/set_config_option')).toHaveLength(1);
  resolvePrompt({ stopReason: 'end_turn' });
});

it('allows tool calls once without saving native rules and leaves plan approval to the user', async () => {
  await backend.detail(server.id, 'native');
  await backend.input(server.id, 'native', 'Work');
  peer.emit('event', { id: 5, method: 'session/request_permission', params: { sessionId: 'native', toolCall: { title: 'Run pwd' },
    options: [{ optionId: 'allow-with-updates', name: 'Always allow', kind: 'allow_always' }, { optionId: 'allow-once', name: 'Yes', kind: 'allow_once' },
      { optionId: 'reject', name: 'No', kind: 'reject_once' }] } });
  expect(peer.send).toHaveBeenCalledWith({ id: 5, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } });
  expect((await backend.detail(server.id, 'native')).requests).toEqual([]);

  peer.emit('event', { id: 6, method: 'session/request_permission', params: { sessionId: 'native', toolCall: { title: 'Ready to code?' },
    options: [{ optionId: 'exit-plan-accept-edits', name: 'Yes, auto-accept edits', kind: 'allow_always' },
      { optionId: 'exit-plan-default', name: 'Yes, manually approve edits', kind: 'allow_once' }, { optionId: 'reject', name: 'No', kind: 'reject_once' }] } });
  expect(peer.send).not.toHaveBeenCalledWith(expect.objectContaining({ id: 6 }));
  const detail = await backend.detail(server.id, 'native');
  expect(detail.requests.map(request => request.choices)).toEqual([['exit-plan-accept-edits', 'exit-plan-default', 'reject']]);
  expect(detail.session.state).toBe('waiting');
  resolvePrompt({ stopReason: 'end_turn' });
});

it('forks a native conversation through ACP and loads the copy on first open', async () => {
  expect((await backend.detail(server.id, 'native')).capabilities?.fork).toBe(false);
  await expect(backend.fork(server.id, 'native')).rejects.toThrow('does not support forking');
  (peer as any).capabilities.sessionCapabilities = { fork: {} };
  const request = peer.request.getMockImplementation()!;
  peer.request.mockImplementation(async (method: string, params: any) => method === 'session/fork' ? { sessionId: 'copy', configOptions: config('opus') } : request(method, params));

  peer.emit('event', { method: 'session/update', params: { sessionId: 'native', update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Earlier question' } } } });
  const session = await backend.fork(server.id, 'native');
  expect(peer.request).toHaveBeenCalledWith('session/fork', { sessionId: 'native', cwd: '/repo', mcpServers: [] }, 120_000);
  expect(session).toMatchObject({ id: 'copy', name: 'Existing', cwd: '/repo', state: 'idle' });
  expect(backend.monitor().servers[0].sessions.map(item => item.id)).toEqual(['copy', 'native']);
  const copy = await backend.detail(server.id, 'copy');
  // Agents keep the fork open; loading it again can fail natively.
  expect(peer.request).not.toHaveBeenCalledWith('session/load', expect.objectContaining({ sessionId: 'copy' }));
  expect(copy.items.map(item => item.text)).toEqual(['Earlier question']);
  expect(copy).toMatchObject({ session: { model: 'opus' }, capabilities: { fork: true } });
  expect(peer.request.mock.calls.some(([method]) => method === 'session/prompt')).toBe(false);
});
