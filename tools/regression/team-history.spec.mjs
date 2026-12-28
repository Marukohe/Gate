import { expect } from 'playwright/test';
import { test } from './gate.mjs';

// A paused team with more messages than one page, of very different heights.
async function longTeam(page, gate, count = 260, results = []) {
  // Every message waits for the paused lead. Those hundreds of waiting notes below the chat are not the subject here.
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (!/\/api\/teams\/[^/]+$/.test(new URL(response.url).pathname) || !response.ok) return response;
      const detail = await response.json(), asked = sessionStorage.getItem('asked-question');
      // Entries that start with "Result" become a member's finished work with a long folded result.
      const messages = detail.messages?.map((message) => message.text.startsWith('Result') ? { ...message, kind: 'done', from: 'former', payload: { ...message.payload,
        summary: Array.from({ length: 80 }, (_, line) => `Detail line ${line + 1} of the full result.`).join('\n\n') } } : message);
      return new Response(JSON.stringify({ ...detail, ...messages && { messages }, activity: [], ...asked && messages && { questions: [JSON.parse(asked)] } }), { headers: { 'content-type': 'application/json' } });
    };
  });
  await gate.open(page);
  const headers = { Origin: gate.origin }, serverId = gate.serverUrl.split('/').at(-1);
  const created = await page.request.post(gate.origin + '/api/teams', { headers, data: { name: 'Long history', goal: 'Stay fast',
    members: ['lead', 'developer'].map(role => ({ handle: role, role, duty: '', serverId, cwd: '/repo' })) } });
  const { id } = await created.json(), url = gate.origin + '/api/teams/' + id;
  expect((await page.request.put(url, { headers, data: { paused: true } })).ok()).toBe(true);
  const post = async (text) => expect((await page.request.post(url + '/messages', { headers, data: { text } })).status()).toBe(201);
  for (let n = 1; n <= count; n++) await post(results.includes(n) ? `Result ${n}.` : `Entry ${n}.` + (n % 7 ? ` ${'Words that wrap over lines. '.repeat(n % 5 * 6)}` : `\n${'one more line\n'.repeat(n % 4 * 8)}end`));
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

test('what is read stays exactly where it first appeared while other rows are measured', async ({ page, gate }) => {
  test.setTimeout(150_000);
  // Simple mode folds the finished work near the end into one line, so it needs many rows there that the full chat had not drawn.
  const { post } = await longTeam(page, gate, 230, Array.from({ length: 34 }, (_, n) => n + 196));
  await page.setViewportSize({ width: 1280, height: 900 });
  // Row heights with fractions, less than estimated, and every frame with all rows in view.
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = '[role=log] article:not([data-light]) { line-height: 1.237 !important; } [role=log] article:not([data-light]) p { line-height: 1.237 !important; margin-bottom: 7.3px; }';
      document.head.append(style);
    });
    window.frames = [];
    const frame = () => {
      const log = document.querySelector('[role=log]'), scroller = log?.parentElement;
      if (scroller?.clientHeight && log.querySelector('[data-message-id]')) {
        const view = scroller.getBoundingClientRect(), at = {};
        for (const row of log.querySelectorAll('[data-message-id]')) {
          const box = row.getBoundingClientRect();
          if (box.bottom > view.top && box.top < view.bottom) at[row.dataset.messageId] = box.top;
        }
        window.frames.push({ height: scroller.scrollHeight, at });
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  });
  await page.goto(gate.origin);
  await open(page, 230);
  const clear = async (settled = 150) => { await wait(page, settled); await page.evaluate(() => { window.frames.length = 0; }); };
  const still = async (what) => {
    await wait(page, 2500);
    const { moved, sizes, count } = await page.evaluate(() => {
      let moved = 0, sizes = 0;
      window.frames.forEach((now, index, all) => {
        const before = all[index - 1];
        if (!before) return;
        if (now.height !== before.height) sizes++;
        for (const id in now.at) if (id in before.at) moved = Math.max(moved, Math.abs(now.at[id] - before.at[id]));
      });
      return { moved, sizes, count: window.frames.length };
    });
    expect(count, what).toBeGreaterThan(20);
    expect(moved, `${what}: movement`).toBe(0);
    expect(sizes, `${what}: changes of the scroll size`).toBeLessThanOrEqual(1);
  };
  const scroll = (by) => chat(page).evaluate((log, by) => { log.parentElement.scrollTop += by; }, by);

  await page.reload();
  await still('reload at the end');
  expect((await metrics(page)).gap).toBeLessThan(1);
  await page.reload();
  await expect(chat(page).getByText('Entry 230.')).toBeInViewport();
  await scroll(-4000);
  await clear();
  await still('reload, then further up');
  await page.setViewportSize({ width: 1000, height: 900 });
  await clear();
  await still('another width');
  await scroll(-1e6);
  await clear();
  await page.getByRole('button', { name: 'Show earlier messages', exact: true }).click();
  await expect(chat(page).locator('[data-message-id]')).toHaveCount(230);
  await clear();
  await still('earlier messages');
  await clear();
  await post('Arrived below.');
  await expect(chat(page).getByText('Arrived below.')).toHaveCount(1);
  await still('a new message while reading');
  await scroll(1e6);
  await wait(page, 500);
  await post('Arrived at the end.');
  await expect(chat(page).getByText('Arrived at the end.')).toBeInViewport();
  await clear();
  await still('a new message at the end');
  const settled = page.waitForResponse((response) => response.request().method() === 'PUT' && response.ok());
  await page.getByRole('button', { name: 'Simple mode', exact: true }).click();
  await settled;
  await clear();
  await still('the other mode');
  expect((await metrics(page)).gap).toBeLessThan(1);
  // The setting arrives late, and this browser has never seen it: the full chat must not appear first.
  // Replacing fetch works in both browsers although the service worker is active.
  await page.addInitScript(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const mode = new URL(args[0]?.url ?? args[0], location.href).pathname === '/api/monitor' && sessionStorage.getItem('monitor');
      if (mode === 'late') await new Promise((resolve) => setTimeout(resolve, 800));
      if (mode === 'hangs') await new Promise((resolve) => { window.answerMonitor = resolve; });
      return mode === 'fails' ? new Response('{"error":"Monitor failed."}', { status: 500 }) : original(...args);
    };
  });
  await page.evaluate(() => { localStorage.clear(); sessionStorage.setItem('monitor', 'late'); });
  await page.reload();
  await still('reload in simple mode');
  expect((await metrics(page)).gap).toBeLessThan(1);
  // Without an answer the chat opens in the mode seen last, so the answer that comes later moves nothing.
  const answers = async (mode) => {
    await page.evaluate((mode) => { window.frames.length = 0; sessionStorage.setItem('monitor', mode); }, mode);
  };
  for (const mode of ['fails', 'hangs']) {
    await answers(mode);
    await page.reload();
    await expect(chat(page).getByText('Arrived at the end.')).toBeInViewport({ timeout: 4000 });
    await expect(page.getByRole('main').locator('textarea')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Simple mode', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await answers('');
    await page.evaluate(() => window.answerMonitor?.());
    await expect(page.getByRole('navigation', { name: 'Server sessions' }).getByRole('button').first()).toBeVisible({ timeout: 10_000 });
    await still(`the monitor ${mode} first`);
    expect((await metrics(page)).gap).toBeLessThan(1);
  }
  // A mode that turns out to be another one keeps the end, and what is read further up.
  for (const by of [0, -6000]) {
    await answers('fails');
    await page.evaluate(() => localStorage.setItem('gate-simple-mode', 'false'));
    await page.reload();
    await expect(chat(page).getByText('Arrived at the end.')).toBeInViewport();
    await scroll(by);
    await wait(page, 100);
    // The text at the top edge is what the user reads. Labels above it differ between the modes.
    const paragraph = (known) => chat(page).evaluate((log, known) => {
      const top = log.parentElement.getBoundingClientRect().top;
      const text = [...log.querySelectorAll('article[data-message-id] p')].find((entry) => known ? entry.closest('article').dataset.messageId === known.id : entry.getBoundingClientRect().bottom > top);
      return { id: text.closest('article').dataset.messageId, at: text.getBoundingClientRect().top - top };
    }, known);
    const shown = await paragraph();
    await answers('');
    await expect(page.getByRole('button', { name: 'Simple mode', exact: true })).toHaveAttribute('aria-pressed', 'true', { timeout: 10_000 });
    await wait(page, 600);
    if (by) expect(Math.abs((await paragraph(shown)).at - shown.at)).toBeLessThan(1);
    else expect((await metrics(page)).gap).toBeLessThan(1);
  }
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

test('details opened while heights are still being learned stay where they are and stay open after a jump', async ({ page, gate }) => {
  test.setTimeout(90_000);
  const { url } = await longTeam(page, gate, 200, [199, 200]);
  await page.setViewportSize({ width: 1440, height: 900 });
  const summary = (n) => chat(page).locator('article').filter({ hasText: `Result ${n}.` }).locator('summary');
  const teams = page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Long history/ });
  // Open the result at different moments of the measuring that follows the first paint.
  for (const delay of [0, 300, 500, 700, 850, 1000]) {
    await page.goto(gate.origin);
    await page.reload(); // Forget the heights.
    await teams.click();
    await expect(summary(200)).toBeInViewport();
    await wait(page, delay);
    // locator.click() may scroll the page itself when it retries, so press the mouse where the button is.
    const box = await summary(200).boundingBox(), before = box.y;
    await page.mouse.click(box.x + 20, box.y + box.height / 2);
    await expect(chat(page).locator('article').filter({ hasText: 'Result 200.' }).locator('details').first()).toHaveAttribute('open', '');
    await wait(page, 1500);
    expect(Math.abs(await summary(200).evaluate((el) => el.getBoundingClientRect().top) - before), `opened after ${delay} ms`).toBeLessThan(3);
  }

  // A jump far away and back keeps opened details. The question is the oldest message on the page.
  const { messages } = await (await page.request.get(url)).json(), target = messages.find(({ text }) => text.startsWith('Entry 12.'));
  await page.evaluate((question) => sessionStorage.setItem('asked-question', JSON.stringify(question)), { ...target, kind: 'question', from: 'gate', payload: { open: true } });
  await page.goto(gate.origin);
  await page.reload();
  await teams.click();
  await expect(summary(200)).toBeInViewport();
  await summary(200).evaluate((el) => el.click());
  await summary(199).evaluate((el) => el.click());
  const details = (n) => chat(page).locator('article').filter({ hasText: `Result ${n}.` }).locator('details').first();
  await expect(details(199)).toHaveAttribute('open', '');
  const jump = page.getByRole('button', { name: 'View question in chat', exact: true });
  await expect(jump).toBeVisible();
  await jump.click();
  await expect(chat(page).getByText('Entry 12.')).toBeInViewport();
  await chat(page).evaluate((log) => { log.parentElement.scrollTop = log.parentElement.scrollHeight; });
  await expect(details(199)).toHaveAttribute('open', '');
  await expect(details(200)).toHaveAttribute('open', '');

  // The same after the chat is narrowed to the task of that message.
  await page.getByRole('button', { name: 'Filter by task', exact: true }).click();
  await page.getByRole('menuitem', { name: /#199 / }).click();
  await expect(chat(page).locator('article')).toHaveCount(1);
  await expect(details(199)).toHaveAttribute('open', '');
  await page.getByRole('button', { name: 'Filter by task', exact: true }).click();
  await page.getByRole('menuitem', { name: 'All tasks' }).click();
  await expect(chat(page).locator('article')).toHaveCount(200);
  await expect(details(199)).toHaveAttribute('open', '');
});

test('screen readers hear every new message once, also in a team that starts empty', async ({ page, gate }) => {
  test.setTimeout(60_000);
  await page.addInitScript(() => {
    window.heard = [];
    addEventListener('DOMContentLoaded', () => new MutationObserver((records) => records.forEach(({ addedNodes }) => addedNodes.forEach((node) => {
      const element = node.nodeType === 1 ? node : node.parentElement;
      if (element?.closest('[aria-live="polite"]') && element.closest('main[aria-label^="Team "]')) window.heard.push(node.textContent);
    }))).observe(document.body, { subtree: true, childList: true }));
  });
  const { url, post } = await longTeam(page, gate, 0);
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Long history/ }).click();
  await expect(page.getByRole('heading', { name: 'Long history' })).toBeVisible();
  const heard = () => page.evaluate(() => window.heard);
  await post('First words.');
  await expect.poll(heard).toEqual(['You: First words.']);
  // Several messages in one refresh are all read out.
  await Promise.all([post('Result one.'), post('Result two.')]);
  await expect.poll(async () => (await heard()).slice(1).sort()).toEqual(['Gate: Result one.', 'Gate: Result two.']);
  for (let n = 1; n <= 60; n++) await post(`Entry ${n}. ${'Many words here. '.repeat(20)}`);
  await expect.poll(async () => (await heard()).at(-1), { timeout: 15_000 }).toContain('Entry 60.');
  const count = (await heard()).length;
  await chat(page).evaluate((log) => { log.parentElement.scrollTop = 0; });
  await wait(page, 600);
  await chat(page).evaluate((log) => { log.parentElement.scrollTop = log.parentElement.scrollHeight; });
  await wait(page, 600);
  expect((await heard()).length).toBe(count);
  expect((await page.request.get(url)).ok()).toBe(true);
});
