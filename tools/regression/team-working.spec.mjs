import { expect } from 'playwright/test';
import { test } from './gate.mjs';

const minute = 60_000;
const chat = (page) => page.getByRole('log', { name: 'Group messages' });
const working = (page) => page.getByRole('list', { name: 'Working now' });
const beside = (page) => page.getByRole('complementary', { name: 'Members' });
const sheet = (page) => page.getByRole('dialog', { name: 'Members' });

// A paused team in the real store. Only who works, and what the tool said last, is made up.
async function busy(page, gate, { simple = true } = {}) {
  await gate.open(page);
  expect((await page.request.put(gate.origin + '/api/preferences/simple-mode', { headers: { Origin: gate.origin }, data: { enabled: simple } })).ok()).toBe(true);
  const store = gate.teamStore, serverId = gate.serverUrl.split('/').at(-1);
  const { id } = store.createTeam('Harbor', 'Ship', [['Mira', 'lead'], ['Kai', 'developer'], ['Rae', 'reviewer'], ['Tess', 'tester'], ['June', 'developer'], ['Otto', 'developer']]
    .map(([handle, role]) => ({ handle, role, duty: `${role} duty`, serverId, cwd: '/repo' })));
  store.updateTeam(id, { paused: true });
  const members = Object.fromEntries(store.members(id).map((member) => [member.handle.toLowerCase(), member.id]));
  for (const member of Object.values(members)) store.saveSession(member, { serverId, cwd: '/repo', sessionId: `session-${member}`, told: {} });
  const task = store.createTask(id, 'Refunds in one step', 40);
  store.updateTask(task.id, { phase: 'working' });
  const items = [['api', 'done'], ['page', 'working'], ['mail', 'review'], ['docs', 'waiting']].map(([key, status]) => {
    const { id: itemId } = store.addItem(task.id, { key, title: `Refund ${key}`, detail: '', assigneeId: members.kai, after: [], review: true, files: false });
    store.updateItem(itemId, { status });
    return itemId;
  });
  for (let n = 0; n < 30; n++) store.addMessage({ teamId: id, taskId: task.id, from: members.mira, kind: 'message', text: `Note ${n}`, payload: {} });
  const url = `${gate.origin}/api/teams/${id}`, state = { activity: [], reads: 0, progress: undefined };
  const at = (name, extra) => ({ memberId: members[name], taskId: task.id, itemId: items[1], state: 'running', serverId, sessionId: `session-${members[name]}`, doing: 'editing', startedAt: Date.now() - 16 * minute, ...extra });
  gate.native.beforeApi = async (req, res, next) => {
    if (req.method === 'GET' && req.path.endsWith(`/teams/${id}`)) {
      const json = res.json.bind(res);
      res.json = (body) => json({ ...body, activity: state.activity });
    }
    if (req.path.endsWith('/progress')) {
      state.reads++;
      // Without an answer of its own the real route replies.
      if (state.progress) return state.progress(req, res);
    }
    next();
  };
  return { id, store, members, task, items, state, at,
    refresh: async () => expect((await page.request.put(url, { headers: { Origin: gate.origin }, data: { paused: true } })).ok()).toBe(true),
    open: async () => {
      const size = page.viewportSize();
      // Next to the list of teams, which a phone hides behind the chat.
      await page.setViewportSize({ width: 1440, height: size.height });
      await page.reload();
      await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Harbor/ }).click();
      await expect(chat(page)).toBeVisible();
      await page.setViewportSize(size);
    } };
}

for (const simple of [true, false]) test(`a working member opens in Members and the chat stays, ${simple ? 'simple' : 'full'} mode`, async ({ page, gate }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const team = await busy(page, gate, { simple });
  team.state.activity = [team.at('kai', { note: 'npm run secret' }), team.at('otto', { state: 'queued', doing: undefined, startedAt: undefined, note: 'is finishing #1 first' })];
  team.state.progress = (_req, res) => res.json({ says: ['**Two** amounts were cut.', 'The button is fixed.', 'Reading first.'], changedAt: Date.now() - minute });
  await team.open();
  const url = page.url(), row = working(page).getByRole('button', { name: /^Kai is / });
  await expect(working(page).getByRole('button')).toHaveCount(2); // No link beside the rows that leaves the chat.
  const place = () => row.evaluate((element) => { const { x, y, width } = element.getBoundingClientRect(); return [x, y, width, element.closest('.team-scroller').scrollTop]; });
  const before = await place();
  await row.click();
  const kai = beside(page).getByRole('group', { name: 'Kai' }), progress = kai.getByRole('group', { name: 'Progress' });
  await expect(progress).toContainText('Refund page');
  await expect(progress).toContainText('Task: Refunds in one step');
  await expect(progress).toContainText('1 of 4 done');
  await expect(progress).toContainText('Working for 16 min');
  await expect(progress).toContainText('Active 1 min ago');
  await expect(progress.getByRole('listitem')).toHaveText(['Two amounts were cut.', 'The button is fixed.', 'Reading first.']);
  await expect(progress).not.toContainText('secret');
  expect(await progress.locator('[data-step]').evaluateAll((all) => all.map(({ dataset }) => dataset.step))).toEqual(['done', 'active', 'active', 'open']);
  expect(await place()).toEqual(before);
  expect(page.url()).toBe(url);
  // Once more keeps it open. Somebody who waits has no progress.
  await row.click();
  await expect(progress).toBeVisible();
  await working(page).getByRole('button', { name: /^Otto/ }).click();
  await expect(progress).toHaveCount(0);
  await expect(beside(page).getByRole('group', { name: 'Otto', exact: true })).toContainText('is finishing #1 first');
  await expect(beside(page).getByRole('group', { name: 'Progress' })).toHaveCount(0);
  const reads = team.state.reads;
  await page.waitForTimeout(5500);
  expect(team.state.reads).toBe(reads);
  // Only this button leaves the chat.
  await row.click();
  await kai.getByRole('button', { name: 'Open session' }).click();
  await expect(page).not.toHaveURL(url);
});

test('the keyboard opens a member and closing returns to the row', async ({ page, gate }) => {
  test.setTimeout(60_000);
  const team = await busy(page, gate);
  team.state.activity = [team.at('kai'), team.at('otto')];
  const row = working(page).getByRole('button', { name: /^Otto is changing code/ });
  for (const [width, panel] of [[1440, beside], [900, sheet], [390, sheet]]) {
    await page.setViewportSize({ width, height: 700 });
    await team.open();
    for (const close of ['Escape', 'button']) {
      await row.focus();
      await page.keyboard.press('Enter');
      const entry = panel(page).getByRole('button', { name: /^Otto, / });
      await expect(entry).toBeFocused();
      await expect(entry).toHaveAttribute('aria-expanded', 'true');
      await expect(entry).toBeInViewport();
      if (close === 'Escape') await page.keyboard.press('Escape');
      else await panel(page).getByRole('button', { name: 'Close members' }).click();
      await expect(panel(page)).toHaveCount(0);
      await expect(row).toBeFocused();
    }
    // The row goes when the work ends. Then the button above the chat takes the focus.
    await row.focus();
    await page.keyboard.press('Enter');
    await expect(panel(page)).toBeVisible();
    team.state.activity = [];
    await team.refresh();
    await expect(working(page)).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Members', exact: true })).toBeFocused();
    team.state.activity = [team.at('kai'), team.at('otto')];
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
});

test('more than three working members open the list with everybody closed', async ({ page, gate }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const team = await busy(page, gate);
  team.state.activity = ['otto', 'rae', 'tess', 'june'].map((name) => team.at(name));
  await team.open();
  const all = page.getByRole('button', { name: '4 working', exact: true });
  await expect(working(page)).toHaveCount(0);
  await all.click();
  await expect(sheet(page).getByRole('listitem')).toHaveCount(6);
  await expect(sheet(page).locator('.team-member[aria-expanded="true"]')).toHaveCount(0);
  await expect(sheet(page).getByRole('button', { name: /^Rae, / })).toBeFocused(); // The first who works, in the order of the team.
  await page.keyboard.press('Escape');
  await expect(all).toBeFocused();
});

test('what a member said is loading, unknown, empty, old or kept', async ({ page, gate }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  test.setTimeout(90_000);
  const team = await busy(page, gate), row = working(page).getByRole('button', { name: /^Kai is / });
  const progress = beside(page).getByRole('group', { name: 'Progress' }), said = progress.getByText('Said last');
  const errors = [];
  page.on('pageerror', (error) => errors.push(error));
  const start = async (answer) => {
    team.state.progress = answer;
    team.state.activity = [team.at('kai')];
    await team.open();
    await row.click();
    await expect(progress).toContainText('Working for 16 min');
  };
  // The real route knows nothing about this turn.
  await start(undefined);
  await expect(said).toHaveCount(0);
  await start((_req, res) => res.status(404).json({ error: 'Not found' }));
  await expect(said).toHaveCount(0);
  const once = team.state.reads;
  await page.waitForTimeout(5500);
  expect(team.state.reads).toBe(once); // An older Gate is not asked again.
  await start((_req, res) => res.json({ says: [], changedAt: Date.now() - 48 * minute }));
  await expect(progress).toContainText('Has not said anything yet');
  await expect(progress.getByText('No news for 48 min')).toHaveCSS('font-weight', '600');

  let answer;
  await start((_req, res) => { answer = res; });
  await expect(progress.getByRole('status', { name: 'Loading what the member said last' })).toBeVisible();
  await expect.poll(() => !!answer).toBe(true);
  answer.json({ says: ['First remark.'], changedAt: Date.now() });
  await expect(progress).toContainText('First remark.');
  await expect(progress).toContainText('Active just now');
  const reads = team.state.reads;
  team.state.progress = (_req, res) => res.status(500).json({ error: 'Broken' });
  await expect.poll(() => team.state.reads, { timeout: 8000 }).toBeGreaterThan(reads);
  await expect(progress).toContainText('First remark.');
  await expect(page.getByText('Broken')).toHaveCount(0);

  // The work ends while somebody looks at it.
  team.store.updateItem(team.items[1], { status: 'review' });
  team.store.addMessage({ teamId: team.id, taskId: team.task.id, itemId: team.items[1], from: team.members.kai, kind: 'done', text: 'Done.', payload: {} });
  team.state.activity = [];
  await team.refresh();
  await expect(progress).toContainText('In review · 1 of 4 done');
  await expect(progress).toContainText('Took 16 min');
  await expect(progress).toContainText('First remark.');
  await expect(beside(page).getByRole('button', { name: 'Kai, Developer, Just finished' })).toBeVisible();
  const last = team.state.reads;
  await page.waitForTimeout(5500);
  expect(team.state.reads).toBe(last);
  // Closed and opened again it is an idle member.
  await beside(page).getByRole('button', { name: /^Kai, / }).click();
  await beside(page).getByRole('button', { name: 'Kai, Developer, Idle' }).click();
  await expect(progress).toHaveCount(0);
  // A new turn starts without the words of the last one.
  team.state.progress = (_req, res) => res.json({});
  team.state.activity = [team.at('kai', { startedAt: Date.now() })];
  await team.refresh();
  await expect(progress).toContainText('Just started');
  await expect(progress).not.toContainText('First remark.');
  expect(errors).toEqual([]);
});
