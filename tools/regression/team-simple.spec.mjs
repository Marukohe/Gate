import { expect } from 'playwright/test';
import { test } from './gate.mjs';
import { chooseTask, teamTool } from './team-tools.mjs';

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
      // Writing straight to the store emits no WebSocket team event, and an empty team list does not poll.
      await page.reload();
      await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: new RegExp('^' + name) }).click();
      await expect(chat(page)).toBeVisible();
    } };
}
const chat = (page) => page.getByRole('log', { name: 'Group messages' });
const row = (page, { id }) => chat(page).locator(`article[data-message-id="${id}"]`);
const lines = (page) => chat(page).locator('article[data-line]');
// A phone has the switch in a menu, so the state is read where the browser keeps it.
const switchMode = (page) => teamTool(page, 'Simple mode');
const expectMode = (page, on) => expect.poll(() => page.evaluate(() => localStorage.getItem('gate-simple-mode'))).toBe(on);
// Another page may have changed the mode, so the test page starts again with it.
async function startSimple(page, gate) {
  expect((await page.request.put(gate.origin + '/api/preferences/simple-mode', { headers: { Origin: gate.origin }, data: { enabled: true } })).ok()).toBe(true);
  await page.reload();
}

test('a group question stays folded as each answer for the user arrives', async ({ page, gate }) => {
  await gate.open(page);
  const { id, store, members, say, open, refresh } = await team(page, gate);
  store.addMember(id, { handle: 'Ari', role: 'developer', duty: 'Demo', serverId: gate.serverUrl.split('/').at(-1), cwd: '/repo' });
  await startSimple(page, gate);
  const request = say('user', 'message', 'Hello everyone');
  const asked = [members.kai, members.rae, members.tess].map(id => ({ id }));
  const question = say('mira', 'ask', 'Introduce yourselves.', { payload: { forUser: true, asked, open: true } });
  await open();
  const summary = lines(page).locator('summary');
  await expect(summary).toHaveText('Mira asked Kai, Rae and Tess');
  await expect(summary.locator('.team-avatar')).toHaveCount(4);
  const top = () => summary.evaluate(el => el.getBoundingClientRect().top);
  const before = await top();
  const replies = [];
  for (const { id: from } of [asked[2], asked[0], asked[1]]) {
    const text = 'Greeting ' + (replies.length + 1);
    const answer = say(from, 'answer', text, { to: 'mira', payload: { forUser: true, replyTo: question.id } });
    replies.push(answer);
    store.updateMessage(question.id, { payload: { forUser: true, open: replies.length !== 3,
      asked: asked.map(entry => ({ ...entry, answer: replies.find(m => m.from === entry.id)?.text })) } });
    await refresh();
    await expect(row(page, answer)).toBeInViewport();
    await expect(row(page, answer).locator('header').getByText('Mira', { exact: true })).toHaveCount(0);
    await expect(summary).toHaveText('Mira asked Kai, Rae and Tess');
    expect(Math.abs(await top() - before)).toBeLessThan(2);
    await expect(page.locator('.team-row[aria-current="page"]')).toContainText(text);
  }
  const last = say('mira', 'message', 'Welcome!');
  await refresh();
  await expect(row(page, last)).toBeVisible();
  const ids = [request, question, ...replies, last].map(m => m.id);
  const order = () => chat(page).locator('article[data-message-id]').evaluateAll(rows => rows.map(el => Number(el.dataset.messageId)));
  expect(await order()).toEqual(ids);
  await switchMode(page);
  await expect(lines(page)).toHaveCount(0);
  await expect(row(page, question)).toContainText('Introduce yourselves.');
  await expect(row(page, replies[0]).locator('header').getByText('Mira', { exact: true })).toBeVisible();
  expect(await order()).toEqual(ids);
  await switchMode(page);
  await expect(summary).toHaveText('Mira asked Kai, Rae and Tess');
  expect(await order()).toEqual(ids);
});

test('a private note with the first answer keeps all three recipients on the question line', async ({ page, gate }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gate.open(page);
  await page.goto(gate.origin);
  const { id, store, members, say, open, refresh } = await team(page, gate);
  store.addMember(id, { handle: 'Ari', role: 'developer', duty: 'Demo', serverId: gate.serverUrl.split('/').at(-1), cwd: '/repo' });
  await startSimple(page, gate);
  say('user', 'message', 'Hello everyone');
  const asked = [members.kai, members.rae, members.tess].map(id => ({ id }));
  const question = say('mira', 'ask', 'Say hello.', { payload: { forUser: true, asked, open: true } });
  await open();
  const summary = lines(page).locator('summary');
  const names = 'Mira asked Kai, Rae and Tess';
  await expect(summary).toHaveText(names);
  const faces = () => summary.locator('.team-avatar').evaluateAll(nodes => nodes.map(node => node.dataset.figure));
  const before = await faces();
  expect(before).toHaveLength(4);

  // The engine writes actions before the member's answer in the same turn.
  const note = say('kai', 'notify', 'A private note.', { to: 'mira' });
  const answer = say('kai', 'answer', 'Hello!', { to: 'mira', payload: { forUser: true, replyTo: question.id } });
  await refresh();
  await expect(row(page, answer)).toBeInViewport();
  await expect(summary).toHaveText(names);
  expect(await faces()).toEqual(before);
  await expect(row(page, note)).toBeHidden();
  await summary.click();
  await expect(row(page, note)).toBeVisible();
});

test('loading the question from an older page keeps the answer visible', async ({ page, gate }) => {
  await gate.open(page);
  const { members, say, open } = await team(page, gate);
  await startSimple(page, gate);
  const asked = [members.kai, members.rae, members.tess].map(id => ({ id }));
  const question = say('mira', 'ask', 'Hello?', { payload: { forUser: true, asked } });
  const answer = say('kai', 'answer', 'Hello!', { to: 'mira', payload: { forUser: true, replyTo: question.id } });
  for (let n = 0; n < 199; n++) say('user', 'message', `Row ${n}`);
  await open();
  await expect(row(page, answer)).toContainText('Hello!');
  await expect(row(page, question)).toHaveCount(0);
  await page.getByRole('button', { name: 'Show earlier messages', exact: true }).click();
  await expect(lines(page).locator('summary')).toHaveText('Mira asked everyone');
  await expect(row(page, answer)).toContainText('Hello!');
});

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
  await expectMode(page, 'false');

  await switchMode(page);
  await expectMode(page, 'true');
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
  await expect(summary).toHaveText(/^Kai and Rae went 2 rounds on Refund API · Approved$/);
  expect(await summary.locator('.team-avatar').evaluateAll((all) => all.map(({ dataset }) => dataset.figure))).toEqual(['developer', 'reviewer']);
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
  await switchMode(page);
  await expect(chat(page).locator('article')).toHaveCount(Object.keys(said).length + 1);
  await expect(row(page, said.blocked)).toContainText('Was stuck');
  await switchMode(page);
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
        await switchMode(page);
        await expectMode(page, pressed);
        await page.waitForTimeout(150);
        expect(Math.abs(await at(shown[n]) - before), `${width}px, request ${n}, simple ${pressed}`).toBeLessThan(2);
        await expect(row(page, shown[n])).toBeInViewport();
      }
    }
    // At the end it stays at the end.
    await chat(page).evaluate((log) => { log.parentElement.scrollTop = log.parentElement.scrollHeight; });
    await expect(chat(page).getByText('Request 39.')).toBeInViewport();
    for (let n = 0; n < 2; n++) {
      await switchMode(page);
      await expect.poll(() => chat(page).evaluate((log) => { const el = log.parentElement; return el.scrollHeight - el.scrollTop - el.clientHeight; })).toBeLessThan(2);
    }
    // Everything in simple mode is one row for each request and one for its work.
    await switchMode(page);
    await expect(chat(page).locator('article')).toHaveCount(80);
    await switchMode(page);
    await expect(chat(page).locator('article')).toHaveCount(160);
  }
});

test('switching the mode inside a long log keeps the log in view and comes back to the same line', async ({ page, gate }) => {
  test.setTimeout(60_000);
  await gate.open(page);
  const { say, item, open } = await team(page, gate);
  for (let n = 1; n < 13; n++) say('mira', 'message', `Before ${n}.`);
  const log = Array.from({ length: 150 }, (_, n) => `log line ${n}`).join('\n');
  const long = say('mira', 'message', `The log:\n\n\`\`\`\n${log}\n\`\`\`\n\n${Array.from({ length: 12 }, (_, n) => `Paragraph ${n} after the log. ${'More words follow here. '.repeat(12)}`).join('\n\n')}`);
  const work = item('api', 'Refund API');
  const done = say('kai', 'done', 'Finished.', { to: 'rae', itemId: work, payload: { summary: Array.from({ length: 60 }, (_, n) => `Result part ${n}.`).join('\n\n') } });
  for (let n = 0; n < 25; n++) say('mira', 'message', `After ${n}.`);
  const scroll = (id, by) => chat(page).evaluate((element, [id, by]) => {
    const scroller = element.parentElement;
    scroller.scrollTop += element.querySelector(`[data-message-id="${id}"]`).getBoundingClientRect().top - scroller.getBoundingClientRect().top + by;
  }, [id, by]);
  const at = (locator) => locator.evaluate((element) => element.getBoundingClientRect().top - element.closest('.team-scroller').getBoundingClientRect().top);
  const change = async (pressed) => { await switchMode(page); await expectMode(page, pressed); await page.waitForTimeout(300); };
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    if (width === 390) await page.goto(gate.origin);
    await open();
    await scroll(long.id, 0);
    await expect(row(page, long)).not.toHaveAttribute('data-light');
    await page.waitForTimeout(500);
    // In the middle of the log.
    await scroll(long.id, 1000);
    await page.waitForTimeout(300);
    const before = await at(row(page, long));
    expect(Math.abs(before + 1000), `${width}px`).toBeLessThan(2);
    await change('true');
    await expect(row(page, long).locator('summary', { hasText: 'Log, 150 lines' })).toBeInViewport({ ratio: 1 });
    await change('false');
    expect(Math.abs(await at(row(page, long)) - before), `${width}px, back in the log`).toBeLessThan(2);
    // In the text after it, the same paragraph stays.
    const paragraph = row(page, long).locator('p').filter({ hasText: 'Paragraph 6 after' });
    await scroll(long.id, await at(paragraph) - before + 20);
    await page.waitForTimeout(300);
    const text = await at(paragraph);
    expect(text).toBeLessThan(0);
    for (const pressed of ['true', 'false']) {
      await change(pressed);
      expect(Math.abs(await at(paragraph) - text), `${width}px, paragraph, simple ${pressed}`).toBeLessThan(2);
    }
    // In opened details that simple mode folds away, and back to the same spot with them still open.
    await scroll(done.id, 0);
    await expect(row(page, done)).not.toHaveAttribute('data-light');
    await row(page, done).getByText('Full result', { exact: true }).click();
    await expect(row(page, done).locator('p').filter({ hasText: 'Result part 40.' })).toBeAttached();
    await scroll(done.id, 1200);
    await page.waitForTimeout(300);
    const inside = await at(row(page, done));
    await change('true');
    await expect(lines(page).filter({ hasText: 'Kai finished Refund API' })).toBeInViewport();
    await change('false');
    expect(Math.abs(await at(row(page, done)) - inside), `${width}px, back in the details`).toBeLessThan(2);
  }
});

for (const [width, count, scroll] of [[1440, 39, 1000], [1440, 38, 1000], [390, 70, 1000], [390, 70, 2200]]) {
  test(`a long log next to the end stays in view when the mode changes, ${width}px, ${count} before it, ${scroll}px down`, async ({ page, gate }) => {
    await gate.open(page);
    await page.setViewportSize({ width, height: 900 });
    await page.goto(gate.origin);
    const { say, open, refresh } = await team(page, gate);
    for (let n = 0; n < count; n++) say('user', 'message', `Before ${n}.`, { to: 'mira' });
    const long = say('mira', 'message', `Results:\n\n\`\`\`text\n${Array.from({ length: 150 }, (_, n) => `log line ${n}`).join('\n')}\n\`\`\``);
    say('user', 'message', 'Thanks.', { to: 'mira' });
    await open();
    await expect(chat(page).getByText('Thanks.')).toBeInViewport();
    const at = () => row(page, long).evaluate((element) => element.getBoundingClientRect().top - element.closest('.team-scroller').getBoundingClientRect().top);
    await expect(row(page, long)).not.toHaveAttribute('data-light');
    const move = await at() + scroll;
    await chat(page).evaluate((log, move) => { log.parentElement.scrollTop += move; }, move);
    await page.waitForTimeout(600);
    const before = await at(), folded = row(page, long).locator('summary', { hasText: 'Log, 150 lines' });
    expect(Math.abs(before + scroll)).toBeLessThan(2);
    for (let round = 0; round < 2; round++) {
      await switchMode(page);
      await expect(folded).toBeInViewport({ ratio: 1 });
      await page.waitForTimeout(1200); // Every height near the view is known by now.
      await expect(folded).toBeInViewport({ ratio: 1 });
      await switchMode(page);
      await expectMode(page, 'false');
      await page.waitForTimeout(1200);
      expect(Math.abs(await at() - before), `round ${round}`).toBeLessThan(2);
    }
    // A new message at the end is followed, and switching back still finds the place in the log.
    await switchMode(page);
    await expect(folded).toBeInViewport({ ratio: 1 });
    await page.waitForTimeout(600);
    say('mira', 'message', 'One more thing.');
    await refresh();
    await expect(chat(page).getByText('One more thing.')).toBeInViewport();
    await switchMode(page);
    await page.waitForTimeout(600);
    expect(Math.abs(await at() - before)).toBeLessThan(2);
    // Opening the log in simple mode does not move its heading.
    await switchMode(page);
    await expect(folded).toBeInViewport({ ratio: 1 });
    await page.waitForTimeout(600);
    const heading = await at();
    await folded.click();
    await expect(row(page, long).getByText('log line 3', { exact: false }).first()).toBeVisible();
    await page.waitForTimeout(300);
    expect(Math.abs(await at() - heading)).toBeLessThan(2);
  });
}

test('an opened line stays open in its place when newer work arrives', async ({ page, gate }) => {
  await gate.open(page);
  await startSimple(page, gate);
  const { say, item, open, refresh } = await team(page, gate);
  const finish = (n) => say('kai', 'done', `Report of part ${n}.`, { to: 'rae', itemId: item(`w${n}`, `Part ${n}`) });
  say('user', 'message', 'Start.', { to: 'mira' });
  for (let n = 1; n <= 3; n++) finish(n);
  await open();
  const first = lines(page).filter({ hasText: 'Kai finished Part 1' }).first();
  await first.locator('summary').first().click();
  const report = chat(page).locator('p').filter({ hasText: 'Report of part 1.' });
  await expect(report).toBeVisible();
  const before = await report.evaluate((element) => element.getBoundingClientRect().top);
  for (let n = 4; n <= 6; n++) {
    finish(n);
    await refresh();
    await expect(lines(page).filter({ hasText: `Kai finished Part ${n}` })).toBeVisible();
    await expect(report).toBeVisible();
    expect(await report.evaluate((element) => element.getBoundingClientRect().top)).toBe(before);
  }
  await expect(lines(page).nth(1).locator('summary').first()).toHaveText('2 more');
  // Closing it leaves the line where it is.
  await first.locator('summary').first().click();
  await expect(report).toBeHidden();
  await expect(first).toBeVisible();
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
  const busyLine = page.getByRole('button', { name: '4 working', exact: true }), now = page.getByRole('list', { name: 'Working now' });
  await expect(busyLine).toBeVisible();
  await expect(now).toHaveCount(0);
  await switchMode(page);
  await expect(now).toContainText('secret-command');
  await expect(chat(page).getByText('step 11')).toBeVisible();
  await expect(code).toHaveCount(0);
  await page.evaluate(() => localStorage.setItem('busy', '3'));
  await switchMode(page);
  await page.reload();
  await expect(now.getByRole('listitem')).toHaveCount(3);
  await expect(now).toContainText('Mira is running tests');
  await expect(now).not.toContainText('secret-command');
});

test('the faces of working members keep their distance, listed and on one line', async ({ page, gate }) => {
  await gate.open(page);
  await startSimple(page, gate);
  const store = gate.teamStore, serverId = gate.serverUrl.split('/').at(-1), handles = ['Mira', 'Kai', 'Rae', 'Tess', 'June', 'Otto'];
  const { id } = store.createTeam('Busy', 'Ship', handles.map((handle, index) => ({ handle, role: index ? 'developer' : 'lead', duty: '', serverId, cwd: '/repo' })));
  store.updateTeam(id, { paused: true });
  const members = store.members(id), task = store.createTask(id, 'Faster refunds', 40);
  store.addMessage({ teamId: id, taskId: task.id, from: members[0].id, kind: 'message', text: 'Everybody is on it.', payload: {} });
  const activity = members.map(({ id: memberId }) => ({ memberId, taskId: task.id, state: 'running', serverId, sessionId: `session-${memberId}`, doing: 'editing' }));
  let shown = 6;
  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'GET' && req.path.endsWith(`/teams/${id}`)) {
      const json = res.json.bind(res);
      res.json = (body) => json({ ...body, activity: activity.slice(0, shown) });
    }
    next();
  };
  const work = async (count) => { shown = count; expect((await page.request.put(`${gate.origin}/api/teams/${id}`, { headers: { Origin: gate.origin }, data: { paused: true } })).ok()).toBe(true); };
  // As in open() above.
  await page.reload();
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Busy/ }).click();
  const folded = page.getByRole('button', { name: '6 working', exact: true }), list = page.getByRole('list', { name: 'Working now' });
  // Every circle, with its ring when it has one.
  const circles = (scope) => scope.locator('.team-avatar').evaluateAll((all) => all.map((element) => {
    const box = element.getBoundingClientRect(), ring = getComputedStyle(element, '::after');
    const out = element.dataset.active ? -parseFloat(ring.top) : 0;
    return { x: box.x + box.width / 2, left: box.left, right: box.right, top: box.top - out, bottom: box.bottom + out, width: box.width };
  }));
  for (const [width, height] of [[1440, 40], [390, 44]]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(folded).toBeVisible();
    const [above] = await circles(chat(page).locator('article').filter({ hasText: 'Everybody is on it.' }));
    const row = await circles(folded);
    expect(row).toHaveLength(6);
    expect(row[0].x).toBeCloseTo(above.x, 1);
    row.slice(1).forEach((face, index) => expect(face.left - row[index].right).toBeGreaterThanOrEqual(3.9));
    const label = await folded.getByText('6 working').evaluate((element) => ({ height: element.getBoundingClientRect().height, over: element.scrollWidth - element.clientWidth }));
    expect(label.height).toBeLessThan(24);
    expect(label.over).toBeLessThanOrEqual(0);
    expect((await folded.boundingBox()).height).toBeCloseTo(height, 1);
    await work(3);
    await expect(list.getByRole('listitem')).toHaveCount(3);
    await expect(list.locator('.team-avatar[data-active]')).toHaveCount(3);
    const faces = await circles(list);
    faces.forEach((face) => { expect(face.x).toBeCloseTo(above.x, 1); expect(face.width).toBe(24); });
    faces.slice(1).forEach((face, index) => expect(face.top - faces[index].bottom).toBeGreaterThanOrEqual(12));
    expect((await list.getByRole('button').first().boundingBox()).height).toBeCloseTo(height, 1);
    await work(6);
  }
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
  await expect(row(page, question)).toContainText('asked you a question · answer below');
  // Folding the dock away puts the whole question back into the chat.
  await dock.getByRole('button', { name: 'Collapse questions', exact: true }).click();
  await expect(row(page, question)).toContainText('Needs you');
  await expect(row(page, question).getByRole('button', { name: 'Answer', exact: true })).toBeInViewport();
  await chooseTask(page, 2);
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
  const sheet = page.getByRole('dialog', { name: 'Members' });
  // A panel the user opened stays open when the page gets narrow, with the focus inside.
  await expect(sheet).toBeVisible();
  await expect.poll(() => sheet.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  // One that was only restored does not cover the chat of a phone.
  await page.reload();
  await expect(chat(page)).toBeVisible();
  await expect(sheet).toHaveCount(0);
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(sheet).toBeVisible();
  for (let n = 0; n < 14; n++) {
    await page.keyboard.press('Tab');
    expect(await sheet.evaluate((element) => element.contains(document.activeElement)), `Tab ${n}`).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(toggle).toBeFocused();
  // Expanding a member in the sheet shows only Pause member, and closing returns focus to Members.
  await toggle.click();
  await sheet.getByRole('button', { name: /^Kai, / }).click();
  const kai = sheet.getByRole('group', { name: 'Kai', exact: true });
  await expect(kai.getByRole('button', { name: 'Pause member', exact: true })).toBeVisible();
  await expect(kai.getByRole('button', { name: 'Mention' })).toHaveCount(0);
  await expect(kai.getByRole('button', { name: 'Open session' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(toggle).toBeFocused();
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

test('user message bubbles fit short text on the right and wrap long words without horizontal overflow', async ({ page, gate }) => {
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAW0lEQVR4nO3PQQ0AMAgAse9f2gn4QDg0aN+77+wD0P88gAEGGAADDDAAAwxgAAYYgAEGMIABBmCAARhggAEYYAAGGIABBmCAARhggAEYYAAGGIABBmCAARhggAEYsAEdnQGBg5h9NwAAAABJRU5ErkJggg==',
    'base64',
  );
  await gate.open(page);
  const { id, store, members, task, say, open } = await team(page, gate, 'Bubbles');
  const task2 = store.createTask(id, 'Second task', 40);
  const directedShort = say('user', 'message', '工具机器人', { to: 'kai', taskId: task.id });
  const consecutiveShort = say('user', 'message', '好', { to: 'mira', taskId: task.id });
  say('kai', 'message', 'Got it.', { taskId: task.id });
  const withImage = store.addMessage(
    { teamId: id, taskId: task2.id, from: 'user', to: members.kai, kind: 'message', text: '看图', payload: {} },
    [{ type: 'image/png', data: pngBytes }],
  );
  const multiline = say('user', 'message', '第一行短字\n第二行稍微长一点点\n第三行', { to: 'mira', taskId: task2.id });
  const longToken = say('user', 'message',
    'https://example.com/very/long/unbreakable/url/segment/without/spaces/1234567890abcdef1234567890abcdef\nsupercalifragilisticexpialidocious_unbreakable_token_1234567890',
    { to: 'kai', taskId: task2.id });
  await open();
  await expect(row(page, withImage).getByRole('img', { name: 'Attached image 1' })).toBeVisible();

  const measure = (entry) => row(page, entry).evaluate((article) => {
    const a = article.getBoundingClientRect();
    const p = article.querySelector('p');
    const pb = p.getBoundingClientRect();
    const header = p.previousElementSibling?.getBoundingClientRect();
    const img = article.querySelector('img')?.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(p);
    const textWidth = range.getBoundingClientRect().width;
    const style = getComputedStyle(p);
    const pad = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
    return {
      articleWidth: a.width, articleRight: a.right,
      bubbleWidth: pb.width, bubbleRight: pb.right, bubbleHeight: pb.height,
      expectedMinWidth: textWidth + pad,
      headerWidth: header?.width ?? null, headerRight: header?.right ?? null,
      imgWidth: img?.width ?? null, imgRight: img?.right ?? null,
    };
  });

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    // The members open or close beside the chat just after the resize and move the column between two measurements.
    await expect(page.getByRole('complementary', { name: 'Members' })).toHaveCount(width === 1440 ? 1 : 0);
    const a = await measure(directedShort);
    const b = await measure(consecutiveShort);
    const c = await measure(withImage);
    const d = await measure(multiline);
    const e = await measure(longToken);

    // Short bubbles shrink to fit their text rather than stretching to the header or image width.
    expect(a.headerWidth, `width=${width} directed header`).toBeGreaterThan(a.bubbleWidth + 20);
    expect(Math.abs(a.bubbleWidth - a.expectedMinWidth), `width=${width} directed fit`).toBeLessThan(6);
    expect(Math.abs(a.bubbleRight - a.headerRight), `width=${width} directed right align`).toBeLessThan(1.5);

    expect(b.headerWidth, `width=${width} consecutive has no header`).toBeNull();
    expect(Math.abs(b.bubbleWidth - b.expectedMinWidth), `width=${width} consecutive fit`).toBeLessThan(6);
    expect(Math.abs(b.bubbleRight - a.bubbleRight), `width=${width} consecutive right align`).toBeLessThan(1.5);

    expect(c.imgWidth, `width=${width} image wider than short caption`).toBeGreaterThan(c.bubbleWidth + 40);
    expect(Math.abs(c.bubbleWidth - c.expectedMinWidth), `width=${width} image caption fit`).toBeLessThan(6);
    expect(Math.abs(c.bubbleRight - c.imgRight), `width=${width} image right align`).toBeLessThan(2);
    expect(Math.abs(c.bubbleRight - c.headerRight), `width=${width} image header right align`).toBeLessThan(1.5);

    expect(d.bubbleHeight, `width=${width} multiline wraps`).toBeGreaterThan(60);
    expect(Math.abs(d.bubbleRight - a.bubbleRight), `width=${width} multiline right align`).toBeLessThan(1.5);

    expect(e.bubbleWidth, `width=${width} long token respects max-w-[85%]`).toBeLessThanOrEqual(e.articleWidth * 0.85 + 2);
    expect(Math.abs(e.bubbleRight - a.bubbleRight), `width=${width} long token right align`).toBeLessThan(1.5);

    const overflow = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      log: document.querySelector('[role="log"]').scrollWidth - document.querySelector('[role="log"]').clientWidth,
    }));
    expect(overflow, `width=${width} overflow`).toEqual({ doc: 0, log: 0 });
  }
});
