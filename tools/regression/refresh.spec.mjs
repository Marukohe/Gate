import { mkdirSync } from 'node:fs';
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
        const { x, y, width, height } = node.getBoundingClientRect();
        const rect = [x, y, width, height].join(',');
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

for (const [lag, count] of [[300, 2], [950, 2], [950, 0], [950, 6]]) test(`${count} teams arriving ${lag} ms after the monitor do not move sessions or counts`, async ({ page, gate }) => {
  await gate.open(page);
  const teams = Array.from({ length: count }, (_, i) => ({
    id: 'team-' + i, name: 'Team ' + i, members: [], needsUser: 1, activeTasks: 1, running: 0,
  }));
  let monitorReady;
  const monitor = new Promise(resolve => { monitorReady = resolve; });
  await page.route('**/api/monitor', async route => {
    await route.fulfill({ response: await route.fetch() });
    monitorReady();
  });
  await page.route('**/api/teams', async route => {
    await monitor;
    await new Promise(resolve => setTimeout(resolve, lag));
    await route.fulfill({ json: { teams, sessions: [] } });
  });
  await recordPositions(page, ['.monitor-session', '.status-filter[aria-label="Running"]', '[aria-label="Session status"]']);
  await page.reload();
  const list = page.getByRole('navigation', { name: 'Teams' });
  const last = list.getByText(count ? 'Team ' + (count - 1) : 'Set up your first team', { exact: true });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport();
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

for (const width of [1440, 390]) {
  for (const simpleMode of [true, false]) test(`late ${simpleMode ? 'simple' : 'full'} mode and composer settings keep the conversation still at ${width}px`, async ({ page, gate }) => {
    await gate.open(page);
    await page.addInitScript(() => localStorage.removeItem('gate-simple-mode'));
    await page.setViewportSize({ width, height: 844 });
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
    await page.route('**/api/monitor', async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
      await delay(850);
      await route.fulfill({ json: { ...await response.json(), simpleMode } });
    });
    await page.route(gate.sessionUrl, async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
      const detail = await response.json();
      detail.session.model = 'compact';
      detail.items.unshift({ id: 'tool', kind: 'tool', text: 'Hidden command', title: 'Command' });
      await route.fulfill({ json: detail });
    });
    await page.route(gate.serverUrl + '/models?*', async route => {
      await delay(1100);
      await route.fulfill({ json: { models: [{ id: 'compact', name: 'Full model name', efforts: [] }] } });
    });
    await page.route(gate.sessionUrl + '/schedules', async route => {
      await delay(200);
      await route.fulfill({ status: 204, headers: { allow: 'POST' } });
    });
    await page.route(gate.serverUrl + '/usage', async route => {
      await delay(400);
      await route.fulfill({ json: { buckets: [{ id: 'codex', windows: [{ usedPercent: 37, durationMinutes: 10080 }] }] } });
    });
    await recordPositions(page, ['header h1', '[data-message-id="previous"]', 'textarea', '.compose-attach', 'button[type="submit"]',
      ...width === 390 ? ['[aria-label^="Model settings"]'] : ['[aria-label="Model"]', 'button[aria-label="Usage"]']]);
    await page.addInitScript(() => {
      const frame = () => {
        if (document.querySelector('[data-message-id="tool"]')?.getClientRects().length) window.toolVisible = true;
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
    await page.reload();
    await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
    await expect(page.locator(`[data-simple-mode=${simpleMode}]`)).toBeVisible();
    await expect(width === 390 ? page.getByRole('button', { name: /^Model settings/ }) : page.getByLabel('Model', { exact: true })).toHaveText('Full model name');
    await expect(page.getByLabel('Schedule prompt', { exact: true })).toBeVisible();
    await expect(page.locator('button[aria-label="Usage"]')).toHaveText('7d 63% left');
    await expectStable(page);
    expect(await page.evaluate(() => !!window.toolVisible)).toBe(!simpleMode);
  });

  for (const short of [true, false]) test(`simple-mode history prefill keeps the visible tail on the same pixel, ${short ? 'short' : 'long'} page at ${width}px`, async ({ page, gate }) => {
    await gate.open(page);
    // The setup visit used full mode. This case measures a history fill within simple mode.
    await page.addInitScript(() => localStorage.setItem('gate-simple-mode', 'true'));
    await page.setViewportSize({ width, height: 844 });
    await page.route('**/api/monitor', async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
      await route.fulfill({ json: { ...await response.json(), simpleMode: true } });
    });
    await page.route(gate.sessionUrl, async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
      const detail = await response.json();
      if (!short) detail.items.unshift({ id: 'long', kind: 'assistant', text: 'Long paragraph.\n\n'.repeat(60) });
      await route.fulfill({ json: { ...detail, nextCursor: 'older' } });
    });
    await page.route(gate.sessionUrl + '?cursor=older', async route => {
      // Leave enough frames for the first page to paint before inserting fractional-height text.
      await new Promise(resolve => setTimeout(resolve, 280));
      const items = Array.from({ length: short ? 18 : 1 }, (_, i) => ({ id: 'earlier-' + i, kind: 'assistant', text: 'Earlier paragraph ' + i }));
      await route.fulfill({ json: { items } });
    });
    await recordPositions(page, ['[data-message-id="previous"]']);
    await page.reload();
    await expect(page.getByText('Earlier paragraph 0', { exact: true })).toBeVisible();
    await expect(page.getByText('Existing history', { exact: true })).toBeInViewport();
    await expectStable(page);
  });
}

test('an unsupported schedule probe does not reflow a mobile draft', async ({ page, gate }) => {
  await gate.open(page);
  await page.setViewportSize({ width: 390, height: 844 });
  let typed;
  const draftReady = new Promise(resolve => { typed = resolve; });
  await page.route(gate.sessionUrl + '/schedules', async route => {
    await draftReady;
    await new Promise(resolve => setTimeout(resolve, 300));
    await route.fulfill({ status: 404, json: {} });
  });
  const response = page.waitForResponse(gate.sessionUrl + '/schedules');
  await page.reload();
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('test words are typed here now');
  const before = await input.boundingBox();
  typed();
  await response;
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.getByLabel('Schedule prompt', { exact: true })).toHaveCount(0);
  expect(await input.boundingBox()).toEqual(before);
});

test('a team list recovering from an initial 503 leaves visible sessions in place', async ({ page, gate }) => {
  await gate.open(page);
  // Leave the page first, or one of its own late requests may take the only 503.
  const url = page.url();
  await page.goto('about:blank');
  let failed = false;
  let recover;
  const ready = new Promise(resolve => { recover = resolve; });
  await page.route('**/api/teams', async route => {
    if (!failed) {
      failed = true;
      return route.fulfill({ status: 503, json: {} });
    }
    await ready;
    const teams = ['Shop', 'Docs'].map(name => ({ id: name, name, members: [], needsUser: 0, activeTasks: 0, running: 0 }));
    await route.fulfill({ json: { teams, sessions: [] } });
  });
  await recordPositions(page, ['.monitor-session']);
  const unavailable = page.waitForResponse(response => response.url().endsWith('/api/teams') && response.status() === 503);
  await page.goto(url);
  await unavailable;
  try {
    await expect(page.locator('.monitor-session').first()).toBeVisible({ timeout: 2500 });
    await expectStable(page);
  } finally {
    recover();
  }
  // Trigger the normal team-list refresh without waiting for the 15-second poll.
  for (const socket of gate.sockets.clients) socket.send(JSON.stringify({ type: 'team', serverId: '', teamId: 'Shop' }));
  await expect(page.getByRole('navigation', { name: 'Teams' }).getByText('Docs')).toBeInViewport();
  await expectStable(page);
});

for (const storage of ['empty', 'blocked']) test(`a stalled monitor cannot hide received dialogue or expose tool output with ${storage} storage`, async ({ page, gate }) => {
  await gate.open(page);
  await page.addInitScript(storage => {
    if (storage === 'blocked') {
      Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('Blocked', 'SecurityError'); } });
    } else localStorage.removeItem('gate-simple-mode');
  }, storage);
  let release;
  const stalled = new Promise(resolve => { release = resolve; });
  await page.route('**/api/monitor', async route => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
    await stalled;
    await route.fulfill({ json: { ...await response.json(), simpleMode: true } });
  });
  await page.route(gate.sessionUrl, async route => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
    const detail = await response.json();
    detail.items.unshift({ id: 'tool', kind: 'tool', text: 'Hidden command', title: 'Command' });
    await route.fulfill({ json: detail });
  });
  await recordPositions(page, ['[data-message-id="previous"]']);
  await page.reload();
  const history = page.getByText('Existing history', { exact: true });
  try {
    await expect(page.getByLabel('Message', { exact: true })).toBeEnabled();
    await expect(history).toBeInViewport({ timeout: 2500 });
    await expect(page.locator('[data-message-id="tool"]')).toHaveCount(0);
    await expectStable(page);
  } finally {
    release();
  }
  await expect(page.locator('.monitor-session').first()).toBeVisible();
  await expect(history).toBeInViewport();
  await expect(page.locator('[data-message-id="tool"]')).toHaveCount(0);
  await expectStable(page);
});

async function interleavedHistory(page, gate, count = 64) {
  await page.route(gate.sessionUrl, async route => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
    const detail = await response.json();
    detail.items = Array.from({ length: count }, (_, i) => [
      { id: 'tool-' + i, kind: 'tool', title: 'Command ' + i, text: 'Output' },
      { id: 'text-' + i, kind: 'assistant', text: 'Paragraph ' + i },
    ]).flat();
    await route.fulfill({ json: detail });
  });
}

async function readAt(page, id) {
  const row = page.locator(`[data-message-id="${id}"]`);
  await row.evaluate(el => {
    const node = el.closest('[aria-label="Conversation"]');
    node.scrollTop += el.getBoundingClientRect().top - node.getBoundingClientRect().top + 7;
  });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return row.evaluate(el => el.getBoundingClientRect().top);
}

async function expectAt(page, id, y) {
  const row = page.locator(`[data-message-id="${id}"]`);
  expect(Math.abs((await row.boundingBox()).y - y), id).toBeLessThan(1);
  await expect(row).toBeInViewport();
}

test('remembered full mode shows tool rows on the first frame before a late monitor', async ({ page, gate }) => {
  await gate.open(page);
  await interleavedHistory(page, gate);
  await recordPositions(page, ['[data-message-id="text-63"]', '[data-message-id="tool-63"]']);
  await page.addInitScript(() => {
    localStorage.setItem('gate-simple-mode', 'false');
    const request = window.fetch;
    window.fetch = async (...args) => {
      const response = await request(...args);
      if (new URL(response.url).pathname === '/api/monitor') {
        await new Promise(resolve => setTimeout(resolve, 850));
        window.monitorReturned = true;
      }
      return response;
    };
    const frame = () => {
      if (document.querySelector('[data-message-id="text-63"]')) {
        window.firstFrame = { tool: !!document.querySelector('[data-message-id="tool-63"]'), waiting: !window.monitorReturned };
      } else requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  await page.reload();
  await expect(page.locator('[data-message-id="text-63"]')).toBeInViewport();
  await page.waitForFunction(() => window.monitorReturned && window.firstFrame);
  expect(await page.evaluate(() => window.firstFrame)).toEqual({ tool: true, waiting: true });
  await expectStable(page);
});

for (const width of [1440, 390]) test(`a late full mode keeps the message being read at ${width}px`, async ({ page, gate }) => {
  await gate.open(page);
  await page.setViewportSize({ width, height: 844 });
  await interleavedHistory(page, gate);
  await page.addInitScript(() => localStorage.removeItem('gate-simple-mode'));
  await page.route('**/api/monitor', async route => {
    await new Promise(resolve => setTimeout(resolve, 3800));
    await route.continue();
  }, { times: 1 });
  await page.reload();
  await expect(page.locator('[data-simple-mode=true]')).toBeVisible({ timeout: 2700 });
  const y = await readAt(page, 'text-30');
  await expect(page.locator('[data-simple-mode=false]')).toBeVisible();
  await expectAt(page, 'text-30', y);
});

test('a newer simple preference replaces the remembered full mode without losing the end', async ({ page, gate }) => {
  await gate.open(page);
  await interleavedHistory(page, gate);
  await page.route('**/api/monitor', async route => {
    const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
    await new Promise(resolve => setTimeout(resolve, 850));
    await route.fulfill({ json: { ...await response.json(), simpleMode: true } });
  });
  await page.reload();
  const chat = page.getByRole('region', { name: 'Conversation' });
  await expect(chat.locator('[data-message-id="tool-63"]')).toBeInViewport();
  await expect(chat.locator('[data-simple-mode=true]')).toBeVisible();
  await expect(chat.locator('[data-message-id="tool-63"]')).toHaveCount(0);
  expect(await chat.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThan(1);
});

async function toggleMode(page, simple) {
  const mobile = page.viewportSize().width === 390;
  if (mobile) await page.getByRole('button', { name: 'Open sidebar' }).click();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const control = page.getByRole('switch', { name: 'Simple mode' });
  await control.click();
  await expect(control).toHaveAttribute('aria-checked', String(simple));
  await page.keyboard.press('Escape');
  if (mobile) await page.getByRole('button', { name: 'Close sidebar' }).click();
  await expect(page.locator(`[data-simple-mode=${simple}]`)).toBeVisible();
}

for (const width of [1440, 390]) test(`switching mode in Settings keeps the reading position, hidden rows and the end at ${width}px`, async ({ page, gate }) => {
  await gate.open(page);
  await page.setViewportSize({ width, height: 844 });
  await interleavedHistory(page, gate);
  await page.reload();
  const chat = page.getByRole('region', { name: 'Conversation' });
  await expect(chat.locator('[data-message-id="text-63"]')).toBeInViewport();
  for (const mode of [true, false]) {
    await toggleMode(page, mode);
    expect(await chat.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop)).toBeLessThan(1);
  }
  const text = await readAt(page, 'text-30');
  await toggleMode(page, true);
  await expectAt(page, 'text-30', text);
  await toggleMode(page, false);
  await expectAt(page, 'text-30', text);
  const tool = await readAt(page, 'tool-30');
  await toggleMode(page, true);
  await expectAt(page, 'text-30', (await chat.boundingBox()).y);
  await toggleMode(page, false);
  await expectAt(page, 'tool-30', tool);
});

for (const count of [90, 180]) test(`hiding a shell result keeps its adjacent message in view among ${count} messages`, async ({ page, gate }, testInfo) => {
  gate.native.gitScratch = testInfo.outputDir;
  gate.native.thread.cwd = testInfo.outputPath('work');
  mkdirSync(gate.native.thread.cwd, { recursive: true });
  await gate.open(page);
  await interleavedHistory(page, gate, 30);
  await page.reload();
  const chat = page.getByRole('region', { name: 'Conversation' });
  await expect(chat.locator('[data-message-id="text-29"]')).toBeInViewport();
  await page.getByLabel('Message', { exact: true }).fill('!pwd');
  await page.getByRole('button', { name: 'Run shell command' }).click();
  const run = chat.locator('[data-message-id^="shell-"]');
  await expect(run).toContainText('Exit 0');
  const id = await run.getAttribute('data-message-id');
  await expect.poll(() => gate.sockets.clients.size).toBe(1);
  for (let i = 30; i < count; i++) {
    const item = { id: 'text-' + i, kind: 'assistant', text: 'Paragraph ' + i };
    for (const socket of gate.sockets.clients) socket.send(JSON.stringify({ type: 'item', threadId: 'native', item }));
  }
  await expect(chat.locator(`[data-message-id="text-${count - 1}"]`)).toBeInViewport();
  const y = await readAt(page, id);
  await toggleMode(page, true);
  await expect(run).toHaveCount(0);
  await expectAt(page, 'text-30', (await chat.boundingBox()).y);
  await toggleMode(page, false);
  await expectAt(page, id, y);
});

async function createTeamWithQuestion(page, gate) {
  await gate.open(page);
  const headers = { Origin: gate.origin };
  const serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', {
    headers,
    data: {
      name: 'Steady', goal: 'Keep composer still',
      members: ['lead', 'developer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })),
    },
  });
  expect(created.status()).toBe(201);
  const { id } = await created.json();
  const detailUrl = gate.origin + '/api/teams/' + id;
  expect((await page.request.put(detailUrl, { headers, data: { paused: true } })).ok()).toBe(true);
  expect((await page.request.post(detailUrl + '/messages', { headers, data: { text: 'Initial request' } })).status()).toBe(201);
  return { id, detailUrl };
}

for (const width of [1440, 390]) {
  test(`a late team list keeps the team composer, answer input, and toolbar still at ${width}px`, async ({ page, gate }) => {
    const { id, detailUrl } = await createTeamWithQuestion(page, gate);
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${gate.origin}/#team/${id}`);
    await expect(page.getByLabel('Message the team', { exact: true })).toBeVisible();

    let detailReady;
    const detailLoaded = new Promise(resolve => { detailReady = resolve; });
    await page.route(detailUrl, async route => {
      const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
      const body = await response.json();
      const question = {
        id: 9999, teamId: id, taskId: body.tasks?.[0]?.id ?? null, itemId: null, from: 'gate', to: null,
        kind: 'question', text: 'Proceed with release?', payload: { open: true, options: ['Yes', 'No'] },
        createdAt: Date.now(),
      };
      await route.fulfill({ json: { ...body, questions: [question] } });
      detailReady();
    });
    await page.route('**/api/teams', async route => {
      await detailLoaded;
      await new Promise(resolve => setTimeout(resolve, 300));
      await route.fulfill({ response: await route.fetch() });
    });

    await recordPositions(page, [
      'textarea[aria-label="Message the team"]',
      'button[aria-label="Send to the team"]',
      'input[aria-label="Your answer"]',
      'button[aria-label^="Tasks"]',
      'button[aria-label="Members"]',
      // On phones these are in the menu, and so is the search from the first picture on.
      ...width < 700 ? ['button[aria-label="More team actions"]'] : [
        'button[aria-label="Simple mode"]', 'button[aria-label="Resume team"]', 'button[aria-label="Team settings"]',
        'header.gate-header button[aria-label="Search Gate"]'],
    ]);
    try {
      await page.reload();
      await expect(page.getByRole('button', { name: 'Attach images', exact: true })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Attach images to answer', exact: true })).toBeVisible();
      await expectStable(page);
    } finally {
      detailReady();
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });

  for (const supported of [true, false]) test(`typing and wrapping before team list returns keeps composer geometry still (${supported ? 'supported' : 'legacy'}) at ${width}px`, async ({ page, gate }) => {
    const { id, detailUrl } = await createTeamWithQuestion(page, gate);
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${gate.origin}/#team/${id}`);
    await expect(page.getByLabel('Message the team', { exact: true })).toBeVisible();

    let releaseList;
    const typed = new Promise(resolve => { releaseList = resolve; });
    await page.route(detailUrl, async route => route.continue());
    await page.route('**/api/teams', async route => {
      await typed;
      await new Promise(resolve => setTimeout(resolve, 300));
      const response = await route.fetch({ headers: { ...route.request().headers(), 'if-none-match': '' } });
      const body = await response.json();
      if (!supported) delete body.images;
      await route.fulfill({ json: body });
    });

    try {
      const listResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/teams');
      await page.reload();
      const input = page.getByLabel('Message the team', { exact: true });
      await expect(input).toBeVisible();
      await expect(page.getByRole('button', { name: 'Attach images', exact: true })).toHaveCount(0);

      await input.fill(`${'word '.repeat(width === 390 ? 12 : 36).trim()}\n${'wrap '.repeat(width === 390 ? 6 : 20).trim()}`);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const before = await input.boundingBox();
      expect(before.height).toBeGreaterThan(44);
      expect(before.height).toBeLessThan(128);

      releaseList();
      await listResponse;
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      if (supported) await expect(page.getByRole('button', { name: 'Attach images', exact: true })).toBeVisible();
      else await expect(page.getByRole('button', { name: 'Attach images', exact: true })).toHaveCount(0);
      expect(await input.boundingBox()).toEqual(before);
    } finally {
      releaseList();
      await page.unrouteAll({ behavior: 'ignoreErrors' });
    }
  });
}
