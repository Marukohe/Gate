import { expect } from 'playwright/test';
import { test } from './gate.mjs';

// A paused team whose messages are written straight into the real store and read through the real routes.
async function team(page, gate, name = 'Quiet chat') {
  const store = gate.teamStore, serverId = gate.serverUrl.split('/').at(-1);
  const { id } = store.createTeam(name, 'Check the simple mode', [['Mira', 'lead'], ['Kai', 'developer'], ['Rae', 'reviewer'], ['Tess', 'tester']]
    .map(([handle, role]) => ({ handle, role, duty: `${role} duty`, serverId, cwd: '/repo' })));
  store.updateTeam(id, { paused: true });
  const members = Object.fromEntries(store.members(id).map((member) => [member.handle.toLowerCase(), member.id]));
  const task = store.createTask(id, 'Faster refunds', 40);
  const item = (key, title, status = 'done') => {
    const { id: itemId } = store.addItem(task.id, { key, title, detail: '', assigneeId: members.kai, after: [], review: true, files: false });
    store.updateItem(itemId, { status, reviewerId: members.rae });
    return itemId;
  };
  const say = (from, kind, text, { to, payload = {}, itemId, taskId = task.id } = {}) =>
    store.addMessage({ teamId: id, taskId: taskId ?? undefined, itemId, from: members[from] ?? from, to: members[to] ?? to, kind, text, payload });
  const url = gate.origin + '/api/teams/' + id, headers = { Origin: gate.origin };
  return { id, store, members, task, item, say, url, headers,
    // Writing to the store sends no event. A change to the team does.
    refresh: async () => expect((await page.request.put(url, { headers, data: { paused: true } })).ok()).toBe(true),
    open: async () => {
      await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: new RegExp('^' + name) }).click();
      await expect(chat(page)).toBeVisible();
    } };
}
const chat = (page) => page.getByRole('log', { name: 'Group messages' });
const row = (page, { id }) => chat(page).locator(`article[data-message-id="${id}"]`);
const lines = (page) => chat(page).locator('article[data-line]');
const mode = (page) => page.getByRole('button', { name: 'Simple mode', exact: true });
// Another page may have changed the mode, so the test page starts again with it.
async function startSimple(page, gate) {
  expect((await page.request.put(gate.origin + '/api/preferences/simple-mode', { headers: { Origin: gate.origin }, data: { enabled: true } })).ok()).toBe(true);
  await page.reload();
}

test('simple mode shows what concerns the user, folds the rest into lines and hides nothing', async ({ page, gate }) => {
  await gate.open(page);
  const { say, item, open, store, refresh } = await team(page, gate);
  const api = item('api', 'Refund API'), web = item('web', 'Refund page', 'review');
  const said = {
    request: say('user', 'message', 'Refunds take too long.', { to: 'mira' }),
    plan: say('mira', 'plan', 'Two parts, then a check.', { payload: { items: [api, web], understanding: 'Hidden understanding' } }),
    branch: say('gate', 'system', 'Created branch team/1-refunds in /repo'),
    handed: say('gate', 'handoff', 'Refund API', { to: 'kai', itemId: api }),
    ask: say('kai', 'ask', 'Which queue do refunds use?', { to: 'rae' }),
    answer: say('rae', 'answer', 'The refunds queue.', { to: 'kai' }),
    done: say('kai', 'done', 'npm run build finished in dist/refund.js', { to: 'rae', itemId: api, payload: { evidence: ['npm test: 12 passed'] } }),
    returned: say('rae', 'reject', 'One case is missing.', { to: 'kai', itemId: api, payload: { round: 1, reasons: ['src/refund.ts:12 ignores coupons'] } }),
    again: say('kai', 'done', 'Coupons work too.', { to: 'rae', itemId: api }),
    approved: say('rae', 'approve', 'All cases pass.', { to: 'kai', itemId: api }),
    remark: say('mira', 'message', 'The API is ready.'),
    blocked: say('kai', 'notify', 'The test account is locked.', { to: 'mira', itemId: web, payload: { blocked: true, open: true } }),
    doubt: say('rae', 'doubt', 'Old refunds may be counted twice.', { payload: { open: true } }),
    settled: say('rae', 'doubt', 'Is the limit right?', { payload: { open: false, answer: 'Yes.' } }),
    failure: say('tess', 'reject', 'The page shows a wrong amount.', { payload: { acceptance: true, reasons: ['charge.ts:40'] } }),
    decide: say('gate', 'message', '@Kai could not finish this turn. @Mira will decide.', { to: 'mira' }),
    warning: say('gate', 'system', 'Your own checkout in /repo changed while @Kai worked.'),
    unknown: say('mira', 'message', 'Placeholder'),
    report: say('mira', 'report', 'Refunds now take one minute.', { to: 'user', payload: { evidence: ['Checked one'], unverified: ['Old browsers'] } }),
  };
  await open();
  await expect(chat(page).locator('article')).toHaveCount(Object.keys(said).length);
  await expect(mode(page)).toHaveAttribute('aria-pressed', 'false');

  await mode(page).click();
  await expect(mode(page)).toHaveAttribute('aria-pressed', 'true');
  // The switch in Settings is the same one.
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.getByRole('switch', { name: 'Simple mode' })).toBeChecked();
  await page.keyboard.press('Escape');

  for (const key of ['request', 'plan', 'remark', 'unknown', 'report']) await expect(row(page, said[key]), key).toContainText(said[key].text);
  for (const [key, title, tone] of [['blocked', 'Kai is stuck', 'bad'], ['doubt', 'Rae raised a concern', 'bad'], ['failure', 'Final check found a problem', 'bad'],
    ['decide', 'The lead needs to decide', 'bad'], ['warning', 'Your checkout changed', 'calm']]) {
    await expect(row(page, said[key]).getByRole('heading', { name: title }), key).toBeVisible();
    await expect(row(page, said[key]), key).toHaveAttribute('data-alert', tone);
  }
  await expect(lines(page)).toHaveCount(2);
  const work = lines(page).first(), summary = work.locator('summary');
  await expect(summary).toHaveText(/^KRKai and Rae went 2 rounds on Refund API · Approved$/);
  await expect(lines(page).nth(1).locator('summary')).toContainText('A concern was settled');
  // Gate's own notes and the steps are in the details of the plan.
  await expect(row(page, said.plan).locator('summary').first()).toHaveText('2 steps, 1 done');
  await expect(row(page, said.report).locator('summary').first()).toHaveText('Details · 1 not checked');
  for (const hidden of ['npm run build', 'Hidden understanding', 'charge.ts:40', 'Created branch']) await expect(chat(page).getByText(hidden, { exact: false }).filter({ visible: true }), hidden).toHaveCount(0);

  // One click shows the original messages with everything they had.
  await summary.click();
  await expect(work.getByText('npm run build finished in dist/refund.js')).toBeVisible();
  await expect(work.getByText('src/refund.ts:12 ignores coupons')).toBeVisible();
  await expect(work.getByText('Which queue do refunds use?')).toBeVisible();
  await expect(work.locator('article')).toHaveCount(7);
  // It stays open when the team goes on, and when the mode changes there and back.
  store.updateMessage(said.blocked.id, { payload: { blocked: true, open: false } });
  say('mira', 'message', 'Go on.');
  await refresh();
  await expect(row(page, said.blocked).getByRole('heading', { name: 'Kai was stuck, sorted out' })).toBeVisible();
  await expect(row(page, said.blocked)).toHaveAttribute('data-alert', 'calm');
  await expect(work.getByText('npm run build finished in dist/refund.js')).toBeVisible();
  await mode(page).click();
  await expect(chat(page).locator('article')).toHaveCount(Object.keys(said).length + 1);
  await expect(row(page, said.blocked)).toContainText('Was stuck');
  await mode(page).click();
  await expect(work.getByText('npm run build finished in dist/refund.js')).toBeVisible();
});

test('a final check is only called passed when all of its approvals are known', async ({ page, gate }) => {
  await gate.open(page);
  await startSimple(page, gate);
  const old = await team(page, gate, 'Cut history');
  const check = { acceptance: true, check: 1 };
  old.say('gate', 'handoff', 'Final check', { to: 'tess', payload: check });
  old.say('gate', 'handoff', 'Final check', { to: 'rae', payload: check });
  old.say('user', 'message', 'How is it going?', { to: 'mira' });
  const one = old.say('rae', 'approve', 'Works for me.', { payload: check });
  for (let n = 0; n < 198; n++) old.say('user', 'message', `Row ${n}`, { taskId: null });
  await old.open();
  await expect(chat(page).locator('article')).toHaveCount(200);
  await expect(row(page, one)).toContainText('Rae approved the final check');
  await expect(chat(page)).not.toContainText('Final check passed');
  await page.getByRole('button', { name: 'Show earlier messages', exact: true }).click();
  await expect(row(page, one)).toContainText('Rae approved, 1 of 2 final checks');
  await expect(chat(page)).not.toContainText('Final check passed');
  // The second approval completes it.
  const two = old.say('tess', 'approve', 'Works here too.', { payload: check });
  await old.refresh();
  await expect(row(page, two)).toContainText('Final check passed');
  await expect(row(page, one)).not.toContainText('Final check passed');
});

test('switching the mode keeps the reading position, also far up in a long chat', async ({ page, gate }) => {
  test.setTimeout(60_000);
  await gate.open(page);
  const { say, item, open } = await team(page, gate);
  const shown = [];
  for (let n = 0; n < 40; n++) {
    const work = item(`w${n}`, `Part ${n}`);
    shown.push(say('user', 'message', `Request ${n}. ${'Words that wrap over lines. '.repeat(n % 4 * 6)}`, { to: 'mira' }));
    say('gate', 'handoff', `Part ${n}`, { to: 'kai', itemId: work });
    say('kai', 'done', `Done ${n}. ${'A long account of the work. '.repeat(n % 3 * 10)}`, { to: 'rae', itemId: work, payload: { evidence: ['one', 'two'] } });
    say('rae', 'approve', `Fine ${n}.`, { to: 'kai', itemId: work });
  }
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    if (width === 390) await page.goto(gate.origin);
    await open();
    await expect(chat(page).getByText('Request 39.')).toBeInViewport();
    const at = (message) => row(page, message).evaluate((element) => element.getBoundingClientRect().top - element.closest('.team-scroller').getBoundingClientRect().top);
    for (const n of [31, 12, 3]) {
      await chat(page).evaluate((log, id) => { log.querySelector(`[data-message-id="${id}"]`).scrollIntoView(); log.parentElement.scrollTop -= 90; }, shown[n].id);
      await expect(row(page, shown[n])).not.toHaveAttribute('data-light');
      await page.waitForTimeout(300);
      const before = await at(shown[n]);
      for (const pressed of ['true', 'false']) {
        await mode(page).click();
        await expect(mode(page)).toHaveAttribute('aria-pressed', pressed);
        await page.waitForTimeout(150);
        expect(Math.abs(await at(shown[n]) - before), `${width}px, request ${n}, simple ${pressed}`).toBeLessThan(2);
        await expect(row(page, shown[n])).toBeInViewport();
      }
    }
    // At the end it stays at the end.
    await chat(page).evaluate((log) => { log.parentElement.scrollTop = log.parentElement.scrollHeight; });
    await expect(chat(page).getByText('Request 39.')).toBeInViewport();
    for (let n = 0; n < 2; n++) {
      await mode(page).click();
      await expect.poll(() => chat(page).evaluate((log) => { const el = log.parentElement; return el.scrollHeight - el.scrollTop - el.clientHeight; })).toBeLessThan(2);
    }
    // Everything in simple mode is one row for each request and one for its work.
    await mode(page).click();
    await expect(chat(page).locator('article')).toHaveCount(80);
    await mode(page).click();
    await expect(chat(page).locator('article')).toHaveCount(160);
  }
});

test('long logs and long runs of work fold, and several workers share one line', async ({ page, gate }) => {
  await gate.open(page);
  await startSimple(page, gate);
  const { say, item, open, members, task, id } = await team(page, gate);
  const log = Array.from({ length: 12 }, (_, n) => `[12:00:${n}] step ${n}`).join('\n');
  say('mira', 'message', `The server said:\n\n\`\`\`\n${log}\n\`\`\`\n\nand this is the fix:\n\n\`\`\`js\nfix();\n\`\`\``);
  for (let n = 0; n < 5; n++) { const work = item(`w${n}`, `Part ${n}`); say('kai', 'done', `Finished ${n}.`, { to: 'rae', itemId: work }); say('rae', 'approve', 'Fine.', { to: 'kai', itemId: work }); }
  // Four members at work, without running real turns.
  const activity = Object.values(members).map((memberId, n) => ({ memberId, taskId: task.id, state: 'running', startedAt: Date.now() - n * 60_000,
    doing: ['testing', 'editing', 'reading', undefined][n], note: 'Bash: npm run secret-command', serverId: gate.serverUrl.split('/').at(-1), sessionId: 'native' }));
  await page.addInitScript(({ activity, id }) => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (new URL(response.url).pathname !== `/api/teams/${id}` || !response.ok) return response;
      return new Response(JSON.stringify({ ...await response.json(), activity: activity.slice(0, Number(localStorage.getItem('busy') ?? 4)) }), { headers: { 'content-type': 'application/json' } });
    };
  }, { activity, id });
  await page.reload();
  await open();
  const code = chat(page).locator('summary', { hasText: 'Log, 12 lines' });
  await expect(code).toBeVisible();
  await expect(chat(page).getByText('fix();')).toBeVisible();
  await expect(chat(page).getByText('step 11')).toBeHidden();
  await code.click();
  await expect(chat(page).getByText('step 11')).toBeVisible();

  await expect(lines(page)).toHaveCount(4);
  const more = lines(page).first();
  await expect(more.locator('summary').first()).toHaveText('2 more');
  await more.locator('summary').first().click();
  await expect(more.locator('summary').nth(1)).toContainText('Kai finished Part 0, Rae checked it');
  await more.locator('summary').nth(1).click();
  await expect(more.getByText('Finished 0.')).toBeVisible();

  // Four at once are one line. Commands belong to full mode.
  const busyLine = page.getByRole('button', { name: '4 working', exact: true });
  await expect(busyLine).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByRole('list', { name: 'Working now' })).toHaveCount(0);
  await busyLine.click();
  const now = page.getByRole('list', { name: 'Working now' });
  await expect(now.getByRole('listitem')).toHaveCount(4);
  await expect(now).toContainText('Mira is running tests');
  await expect(now).not.toContainText('secret-command');
  await mode(page).click();
  await expect(now).toContainText('secret-command');
  await expect(chat(page).getByText('step 11')).toBeVisible();
  await expect(code).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem('busy', '3'));
  await mode(page).click();
  await page.reload();
  await expect(now.getByRole('listitem')).toHaveCount(3);
});

test('a waiting question stays in reach in simple mode, whatever task is chosen', async ({ page, gate }) => {
  await gate.open(page);
  await startSimple(page, gate);
  const { say, open, store, id, task } = await team(page, gate);
  store.createTask(id, 'Another task', 40);
  const question = say('mira', 'question', 'Release today or tomorrow?', { payload: { open: true, options: ['Today', 'Tomorrow'] } });
  for (let n = 0; n < 60; n++) say('kai', 'message', `Remark ${n} for everybody. ${'More words. '.repeat(20)}`);
  await open();
  const dock = page.getByRole('region', { name: 'Questions needing your answer' });
  await expect(dock.getByRole('button', { name: 'Today', exact: true })).toBeVisible();
  await dock.getByRole('button', { name: 'View question in chat' }).click();
  await expect(row(page, question)).toBeInViewport();
  await expect(row(page, question)).toContainText('asked you a question, answer below');
  // Folding the dock away puts the whole question back into the chat.
  await dock.getByRole('button', { name: 'Collapse questions', exact: true }).click();
  await expect(row(page, question)).toContainText('Needs you');
  await expect(row(page, question).getByRole('button', { name: 'Answer', exact: true })).toBeInViewport();
  await page.getByRole('button', { name: 'Filter by task' }).click();
  await page.getByRole('menuitem', { name: /Another task/ }).click();
  await expect(dock).toContainText('Release today or tomorrow?');
  await dock.getByRole('button', { name: 'Expand questions', exact: true }).click();
  await expect(dock).toContainText(`#${task.number}`);
  await dock.getByRole('button', { name: 'Today', exact: true }).click();
  await expect(dock).toHaveCount(0);
  expect(store.message(question.id).payload.answer).toBe('Today');
});

test('the sidebar quotes the last thing said to everybody, not what members tell each other', async ({ page, gate }) => {
  await gate.open(page);
  const { say, open, refresh } = await team(page, gate);
  say('mira', 'message', 'The **API** is ready.');
  say('kai', 'notify', 'Private detail.', { to: 'rae' });
  await refresh();
  const entry = page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Quiet chat/ });
  await expect(entry).toContainText('The API is ready.');
  await expect(entry).not.toContainText('Private detail');
  await open();
  await expect(chat(page)).toBeVisible();
  // An answered question is not quoted as if it still waited.
  say('mira', 'question', 'Ship it?', { payload: { open: false, answer: 'Yes' } });
  say('user', 'message', 'Thanks.', { to: 'mira' });
  await refresh();
  await expect(entry).toContainText('You: Thanks.');
});

test('members open beside a wide chat and in a sheet that keeps the focus on a phone', async ({ page, gate }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await gate.open(page);
  const { say, open } = await team(page, gate);
  say('kai', 'message', 'Hello.');
  await open();
  const toggle = page.getByRole('button', { name: 'Members', exact: true });
  const beside = page.getByRole('complementary', { name: 'Members' });
  await expect(beside).toBeVisible();
  await expect(beside.getByRole('listitem')).toHaveCount(4);
  await toggle.click();
  await expect(beside).toHaveCount(0);
  await page.reload();
  await expect(chat(page)).toBeVisible();
  await expect(beside).toHaveCount(0); // The choice is kept.
  await toggle.click();
  await expect(beside).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('dialog', { name: 'Members' })).toHaveCount(0);
  await toggle.focus();
  await page.keyboard.press('Enter');
  const sheet = page.getByRole('dialog', { name: 'Members' });
  await expect(sheet).toBeVisible();
  for (let n = 0; n < 14; n++) {
    await page.keyboard.press('Tab');
    expect(await sheet.evaluate((element) => element.contains(document.activeElement)), `Tab ${n}`).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(toggle).toBeFocused();
  // Mentioning somebody closes the sheet and goes on writing.
  await toggle.click();
  await sheet.getByRole('button', { name: /^Kai, / }).click();
  await sheet.getByRole('button', { name: 'Mention', exact: true }).click();
  const composer = page.getByRole('textbox', { name: 'Message the team' });
  await expect(composer).toBeFocused();
  await page.keyboard.type('hi');
  await expect(composer).toHaveValue('@Kai hi');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test('simple mode announces only what it shows, and keeps folded text for find in page', async ({ page, gate }) => {
  await gate.open(page);
  await startSimple(page, gate);
  const { say, item, open, refresh } = await team(page, gate);
  const work = item('api', 'Refund API');
  say('user', 'message', 'Start.', { to: 'mira' });
  await open();
  await expect(chat(page).getByText('Start.')).toBeVisible();
  const announced = [];
  await page.exposeFunction('announce', (text) => { announced.push(text); });
  await page.locator('[aria-live="polite"].sr-only').evaluateAll((nodes) => { for (const node of nodes) new MutationObserver((changes) => {
    for (const change of changes) for (const added of change.addedNodes) window.announce(added.textContent);
  }).observe(node, { childList: true }); });
  say('kai', 'done', 'Quiet needle in the log.', { to: 'rae', itemId: work });
  say('mira', 'message', 'The API is ready.');
  await refresh();
  await expect.poll(() => announced).toEqual(['Mira: The API is ready.']);
  const line = lines(page).first();
  await expect(line.getByText('Quiet needle')).toBeHidden();
  expect(await line.evaluate((element) => element.textContent.includes('Quiet needle'))).toBe(true);
});
