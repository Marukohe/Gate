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
