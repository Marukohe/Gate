import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createClaudeBackend } from '../index.js';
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
