import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test.use({ serviceWorkers: 'block' });

async function recordPositions(page, selectors) {
  await page.addInitScript(selectors => {
    const positions = window.positions = Object.fromEntries(selectors.map(selector => [selector, []]));
    const frame = () => {
      for (const selector of selectors) {
        const node = document.querySelector(selector);
        const seen = positions[selector];
        if (!node?.getClientRects().length || getComputedStyle(node).visibility !== 'visible') {
          if (seen.length && seen.at(-1) !== 'hidden') seen.push('hidden');
          continue;
        }
        const { x, y, width } = node.getBoundingClientRect();
        const rect = [x, y, width].join(',');
        if (seen.at(-1) !== rect) seen.push(rect);
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }, selectors);
}

async function expectStable(page) {
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  for (const [key, positions] of Object.entries(await page.evaluate(() => window.positions))) {
    expect.soft(positions, key).toHaveLength(1);
  }
}

test('a team list arriving 300 ms after the monitor does not move visible sessions or counts', async ({ page, gate }) => {
  await gate.open(page);
  const teams = ['Shop', 'Docs'].map(name => ({ id: name, name, members: [], needsUser: 1, activeTasks: 1, running: 0 }));
  let monitorReady;
  const monitor = new Promise(resolve => { monitorReady = resolve; });
  await page.route('**/api/monitor', async route => {
    await route.fulfill({ response: await route.fetch() });
    monitorReady();
  });
  await page.route('**/api/teams', async route => {
    await monitor;
    await new Promise(resolve => setTimeout(resolve, 300));
    await route.fulfill({ json: { teams, sessions: [] } });
  });
  await recordPositions(page, ['.monitor-session', '.status-filter[aria-label="Running"]', '[aria-label="Session status"]']);
  await page.reload();
  await expect(page.getByRole('navigation', { name: 'Teams' }).getByText('Docs')).toBeVisible();
  await expect(page.locator('.monitor-session').first()).toBeVisible();
  await expectStable(page);
});

test('sessions remain usable when a team request hangs or an older server has no teams', async ({ page, gate }) => {
  await gate.open(page);
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  await page.route('**/api/teams', async route => {
    await pending;
    await route.fulfill({ status: 404, json: {} });
  });
  const request = page.waitForRequest('**/api/teams');
  await page.reload();
  await request;
  const session = page.locator('.monitor-session').first();
  try {
    await expect(session).toBeVisible({ timeout: 2500 });
  } finally {
    release();
  }
  await page.reload();
  await expect(session).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Teams' }).getByRole('button')).toHaveCount(1);
});

test('a late simple-mode preference, model catalog and schedule probe do not move the conversation', async ({ page, gate }) => {
  await gate.open(page);
  const delay = () => new Promise(resolve => setTimeout(resolve, 200));
  await page.route('**/api/monitor', async route => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
    await delay();
    await route.fulfill({ json: { ...await response.json(), simpleMode: true } });
  });
  await page.route(gate.sessionUrl, async route => {
    const response = await route.fetch();
    const detail = await response.json();
    detail.session.model = 'compact';
    detail.items.unshift({ id: 'tool', kind: 'tool', text: 'Hidden command', title: 'Command' });
    await route.fulfill({ json: detail });
  });
  await page.route(gate.serverUrl + '/models?*', async route => {
    await delay();
    await route.fulfill({ json: { models: [{ id: 'compact', name: 'Full model name', efforts: [] }] } });
  });
  await page.route(gate.sessionUrl + '/schedules', async route => {
    await delay();
    await route.fulfill({ status: 204, headers: { allow: 'POST' } });
  });
  await page.route(gate.serverUrl + '/usage', async route => {
    await delay();
    await delay();
    await route.fulfill({ json: { buckets: [{ id: 'codex', windows: [{ usedPercent: 37, durationMinutes: 10080 }] }] } });
  });
  await recordPositions(page, ['header h1', '[data-message-id="previous"]', 'textarea', '[aria-label="Model"]', 'button[aria-label="Usage"]']);
  await page.reload();
  await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
  await expect(page.locator('[data-simple-mode=true]')).toBeVisible();
  await expect(page.getByLabel('Model', { exact: true })).toHaveText('Full model name');
  await expect(page.getByLabel('Schedule prompt', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Usage', { exact: true })).toHaveText('7d 63% left');
  await expectStable(page);
});

test('simple-mode history prefill keeps the visible tail on the same pixel', async ({ page, gate }) => {
  await gate.open(page);
  await page.route('**/api/monitor', async route => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
    await route.fulfill({ json: { ...await response.json(), simpleMode: true } });
  });
  await page.route(gate.sessionUrl, async route => {
    const detail = await (await route.fetch()).json();
    detail.items.unshift({ id: 'long', kind: 'assistant', text: 'Long paragraph.\n\n'.repeat(60) });
    await route.fulfill({ json: { ...detail, nextCursor: 'older' } });
  });
  await page.route(gate.sessionUrl + '?cursor=older', async route => {
    // Leave enough frames for the first page to paint before inserting fractional-height text.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await route.fulfill({ json: { items: [{ id: 'earlier', kind: 'assistant', text: 'Earlier paragraph.' }] } });
  });
  await recordPositions(page, ['[data-message-id="previous"]']);
  await page.reload();
  await expect(page.getByText('Earlier paragraph.', { exact: true })).toBeVisible();
  await expect(page.getByText('Existing history', { exact: true })).toBeInViewport();
  await expectStable(page);
});
