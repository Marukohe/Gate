import { expect, it, vi } from 'vitest';
import { ApnsPushService } from '../apns.js';
import type { AgentService } from '../agents/service.js';
import { createDb } from '../db.js';
import type { Gateways } from '../gateways.js';
import type { Session } from '../types.js';

it('keeps compaction out of completion alerts and live activities, then alerts once for real work', async () => {
  const session: Session = { id: 't', name: 'Test', cwd: '/test', preview: '', updatedAt: 1, state: 'idle', canInput: true };
  const db = createDb(':memory:');
  const agents = { monitor: () => ({ servers: [] }) } as unknown as AgentService;
  const gateways = { monitor: async () => ({ servers: [{
    id: 'remote', host: 'test', name: 'Test', state: 'connected', tool: 'claude', sessions: [session],
  }] }) } as unknown as Gateways;
  const sent: string[] = [];
  vi.stubEnv('GATE_APNS_KEY_PATH', '');
  const push = new ApnsPushService('', db, agents, gateways);
  vi.unstubAllEnvs();
  // Only an in-memory sender and synthetic tokens. No device registry or APNs connection.
  Object.assign(push, {
    config: { bundleId: 'test' },
    sender: { send: async (_env: string, _token: string, _headers: unknown, body: { aps: { event?: string } }) => {
      sent.push(body.aps.event ?? 'alert');
      return { status: 200 };
    }, close: () => {} },
  });
  push['devices'].set('test', {
    deviceId: 'test', deviceToken: 'fake', pushToStartToken: 'fake', environment: 'sandbox', accentName: 'blue',
    isChinese: false, notifyCompleted: true, notifyAttention: true, sound: true, liveActivityEnabled: true, updatedAt: 1,
  });
  const tick = async (state: Session['state'], compacting?: boolean) => {
    Object.assign(session, { state, compacting });
    await push['evaluate']();
  };
  try {
    await tick('idle');
    await tick('running', true);
    await tick('idle');
    expect(sent).toEqual([]);
    await tick('running', true);
    await tick('running');
    await tick('idle');
    await tick('idle');
    expect(sent).toEqual(['start', 'alert']);
  } finally { push.stop(); db.close(); }
});
