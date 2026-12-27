import { expect } from 'playwright/test';
import { test } from './gate.mjs';

// A paused team with more messages than one page, of very different heights.
async function longTeam(page, gate, count = 260) {
  // Every message waits for the paused lead. Those hundreds of waiting notes below the chat are not the subject here.
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (!/\/api\/teams\/[^/]+$/.test(new URL(response.url).pathname) || !response.ok) return response;
      return new Response(JSON.stringify({ ...await response.json(), activity: [] }), { headers: { 'content-type': 'application/json' } });
    };
  });
  await gate.open(page);
  const headers = { Origin: gate.origin }, serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: { name: 'Long history', goal: 'Stay fast',
    members: ['lead', 'developer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })) } });
  const { id } = await created.json(), url = gate.origin + '/api/teams/' + id;
  expect((await page.request.put(url, { headers, data: { paused: true } })).ok()).toBe(true);
  const post = async (text) => expect((await page.request.post(url + '/messages', { headers, data: { text } })).status()).toBe(201);
  for (let n = 1; n <= count; n++) await post(`Entry ${n}.` + (n % 7 ? ` ${'Words that wrap over lines. '.repeat(n % 5 * 6)}` : `\n${'one more line\n'.repeat(n % 4 * 8)}end`));
  return { url, post, headers };
}
const chat = (page) => page.getByRole('log', { name: 'Group messages' });
const open = async (page, last) => {
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Long history/ }).click();
  await expect(chat(page).getByText(`Entry ${last}.`)).toBeInViewport();
};
const metrics = (page) => chat(page).evaluate((log) => { const el = log.parentElement; return { top: el.scrollTop, gap: el.scrollHeight - el.scrollTop - el.clientHeight, height: el.scrollHeight }; });
// The first message in view, and where it starts.
const reading = (page) => chat(page).evaluate((log) => {
  const top = log.parentElement.getBoundingClientRect().top;
  const row = [...log.querySelectorAll('[data-message-id]')].find((entry) => entry.getBoundingClientRect().bottom > top + 1);
  return { id: row.dataset.messageId, at: row.getBoundingClientRect().top - top };
});
const lightInView = (page) => chat(page).evaluate((log) => { const view = log.parentElement.getBoundingClientRect();
  return [...log.querySelectorAll('[data-light]')].filter((row) => { const box = row.getBoundingClientRect(); return box.bottom > view.top && box.top < view.bottom; }).length; });
const wait = (page, ms) => page.waitForTimeout(ms);

test('a long group chat draws only the rows near the view and keeps every message reachable', async ({ page, gate }) => {
  test.setTimeout(90_000);
  const { post } = await longTeam(page, gate);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 390) await page.goto(gate.origin);
    await open(page, 260);
    expect((await metrics(page)).gap).toBeLessThan(2);
    expect(await chat(page).locator('[data-message-id]').count()).toBe(200);
    expect(await page.evaluate(() => document.querySelectorAll('*').length)).toBeLessThan(2000);
    // Learning the real heights must not move the end of the chat.
    await wait(page, 2500);
    expect((await metrics(page)).gap).toBeLessThan(2);

    // Scrolling through the whole page never leaves an unfinished row in view, and does not jump back.
    let before = await metrics(page);
    while (before.top > 0) {
      await chat(page).evaluate((log) => { log.parentElement.scrollTop -= 700; });
      await expect.poll(() => lightInView(page)).toBe(0);
      const now = await metrics(page);
      expect(now.top).toBeLessThan(before.top);
      before = now;
    }
    expect(await page.evaluate(() => document.querySelectorAll('*').length)).toBeLessThan(2000);

    // Older messages load above the one being read.
    await expect(chat(page).getByText('Entry 61.')).toBeInViewport();
    const place = () => chat(page).getByText('Entry 61.').evaluate((el) => el.getBoundingClientRect().top);
    const at = await place();
    await page.getByRole('button', { name: 'Show earlier messages', exact: true }).click();
    await expect(chat(page).locator('[data-message-id]')).toHaveCount(260);
    expect(Math.abs(await place() - at)).toBeLessThan(45); // The button itself disappears.
    const kept = await place();
    await wait(page, 1500);
    expect(Math.abs(await place() - kept)).toBeLessThan(2);
    await expect.poll(() => lightInView(page)).toBe(0);

    // Far rows are plain text, so find in page and screen readers still meet them.
    const far = chat(page).locator('article').filter({ hasText: 'Entry 200.' });
    await expect(far).toHaveAttribute('data-light', '');
    await expect(far).toContainText('You');
    await far.evaluate((row) => row.scrollIntoView());
    await expect(chat(page).locator('article:not([data-light])').filter({ hasText: 'Entry 200.' })).toBeInViewport();
  }

  // A reader further up stays there when something arrives; a reader at the end follows.
  const before = await reading(page);
  await post('Arrived while reading.');
  await expect(chat(page).getByText('Arrived while reading.')).toHaveCount(1);
  const after = await reading(page);
  expect(after.id).toBe(before.id);
  expect(Math.abs(after.at - before.at)).toBeLessThan(2);
  await chat(page).evaluate((log) => { log.parentElement.scrollTop = log.parentElement.scrollHeight; });
  await expect(chat(page).getByText('Arrived while reading.')).toBeInViewport();
  await wait(page, 300);
  await post('Arrived at the end.');
  await expect(chat(page).getByText('Arrived at the end.')).toBeInViewport();
});

test('a new message leaves the other rows alone, and settings, selection and focus keep their place', async ({ page, gate }) => {
  test.setTimeout(60_000);
  const { post } = await longTeam(page, gate, 120);
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, 120);
  await wait(page, 2500);
  await chat(page).evaluate((log) => {
    const view = log.parentElement.getBoundingClientRect();
    window.seenRows = [...log.querySelectorAll('[data-message-id]')].filter((row) => row.getBoundingClientRect().bottom > view.top).map((row) => row.dataset.messageId);
    window.changedRows = [];
    new MutationObserver((records) => records.forEach(({ target, addedNodes }) => [target, ...addedNodes].forEach((node) => {
      const row = (node.nodeType === 1 ? node : node.parentElement)?.closest('[data-message-id]');
      if (row) window.changedRows.push(row.dataset.messageId);
    }))).observe(log, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  await post('Only this row is new.');
  await expect(chat(page).getByText('Only this row is new.')).toBeInViewport();
  await wait(page, 300);
  const { seen, changed } = await page.evaluate(() => ({ seen: window.seenRows, changed: window.changedRows }));
  expect(seen.length).toBeGreaterThan(1);
  expect(changed.length).toBeGreaterThan(0);
  expect(changed.filter((id) => seen.includes(id))).toEqual([]);

  // Nothing on the page keeps moving while the chat is idle.
  expect(await page.evaluate(() => document.getAnimations().filter((entry) => entry.effect.getComputedTiming().iterations === Infinity).length)).toBe(0);

  // Text selected in one message stays selected while the view moves on.
  const row = chat(page).locator('article').filter({ hasText: 'Entry 100.' });
  await row.evaluate((el) => el.scrollIntoView());
  await expect(row).not.toHaveAttribute('data-light', '');
  await row.locator('p').first().evaluate((el) => { const range = document.createRange(); range.selectNodeContents(el); document.getSelection().removeAllRanges(); document.getSelection().addRange(range); });
  await chat(page).evaluate((log) => { log.parentElement.scrollTop = 3000; });
  await wait(page, 300);
  expect(await page.evaluate(() => document.getSelection().toString())).toContain('Entry 100.');
  await page.evaluate(() => document.getSelection().removeAllRanges());

  // Settings return to the same message.
  const before = await reading(page);
  await page.getByRole('button', { name: 'Team settings', exact: true }).click();
  const form = page.getByRole('form', { name: 'Team settings' });
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(form).toHaveCount(0);
  const after = await reading(page);
  expect(after.id).toBe(before.id);
  expect(Math.abs(after.at - before.at)).toBeLessThan(3);
});
