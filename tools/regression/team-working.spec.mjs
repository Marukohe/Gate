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
  await expect(progress).toContainText('Two amounts were cut.');
  await expect(progress).not.toContainText('The button is fixed.');
  await expect(progress).not.toContainText('Reading first.');
  await expect(progress).not.toContainText('Said last');
  await expect(progress).not.toContainText('Active 1 min ago');
  await expect(progress).not.toContainText('secret');
  // The simplified details keep only progress, latest remark and the filled Pause button.
  await expect(kai.getByRole('button', { name: 'Pause member', exact: true })).toBeVisible();
  await expect(kai.getByRole('button', { name: 'Open session' })).toHaveCount(0);
  await expect(kai.getByRole('button', { name: 'Mention' })).toHaveCount(0);
  await expect(kai.getByRole('button', { name: 'New session' })).toHaveCount(0);
  await expect(kai).not.toContainText('developer duty');
  await expect(kai).not.toContainText('/repo');
  // One step of four is done and two are under way.
  const share = (step) => progress.locator(`.task-ring [data-step="${step}"]`).evaluate((arc) => { const [length, whole] = arc.getAttribute('stroke-dasharray').split(' ').map(Number); return length / whole; });
  expect(await share('done')).toBeCloseTo(0.25);
  expect(await share('active')).toBeCloseTo(0.5);
  expect(await place()).toEqual(before);
  expect(page.url()).toBe(url);
  // Once more keeps it open. Somebody who waits has no progress.
  await row.click();
  await expect(progress).toBeVisible();
  await working(page).getByRole('button', { name: /^Otto/ }).click();
  await expect(progress).toHaveCount(0);
  const otto = beside(page).getByRole('group', { name: 'Otto', exact: true });
  await expect(otto).toContainText('is finishing #1 first');
  await expect(otto).not.toContainText('Up next');
  await expect(beside(page).getByRole('group', { name: 'Progress' })).toHaveCount(0);
  const reads = team.state.reads;
  await page.waitForTimeout(5500);
  expect(team.state.reads).toBe(reads);
  expect(page.url()).toBe(url);
});

for (const simple of [true, false]) test(`a waiting row is not about other work of the same member, ${simple ? 'simple' : 'full'} mode`, async ({ page, gate }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const team = await busy(page, gate, { simple });
  const next = team.store.createTask(team.id, 'Timetable', 40);
  const waits = team.at('kai', { taskId: next.id, itemId: undefined, state: 'queued', doing: undefined, startedAt: undefined, note: 'is finishing #1 and will read your message next' });
  team.state.activity = [team.at('kai'), waits];
  team.state.progress = (_req, res) => res.json({ says: ['About refunds.'], changedAt: Date.now() });
  await team.open();
  const kai = sheet(page).getByRole('group', { name: 'Kai' }), progress = kai.getByRole('group', { name: 'Progress' });
  const close = () => page.keyboard.press('Escape');
  const queued = working(page).getByRole('button', { name: /^Kai is finishing #1/ });
  await queued.click();
  await expect(kai).toContainText('Up next · Timetable');
  await expect(kai).toContainText('is finishing #1');
  await page.waitForTimeout(600);
  await expect(progress).toHaveCount(0);
  await expect(kai).not.toContainText('Refunds in one step');
  expect(team.state.reads).toBe(0);
  // The work that waited has started.
  team.state.activity = [team.at('kai', { taskId: next.id, itemId: undefined, startedAt: Date.now() })];
  await team.refresh();
  await expect(progress).toContainText('Timetable');
  await close();
  // The running row is about what runs, and so is the member in the list.
  team.state.activity = [team.at('kai'), waits];
  await team.refresh();
  await working(page).getByRole('button', { name: /^Kai is (changing|working)/ }).click();
  await expect(progress).toContainText('Refunds in one step');
  await close();
  await queued.click();
  await expect(progress).toHaveCount(0);
  await sheet(page).getByRole('button', { name: /^Kai, / }).click();
  await sheet(page).getByRole('button', { name: /^Kai, / }).click();
  await expect(progress).toContainText('Refunds in one step');
});

for (const simple of [true, false]) test(`a waiting follow-up is not about the running turn of its task, ${simple ? 'simple' : 'full'} mode`, async ({ page, gate }) => {
  await page.setViewportSize({ width: 1440, height: 844 });
  const team = await busy(page, gate, { simple });
  const runs = team.at('mira', { itemId: undefined }), waits = { ...runs, state: 'queued', doing: undefined, startedAt: undefined, note: 'is finishing #1 and will read your message next' };
  team.state.activity = [runs, waits];
  team.state.progress = (_req, res) => res.json({ says: ['About the first question.'], changedAt: Date.now() });
  await team.open();
  const mira = beside(page).getByRole('group', { name: 'Mira' }), progress = mira.getByRole('group', { name: 'Progress' });
  const queued = working(page).getByRole('button', { name: /^Mira is finishing #1/ }), running = working(page).getByRole('button', { name: /^Mira is (changing|working)/ });
  await queued.click();
  await expect(mira).toContainText('Up next · Refunds in one step');
  await page.waitForTimeout(600);
  await expect(progress).toHaveCount(0);
  expect(team.state.reads).toBe(0);
  // From the running turn to the waiting one: what was shown goes and reading stops.
  await running.click();
  await expect(progress).toContainText('About the first question.');
  await queued.click();
  await expect(progress).toHaveCount(0);
  const reads = team.state.reads;
  await page.waitForTimeout(5500);
  expect(team.state.reads).toBe(reads);
  await expect(mira).not.toContainText('About the first question.');
  // The follow-up starts.
  team.state.progress = (_req, res) => res.json({ says: ['About the second question.'], changedAt: Date.now() });
  team.state.activity = [{ ...runs, startedAt: Date.now() }];
  await team.refresh();
  await expect(progress).toContainText('About the second question.');
  await expect(progress).toContainText('Just started');
});

test('from a message only a button with words leaves the chat', async ({ browser, gate }) => {
  for (const [width, hasTouch] of [[390, true], [834, true], [1440, false]]) {
    const context = await browser.newContext({ viewport: { width, height: 844 }, hasTouch }), page = await context.newPage();
    try {
      const team = await busy(page, gate, { simple: false }), name = `Harbor ${width}`;
      team.store.updateTeam(team.id, { name });
      const serverId = gate.serverUrl.split('/').at(-1), session = { serverId, sessionId: 'session-kai' };
      const add = (kind, text, extra = {}) => team.store.addMessage({ teamId: team.id, taskId: team.task.id, from: team.members.kai, to: team.members.mira, kind, text, payload: {}, ...session, ...extra });
      add('done', 'Refund page is ready.', { itemId: team.items[1], payload: { evidence: ['12 passed'] } });
      add('notify', 'The test account is locked.', { payload: { blocked: true, open: true } });
      add('system', 'is waiting for an answer inside the session.', { to: undefined });
      await page.setViewportSize({ width: 1440, height: 844 });
      await page.reload();
      await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: new RegExp(`^${name}`) }).click();
      await page.setViewportSize({ width, height: 844 });
      const links = chat(page).locator('.message-session');
      await expect(links).toHaveCount(3);
      await expect(links).toHaveText(['Open session', 'Open session', 'Open session']);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      if (hasTouch) for (const link of await links.all()) {
        await expect(link).toHaveCSS('opacity', '1');
        // What a finger reaches, and the text it must not cover.
        const { height, covered } = await link.evaluate((element) => {
          const box = element.getBoundingClientRect(), area = getComputedStyle(element, '::after');
          const top = box.top + parseFloat(area.top), bottom = box.bottom - parseFloat(area.bottom);
          return { height: bottom - top, covered: [...element.closest('article').querySelectorAll('summary, header button, p')].filter((other) => {
            const { left, right, top: from, bottom: to } = other.getBoundingClientRect();
            return left < box.right && right > box.left && from < bottom - 0.5 && to > top + 0.5;
          }).map((other) => other.textContent) };
        });
        if (/coarse/.test(await page.evaluate(() => matchMedia('(pointer: coarse)').matches ? 'coarse' : ''))) expect(height).toBeGreaterThanOrEqual(43.9);
        expect(covered).toEqual([]);
      }
      const url = page.url();
      expect((await page.request.put(gate.origin + '/api/preferences/simple-mode', { headers: { Origin: gate.origin }, data: { enabled: true } })).ok()).toBe(true);
      await page.reload();
      await expect(chat(page).getByRole('heading', { name: 'Kai is stuck' })).toBeVisible();
      await expect(links).toHaveCount(0);
      expect((await page.request.put(gate.origin + '/api/preferences/simple-mode', { headers: { Origin: gate.origin }, data: { enabled: false } })).ok()).toBe(true);
      await page.reload();
      await links.first().click();
      await expect(page).not.toHaveURL(url);
    } finally { await context.close(); }
  }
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
  const progress = beside(page).getByRole('group', { name: 'Progress' });
  const errors = [];
  page.on('pageerror', (error) => {
    // WebKit reports a request that a reload cancelled this way, also when the page handles it. Gate's own origin has no such checks to fail.
    if (!(error.stack.includes(`Fetch API cannot load ${gate.origin}/`) && error.message.endsWith('due to access control checks.'))) errors.push(error);
  });
  const start = async (answer) => {
    team.state.progress = answer;
    team.state.activity = [team.at('kai')];
    await team.open();
    await row.click();
    await expect(progress).toContainText('Working for 16 min');
  };
  // The real route knows nothing about this turn.
  await start(undefined);
  await expect(progress.getByText('Said last')).toHaveCount(0);
  await expect(progress.getByText('Has not said anything yet')).toHaveCount(0);
  await start((_req, res) => res.status(404).json({ error: 'Not found' }));
  await expect(progress.getByText('Said last')).toHaveCount(0);
  const once = team.state.reads;
  await page.waitForTimeout(5500);
  expect(team.state.reads).toBe(once); // An older Gate is not asked again.
  // Empty says with a stale timestamp shows only the quiet notice, never "Has not said anything yet".
  await start((_req, res) => res.json({ says: [], changedAt: Date.now() - 48 * minute }));
  await expect(progress).not.toContainText('Has not said anything yet');
  await expect(progress).not.toContainText('Said last');
  await expect(progress.getByText('No news for 48 min')).toHaveCSS('font-weight', '600');
  // Empty says while recent hides the remark section completely.
  await start((_req, res) => res.json({ says: [], changedAt: Date.now() }));
  await expect(progress).not.toContainText('Has not said anything yet');
  await expect(progress).not.toContainText('Active just now');
  await expect(progress).not.toContainText('No news for');

  let answer;
  await start((_req, res) => { answer = res; });
  await expect(progress.getByRole('status', { name: 'Loading what the member said last' })).toBeVisible();
  await expect.poll(() => !!answer).toBe(true);
  answer.json({ says: ['First remark.', 'Older remark.'], changedAt: Date.now() });
  await expect(progress).toContainText('First remark.');
  await expect(progress).not.toContainText('Older remark.');
  await expect(progress).not.toContainText('Active just now');
  await expect(progress).not.toContainText('Said last');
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

test('a direct session question alert opens the member session in both simple and full modes', async ({ page, gate }) => {
  await page.setViewportSize({ width: 1440, height: 844 });
  const team = await busy(page, gate, { simple: true });
  const serverId = gate.serverUrl.split('/').at(-1);
  team.store.addMessage({
    teamId: team.id, taskId: team.task.id, from: 'gate', to: 'user', kind: 'system',
    text: '@Kai is waiting for an answer inside its session. Open the session to reply.',
    payload: {}, serverId, sessionId: 'session-kai',
  });
  for (const simple of [true, false]) {
    expect((await page.request.put(gate.origin + '/api/preferences/simple-mode', { headers: { Origin: gate.origin }, data: { enabled: simple } })).ok()).toBe(true);
    await team.open();
    const alert = chat(page).locator('[data-kind="system"]').filter({ hasText: 'waiting for an answer inside its session' });
    await expect(alert).toBeVisible();
    const openSession = alert.getByRole('button', { name: 'Open session' });
    await expect(openSession).toBeVisible();
    await openSession.click();
    await expect(page).toHaveURL(new RegExp(`#session/${serverId}/session-kai$`));
  }
});

for (const [width, panel] of [[1440, beside], [390, sheet]]) test(`pausing and resuming a member works and shows errors inline at ${width}px`, async ({ page, gate }) => {
  await page.setViewportSize({ width, height: 844 });
  const team = await busy(page, gate);
  await team.open();
  if (width < 800) await page.getByRole('button', { name: /^Members/ }).click();
  await expect(panel(page)).toBeVisible();

  const row = panel(page).getByRole('button', { name: /^Rae, / });
  await row.focus();
  await page.keyboard.press('Enter');
  const group = panel(page).getByRole('group', { name: 'Rae', exact: true });
  const pauseButton = group.getByRole('button', { name: 'Pause member', exact: true });
  await expect(pauseButton).toBeVisible();
  await expect(group.getByRole('button')).toHaveCount(1);

  await page.keyboard.press('Tab');
  await expect(pauseButton).toBeFocused();
  await page.keyboard.press('Enter');
  const resumeButton = group.getByRole('button', { name: 'Resume member', exact: true });
  await expect(resumeButton).toBeVisible();
  await expect(resumeButton).toBeFocused();
  await expect(panel(page).getByRole('button', { name: 'Rae, Reviewer, Paused' })).toBeVisible();
  expect(team.store.member(team.members.rae)?.paused).toBe(true);

  await page.keyboard.press('Enter');
  await expect(pauseButton).toBeVisible();
  await expect(pauseButton).toBeFocused();
  await expect(panel(page).getByRole('button', { name: 'Rae, Reviewer, Idle' })).toBeVisible();
  expect(team.store.member(team.members.rae)?.paused).toBe(false);

  // A failure appears right above the Pause button and keeps keyboard focus on it.
  const prevBeforeApi = gate.native.beforeApi;
  gate.native.beforeApi = async (req, res, next) => {
    if (req.method === 'PUT' && req.path === `/teams/${team.id}/members/${team.members.rae}`) {
      return res.status(500).json({ error: 'Could not pause member.' });
    }
    return prevBeforeApi ? prevBeforeApi(req, res, next) : next();
  };
  await page.keyboard.press('Enter');
  await expect(group.getByRole('alert')).toHaveText('Could not pause member.');
  await expect(pauseButton).toBeFocused();
  await row.click();
  await row.click();
  await expect(group.getByRole('alert')).toHaveCount(0);
});
