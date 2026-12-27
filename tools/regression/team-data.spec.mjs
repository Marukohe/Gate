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
