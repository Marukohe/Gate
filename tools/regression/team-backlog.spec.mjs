import { expect } from 'playwright/test';
import { test } from './gate.mjs';
import { chooseTask, teamTool } from './team-tools.mjs';

// A paused team with entries that members left with `later`, read and changed through the real routes.
async function setup(page, gate, titles, { messages = 0, name = 'Shop' } = {}) {
  const store = gate.teamStore, serverId = gate.serverUrl.split('/').at(-1);
  const { id } = store.createTeam(name, 'Ship', [['Mira', 'lead'], ['Kai', 'developer'], ['Rae', 'reviewer']]
    .map(([handle, role]) => ({ handle, role, duty: '', serverId, cwd: '/repo' })));
  store.updateTeam(id, { paused: true });
  const [mira, kai] = store.members(id);
  const task = store.createTask(id, 'Faster refunds', 40);
  for (let index = 0; index < messages; index++) {
    store.addMessage({ teamId: id, taskId: task.id, from: index % 2 ? mira.id : kai.id, kind: 'message', payload: {},
      text: `Note ${index}. ` + 'The refund queue drains slowly under load. '.repeat(1 + index % 5) });
  }
  const add = (title, text = `Details of ${title}`) => store.backlog.add({ teamId: id, title, text, memberId: kai.id, taskId: task.id, taskNumber: task.number }).entry;
  const entries = titles.map((title) => add(title));
  const url = `${gate.origin}/api/teams/${id}`, headers = { Origin: gate.origin };
  await gate.open(page);
  if (page.viewportSize().width < 768) await page.getByRole('button', { name: 'Open sidebar', exact: true }).click();
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: new RegExp('^' + name) }).click();
  await expect(page.getByRole('log', { name: 'Group messages' })).toBeVisible();
  return { id, store, task, add, entries, url, headers, changed: () => page.request.put(url, { headers, data: { paused: true } }) };
}
const button = (page) => page.getByRole('button', { name: /^Backlog/ });
/** The buttons of an entry are in its details. */
async function unfold(page, ...titles) {
  for (const title of titles) await page.locator('.team-panel').getByRole('button', { name: title }).click();
}
const group = (page, title) => page.getByRole('group', { name: title, exact: true });
const press = (page, title, action) => group(page, title).getByRole('button', { name: action, exact: true });
const requests = (page, action) => {
  const seen = [];
  page.on('request', (request) => { if (request.method() === 'POST' && request.url().endsWith('/' + action)) seen.push(request.url()); });
  return seen;
};
// Delays or replaces the answers of Gate to one action.
function answer(gate, action, work) {
  gate.native.beforeApi = (req, res, next) => req.method === 'POST' && req.path.endsWith('/' + action) ? work(res, next) : next();
}

test('starting a backlog entry creates one task and leads to it', async ({ page, gate }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { store, id, entries } = await setup(page, gate, ['Old invoices show no tax', 'The export button is cut off']);
  const posts = requests(page, 'start');
  await expect(button(page)).toHaveAccessibleName('Backlog, 2 open');
  // It does not ask for an answer.
  await expect(page.getByRole('button', { name: /Needs you/ }).first()).not.toContainText(/[1-9]/);
  await button(page).click();
  const panel = page.getByRole('complementary', { name: 'Backlog' });
  await expect(panel).toBeFocused();
  await expect(panel).toContainText('Kai');
  await expect(panel).toContainText('#1');
  const title = panel.getByRole('button', { name: entries[0].title });
  await expect(title).toHaveAttribute('aria-expanded', 'false');
  // Closed rows stay quiet.
  await expect(panel.getByRole('button', { name: 'Start', exact: true })).toHaveCount(0);
  await title.click();
  await expect(panel).toContainText('Details of Old invoices show no tax');
  await expect(panel).toContainText('Noticed during #1 Faster refunds');

  let release;
  const held = new Promise((resolve) => { release = resolve; });
  answer(gate, 'start', async (_res, next) => { await held; next(); });
  await press(page, entries[0].title, 'Start').dblclick();
  await expect(press(page, entries[0].title, 'Starting…')).toHaveAttribute('aria-disabled', 'true');
  await press(page, entries[0].title, 'Starting…').click({ force: true });
  release();
  await expect(group(page, entries[0].title)).toContainText('Started as #2');
  await expect(panel.getByRole('status')).toHaveText(`Started as task #2: ${entries[0].title}`);
  await expect(button(page)).toHaveAccessibleName('Backlog, 1 open');
  expect(posts).toHaveLength(1);
  expect(store.tasks(id).map(({ number }) => number)).toEqual([1, 2]);

  await press(page, entries[0].title, 'View task').click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Selected task' })).toContainText('#2 ');
  await expect(page.getByRole('log', { name: 'Group messages' })).toContainText(entries[0].title);
  await expect(button(page)).toBeFocused();
  await button(page).click();
  await expect(panel.getByRole('listitem')).toHaveCount(1);
});

test('dismissing can be undone by keyboard until the list is closed', async ({ page, gate }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { store, id, entries, url, headers } = await setup(page, gate, ['First thing', 'Second thing']);
  const posts = requests(page, 'dismiss');
  await teamTool(page, 'Backlog');
  const panel = page.getByRole('dialog', { name: 'Backlog' });
  await unfold(page, 'First thing', 'Second thing');
  await press(page, 'First thing', 'Dismiss').focus();
  await page.keyboard.press('Enter');
  await expect(press(page, 'First thing', 'Undo')).toBeFocused();
  await expect(panel.getByRole('status')).toHaveText('Dismissed: First thing');
  await expect.poll(() => store.backlog.open(id).map(({ title }) => title)).toEqual(['Second thing']);
  await expect(press(page, 'First thing', 'Undo')).not.toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Enter');
  await expect(press(page, 'First thing', 'Dismiss')).toBeFocused();
  await expect.poll(() => store.backlog.open(id)).toHaveLength(2);

  // A second click at the same place neither undoes it nor reaches the next entry.
  const place = await press(page, 'First thing', 'Dismiss').boundingBox();
  await page.mouse.dblclick(place.x + place.width / 2, place.y + place.height / 2);
  await expect(group(page, 'First thing')).toContainText('Dismissed');
  await expect(panel.getByRole('status')).toHaveText('Dismissed: First thing');
  await expect(press(page, 'Second thing', 'Dismiss')).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(store.backlog.open(id).map(({ title }) => title)).toEqual(['Second thing']);

  // Another browser brings it back.
  expect((await page.request.post(`${url}/backlog/${entries[0].id}/reopen`, { headers })).ok()).toBe(true);
  await expect(press(page, 'First thing', 'Start')).toBeVisible();
  await press(page, 'First thing', 'Dismiss').click();
  await press(page, 'Second thing', 'Dismiss').click();
  await expect(group(page, 'Second thing')).toContainText('Dismissed');
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  // The way in was an entry of the menu, which is gone by now.
  const more = page.getByRole('button', { name: 'More team actions', exact: true });
  await expect(more).toBeFocused();
  await more.click();
  await expect(page.getByRole('menuitem', { name: /^Backlog/ })).toHaveText('Backlog');
  await page.keyboard.press('Escape');
  await teamTool(page, 'Backlog');
  await expect(panel).toContainText('only you decide which ones to start');
});

test('failed backlog actions restore the entry and say why', async ({ page, gate }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { store, id, entries, url, headers } = await setup(page, gate, ['First thing', 'Second thing']);
  await button(page).click();
  const panel = page.getByRole('complementary', { name: 'Backlog' });
  await unfold(page, 'First thing', 'Second thing');
  for (const [action, failure] of [['Start', 'Could not start this.'], ['Dismiss', 'Could not dismiss this.']]) {
    answer(gate, action.toLowerCase(), (res) => res.status(500).json({ error: 'The disk is full.' }));
    await press(page, 'First thing', action).click();
    await expect(panel.getByRole('alert')).toHaveText(`${failure} The disk is full.`);
    await expect(press(page, 'First thing', 'Start')).toBeVisible();
    await expect(press(page, 'First thing', 'Dismiss')).toBeVisible();
    await expect(button(page)).toHaveAccessibleName('Backlog, 2 open');
  }
  expect(store.tasks(id)).toHaveLength(1);

  // Gate starts the task, but its answer is lost. Trying again finds the same task.
  let lost = true;
  answer(gate, 'start', (res, next) => {
    // Chromium repeats a request by itself when the connection closes early.
    if (lost) res.json = () => { res.destroy(); return res; };
    next();
  });
  await press(page, 'First thing', 'Start').click();
  await expect(panel.getByRole('alert')).toHaveText('Could not start this. Gate did not answer. You can try again.');
  await expect.poll(() => store.tasks(id).length).toBe(2);
  lost = false;
  await press(page, 'First thing', 'Start').click();
  await expect(group(page, 'First thing')).toContainText('Started as #2');
  expect(store.tasks(id)).toHaveLength(2);

  // Somebody else decided first. The reason stays, and the entry offers nothing that cannot work.
  answer(gate, 'start', async (_res, next) => {
    gate.native.beforeApi = undefined;
    await page.request.post(`${url}/backlog/${entries[1].id}/dismiss`, { headers });
    next();
  });
  await press(page, 'Second thing', 'Start').click();
  await expect(panel.getByRole('alert')).toContainText('Could not start this. Backlog entry was dismissed.');
  await expect(group(page, 'Second thing')).toHaveCount(0);
  await expect(button(page)).toHaveAccessibleName('Backlog');
});

test('the list of Gate decides when the answer to Undo is lost', async ({ page, gate }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { store, id, add, changed } = await setup(page, gate, ['First thing', 'Second thing']);
  await button(page).click();
  const panel = page.getByRole('complementary', { name: 'Backlog' });
  await unfold(page, 'First thing');
  await press(page, 'First thing', 'Dismiss').click();
  await expect(button(page)).toHaveAccessibleName('Backlog, 1 open');
  await expect(press(page, 'First thing', 'Undo')).not.toHaveAttribute('aria-disabled', 'true');
  answer(gate, 'reopen', (res, next) => { res.json = () => { res.destroy(); return res; }; res.end = res.json; next(); });
  await press(page, 'First thing', 'Undo').click();
  await expect.poll(() => store.backlog.open(id)).toHaveLength(2);
  await expect(press(page, 'First thing', 'Start')).toBeVisible();
  await expect(panel.getByRole('alert')).toHaveCount(0);
  await expect(button(page)).toHaveAccessibleName('Backlog, 2 open');
  await panel.getByRole('button', { name: 'Close backlog', exact: true }).click();
  await button(page).click();
  await expect(panel.getByRole('listitem')).toHaveCount(2);
  add('Third thing');
  await changed();
  await expect(panel.getByRole('listitem')).toHaveCount(3);
  await expect(button(page)).toHaveAccessibleName('Backlog, 3 open');
});

for (const action of ['dismiss', 'start']) {
  test(`the list of Gate decides when the answer to ${action} comes after the list was closed`, async ({ page, gate }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const { store, id, entries, changed } = await setup(page, gate, ['First thing', 'Second thing']);
    await button(page).click();
    const panel = page.getByRole('complementary', { name: 'Backlog' });
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    // Gate has done the work, but its answer is under way for a while.
    answer(gate, action, (res, next) => {
      const end = res.end.bind(res);
      res.end = (...args) => { void held.then(() => end(...args)); return res; };
      next();
    });
    await unfold(page, 'First thing');
    await press(page, 'First thing', action === 'start' ? 'Start' : 'Dismiss').click();
    await expect.poll(() => store.backlog.open(id)).toHaveLength(1);
    await changed();
    // The new entry shows that the list without the first one has arrived.
    store.backlog.add({ teamId: id, title: 'Third thing', text: '', memberId: entries[0].by });
    await changed();
    await expect(panel.getByRole('button', { name: 'Third thing' })).toBeVisible();
    await panel.getByRole('button', { name: 'Close backlog', exact: true }).click();
    await expect(button(page)).toHaveAccessibleName('Backlog, 2 open');
    if (action === 'dismiss') store.backlog.reopen(id, entries[0].id);
    await changed();
    release();
    // A started entry stays away. A dismissed one was brought back.
    const open = action === 'dismiss' ? 3 : 2;
    await expect(button(page)).toHaveAccessibleName(`Backlog, ${open} open`);
    await button(page).click();
    await expect(panel.getByRole('listitem')).toHaveCount(open);
    await page.waitForTimeout(300);
    await expect(panel.getByRole('listitem')).toHaveCount(open);
  });
}

for (const [label, viewport] of [['wide', { width: 1440, height: 900 }], ['without a members panel', { width: 1180, height: 900 }], ['phone', { width: 390, height: 844 }], ['small phone', { width: 320, height: 640 }]]) {
  test(`the backlog leaves the chat alone and stays in place after a reload (${label})`, async ({ page, gate }) => {
    await page.setViewportSize(viewport);
    const long = 'A very long title about ' + 'reconciliation_of_unmatched_refund_transactions_'.repeat(3);
    const { add, changed } = await setup(page, gate, [long, ...Array.from({ length: 40 }, (_, index) => `Entry ${index}`)], { messages: 80 });
    await chooseTask(page, 1);
    const input = page.getByRole('textbox', { name: 'Message the team' }), scroller = page.locator('.team-scroller');
    await input.fill('Half a thought');
    await scroller.evaluate((element) => { element.scrollTop = element.scrollHeight / 2; });
    await page.waitForTimeout(400);
    const place = () => scroller.evaluate((element) => {
      const top = element.getBoundingClientRect().top;
      const row = [...element.querySelectorAll('[data-message-id]')].find((entry) => entry.getBoundingClientRect().bottom > top + 1);
      return [row.dataset.messageId, Math.round(row.getBoundingClientRect().top), element.clientWidth];
    });
    const [row, top, width] = await place();
    // Beside the chat the panel takes its room from there, but what is read stays. As a sheet it changes nothing below.
    const docked = viewport.width > 1150;
    const same = async () => { const now = await place(); expect(now[0]).toBe(row); expect(Math.abs(now[1] - top)).toBeLessThanOrEqual(1); if (!docked) expect(now[2]).toBe(width); };
    await teamTool(page, 'Backlog');
    const panel = page.locator('.team-panel').filter({ has: page.getByRole('heading', { name: 'Backlog' }) });
    await expect(panel.getByRole('listitem')).toHaveCount(41);
    await same();
    // Nothing sticks out, and the list scrolls by itself.
    const list = panel.getByRole('list');
    expect(await list.evaluate((element) => [element.scrollWidth <= element.clientWidth, element.scrollHeight > element.clientHeight])).toEqual([true, true]);
    await panel.getByRole('button', { name: long }).click();
    expect(await list.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    await panel.getByRole('button', { name: 'Close backlog', exact: true }).click();
    await expect(panel).toHaveCount(0);
    await same();
    await expect(input).toHaveValue('Half a thought');
    expect(await page.locator('.gate-workspace .gate-header').evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);

    // The button is part of the first complete picture, and nothing moves once it is there.
    await page.addInitScript(() => {
      window.places = [];
      const read = () => {
        const tool = document.querySelector('[aria-label^="Backlog"]'), rows = document.querySelectorAll('.team-scroller [data-message-id]');
        const toolbar = document.querySelector('.team-toolbar');
        if (toolbar && rows.length) window.places.push([tool?.getBoundingClientRect().x, Math.round(rows[rows.length - 1].getBoundingClientRect().bottom)].join());
        requestAnimationFrame(read);
      };
      requestAnimationFrame(read);
    });
    await page.reload();
    const count = async (open) => {
      if (viewport.width > 700) { await expect(button(page)).toHaveAccessibleName(`Backlog, ${open} open`); return; }
      // An open menu keeps its rows, so it shows a new number when it opens again.
      await expect(async () => {
        await page.getByRole('button', { name: 'More team actions' }).click();
        const text = await page.getByRole('menuitem', { name: /^Backlog/ }).textContent();
        await page.keyboard.press('Escape');
        expect(text).toBe(`Backlog${open}`);
      }).toPass();
    };
    await expect(page.getByRole('group', { name: 'Team tools' })).toBeVisible();
    await page.waitForTimeout(700);
    expect(await page.evaluate(() => new Set(window.places).size)).toBe(1);
    await count(41);
    // New entries arrive while the page is open.
    add('One more');
    await changed();
    await count(42);
  });
}

test.describe('older Gate', () => {
  test.use({ serviceWorkers: 'block' });
  test('a Gate without a backlog shows no way in', async ({ page, gate }) => {
    gate.native.beforeApi = (req, res, next) => {
      if (req.method === 'GET' && /\/teams\/[^/]+$/.test(req.path)) {
        delete req.headers['if-none-match'];
        delete req.headers['accept-encoding'];
        const end = res.end.bind(res);
        res.end = (body, ...rest) => end(typeof body === 'string' ? JSON.stringify({ ...JSON.parse(body), backlog: undefined }) : body, ...rest);
      }
      next();
    };
    await setup(page, gate, ['First thing']);
    await expect(page.getByRole('button', { name: /^Members/ })).toBeVisible();
    await expect(button(page)).toHaveCount(0);
  });
});
