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

test('show a sent message before acknowledgement and reconcile a late echo in simple mode', async ({ page, gate }) => {
  await gate.open(page);
  await page.request.put(gate.origin + '/api/preferences/simple-mode', { data: { enabled: true } });
  await page.reload();
  await expect(page.getByText('Existing history')).toBeVisible();
  await expect(page.locator('[data-simple-mode="true"]')).toBeVisible();
  const { native } = gate;
  const messages = page.locator('[data-speaker]');
  const echo = id => native.peer.emit('event', { method: 'item/completed', params: {
    threadId: 'native', item: { id, type: 'userMessage', content: [{ type: 'text', text: 'Continue' }] },
  } });
  let release;
  native.startAcknowledgement = new Promise(resolve => { release = resolve; });
  try {
    await send(page, 'Continue');
    await expect.poll(() => native.writes.length).toBe(1);
    native.peer.emit('event', { method: 'turn/started', params: { threadId: 'native', turn: native.turns[0] } });
    await expect(page.getByLabel('AI is working')).toBeVisible();
    await expect(messages).toHaveText(['Existing history', 'Continue']);
    await expect(page.getByLabel('Message', { exact: true })).toHaveValue('');
  } finally { release(); }
  await expect(page.getByLabel('Message', { exact: true })).toBeEnabled();
  native.peer.emit('event', { method: 'item/started', params: {
    threadId: 'native', item: { id: 'reply', type: 'agentMessage', text: 'Running checks' },
  } });
  await expect(messages).toHaveText(['Existing history', 'Continue', 'Running checks']);
  echo('first');
  await expect(page.locator('[data-message-id="first"]')).toBeVisible();
  await send(page, 'Continue', 'Send update');
  await expect(messages).toHaveText(['Existing history', 'Continue', 'Running checks', 'Continue']);
  await send(page, 'Continue', 'Send update');
  echo('first');
  echo('second');
  await expect(page.locator('[data-message-id="second"]')).toBeVisible();
  await expect(messages).toHaveText(['Existing history', 'Continue', 'Running checks', 'Continue', 'Continue']);
  echo('third');
  await expect(page.locator('[data-message-id="third"]')).toBeVisible();
  await expect(messages).toHaveCount(5);
  expect(native.writes.map(call => call.method)).toEqual(['turn/start', 'turn/steer', 'turn/steer']);
});

test('reconnect after a lost acknowledgement without replaying the message', async ({ page, gate }) => {
  await gate.open(page);
  gate.native.disconnectOnStart = true;
  await send(page, 'Send once');
  await expect(page.getByText('Lost acknowledgement', { exact: false })).toBeVisible();
  await expect(page.locator('[data-speaker="user"]')).toHaveCount(0);
  await expect(page.getByLabel('Message', { exact: true })).toHaveValue('Send once');
  await expect(page.getByRole('button', { name: 'Send update' })).toBeVisible();
  expect(gate.native.calls.filter(call => call.method === 'thread/resume')).toHaveLength(2);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Send update' })).toBeVisible();
  expect(gate.native.writes.map(call => call.method)).toEqual(['turn/start']);
});

test('Codex auto-approves permission requests and arbitrates interactive questions across two browsers', async ({ page, other, gate }) => {
  await Promise.all([gate.open(page), gate.open(other)]);
  await expect.poll(() => gate.sockets.clients.size).toBe(2);
  const { native } = gate;
  native.peer.emit('event', { id: 42, method: 'item/commandExecution/requestApproval', params: {
    threadId: 'native', turnId: 'active-turn', command: 'git status', availableDecisions: ['accept', 'decline'],
  } });
  await expect.poll(() => native.replies).toEqual([{ id: 42, result: { decision: 'accept' } }]);
  await expect(page.getByRole('button', { name: 'Allow once' })).toBeHidden();

  native.peer.emit('event', { id: 43, method: 'item/tool/requestUserInput', params: {
    threadId: 'native', turnId: 'active-turn', questions: [{ id: 'env', question: 'Deploy target?', options: [{ label: 'staging' }, { label: 'prod' }] }],
  } });
  const submitOne = page.getByRole('button', { name: 'Send answer' });
  const submitTwo = other.getByRole('button', { name: 'Send answer' });
  await expect(submitOne).toBeVisible();
  await expect(submitTwo).toBeVisible();
  await page.getByLabel('Deploy target?').fill('staging');
  await submitOne.click();
  await expect.poll(() => native.replies).toEqual([
    { id: 42, result: { decision: 'accept' } },
    { id: 43, result: { answers: { env: { answers: ['staging'] } } } },
  ]);
  native.peer.emit('event', { method: 'serverRequest/resolved', params: { threadId: 'native', requestId: 43 } });
  await expect(submitTwo).toBeHidden();
  await expect(submitOne).toBeHidden();
  const stale = await other.request.post(gate.sessionUrl + '/requests/43', { data: { answers: { env: 'prod' } } });
  expect(stale.status()).toBe(400);
  expect(native.replies).toHaveLength(2);
  expect(native.writes).toEqual([]);
});
