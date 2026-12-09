import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import type { AcpRpc } from '../../acp/connection.js';
import { createAgentService } from '../../registry.js';
import type { Server } from '../../../types.js';
import { createOpenCodeBackend } from '../index.js';

it('registers OpenCode for SSH discovery without changing the legacy default', () => {
  const service = createAgentService();
  try {
    expect(service.defaultToolId).toBe('codex');
    expect(service.tools()).toContainEqual(expect.objectContaining({ id: 'opencode', name: 'OpenCode', executable: 'opencode' }));
  } finally { service.close(); }
});

it('opens OpenCode history and keeps native permission choices pending until the user replies', async () => {
  const server: Server = { id: 'remote', name: 'Development', tool: 'opencode', host: 'localhost', port: 22,
    username: 'dev', authType: 'privateKey', createdAt: 1 };
  const sessionId = 'ses_fixture';
  let finish!: (value: { stopReason: string }) => void;
  const prompt = new Promise<{ stopReason: string }>((resolve) => { finish = resolve; });
  const configOptions = [
    { id: 'model', category: 'model', currentValue: 'fixture/coder', options: [{ value: 'fixture/coder', name: 'Coder' }] },
    { id: 'effort', category: 'thought_level', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
  ];
  const peer = Object.assign(new EventEmitter(), {
    capabilities: { promptCapabilities: { image: true } }, close: vi.fn(), send: vi.fn(async () => {}),
    projectPaths: async (paths: string[]) => paths,
    request: vi.fn(async (method: string) => {
      if (method === 'session/list') return { sessions: [{ sessionId, cwd: '/repo', title: 'Native OpenCode' }] };
      if (method === 'session/load') {
        peer.emit('event', { method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk',
          messageId: 'msg_old', content: { type: 'text', text: 'Saved history' } } } });
        return { configOptions };
      }
      if (method === 'session/set_config_option') return { configOptions };
      if (method === 'session/prompt') return prompt;
      throw new Error(`Unexpected method ${method}`);
    }),
  });
  const service = createOpenCodeBackend(async () => peer as unknown as AcpRpc);
  service.sync([server]);
  try {
    await service.refresh(server.id);
    expect(service.monitor().servers[0]).toMatchObject({ tool: 'opencode', sessions: [{ id: sessionId, state: 'saved' }] });
    peer.request.mockRejectedValueOnce(new Error('OpenCode service unavailable'));
    await service.refresh(server.id);
    expect(service.monitor().servers[0]).toMatchObject({ state: 'error', sessions: [{ cwd: '/repo', state: 'unknown' }] });
    peer.request.mockResolvedValueOnce({ sessions: [{ sessionId, title: 'Native OpenCode' }] } as never);
    await service.refresh(server.id);
    expect(service.monitor().servers[0]).toMatchObject({ state: 'connected', sessions: [{ cwd: '/repo', state: 'saved' }] });
    const detail = await service.detail(server.id, sessionId);
    expect(detail.items).toEqual([{ id: 'message-msg_old', kind: 'assistant', text: 'Saved history' }]);
    expect(await service.models(server.id, sessionId)).toMatchObject([{ id: 'fixture/coder', efforts: [{ id: 'high' }] }]);
    const { turnId } = await service.input(server.id, sessionId, 'Check the project', undefined, 'fixture/coder', 'high');
    expect(peer.request).toHaveBeenCalledWith('session/set_config_option', { sessionId, configId: 'effort', value: 'high' });
    peer.emit('event', { id: 7, method: 'session/request_permission', params: { sessionId, toolCall: { title: 'Write file' }, options: [
      { optionId: 'once', kind: 'allow_once', name: 'Allow once' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
    ] } });
    expect(peer.send).not.toHaveBeenCalled();
    expect((await service.detail(server.id, sessionId)).requests).toMatchObject([{ id: '7', choices: ['once', 'reject'] }]);
    expect(service.hasActiveWork()).toBe(true);
    await service.answer(server.id, sessionId, '7', { decision: 'once' });
    expect(peer.send).toHaveBeenCalledWith({ id: 7, result: { outcome: { outcome: 'selected', optionId: 'once' } } });
    finish({ stopReason: 'end_turn' });
    await vi.waitFor(() => expect(service.hasActiveWork()).toBe(false));
    expect(await service.turnProgress(server.id, sessionId, turnId)).toEqual({ status: 'done' });
  } finally { service.close(); }
});
