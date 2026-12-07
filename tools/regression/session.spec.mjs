import { expect } from 'playwright/test';
import { test } from './gate.mjs';

async function send(page, text, button = 'Send message') {
  await page.getByLabel('Message', { exact: true }).fill(text);
  await page.getByRole('button', { name: button, exact: true }).click();
}

test('unauthenticated reads and writes cannot reach a session', async ({ page, gate }) => {
  const input = gate.sessionUrl + '/input';
  expect((await page.request.get(gate.sessionUrl)).status()).toBe(401);
  expect((await page.request.post(input, { data: { text: 'Blocked' } })).status()).toBe(401);
  expect(gate.native.calls.map(call => call.method)).not.toContain('thread/resume');
  await gate.open(page);
  const monitor = await page.request.get(gate.origin + '/api/monitor');
  expect(monitor.ok()).toBe(true);
  expect(await monitor.text()).not.toContain('test-password');
  expect(gate.native.writes).toEqual([]);
});

test('continue an existing thread, stream its reply, steer and stop the same turn', async ({ page, gate }) => {
  await gate.open(page);
  const { native } = gate;
  await expect.poll(() => gate.sockets.clients.size).toBe(1);
  expect(native.writes).toEqual([]);
  await send(page, 'Start review');
  await expect(page.getByRole('button', { name: 'Send update' })).toBeVisible();
  native.peer.emit('event', { method: 'item/started', params: {
    threadId: 'native', item: { id: 'reply', type: 'agentMessage', text: 'Review' },
  } });
  native.peer.emit('event', { method: 'item/agentMessage/delta', params: {
    threadId: 'native', itemId: 'reply', delta: ' in progress',
  } });
  await expect(page.getByText('Review in progress', { exact: true })).toBeVisible();
  await send(page, 'Include tests', 'Send update');
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('');
  await page.getByRole('button', { name: 'Stop current turn' }).click();
  await expect(page.getByRole('button', { name: 'Send message' })).toBeVisible();
  expect(native.writes).toEqual([
    { method: 'turn/start', params: { threadId: 'native', input: [{ type: 'text', text: 'Start review' }] } },
    { method: 'turn/steer', params: { threadId: 'native', expectedTurnId: 'active-turn',
      input: [{ type: 'text', text: 'Include tests' }] } },
    { method: 'turn/interrupt', params: { threadId: 'native', turnId: 'active-turn' } },
  ]);
  expect(native.calls.filter(call => call.method === 'thread/resume')).toHaveLength(1);
});

test('reconnect after a lost acknowledgement without replaying the message', async ({ page, gate }) => {
  await gate.open(page);
  gate.native.disconnectOnStart = true;
  await send(page, 'Send once');
  await expect(page.getByText('Lost acknowledgement', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send update' })).toBeVisible();
  expect(gate.native.calls.filter(call => call.method === 'thread/resume')).toHaveLength(2);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Send update' })).toBeVisible();
  expect(gate.native.writes.map(call => call.method)).toEqual(['turn/start']);
});

test('two browsers see the same approval and only one decision reaches Codex', async ({ page, other, gate }) => {
  await Promise.all([gate.open(page), gate.open(other)]);
  await expect.poll(() => gate.sockets.clients.size).toBe(2);
  const { native } = gate;
  native.peer.emit('event', { id: 42, method: 'item/commandExecution/requestApproval', params: {
    threadId: 'native', turnId: 'active-turn', command: 'git status', availableDecisions: ['accept', 'decline'],
  } });
  const allow = page.getByRole('button', { name: 'Allow once' });
  const decline = other.getByRole('button', { name: 'Decline' });
  await expect(allow).toBeEnabled();
  await expect(decline).toBeEnabled();
  await allow.click();
  await expect.poll(() => native.replies).toEqual([{ id: 42, result: { decision: 'accept' } }]);
  native.peer.emit('event', { method: 'serverRequest/resolved', params: { threadId: 'native', requestId: 42 } });
  await expect(decline).toBeHidden();
  await expect(allow).toBeHidden();
  const stale = await other.request.post(gate.sessionUrl + '/requests/42', { data: { decision: 'decline' } });
  expect(stale.status()).toBe(400);
  expect(native.replies).toHaveLength(1);
  expect(native.writes).toEqual([]);
});
