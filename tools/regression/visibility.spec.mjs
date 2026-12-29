import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test('shared pins respect directory filters and archives without changing the native session', async ({ page, other, gate }) => {
  await gate.open(page);
  await page.getByRole('button', { name: 'Servers', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Choose pinned sessions…' }).click();
  const picker = page.getByRole('dialog', { name: 'Pin sessions' });
  const saved = page.waitForResponse(response => response.url().endsWith('/preferences/pins'));
  await picker.getByRole('checkbox', { name: /^Review/ }).check();
  expect((await saved).ok()).toBe(true);
  await page.keyboard.press('Escape');

  await gate.open(other);
  const pin = other.getByRole('region', { name: 'Pinned sessions' }).getByRole('button', { name: /^Unpin Review/ });
  await expect(pin).toBeVisible();
  const visibility = gate.serverUrl + '/visibility';
  const archive = gate.sessionUrl + '/archive';
  expect((await page.request.put(visibility, { data: { excludedDirectories: ['/repo'] } })).ok()).toBe(true);
  await expect(pin).toBeHidden();
  expect((await page.request.put(visibility, { data: { excludedDirectories: [] } })).ok()).toBe(true);
  await expect(pin).toBeVisible();
  expect((await page.request.post(archive, { data: { name: 'Review', cwd: '/repo' } })).ok()).toBe(true);
  await expect(pin).toBeHidden();
  expect((await page.request.delete(archive)).ok()).toBe(true);
  await expect(pin).toBeVisible();
  await expect(other.getByText('Existing history', { exact: true })).toBeVisible();
  const reads = new Set(['thread/list', 'thread/read', 'thread/resume', 'thread/items/list',
    'thread/turns/list', 'model/list', 'account/read', 'account/rateLimits/read']);
  expect(gate.native.calls.filter(call => !reads.has(call.method))).toEqual([]);
  for (const { method, params } of gate.native.calls) {
    if (method === 'account/read') expect(params?.refreshToken).toBe(false);
  }
});
