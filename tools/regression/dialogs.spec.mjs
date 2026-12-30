import { expect } from 'playwright/test';
import { test } from './gate.mjs';

// The shared parts of dialogs and popovers, on the schedules, the Gateways and the settings.
const box = (locator) => locator.evaluate((element) => { const { width, height } = element.getBoundingClientRect(); return { width, height }; });
const focusedBody = (page) => expect.poll(() => page.evaluate(() => document.activeElement?.className)).toBe('frame-body');

async function schedules(page, gate, prompts) {
  await gate.open(page);
  for (const [prompt, settings] of prompts) {
    const response = await page.request.post(gate.sessionUrl + '/schedules', { data: { cwd: '/repo', prompt, timeZone: 'UTC', weekday: null, intervalSeconds: 3600, ...settings } });
    expect(response.status(), await response.text()).toBe(201);
  }
  const button = page.getByRole('button', { name: 'Scheduled prompts', exact: true });
  await button.click();
  const list = page.getByRole('dialog', { name: 'Scheduled prompts' });
  const row = (name) => list.getByRole('listitem').filter({ hasText: name });
  await expect(row(prompts[0][0])).toBeVisible();
  return { button, list, row, toggle: (name) => row(name).getByRole('switch', { name }) };
}

test('a schedule is turned off with one request, however often its switch is pressed', async ({ page, gate }) => {
  const { row, toggle } = await schedules(page, gate, [['Run the tests'], ['Read the logs']]);
  await expect(toggle('Run the tests')).toBeChecked();
  await expect(row('Run the tests')).toContainText(/Every hour · in \d+m/);
  const puts = [];
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  gate.native.beforeApi = async (req, _res, next) => {
    if (req.method === 'PUT' && req.path.includes('/schedules/')) { puts.push(req.body); if (req.body.prompt === 'Run the tests') await held; }
    next();
  };
  await toggle('Run the tests').evaluate((element) => { element.click(); element.click(); });
  // The switch answers at once. It ignores more presses until the request ends and leaves the other rows alone.
  await expect(toggle('Run the tests')).not.toBeChecked();
  await toggle('Run the tests').click({ force: true });
  await toggle('Read the logs').click();
  await expect(row('Read the logs')).toContainText('Every hour · paused');
  // A list read before the change cannot bring the old state back.
  await page.waitForResponse((response) => response.url().endsWith('/api/schedules'));
  await expect(toggle('Run the tests')).not.toBeChecked();
  release();
  await expect(toggle('Run the tests')).not.toBeChecked();
  expect(puts.map(({ prompt, enabled }) => [prompt, enabled])).toEqual([['Run the tests', false], ['Read the logs', false]]);
  await expect.poll(async () => (await (await page.request.get(gate.origin + '/api/schedules')).json()).schedules.map(({ nextRunAt }) => nextRunAt)).toEqual([null, null]);
  await toggle('Run the tests').click();
  await expect(row('Run the tests')).toContainText(/Every hour · in \d+m/);
  expect(puts).toHaveLength(3);
});

test('a schedule that cannot be changed goes back and says why', async ({ page, gate }) => {
  const { row, toggle, list } = await schedules(page, gate, [['Run the tests'], ['Read the logs']]);
  const reason = 'Could not reach the Gate that owns this schedule. '.repeat(4).trim();
  gate.native.beforeApi = async (req, res, next) => ['PUT', 'DELETE'].includes(req.method) ? res.status(502).json({ error: reason }) : next();
  await toggle('Run the tests').click();
  await expect(row('Run the tests').getByRole('alert')).toHaveText(reason);
  await expect(toggle('Run the tests')).toBeChecked();
  await expect(toggle('Run the tests')).toBeFocused();
  await expect(row('Read the logs').getByRole('alert')).toHaveCount(0);
  await row('Read the logs').getByRole('button', { name: 'More for Read the logs' }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  const confirm = page.getByRole('dialog', { name: 'Delete this schedule?' });
  await expect(confirm.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(confirm.getByRole('alert')).toHaveText(reason);
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirm).toHaveCount(0);
  await expect(row('Read the logs').getByRole('button', { name: 'More for Read the logs' })).toBeFocused();
  // No connection at all.
  gate.native.beforeApi = async (req, _res, next) => req.method === 'PUT' ? req.socket.destroy() : next();
  await toggle('Run the tests').click();
  await expect(row('Run the tests').getByRole('alert')).not.toHaveText(reason);
  await expect(toggle('Run the tests')).toBeChecked();
  gate.native.beforeApi = undefined;
  await toggle('Run the tests').click();
  await expect(row('Run the tests')).toContainText('paused');
  await expect(row('Run the tests').getByRole('alert')).toHaveCount(0);
  await expect(list.getByRole('listitem')).toHaveCount(2);
});

// Answers of these requests wait until release() is called, so slow networks can be played through step by step.
function hold(gate, matches) {
  let release;
  const held = new Promise((resolve) => { release = resolve; }), seen = [];
  gate.native.beforeApi = async (req, res, next) => {
    if (matches(req)) { seen.push([req.method, req.body?.prompt, req.body?.enabled]); if (seen.length === 1) await held; }
    next();
  };
  return { seen, release: () => release() };
}
const saved = async (page, gate) => (await (await page.request.get(gate.origin + '/api/schedules?local=1')).json()).schedules.map(({ prompt, nextRunAt }) => [prompt, nextRunAt !== null]);

test('a row takes no edit and no deletion while its switch waits for an answer', async ({ page, gate }) => {
  const { list, row, toggle } = await schedules(page, gate, [['Run the tests'], ['Read the logs']]);
  const { seen, release } = hold(gate, (req) => ['PUT', 'DELETE'].includes(req.method));
  const more = row('Run the tests').getByRole('button', { name: /^More for/ });
  await toggle('Run the tests').click();
  await expect(more).toHaveAttribute('aria-disabled', 'true');
  await more.click({ force: true });
  await more.press('Enter');
  await expect(page.getByRole('menuitem')).toHaveCount(0);
  // The dialog stays until the outcome is known.
  await page.keyboard.press('Escape');
  await expect(list).toBeVisible();
  // Other rows go on.
  await row('Read the logs').getByRole('button', { name: /^More for/ }).click();
  await expect(page.getByRole('menuitem', { name: 'Edit' })).toBeVisible();
  await page.keyboard.press('Escape');
  release();
  await expect(more).toHaveAttribute('aria-disabled', 'false');
  expect(seen).toEqual([['PUT', 'Run the tests', false]]);
  // Afterwards both work, and nothing brings the old text back.
  await more.click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit schedule' });
  await editor.getByLabel('Prompt').fill('Run all tests');
  await editor.getByRole('button', { name: 'Save' }).click();
  await expect(row('Run all tests')).toContainText('paused');
  expect(await saved(page, gate)).toEqual(expect.arrayContaining([['Run all tests', false], ['Read the logs', true]]));
  await row('Run all tests').getByRole('button', { name: /^More for/ }).click();
  await page.getByRole('menuitem', { name: 'Delete' }).click();
  await page.getByRole('dialog', { name: 'Delete this schedule?' }).getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(list.getByRole('listitem')).toHaveCount(1);
  expect(await saved(page, gate)).toEqual([['Read the logs', true]]);
});

test('a saved schedule is shown and switched as saved, however slow the next list is', async ({ page, gate }) => {
  const { row, toggle } = await schedules(page, gate, [['Run the tests']]);
  await row('Run the tests').getByRole('button', { name: /^More for/ }).click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit schedule' });
  await editor.getByLabel('Prompt').fill('Run all tests');
  await editor.getByLabel('Every').fill('3');
  const slow = [];
  gate.native.beforeApi = async (req, _res, next) => {
    if (req.method === 'GET' && req.path === '/schedules' && !req.query.local) await new Promise((resolve) => slow.push(resolve));
    next();
  };
  await editor.getByRole('button', { name: 'Save' }).click();
  await expect(row('Run all tests')).toContainText(/Every 3 hours · in 2h 59m/);
  await toggle('Run all tests').click();
  await expect(row('Run all tests')).toContainText('Every 3 hours · paused');
  await expect.poll(() => saved(page, gate)).toEqual([['Run all tests', false]]);
  gate.native.beforeApi = undefined;
  slow.forEach((resolve) => resolve());
  await page.waitForResponse((response) => response.url().endsWith('/api/schedules'));
  await expect(row('Run all tests')).toContainText('Every 3 hours · paused');
});

test('a list that was read before a change is dropped, also when it arrives after the answer', async ({ page, gate }) => {
  const { toggle } = await schedules(page, gate, [['Run the tests']]);
  // Reads the old list, then keeps the answer back.
  let answer, reading;
  const read = new Promise((resolve) => { reading = resolve; });
  gate.native.beforeApi = async (req, res, next) => {
    if (req.method === 'GET' && req.path === '/schedules' && !answer) {
      const json = res.json.bind(res);
      res.json = (body) => { answer = () => json(body); reading(); return res; };
    }
    next();
  };
  await read;
  await toggle('Run the tests').click();
  await expect.poll(async () => (await saved(page, gate))[0][1]).toBe(false);
  answer();
  await page.waitForTimeout(500);
  await expect(toggle('Run the tests')).not.toBeChecked();
});

test('a failed save reads the list again before anything can be switched', async ({ page, gate }) => {
  const { row, toggle } = await schedules(page, gate, [['Run the tests']]);
  await row('Run the tests').getByRole('button', { name: /^More for/ }).click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit schedule' });
  // Saved, but the answer is lost.
  gate.native.beforeApi = async (req, res, next) => {
    if (req.method === 'PUT') res.json = () => { req.socket.destroy(); return res; };
    next();
  };
  await editor.getByLabel('Prompt').fill('Run all tests');
  await editor.getByRole('button', { name: 'Save' }).click();
  await expect(editor.getByRole('alert')).toBeVisible();
  gate.native.beforeApi = undefined;
  await editor.getByRole('button', { name: 'Back' }).click();
  await toggle('Run all tests').click();
  await expect(row('Run all tests')).toContainText('paused');
  expect(await saved(page, gate)).toEqual([['Run all tests', false]]);
});

test('the countdown changes nothing but its own text', async ({ page, gate }) => {
  const { list, row } = await schedules(page, gate, [['Run the tests', { intervalSeconds: 40 }], ['Read the logs']]);
  await expect(row('Run the tests')).toContainText(/Every 40 seconds · in \d+s/);
  const changes = await list.evaluate((element) => new Promise((resolve) => {
    const seen = [];
    const observer = new MutationObserver((records) => seen.push(...records.map(({ type, target }) => `${type} ${/^(in |due)/.test(target.data ?? '') ? 'countdown' : target.nodeName}`)));
    observer.observe(element, { subtree: true, childList: true, characterData: true, attributes: true });
    setTimeout(() => { observer.disconnect(); resolve(seen); }, 6_000);
  }));
  expect(changes.length).toBeGreaterThan(3);
  expect([...new Set(changes)]).toEqual(['characterData countdown']);
});

test('what happened to a schedule is told in two small lines', async ({ page, gate }) => {
  await gate.open(page);
  const serverId = gate.serverUrl.split('/').at(-1), old = Date.UTC(2026, 0, 5, 9), today = Date.now() - 1000;
  const entry = (id, more) => ({ id, serverId, sessionId: 'native', lastSessionId: 'native', prompt: `Task ${id}`, cwd: '/repo', time: '09:00', timeZone: 'UTC', weekday: 1,
    intervalSeconds: null, nextRunAt: null, lastRunAt: old, lastStatus: 'submitted', lastError: null, ...more });
  const answer = { unavailable: ['Office'], schedules: [entry('sent'), entry('now', { lastRunAt: today }),
    entry('busy', { lastStatus: 'skipped', lastError: 'The session was busy.' }), entry('lost', { lastStatus: 'submitting' }),
    entry('failed', { sessionId: null, lastStatus: 'failed', lastError: 'The tool was not connected.' })] };
  gate.native.beforeApi = async (req, res, next) => req.path === '/schedules' ? res.json(answer) : next();
  await page.getByRole('button', { name: 'Scheduled prompts', exact: true }).click();
  const list = page.getByRole('dialog', { name: 'Scheduled prompts' }), row = (id) => list.getByRole('listitem').filter({ hasText: `Task ${id}` });
  await expect(list.getByRole('status')).toHaveText('Could not load schedules from Office.');
  await expect(row('sent')).toContainText('Monday at 09:00 · paused');
  await expect(row('sent')).toContainText(/last sent Jan 5$/);
  await expect(row('now')).toContainText(/last sent \d+:\d\d [AP]M$/);
  await expect(row('busy')).toContainText(/skipped Jan 5, busy$/);
  await expect(row('lost')).toContainText(/sent Jan 5, not confirmed$/);
  await expect(row('failed')).toContainText('New session each time');
  await expect(row('failed').locator('[data-bad]')).toHaveText('Jan 5 · The tool was not connected.');
  await expect(row('sent').getByTitle('UTC')).toBeVisible();
});

test('schedules work with the keyboard and return the focus', async ({ page, gate }) => {
  const { button, list, toggle, row } = await schedules(page, gate, [['Run the tests']]);
  // No button looks chosen when the dialog opens.
  await focusedBody(page);
  const ring = () => page.evaluate(() => { const { outlineStyle, outlineWidth } = getComputedStyle(document.activeElement); return [document.activeElement.getAttribute('aria-label'), outlineStyle, outlineWidth]; });
  for (const name of ['Run the tests', 'More for Run the tests']) {
    await page.keyboard.press(process.platform === 'darwin' ? 'Alt+Tab' : 'Tab');
    await expect.poll(ring).toEqual([name, 'solid', '2px']);
  }
  await toggle('Run the tests').focus();
  await page.keyboard.press('Space');
  await expect(toggle('Run the tests')).not.toBeChecked();
  await expect(toggle('Run the tests')).toBeFocused();
  await row('Run the tests').getByRole('button').focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem')).toHaveText(['Open session', 'Edit', 'Delete']);
  await page.getByRole('menuitem', { name: 'Edit' }).press('Enter');
  const editor = page.getByRole('dialog', { name: 'Edit schedule' }), prompt = editor.getByLabel('Prompt');
  await expect(editor).toHaveAccessibleDescription(/Development/);
  await expect(prompt).toBeFocused();
  await expect(editor.getByText('Folder')).toBeVisible();
  gate.native.beforeApi = async (req, res, next) => req.method === 'PUT' ? res.status(500).json({ error: 'The disk is full.' }) : next();
  await prompt.fill('Run all tests');
  await editor.getByRole('button', { name: 'Save' }).press('Enter');
  await expect(editor.getByRole('alert')).toHaveText('The disk is full.');
  await expect(prompt).toHaveValue('Run all tests');
  await expect.poll(() => editor.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  gate.native.beforeApi = undefined;
  await editor.getByRole('button', { name: 'Save' }).press('Enter');
  await expect(row('Run all tests')).toContainText('paused');
  await focusedBody(page);
  await page.keyboard.press('Escape');
  await expect(list).toHaveCount(0);
  await expect(button).toBeFocused();
});

test('Gateways explain themselves while empty and keep what was typed when connecting fails', async ({ page, gate }) => {
  await gate.open(page);
  const button = page.getByRole('button', { name: 'Gateways', exact: true });
  await button.click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toHaveAccessibleName('Gateways');
  await expect(dialog.getByRole('heading', { name: 'No other Gates' })).toBeVisible();
  await focusedBody(page);
  await dialog.getByRole('button', { name: 'Add Gate' }).click();
  await expect(dialog).toHaveAccessibleName('Add Gate');
  await expect(dialog.getByLabel('Name')).toBeFocused();
  await dialog.getByLabel('Name').fill('Office');
  await dialog.getByLabel('Address').fill('http://127.0.0.1:9');
  await dialog.getByLabel('Access token').fill('token');
  await dialog.getByLabel('Access token').press('Enter');
  await expect(dialog.getByRole('alert')).toBeVisible();
  await expect(dialog.getByLabel('Address')).toHaveValue('http://127.0.0.1:9');
  await dialog.getByRole('button', { name: 'Back' }).click();
  await expect(dialog.getByRole('heading', { name: 'No other Gates' })).toBeVisible();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();
});

test('buttons outside dialogs show the keyboard focus', async ({ page, gate }) => {
  await gate.open(page);
  await page.getByRole('button', { name: 'Usage overview', exact: true }).focus();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Scheduled prompts', exact: true })).toBeFocused();
  await expect.poll(() => page.evaluate(() => { const { outlineStyle, outlineWidth } = getComputedStyle(document.activeElement); return [outlineStyle, outlineWidth]; })).toEqual(['solid', '2px']);
});

test('settings switch in place without a coloured switch', async ({ page, gate }) => {
  await gate.open(page);
  const button = page.getByRole('button', { name: 'Settings', exact: true });
  await button.click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true }), theme = settings.getByRole('group', { name: 'Theme' });
  await expect(settings).toBeFocused();
  for (const [name, dark] of [['Dark', true], ['Light', false]]) {
    await theme.getByRole('button', { name }).click();
    await expect(theme.getByRole('button', { pressed: true })).toHaveText(name);
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains('dark'))).toBe(dark);
  }
  const simple = settings.getByRole('switch', { name: 'Simple mode' }), color = () => simple.locator('.team-switch').evaluate((element) => getComputedStyle(element).backgroundColor);
  if (await simple.getAttribute('aria-checked') === 'false') await simple.click();
  await expect(simple).toBeChecked();
  expect(await color()).toBe(await page.evaluate(() => getComputedStyle(document.body).color));
  gate.native.beforeApi = async (req, res, next) => req.method === 'PUT' ? res.status(500).json({ error: 'The disk is full.' }) : next();
  await simple.click();
  await expect(settings.getByRole('alert')).toHaveText('The disk is full.');
  await expect(simple).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(settings).toHaveCount(0);
  await expect(button).toBeFocused();
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  test('dialogs are sheets with large targets', async ({ page, gate }) => {
    await gate.open(page);
    const response = await page.request.post(gate.sessionUrl + '/schedules', { data: { cwd: '/repo', prompt: 'A long prompt that does not fit into one line of a phone', timeZone: 'UTC', weekday: 3, time: '23:59', intervalSeconds: null } });
    expect(response.status()).toBe(201);
    await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true);
    const large = async (locator) => { const { width, height } = await box(locator); expect(Math.min(width, height)).toBeGreaterThanOrEqual(44); };
    await page.getByRole('button', { name: 'Scheduled prompts', exact: true }).tap();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('listitem')).toBeVisible();
    await expect.poll(() => dialog.evaluate((element) => { const { left, right, bottom } = element.getBoundingClientRect(); return [left, right, bottom]; })).toEqual([0, 390, 844]);
    for (const control of [dialog.getByRole('switch'), dialog.getByRole('button', { name: /^More for/ }), dialog.getByRole('button', { name: 'Close' })]) await large(control);
    await dialog.getByRole('button', { name: /^More for/ }).tap();
    await expect(page.getByRole('menuitem')).toHaveCount(3);
    for (const item of await page.getByRole('menuitem').all()) await large(item);
    await page.getByRole('menuitem', { name: 'Edit' }).tap();
    await expect(dialog).toHaveAccessibleName('Edit schedule');
    // No keyboard comes up by itself.
    await focusedBody(page);
    await large(dialog.getByRole('button', { name: 'Save' }));
    await dialog.getByLabel('Repeat').tap();
    await expect(page.getByRole('option')).toHaveCount(9);
    for (const option of await page.getByRole('option').all()) await large(option);
    await page.getByRole('option', { name: 'Interval' }).tap();
    await expect(dialog.getByLabel('Every')).toBeVisible();
    expect(await dialog.getByLabel('Prompt').evaluate((element) => getComputedStyle(element).fontSize)).toBe('16px');
    expect(await dialog.evaluate((element) => [...element.querySelectorAll('*')].filter((child) => child.getBoundingClientRect().right > innerWidth + 0.5).length)).toBe(0);
    await dialog.getByRole('button', { name: 'Close' }).tap();
    await page.getByRole('button', { name: 'Settings', exact: true }).tap();
    for (const row of await dialog.locator('button.pop-row').all()) await large(row);
  });
});
