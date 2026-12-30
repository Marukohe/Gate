import { expect } from 'playwright/test';
import { test } from './gate.mjs';
import { openTeamAndReload, teamTool } from './team-tools.mjs';

const DAY = 86_400_000;
// The list groups finished tasks by the days of the browser's time zone. Data and page share one fixed moment there,
// because eight tasks in steps of eight hours cover a day more when the tests run before 8 o'clock.
const NOW = Date.parse('2026-06-10T12:00:00Z');
test.use({ timezoneId: 'UTC' });
// A paused team, so that nothing starts. Times come from here, everything else through the real routes.
async function setup(page, gate, { finished = 40, open = 4, messages = 6, width = 1440, height = 900, timed = true } = {}) {
  const store = gate.teamStore, serverId = gate.serverUrl.split('/').at(-1), now = NOW;
  const { id } = store.createTeam('Harbor', 'Ship', [['Mira', 'lead'], ['Kai', 'developer'], ['Rae', 'reviewer'], ['Uma', 'developer']]
    .map(([handle, role]) => ({ handle, role, duty: '', serverId, cwd: '/repo' })));
  store.updateTeam(id, { paused: true });
  const [mira, kai, , uma] = store.members(id), times = new Map(), activity = [];
  const add = (title, phase, steps, at) => {
    const task = store.createTask(id, title, 40);
    const items = steps.map(([name, who, status], index) => {
      const item = store.addItem(task.id, { key: `k${index}`, title: name, detail: '', assigneeId: who.id, after: [], review: false, files: false });
      store.updateItem(item.id, { status });
      return item;
    });
    if (phase !== 'planning') store.updateTask(task.id, { phase });
    times.set(task.number, at);
    return { task, items };
  };
  for (let n = 1; n <= finished; n++) add(`Old work ${n}`, n % 10 === 5 ? 'cancelled' : 'done', [[`Part of ${n}`, n % 2 ? kai : uma, 'done']], now - (finished - n) * DAY / 3 - DAY);
  add('Stopped at once', 'cancelled', [], now);
  const tasks = Array.from({ length: open }, (_, n) => add(n ? `Open work ${n}` : 'Refunds in one step, with a title that is long enough to need a second line in the panel', 'working',
    [['Rules', kai, 'done'], ['Page', uma, 'working'], ['Texts', kai, 'waiting']], now - (66 - n * 10) * 60_000));
  const say = (text, more = {}) => store.addMessage({ teamId: id, from: kai.id, kind: 'message', text, payload: {}, ...more });
  for (let n = 0; n < messages; n++) say(`Note ${n} on ${n % 2 ? 'refunds' : 'the rest'}. ${'More about it. '.repeat(12)}`, { taskId: tasks[n % 2].task.id });
  // A client without a version gets the complete details each time, which are easy to change here.
  if (timed) gate.native.beforeApi = (req, res, next) => {
    delete req.headers['x-gate-team-version'];
    if (req.method === 'GET' && req.path.endsWith(`/teams/${id}`)) {
      const json = res.json.bind(res);
      res.json = (body) => json({ ...body, ...(activity.length && body.activity && { activity }),
        ...(body.messages && { messages: body.messages.map((message) => ({ ...message, createdAt: now })) }),
        ...(body.tasks && { tasks: body.tasks.map((task) => ({ ...task, createdAt: times.get(task.number) ?? now, ...(task.finishedAt && { finishedAt: times.get(task.number) }) })) }) });
    }
    next();
  };
  // Only the date stands still. Timers run as usual.
  if (timed) await page.clock.setFixedTime(now);
  await page.addInitScript(() => localStorage.setItem('gate-team-members', 'closed'));
  await gate.open(page);
  await page.request.put(`${gate.origin}/api/preferences/simple-mode`, { headers: { Origin: gate.origin }, data: { enabled: true } });
  await page.setViewportSize({ width, height });
  await openTeamAndReload(page, gate, id);
  const url = `${gate.origin}/api/teams/${id}`, headers = { Origin: gate.origin };
  return { id, store, tasks, say, mira, kai, uma, activity, url, headers,
    changed: async () => expect((await page.request.put(url, { headers, data: { paused: true } })).ok()).toBe(true) };
}
const tasksPanel = (page) => page.getByRole('complementary', { name: 'Tasks' }).or(page.getByRole('dialog', { name: 'Tasks' }));
const strip = (page) => page.getByRole('region', { name: 'Selected task' });
const button = (page, name) => page.getByRole('group', { name: 'Team tools' }).getByRole('button', { name: new RegExp(`^${name}`) });
const input = (page) => page.getByRole('textbox', { name: 'Message the team' });

test('the list of tasks groups, finds and chooses tasks beside the chat', async ({ page, gate }) => {
  const { store, tasks, mira, uma, activity, changed } = await setup(page, gate);
  activity.push({ memberId: uma.id, taskId: tasks[1].task.id, itemId: tasks[1].items[1].id, state: 'running', doing: 'editing', startedAt: NOW });
  store.addMessage({ teamId: tasks[0].task.teamId, taskId: tasks[0].task.id, from: mira.id, kind: 'question', text: 'Keep the old rule?', payload: { open: true, options: ['Yes', 'No'] } });
  await changed();
  await expect(button(page, 'Tasks')).toHaveAccessibleName('Tasks, 4 open');
  await input(page).fill('Half a thought');
  await button(page, 'Tasks').click();
  const panel = tasksPanel(page), row = (number) => panel.locator(`[data-task="${number}"]`);
  await expect(button(page, 'Tasks')).toHaveAttribute('aria-expanded', 'true');

  // What waits for the user comes first, then the open tasks, then the finished ones by day.
  await expect(panel.getByRole('heading')).toHaveText(['Tasks', 'Needs you1', 'In progress3', 'Finished40', 'Yesterday', 'Jun 8', 'Jun 7']);
  const waiting = panel.getByRole('region', { name: 'Needs you' });
  await expect(waiting.getByRole('button')).toHaveCount(1);
  await expect(waiting).toContainText('Waiting for your answer · 1 of 3 done');
  await expect(row(tasks[1].task.number)).toContainText('1 of 3 done · 56 min');
  const done = panel.getByRole('region', { name: 'Finished' });
  await expect(done.getByRole('group').first()).toHaveAccessibleName('Yesterday');
  await expect(done.locator('[data-task]')).toHaveCount(8);
  await expect(row(35)).toContainText('Stopped #35');
  await panel.getByRole('button', { name: 'Show 30 more' }).click();
  await panel.getByRole('button', { name: 'Show 2 more' }).click();
  await expect(done.locator('[data-task]')).toHaveCount(40);
  await expect(panel.getByText('Stopped at once')).toHaveCount(0);

  // By title, number and member, in any order.
  const find = panel.getByRole('searchbox', { name: 'Find a task, number or member' });
  await find.fill('uma refunds');
  await expect(panel.locator('[data-task]')).toHaveCount(1);
  await find.fill('#17');
  await expect(panel.locator('[data-task]')).toHaveText(['Old work 17#17']);
  await find.fill('nothing like it');
  await expect(panel.getByRole('status')).toHaveText('No task matches “nothing like it”.');
  await find.press('Escape');
  await expect(find).toHaveValue('');
  await expect(panel).toBeVisible();

  // Choosing one limits the chat, keeps the panel and the text that is being written.
  await row(tasks[1].task.number).click();
  await expect(row(tasks[1].task.number)).toHaveAttribute('aria-current', 'true');
  await expect(panel).toBeVisible();
  await expect(strip(page)).toContainText(`#${tasks[1].task.number} Open work 1`);
  await expect(strip(page)).toContainText('1 of 3 done · 56 min');
  await expect(page.getByRole('log')).not.toContainText('the rest');
  await expect(input(page)).toHaveValue('Half a thought');
  await expect(input(page)).toHaveAttribute('placeholder', `Write in #${tasks[1].task.number}`);
  await button(page, 'Tasks').click();
  await expect(panel).toHaveCount(0);
  await strip(page).getByRole('button', { name: 'Show steps' }).click();
  await expect(strip(page).getByRole('listitem')).toHaveText([/Rules.*Done/, /Page.*Working/, /Texts.*Up next/]);

  // Declining the question leaves the task alone.
  await strip(page).getByRole('button', { name: 'Stop task' }).click();
  const stopDialog = page.getByRole('dialog', { name: `Stop #${tasks[1].task.number}?` });
  await expect(stopDialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await stopDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(stopDialog).toHaveCount(0);
  expect(store.task(tasks[1].task.id).phase).toBe('working');
  await strip(page).getByRole('button', { name: 'Stop task' }).click();
  await stopDialog.getByRole('button', { name: 'Stop task', exact: true }).click();
  await expect(strip(page)).toContainText('Stopped');
  await expect(strip(page).getByRole('button', { name: 'Stop task' })).toHaveCount(0);
  await expect(button(page, 'Tasks')).toHaveAccessibleName('Tasks, 3 open');
  await strip(page).getByRole('button', { name: 'Show all tasks' }).click();
  await expect(strip(page)).toHaveCount(0);
  await expect(button(page, 'Tasks')).toBeFocused();
  await expect(page.getByRole('log')).toContainText('the rest');
  await expect(input(page)).toHaveValue('Half a thought');
});

test('one panel at a time, kept beside the chat after a reload without taking the focus', async ({ page, gate }) => {
  await setup(page, gate);
  const panels = page.locator('.team-panel');
  await expect(panels).toHaveCount(0);
  for (const name of ['Tasks', 'Members', 'Backlog']) {
    await button(page, name).click();
    await expect(panels).toHaveCount(1);
    await expect(panels.getByRole('heading', { name, exact: true })).toBeVisible();
    for (const other of ['Tasks', 'Members', 'Backlog']) await expect(button(page, other)).toHaveAttribute('aria-expanded', `${other === name}`);
    expect((await panels.boundingBox()).width).toBe(380);
  }
  await button(page, 'Tasks').click();
  await page.reload();
  await expect(tasksPanel(page)).toBeVisible();
  expect(await page.evaluate(() => !!document.activeElement.closest('.team-panel'))).toBe(false);

  // By keyboard: into the panel, through the rows and back to the button.
  await button(page, 'Tasks').press('Enter');
  await button(page, 'Tasks').press('Enter');
  await expect(tasksPanel(page)).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(tasksPanel(page).getByRole('searchbox')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(strip(page)).toContainText('Open work 3');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await expect(strip(page)).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(tasksPanel(page)).toHaveCount(0);
  await expect(button(page, 'Tasks')).toBeFocused();
  await button(page, 'Members').press('Enter');
  await expect(page.getByRole('complementary', { name: 'Members' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Close members' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(panels).toHaveCount(0);
  await expect(button(page, 'Members')).toBeFocused();
  await button(page, 'Handbook').click();
  await expect(page.getByRole('complementary', { name: 'Handbook' })).toBeVisible();
});

for (const width of [390, 700, 1440]) test(`Members comes before Tasks, which stays in place while members start and stop at ${width}px`, async ({ page, gate }) => {
  const { tasks, kai, uma, mira, activity, changed } = await setup(page, gate, { width });
  const tools = page.getByRole('group', { name: 'Team tools' }).getByRole('button');
  const names = await tools.evaluateAll((all) => all.filter((one) => one.checkVisibility()).map((one) => one.getAttribute('aria-label').split(',')[0]));
  expect(names.slice(0, 4)).toEqual(width === 390 ? ['Members', 'Tasks', 'More team actions'] : ['Members', 'Tasks', 'Backlog', 'Handbook']);
  const place = async () => { const { x, width: wide } = await button(page, 'Tasks').boundingBox(); return [x, wide]; };
  const before = await place(), left = async () => (await button(page, 'Members').boundingBox()).x, first = await left();
  expect(first).toBeLessThan(before[0]);
  for (const who of [[kai], [kai, uma, mira], []]) {
    activity.splice(0, Infinity, ...who.map(({ id }) => ({ memberId: id, taskId: tasks[0].task.id, state: 'running', doing: 'editing', startedAt: NOW })));
    // An empty list leaves the answer of the server alone, and nobody works there.
    await changed();
    await expect(button(page, 'Members')).toHaveAccessibleName(who.length ? `Members, ${who.length} working` : 'Members');
    expect(await place()).toEqual(before);
    if (width > 640 && who.length) expect(await left()).toBeLessThan(first);
  }
  // The keyboard follows the same order, and closing a panel returns to its own button.
  await button(page, 'Members').focus();
  await page.keyboard.press('Tab');
  await expect(button(page, 'Tasks')).toBeFocused();
  for (const name of ['Members', 'Tasks']) {
    await button(page, name).press('Enter');
    await expect(page.locator('.team-panel').getByRole('heading', { name, exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.team-panel')).toHaveCount(0);
    await expect(button(page, name)).toBeFocused();
  }
});

for (const width of [390, 1440]) test(`the handbook opens, searches and edits in place at ${width}px`, async ({ page, gate }) => {
  const { id, store } = await setup(page, gate, { width, timed: false });
  await teamTool(page, 'Handbook');
  const panel = page.getByRole(width === 390 ? 'dialog' : 'complementary', { name: 'Handbook' });
  const click = name => panel.getByRole('button', { name, exact: true }).click();
  const save = panel.getByRole('button', { name: 'Save', exact: true });
  const saved = () => store.team(id).handbook;
  await expect(panel).toContainText('No entries yet');
  await click('Add entry');
  await panel.getByRole('textbox').fill('One');
  await save.click();
  await expect(panel.getByRole('button', { name: 'One', exact: true })).toBeVisible();
  expect(saved()).toBe('- One');
  await click('Edit as text');
  const draft = panel.getByRole('textbox');
  const long = 'Route: ' + 'Walk to the nearest stop. '.repeat(12);
  const book = 'Before the list\n* One\n  - continuation\n+ ' + long;
  await draft.fill('x'.repeat(20001));
  await expect(save).toBeDisabled();
  await expect(panel.getByRole('alert')).toContainText('Remove 1 more character');
  await expect(draft).toHaveValue('x'.repeat(20001));
  await draft.fill(book);
  await save.click();
  const row = panel.getByRole('button', { name: /Walk to/ });
  await expect(row).toBeVisible();
  expect(saved()).toBe(book);
  expect((await row.boundingBox()).height).toBeLessThanOrEqual(45);
  await row.click();
  expect((await row.boundingBox()).height).toBeGreaterThan(60);
  const find = panel.getByRole('searchbox');
  await find.fill('ROUTE');
  await expect(panel.getByText('Before the list')).toHaveCount(0);
  await expect(panel.getByRole('listitem')).toHaveCount(1);
  await find.press('Escape');
  await expect(find).toHaveValue('');
  await click('Edit entry 2');
  await draft.press('Escape');
  await expect(draft).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Edit entry 2' })).toBeFocused();
  await click('Edit entry 1');
  await click('Delete');
  const deleteDialog = page.getByRole('dialog', { name: 'Delete this handbook entry?' });
  await expect(deleteDialog.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await deleteDialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(deleteDialog).toHaveCount(0);
  expect(saved()).toBe(book);
  await click('Delete');
  await deleteDialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(panel.getByRole('listitem')).toHaveCount(1);
  expect(saved()).toBe('Before the list\n+ ' + long);
  await find.press('Escape');
  await expect(panel).toHaveCount(0);
});

test('a blank first line cannot merge an edited or new handbook entry into the preceding one', async ({ page, gate }) => {
  const { id, store } = await setup(page, gate, { timed: false });
  const original = '- First\n* Second\n+ Third';
  store.updateTeam(id, { handbook: original });
  await page.reload();
  await teamTool(page, 'Handbook');
  const panel = page.getByRole('complementary', { name: 'Handbook' });
  const button = name => panel.getByRole('button', { name, exact: true });
  const draft = panel.getByRole('textbox');
  const edited = '- First\n* Updated\n+ Third';
  for (const [action, body, before, after] of [
    ['Edit entry 2', 'Updated', original, edited],
    ['Add entry', 'Fourth', edited, edited + '\n- Fourth'],
  ]) {
    await button(action).click();
    await draft.fill('\n' + body);
    await expect(button('Save')).toBeDisabled();
    await expect(panel.getByRole('alert')).toContainText('first line');
    await expect(draft).toHaveValue('\n' + body);
    expect(store.team(id).handbook).toBe(before);
    await draft.fill(body);
    await button('Save').click();
    await expect(button(body)).toBeVisible();
    expect(store.team(id).handbook).toBe(after);
  }
});

test('the handbook merges independent edits and lets the user resolve a conflict without losing their draft', async ({ page, gate }) => {
  const { id, store } = await setup(page, gate, { timed: false });
  const first = '- First\n+ Second';
  store.updateTeam(id, { handbook: first });
  await page.reload();
  await teamTool(page, 'Handbook');
  const panel = page.getByRole('complementary', { name: 'Handbook' });
  const button = name => panel.getByRole('button', { name, exact: true });
  const draft = panel.getByRole('textbox');
  await button('Edit entry 2').click();
  await draft.fill('Different');
  store.updateTeam(id, { handbook: '- Other\n' + first });
  await button('Save').click();
  await expect(button('Different')).toBeVisible();
  expect(store.team(id).handbook).toBe('- Other\n- First\n+ Different');
  await button('Edit entry 3').click();
  await draft.fill('My note');
  const latest = '- Other\n- First\n+ Updated elsewhere';
  store.updateTeam(id, { handbook: latest });
  await button('Save').click();
  await expect(panel.getByRole('alert')).toContainText('Nothing was saved');
  await expect(draft).toHaveValue('My note');
  expect(store.team(id).handbook).toBe(latest);
  await button('Edit latest text alongside draft').click();
  await expect(draft).toHaveValue(latest);
  await expect(panel.getByText('My note', { exact: true })).toBeVisible();
  await draft.fill(latest + '\n- My note');
  await button('Save').click();
  await expect(button('My note')).toBeVisible();
  expect(store.team(id).handbook).toBe(latest + '\n- My note');
});

for (const width of [390, 1024]) test(`the tasks are a sheet at ${width}px that closes with the choice`, async ({ page, gate }) => {
  const { tasks } = await setup(page, gate, { width, height: 844 });
  await button(page, 'Tasks').click();
  const sheet = page.getByRole('dialog', { name: 'Tasks' });
  await expect(sheet).toBeVisible();
  const { x, width: wide } = await sheet.boundingBox();
  expect([x + wide, wide]).toEqual([width, width === 390 ? 390 : 380]);
  // Escape first clears the search, then closes the sheet.
  const find = sheet.getByRole('searchbox');
  await find.fill('refunds');
  await expect(sheet.locator('[data-task]')).toHaveCount(1);
  await find.press('Escape');
  await expect(find).toHaveValue('');
  await expect(find).toBeFocused();
  await expect(sheet).toBeVisible();
  await find.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(button(page, 'Tasks')).toBeFocused();
  await button(page, 'Tasks').click();
  await sheet.locator(`[data-task="${tasks[0].task.number}"]`).click();
  await expect(sheet).toHaveCount(0);
  await expect(button(page, 'Tasks')).toBeFocused();
  await strip(page).getByRole('button', { name: 'Show steps' }).click();
  await expect(strip(page).getByRole('listitem')).toHaveCount(3);
  await expect(strip(page).getByRole('button', { name: 'Stop task' })).toBeVisible();
  await strip(page).getByRole('button', { name: 'Show all tasks' }).click();
  await expect(strip(page)).toHaveCount(0);
});

test('phones keep every team action in reach', async ({ page, gate }) => {
  const { store, id } = await setup(page, gate, { width: 390, height: 844 });
  await expect(button(page, 'Backlog')).toHaveCount(0);
  const more = page.getByRole('button', { name: 'More team actions' });
  await more.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('menuitem')).toHaveText(['Backlog', 'Handbook', 'Simple modeOn', 'Resume team', 'Team settings', 'Search']);
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Backlog' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
  await teamTool(page, 'Simple mode');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('gate-simple-mode'))).toBe('false');
  await teamTool(page, 'Resume team');
  await expect.poll(() => store.team(id).paused).toBe(false);
  await teamTool(page, 'Search');
  await expect(page.getByRole('dialog', { name: /Search/ })).toBeVisible();
  await page.keyboard.press('Escape');
  await teamTool(page, 'Handbook');
  await expect(page.getByRole('dialog', { name: 'Handbook' })).toBeVisible();
});

for (const width of [390, 1024, 1440]) test(`messages, question and composer line up at ${width}px`, async ({ page, gate }) => {
  const { store, id, mira, tasks, changed } = await setup(page, gate, { width, height: 844, messages: 30 });
  store.addMessage({ teamId: id, taskId: tasks[0].task.id, from: mira.id, kind: 'question', text: 'Keep the old rule?', payload: { open: true, options: ['Yes', 'No'] } });
  await changed();
  await expect(page.getByRole('region', { name: 'Questions needing your answer' })).toBeVisible();
  const edges = async (scrollbar) => {
    // Browsers in tests hide the scrollbar. Reserve its place like a desktop with a visible one.
    await page.addStyleTag({ content: `.team-scroller { border-right: 0; } .team-scroller::-webkit-scrollbar { width: ${scrollbar}px; }` });
    await page.waitForTimeout(200);
    return page.evaluate(() => {
      const log = document.querySelector('[role=log]'), style = getComputedStyle(log), { left, right } = log.getBoundingClientRect();
      const inner = [left + parseFloat(style.paddingLeft), right - parseFloat(style.paddingRight)];
      return [inner, ...['.question-dock', '.team-compose'].map((name) => { const box = document.querySelector(name).getBoundingClientRect(); return [box.left, box.right]; })];
    });
  };
  for (const scrollbar of [0, 15]) {
    const [log, dock, compose] = await edges(scrollbar);
    for (const box of [dock, compose]) box.forEach((edge, side) => expect(Math.abs(edge - log[side])).toBeLessThanOrEqual(0.6));
    expect(log[1] - log[0]).toBeLessThanOrEqual(720);
  }
  // The chat says that there is a question, the box below has it. Folded away, the text is in the chat.
  const row = page.getByRole('log').locator('[data-kind="question"]');
  await expect(row).toHaveText(/Mira asked you a question · answer below/);
  await page.getByRole('button', { name: 'Collapse questions' }).click();
  await expect(row).toContainText('Keep the old rule?');
});

test('150 tasks stay quick to open, search and scroll while messages keep coming', async ({ page, gate }) => {
  test.setTimeout(60_000);
  const { say, changed, tasks } = await setup(page, gate, { finished: 146, open: 6, messages: 60, timed: false });
  const panel = tasksPanel(page);
  await page.evaluate(() => {
    window.slow = [];
    const frame = (last) => requestAnimationFrame((now) => { window.slow.push(now - last); frame(now); });
    frame(performance.now());
  });
  let running = true;
  const talk = (async () => { for (let n = 0; running; n++) { say(`Live ${n}`, { taskId: tasks[1].task.id }); await changed(); await page.waitForTimeout(150); } })();
  const took = async (work) => { const start = Date.now(); await work(); return Date.now() - start; };
  const times = {};
  times.open = await took(async () => { await button(page, 'Tasks').click(); await expect(panel.locator('[data-task]').first()).toBeVisible(); });
  const find = panel.getByRole('searchbox');
  times.search = await took(async () => { await find.pressSequentially('old work 14'); await expect(panel.locator('[data-task]').first()).toContainText('Old work 14'); });
  await find.fill('');
  for (let n = 146 - 8; n > 0; n -= 30) await panel.getByRole('button', { name: /^Show \d+ more/ }).click();
  await expect(panel.getByRole('region', { name: 'Finished' }).locator('[data-task]')).toHaveCount(146);
  // New messages must not draw the rows again.
  await page.evaluate(() => {
    window.redrawn = 0;
    new MutationObserver((records) => { window.redrawn += records.length; }).observe(document.querySelector('.task-list'), { subtree: true, childList: true, characterData: true, attributes: true });
    window.slow.length = 0;
  });
  for (let n = 0; n < 40; n++) { await panel.locator('.task-list').evaluate((element) => element.scrollBy(0, 180)); await page.waitForTimeout(25); }
  await page.waitForTimeout(800);
  running = false; await talk;
  const { redrawn, slow } = await page.evaluate(() => ({ redrawn: window.redrawn, slow: window.slow }));
  times.worstFrame = Math.round(Math.max(...slow));
  console.log(JSON.stringify(times));
  expect(redrawn).toBe(0);
  expect(times.open).toBeLessThan(1500);
  expect(times.search).toBeLessThan(2500);
  expect(times.worstFrame).toBeLessThan(400);
  await expect(page.getByRole('log')).toContainText('Live 5');
});
