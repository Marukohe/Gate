import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test('two independent browsers receive the same team message as an incremental update', async ({ page, other, gate }) => {
  const readers = [page, other];
  await Promise.all(readers.map(p => gate.open(p)));
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers, data: {
      name: 'Two readers', goal: 'Observe updates',
      members: ['lead', 'developer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })),
    },
  });
  expect(created.status()).toBe(201);
  const url = gate.origin + '/api/teams/' + (await created.json()).id;
  expect((await page.request.put(url, { headers, data: { paused: true } })).ok()).toBe(true);
  const post = text => page.request.post(url + '/messages', { headers, data: { text } });
  expect((await post('First note')).status()).toBe(201);
  const log = p => p.getByRole('log', { name: 'Group messages' });
  await Promise.all(readers.map(async p => {
    await p.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Two readers/ }).click();
    await expect(log(p)).toContainText('First note');
  }));

  const updates = readers.map(p => p.waitForResponse(async res => res.url() === url &&
    res.request().method() === 'GET' && (await res.json()).messages.some(m => m.text === 'Next note')));
  expect((await post('Next note')).status()).toBe(201);
  for (const response of await Promise.all(updates)) {
    const body = await response.json();
    expect(body.delta).toBe(true);
    expect(body.messages.map(m => m.text)).toEqual(['Next note']);
    expect(Buffer.byteLength(JSON.stringify(body))).toBeLessThan(5 * 1024);
  }
  for (const p of readers) await expect(log(p)).toContainText('Next note');
});

test('a slow history page does not block new team messages or the next draft', async ({ page, gate }) => {
  const serverId = gate.serverUrl.split('/').at(-1);
  const { id } = gate.teamStore.createTeam('Slow history', 'Check paging',
    ['lead', 'developer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })));
  gate.teamStore.updateTeam(id, { paused: true });
  for (let i = 0; i < 201; i++) {
    gate.teamStore.addMessage({ teamId: id, from: 'user', kind: 'message', text: 'History row ' + i });
  }
  await gate.open(page);
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Slow history/ }).click();
  const earlier = page.getByRole('button', { name: 'Show earlier messages' });
  const log = page.getByRole('log', { name: 'Group messages' });
  const input = page.getByRole('textbox', { name: 'Message the team' });
  const send = page.getByRole('button', { name: 'Send to the team' });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let pending = false;
  gate.native.beforeApi = async (req, res, next) => {
    if (req.path === '/teams/' + id && req.query.before) {
      pending = true;
      await held;
    }
    next();
  };
  try {
    await earlier.click();
    await expect.poll(() => pending).toBe(true);
    await input.fill('New while paging');
    const update = page.waitForResponse(async res => res.url() === gate.origin + '/api/teams/' + id &&
      res.request().method() === 'GET' && (await res.json()).messages.some(m => m.text === 'New while paging'));
    await send.click();
    expect((await (await update).json()).delta).toBe(true);
    await expect(log.getByText('New while paging', { exact: true })).toBeVisible();
    await expect(input).toBeEnabled();
    await input.fill('Next draft');
    await expect(send).toBeEnabled();
    await expect(earlier).toBeDisabled();
  } finally {
    release();
  }
  await expect(earlier).toHaveCount(0);
  await expect(log.getByText('New while paging', { exact: true })).toHaveCount(1);
  await log.evaluate(el => { el.parentElement.scrollTop = 0; });
  await expect(log.getByText('History row 0', { exact: true })).toBeInViewport();
  await expect(input).toHaveValue('Next draft');
});

test('an expired team version cannot restore an open doubt from delayed history', async ({ page, gate }) => {
  const store = gate.teamStore;
  const serverId = gate.serverUrl.split('/').at(-1);
  const members = ['lead', 'developer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' }));
  const { id } = store.createTeam('History reset', 'Revalidate old messages', members);
  const other = store.createTeam('Other team', 'Expire versions', members);
  const doubt = store.addMessage({ teamId: id, from: 'gate', kind: 'doubt', text: 'Is it ready?', payload: { open: true } });
  for (let i = 1; i < 400; i++) store.addMessage({ teamId: id, from: 'user', kind: 'message', text: 'Row ' + i });
  await gate.open(page);
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^History reset/ }).click();
  const log = page.getByRole('log', { name: 'Group messages' });
  await expect(log.getByText('Row 399', { exact: true })).toBeVisible();

  // Hold the already serialized page, not the request to read it from SQLite.
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let captured = false;
  gate.native.beforeApi = (req, res, next) => {
    if (!captured && req.path === '/teams/' + id && req.query.before === '201') {
      const send = res.send.bind(res);
      res.send = body => {
        captured = true;
        return held.then(() => send(body));
      };
    }
    next();
  };
  const earlier = page.getByRole('button', { name: 'Show earlier messages' });
  const url = gate.origin + '/api/teams/' + id;
  try {
    await earlier.click();
    await expect.poll(() => captured).toBe(true);
    // Expire the reader immediately before the edit so a connection refresh
    // cannot pick up a fresh cursor between those two operations.
    for (let i = 0; i < 1025; i++) store.addMessage({ teamId: other.id, from: 'user', kind: 'message', text: 'Other ' + i });
    store.updateMessage(doubt.id, { payload: { open: false, answer: 'Verified' } });
    const resolved = store.addMessage({ teamId: id, from: 'gate', kind: 'resolved', text: 'Verified' });
    const reset = page.waitForResponse(async res => res.url() === url && res.request().method() === 'GET' &&
      (await res.json()).messages.at(-1)?.id === resolved.id);
    expect((await page.request.put(url, { headers: { Origin: gate.origin }, data: { paused: true } })).ok()).toBe(true);
    expect((await (await reset).json()).delta).toBeUndefined();
    await expect(log.locator('[data-message-id="' + resolved.id + '"]')).toBeAttached();
  } finally {
    release();
  }
  await expect(earlier).toHaveCount(0);
  await log.evaluate(el => { el.parentElement.scrollTop = 0; });
  const first = log.locator('[data-message-id="' + doubt.id + '"]');
  await expect(first).toContainText('Doubt settled');
  await expect(first).toContainText('Settled: Verified');
  await expect(log.locator('[data-message-id]')).toHaveCount(401);
});
