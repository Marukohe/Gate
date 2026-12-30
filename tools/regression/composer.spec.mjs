import { expect } from 'playwright/test';
import { test } from './gate.mjs';

const models = [
  { id: 'compact', model: 'compact', displayName: 'Compact', isDefault: true, defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Quick' }] },
  { id: 'large', model: 'large', displayName: 'Large model', defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Quick' }, { reasoningEffort: 'high', description: 'Thorough' }],
    serviceTiers: [{ id: 'fast', name: 'Fast', description: 'Increased usage' }] },
];

test('a chosen model survives a slow model list after returning to the conversation', async ({ page, gate }) => {
  gate.native.models = models;
  await gate.open(page);
  const model = page.getByLabel('Model', { exact: true });
  await model.click();
  await page.getByRole('option', { name: 'Large model' }).click();
  await expect(model).toHaveText('Large model');
  const conversation = page.url();
  await page.evaluate(() => { location.hash = 'sessions'; });
  await expect(page.getByLabel('Message', { exact: true })).toHaveCount(0);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  gate.native.beforeApi = async (req, _res, next) => { if (req.path.endsWith('/models')) await held; next(); };
  await page.evaluate(url => { location.href = url; }, conversation);
  await expect(page.getByLabel('Message', { exact: true })).toBeEnabled();
  release();
  await expect(model).toHaveText('Large model');
  await page.getByLabel('Message', { exact: true }).fill('Go');
  await page.keyboard.press('Enter');
  await expect.poll(() => gate.native.writes[0]?.params.model).toBe('large');
});

const composer = page => page.getByLabel('Message', { exact: true });
const chat = page => page.getByRole('region', { name: 'Conversation', exact: true });
const settings = page => page.getByRole('button', { name: /^Model settings/ });
const card = page => page.locator('.chat-question');
let nextId = 100;

// A real tool asks through Gate, which reports that Codex takes one option. `multiple` stands for another tool, and null for an older Gate.
async function ask(page, gate, questions, multiple) {
  gate.native.multiple = multiple;
  await gate.open(page);
  await expect.poll(() => gate.sockets.clients.size).toBeGreaterThan(0);
  const id = nextId++;
  gate.native.peer.emit('event', { id, method: 'item/tool/requestUserInput', params: { threadId: 'native', turnId: 'active-turn',
    questions: questions.map(({ options = [], ...question }) => ({ ...question, options: options.map(label => ({ label })) })) } });
  await expect(card(page)).toBeVisible();
  return id;
}
const target = { id: 'env', question: 'Deploy target?', options: ['staging', 'prod'] };
const answered = (id, answers) => [{ id, result: { answers: Object.fromEntries(Object.entries(answers).map(([key, value]) => [key, { answers: [value] }])) } }];

test('one single-choice question is answered by its option, once', async ({ page, gate }) => {
  const id = await ask(page, gate, [target]);
  let posts = 0;
  let release;
  const held = new Promise(resolve => { release = resolve; });
  gate.native.beforeApi = async (req, res, next) => {
    if (req.path.includes('/requests/')) { posts++; await held; }
    return next();
  };
  await page.getByLabel('Deploy target?').fill('Keep this');
  await card(page).getByRole('button', { name: 'staging' }).evaluate(node => { node.click(); node.click(); });
  await expect(card(page).getByRole('button', { name: 'prod' })).toBeDisabled();
  await expect(card(page).getByRole('button', { name: 'Send' })).toBeDisabled();
  release();
  await expect.poll(() => gate.native.replies).toEqual(answered(id, { env: 'staging' }));
  await page.waitForTimeout(200);
  expect(posts).toBe(1);
  await expect(card(page).getByRole('button', { name: 'prod' })).toBeDisabled();
});

test('an answer that fails keeps what was written and can be sent again', async ({ page, gate }) => {
  const id = await ask(page, gate, [target], false);
  let fail = true;
  gate.native.beforeApi = (req, res, next) => req.path.includes('/requests/') && fail ? res.status(500).json({ error: 'Tool is busy' }) : next();
  await page.getByLabel('Deploy target?').fill('canary');
  await card(page).getByRole('button', { name: 'prod' }).click();
  await expect(card(page).getByRole('alert')).toHaveText('Tool is busy');
  await expect(page.getByLabel('Deploy target?')).toHaveValue('canary');
  fail = false;
  await card(page).getByRole('button', { name: 'Send' }).click();
  await expect.poll(() => gate.native.replies).toEqual(answered(id, { env: 'canary' }));
});

test('an accepted answer stays locked while the conversation cannot be read again', async ({ page, gate }) => {
  await ask(page, gate, [target], false);
  let posts = 0;
  gate.native.beforeApi = (req, res, next) => {
    if (req.path.includes('/requests/')) { posts++; return next(); }
    if (posts && req.path.endsWith('/sessions/native')) return res.status(502).json({ error: 'Gate is restarting' });
    return next();
  };
  await card(page).getByRole('button', { name: 'staging' }).click();
  await expect(page.getByText('Gate is restarting')).toBeVisible();
  await expect(card(page).getByRole('button', { name: 'prod' })).toBeDisabled();
  expect(posts).toBe(1);
});

test('options wait for Send when several may be chosen', async ({ page, gate }) => {
  const id = await ask(page, gate, [target], true);
  const send = card(page).getByRole('button', { name: 'Send' });
  await expect(send).toBeDisabled();
  await card(page).getByRole('button', { name: 'prod' }).click();
  await card(page).getByRole('button', { name: 'staging' }).click();
  await expect(card(page).getByRole('button', { name: 'prod' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByLabel('Deploy target?').fill('canary');
  await page.waitForTimeout(150);
  expect(gate.native.replies).toEqual([]);
  await send.click();
  await expect.poll(() => gate.native.replies).toEqual(answered(id, { env: 'staging, prod, canary' }));
});

test('an older Gate does not say whether several may be chosen, so options wait for Send', async ({ page, gate }) => {
  const id = await ask(page, gate, [target], null);
  await card(page).getByRole('button', { name: 'prod' }).click();
  await expect(page.getByLabel('Deploy target?')).toHaveValue('prod');
  await page.waitForTimeout(150);
  expect(gate.native.replies).toEqual([]);
  await card(page).getByRole('button', { name: 'Send' }).click();
  await expect.poll(() => gate.native.replies).toEqual(answered(id, { env: 'prod' }));
});

/** Text at another size, from before the page draws. The root does not exist yet when the script starts. */
async function textAt(page, scale) {
  await page.addInitScript(scale => {
    const set = () => { if (!document.documentElement) return false; document.documentElement.style.fontSize = scale + '%'; return true; };
    if (!set()) new MutationObserver((_, observer) => { if (set()) observer.disconnect(); }).observe(document, { childList: true });
  }, scale);
}
const rootSize = page => page.evaluate(() => getComputedStyle(document.documentElement).fontSize);
const several = Array.from({ length: 4 }, (_, i) => ({ id: 'q' + i, question: `Question ${i} with a longer explanation of what is meant?`, options: ['The first way', 'The second way'] }));

for (const [width, height, scale, draft] of [[390, 844, 200, false], [320, 844, 200, false], [390, 844, 200, true], [390, 700, 100, true], [390, 420, 100, false], [844, 390, 100, true]])
  test.describe(`${width}x${height} at ${scale}%${draft ? ' with a long draft and an image' : ''}`, () => {
    test.use({ hasTouch: width < 900, isMobile: width < 900, viewport: { width, height } });
    test('several questions leave the buttons of the composer in view', async ({ page, gate }) => {
      await textAt(page, scale);
      await gate.open(page);
      expect(await rootSize(page)).toBe(scale * 0.16 + 'px');
      await expect.poll(() => gate.sockets.clients.size).toBeGreaterThan(0);
      if (draft) {
        await composer(page).fill(Array.from({ length: 9 }, (_, i) => `Line ${i}`).join('\n'));
        await page.getByLabel('Attachment files', { exact: true }).setInputFiles({ name: 'dot.png', mimeType: 'image/png',
          buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
        await expect(page.getByRole('img', { name: 'dot.png' })).toBeVisible();
      }
      const id = nextId++;
      gate.native.peer.emit('event', { id, method: 'item/tool/requestUserInput', params: { threadId: 'native', turnId: 'active-turn',
        questions: several.map(({ options, ...question }) => ({ ...question, options: options.map(label => ({ label })) })) } });
      await expect(card(page)).toBeVisible();
      const inside = async locator => {
        const box = await locator.boundingBox();
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(height);
      };
      // Below 16px iOS zooms in on a field, so touch screens use the size of the composer.
      if (width < 900) for (const input of await card(page).getByRole('textbox').all()) await expect(input).toHaveCSS('font-size', scale * 0.16 + 'px');
      const tools = [page.getByRole('button', { name: /^Send (message|update)$/ }), page.getByRole('button', { name: 'Attach files' }), composer(page), card(page).getByRole('button', { name: 'Send answers' })];
      for (const tool of tools) await inside(tool);
      // Nothing but the questions and the draft has to scroll.
      expect(await page.locator('.chat-asking').evaluate(node => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
      expect((await page.locator('.chat-questions').boundingBox()).height).toBeGreaterThanOrEqual(7 * 0.16 * scale - 1);
      for (let i = 0; i < 4; i++) await card(page).getByRole('button', { name: 'The second way' }).nth(i).click();
      for (const tool of tools) await inside(tool);
      await card(page).getByRole('button', { name: 'Send answers' }).click();
      await expect.poll(() => gate.native.replies).toEqual(answered(id, Object.fromEntries(several.map(({ id }) => [id, 'The second way']))));
      if (draft) await expect(composer(page)).toHaveValue(/^Line 0[^]*Line 8$/);
    });
  });

test('where not even a short part of everything fits, the questions and the composer scroll as one', async ({ page, gate }) => {
  await page.setViewportSize({ width: 1280, height: 420 });
  await textAt(page, 200);
  await ask(page, gate, several);
  const send = page.getByRole('button', { name: /^Send (message|update)$/ });
  await composer(page).fill('One\nTwo\nThree');
  await page.locator('.chat-asking').hover();
  // The pointer is over the questions. Past their end the rest follows.
  await expect(async () => {
    await page.mouse.wheel(0, 2000);
    await page.waitForTimeout(300);
    await expect(send).toBeInViewport({ ratio: 1, timeout: 100 });
  }).toPass({ timeout: 10_000 });
  await card(page).getByRole('button', { name: 'Send answers' }).scrollIntoViewIfNeeded();
  await expect(card(page).getByRole('button', { name: 'Send answers' })).toBeInViewport({ ratio: 1 });
});

test('questions that take all the room leave the message being read in place', async ({ page, gate }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  await textAt(page, 200);
  await longHistory(page, gate);
  await composer(page).fill(Array.from({ length: 9 }, (_, i) => `Line ${i}`).join('\n'));
  const place = () => chat(page).locator('[data-message-id="text-12"]').evaluate(node => node.getBoundingClientRect().top);
  await chat(page).locator('[data-message-id="text-12"]').evaluate(node => node.scrollIntoView());
  await page.waitForTimeout(200);
  const top = await place(), id = nextId++;
  gate.native.peer.emit('event', { id, method: 'item/tool/requestUserInput', params: { threadId: 'native', turnId: 'active-turn',
    questions: several.map(({ options, ...question }) => ({ ...question, options: options.map(label => ({ label })) })) } });
  await expect(card(page)).toBeVisible();
  await page.waitForTimeout(200);
  gate.native.peer.emit('event', { method: 'serverRequest/resolved', params: { threadId: 'native', requestId: id } });
  await expect(card(page)).toHaveCount(0);
  await page.waitForTimeout(200);
  expect(Math.abs(await place() - top)).toBeLessThanOrEqual(1);
});

test('several questions are sent together, with Send in view on a phone and secrets hidden', async ({ page, gate }) => {
  await page.setViewportSize({ width: 390, height: 700 });
  const more = Array.from({ length: 4 }, (_, i) => ({ id: 'q' + i, question: `Question ${i} with a longer explanation of what is meant?`, options: ['The first way', 'The second way'] }));
  const id = await ask(page, gate, [...more, { id: 'key', question: 'API key?', isSecret: true }], false);
  const send = card(page).getByRole('button', { name: 'Send answers' });
  await expect(send).toBeInViewport({ ratio: 1 });
  await expect(composer(page)).toBeInViewport({ ratio: 1 });
  await expect(page.getByLabel('API key?')).toHaveAttribute('type', 'password');
  for (let i = 0; i < 4; i++) await card(page).getByRole('button', { name: 'The second way' }).nth(i).click();
  await expect(send).toBeDisabled();
  expect(gate.native.replies).toEqual([]);
  await page.getByLabel('API key?').fill('secret');
  await send.click();
  await expect.poll(() => gate.native.replies).toEqual(answered(id, { q0: 'The second way', q1: 'The second way', q2: 'The second way', q3: 'The second way', key: 'secret' }));
});

async function longHistory(page, gate) {
  gate.native.models = models;
  await gate.open(page);
  await expect.poll(() => gate.sockets.clients.size).toBe(1);
  for (let i = 0; i < 40; i++) for (const socket of gate.sockets.clients) {
    socket.send(JSON.stringify({ type: 'item', threadId: 'native', item: { id: 'text-' + i, kind: 'assistant', text: 'Paragraph ' + i } }));
  }
  await expect(chat(page).locator('[data-message-id="text-39"]')).toBeInViewport();
}

for (const width of [1280, 390]) test(`a growing composer and its settings leave the message being read in place at ${width}px`, async ({ page, gate }) => {
  await page.setViewportSize({ width, height: 800 });
  await longHistory(page, gate);
  const place = id => chat(page).locator(`[data-message-id="${id}"]`).evaluate(node => node.getBoundingClientRect().top);
  await chat(page).evaluate(node => { node.scrollTop = 400; });
  await page.waitForTimeout(100);
  const top = await place('text-12');
  const mutations = await chat(page).evaluateHandle(node => {
    const seen = [];
    new MutationObserver(list => seen.push(...list)).observe(node, { subtree: true, childList: true, characterData: true, attributes: true });
    return seen;
  });
  await composer(page).pressSequentially('one two three', { delay: 5 });
  for (let i = 0; i < 5; i++) await composer(page).press('Shift+Enter');
  expect(await mutations.evaluate(list => list.length), 'Typing leaves the messages alone').toBe(0);
  expect(await place('text-12')).toBe(top);
  if (width === 390) {
    await settings(page).click();
    await expect(page.getByRole('dialog', { name: 'Model settings' })).toBeFocused();
    expect(await place('text-12')).toBe(top);
    await page.keyboard.press('Escape');
    await expect(settings(page)).toBeFocused();
  }
  await composer(page).fill('!');
  expect(await place('text-12')).toBe(top);
  await composer(page).fill('');
  expect(await place('text-12')).toBe(top);
});

test('settings gather in one button below 480px, also beside the right sidebar, and close when the button goes', async ({ page, gate }) => {
  gate.native.models = models;
  await page.setViewportSize({ width: 1280, height: 800 });
  await gate.open(page);
  const model = page.getByLabel('Model', { exact: true });
  await expect(model).toBeVisible();
  await expect(settings(page)).toBeHidden();
  const box = page.locator('.chat-compose');
  for (const [inner, narrow] of [[480, false], [478, true]]) {
    await box.evaluate((node, inner) => { node.parentElement.parentElement.style.width = inner + 2 + 'px'; }, inner);
    await expect(settings(page)).toBeVisible({ visible: narrow });
    await expect(model).toBeVisible({ visible: !narrow });
  }
  await box.evaluate(node => { node.parentElement.parentElement.style.width = ''; });
  await page.setViewportSize({ width: 390, height: 844 });
  await settings(page).click();
  const panel = page.getByRole('dialog', { name: 'Model settings' });
  await panel.getByLabel('Model', { exact: true }).click();
  await page.getByRole('option', { name: 'Large model' }).click();
  await expect(panel.getByLabel('Inference speed')).toHaveText('Standard');
  await panel.getByLabel('Reasoning effort').click();
  await page.getByRole('option', { name: 'High' }).click();
  await expect(settings(page)).toHaveText('Large model');
  await page.setViewportSize({ width: 1100, height: 700 });
  await expect(panel).toBeHidden();
  await composer(page).fill('Go');
  await page.keyboard.press('Enter');
  await expect.poll(() => gate.native.writes[0]?.params).toMatchObject({ model: 'large', effort: 'high' });
});

for (const [width, scale] of [[1280, 200], [390, 100], [390, 200], [320, 200]]) test.describe(`${width}px at ${scale}% text`, () => {
  test.use({ hasTouch: width < 400, isMobile: width < 400, viewport: { width, height: 844 } });
  test('the composer neither overlaps nor leaves the screen', async ({ page, gate, browserName }) => {
    gate.native.models = models;
    gate.native.thread.model = 'large';
    await textAt(page, scale);
    await gate.open(page);
    expect(await rootSize(page)).toBe(scale * 0.16 + 'px');
    await expect(width < 400 ? settings(page) : page.locator('.compose-bar')).toBeVisible();
    await composer(page).fill('Go');
    await page.getByRole('button', { name: 'Send message' }).click();
    await expect(page.getByRole('button', { name: 'Stop current turn' })).toBeVisible();
    const boxes = await page.locator('.chat-compose').evaluate(form => [form.querySelector('textarea'), ...form.querySelectorAll('button')]
      .filter(node => node.getClientRects().length).map(node => { const { left, right, top, bottom } = node.getBoundingClientRect(); return { name: node.ariaLabel, left, right, top, bottom }; }));
    for (const [i, a] of boxes.entries()) {
      expect(a.left, a.name).toBeGreaterThanOrEqual(0);
      expect(a.right, a.name).toBeLessThanOrEqual(width);
      expect(a.bottom, a.name).toBeLessThanOrEqual(844);
      for (const b of boxes.slice(i + 1)) expect(a.right <= b.left + 0.5 || b.right <= a.left + 0.5 || a.bottom <= b.top + 0.5 || b.bottom <= a.top + 0.5, `${a.name} / ${b.name}`).toBe(true);
    }
    if (width < 400 && scale === 100) {
      expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), browserName).toBe(true);
      // Icon buttons in .compose-bar are drawn at 36px and answer 4px around them (44px touch target).
      const iconButtons = new Set(['Attach files', 'Schedule prompt', 'Stop current turn', 'Send update', 'Send message']);
      for (const { name, top, bottom } of boxes) expect(bottom - top, name).toBeGreaterThanOrEqual(iconButtons.has(name) ? 36 : 44);
      await settings(page).tap();
      const rows = page.getByRole('dialog', { name: 'Model settings' }).getByRole('combobox');
      for (const row of await rows.all()) expect((await row.boundingBox()).height).toBeGreaterThanOrEqual(44);
      expect(await composer(page).evaluate(node => getComputedStyle(node).fontSize)).toBe('16px');
    }
  });
});

test('choosing a folder or a branch never sends the message being written', async ({ page, gate }) => {
  const sent = [], branches = [], made = [];
  const tree = (path, branch) => ({ path, branch, head: 'a'.repeat(40), bare: false, locked: false, prunable: false });
  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'POST' && req.path.endsWith('/sessions')) { sent.push(req.body); return res.status(201).json({ session: { id: 'native' }, turnId: 't' }); }
    if (req.path.endsWith('/folders')) {
      if (req.method === 'GET') return res.json({ path: req.query.path === '.' ? '/repo' : req.query.path, folders: [], truncated: false });
      made.push(req.body);
      return res.json({ path: `${req.body.parent}/${req.body.name}`, name: req.body.name });
    }
    if (req.path.endsWith('/git/worktrees')) return res.json({ root: '/repo', worktrees: [tree('/repo', 'main')], truncated: false });
    if (req.path.endsWith('/git/branches')) { branches.push(req.body); return res.json({}); }
    return next();
  };
  await gate.open(page);
  await page.getByRole('button', { name: /^New session on / }).click();
  const main = page.getByRole('main', { name: 'New conversation' }), message = main.getByLabel('Message', { exact: true });
  const folder = page.getByRole('dialog', { name: 'Choose folder' }), path = folder.getByLabel('Folder path');
  const draft = 'half written thought';
  // A request would leave at once. Give one that should not exist time to show.
  const kept = async () => { await page.waitForTimeout(150); expect(sent).toEqual([]); await expect(message).toHaveValue(draft); };
  await message.fill(draft);
  await main.getByRole('button', { name: 'Working directory' }).click();
  await path.fill('/repo');
  await folder.getByRole('button', { name: 'Use folder' }).click();
  await expect(main.getByRole('button', { name: 'Send message' })).toBeEnabled();

  await main.getByRole('button', { name: 'Working directory' }).click();
  await path.fill('/repo/a');
  await folder.getByRole('button', { name: 'Go', exact: true }).click();
  await kept();
  await path.fill('/repo/b');
  await path.press('Enter');
  await kept();
  await folder.getByRole('button', { name: 'New folder' }).click();
  await folder.getByLabel('New folder name').fill('c');
  await folder.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(path).toHaveValue('/repo/b/c');
  expect(made).toEqual([{ parent: '/repo/b', name: 'c' }]);
  await kept();
  await page.keyboard.press('Escape');

  for (const [kind, submit, directory] of [['New branch', 'Create and switch'], ['New worktree', 'Create worktree', '/repo-topic']]) {
    await main.getByRole('button', { name: 'Branches and worktrees' }).click();
    const picker = page.getByRole('dialog', { name: 'Branches and worktrees' });
    await picker.getByRole('button', { name: kind }).click();
    await picker.getByLabel('New branch').fill('topic');
    await picker.getByRole('button', { name: submit }).click();
    await expect.poll(() => branches.at(-1)?.mode).toBe(directory ? 'worktree' : 'branch');
    expect(branches.at(-1).directory).toBe(directory);
    await expect(picker).toHaveCount(0);
    await kept();
  }
  expect(branches).toHaveLength(2);

  // The message itself is still sent once, in the chosen directory.
  await message.press('Enter');
  await expect.poll(() => sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({ cwd: '/repo-topic', prompt: draft });
});

async function hitBox(locator) {
  return locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const cx = Math.floor(r.left + r.width / 2);
    const cy = Math.floor(r.top + r.height / 2);
    const hits = (x, y) => {
      const target = document.elementFromPoint(x, y);
      return !!target && el.contains(target);
    };
    let left = cx;
    while (left - 1 >= 0 && hits(left - 1, cy)) left -= 1;
    let right = cx;
    while (right + 1 < window.innerWidth && hits(right + 1, cy)) right += 1;
    let top = cy;
    while (top - 1 >= 0 && hits(cx, top - 1)) top -= 1;
    let bottom = cy;
    while (bottom + 1 < window.innerHeight && hits(cx, bottom + 1)) bottom += 1;
    return {
      left, right, top, bottom,
      hitWidth: hits(cx, cy) ? right - left + 1 : 0,
      hitHeight: hits(cx, cy) ? bottom - top + 1 : 0,
      bg: getComputedStyle(el).backgroundColor,
      radius: getComputedStyle(el).borderRadius,
    };
  });
}

for (const [mode, width, touch] of [['mouse', 1280, false], ['touch', 390, true]]) test.describe(`compose-bar symmetry (${mode})`, () => {
  test.use({ viewport: { width, height: 844 }, hasTouch: touch, isMobile: touch, serviceWorkers: 'block' });

  test(`chat and new-conversation icon buttons match size, schedule fill, border insets, and non-overlapping 44px touch hit areas (${mode})`, async ({ page, gate }) => {
    gate.native.models = models;
    await gate.open(page);
    const box = page.locator('.chat-compose');
    const attach = page.getByRole('button', { name: 'Attach files', exact: true });
    const schedule = page.getByRole('button', { name: 'Schedule prompt', exact: true });
    const send = page.getByRole('button', { name: 'Send message', exact: true });
    await expect(schedule).toBeVisible();
    await composer(page).fill('Check symmetry');

    const visual = touch ? 36 : 32;
    const edge = touch ? 9 : 5; // 1px border + 4px pad (+ 4px touch margin)
    const [cBox, aBox, schBox, sBox] = await Promise.all([box.boundingBox(), attach.boundingBox(), schedule.boundingBox(), send.boundingBox()]);
    expect([aBox.width, aBox.height]).toEqual([visual, visual]);
    expect([schBox.width, schBox.height]).toEqual([visual, visual]);
    expect([sBox.width, sBox.height]).toEqual([visual, visual]);
    expect(aBox.x - cBox.x).toBeCloseTo(edge, 1);
    expect((cBox.x + cBox.width) - (sBox.x + sBox.width)).toBeCloseTo(edge, 1);
    expect((cBox.y + cBox.height) - (aBox.y + aBox.height)).toBeCloseTo(edge, 1);
    expect((cBox.y + cBox.height) - (schBox.y + schBox.height)).toBeCloseTo(edge, 1);
    expect((cBox.y + cBox.height) - (sBox.y + sBox.height)).toBeCloseTo(edge, 1);
    // Gap between schedule and send keeps them visually distinct.
    expect(sBox.x - (schBox.x + schBox.width)).toBeGreaterThanOrEqual(6);

    const [aHit, schHit, sHit] = await Promise.all([hitBox(attach), hitBox(schedule), hitBox(send)]);
    // Schedule uses the same grey fill and border radius as attach; model text button stays transparent.
    expect(schHit.bg).toBe(aHit.bg);
    expect(schHit.bg).not.toBe('rgba(0, 0, 0, 0)');
    expect(schHit.radius).toBe(aHit.radius);
    expect(sHit.radius).toBe(aHit.radius);
    const modelBtn = touch ? settings(page) : page.getByLabel('Model', { exact: true });
    expect(await modelBtn.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
    if (touch) {
      for (const [label, h] of [['attach', aHit], ['schedule', schHit], ['send', sHit]]) {
        expect(h.hitWidth, label).toBeGreaterThanOrEqual(44);
        expect(h.hitHeight, label).toBeGreaterThanOrEqual(44);
      }
      // Adjacent touch hit boxes must not overlap.
      expect(schHit.right).toBeLessThan(sHit.left);
    }

    // Active press state of schedule matches attach without triggering click.
    const activeBg = async (loc) => {
      const r = await loc.boundingBox();
      await page.mouse.move(r.x + r.width / 2, r.y + r.height / 2);
      await page.mouse.down();
      const bg = await loc.evaluate((el) => getComputedStyle(el).backgroundColor);
      await page.mouse.move(1, 1);
      await page.mouse.up();
      return bg;
    };
    if (!touch) {
      const [aActive, schActive] = [await activeBg(attach), await activeBg(schedule)];
      expect(schActive).toBe(aActive);
      expect(schActive).not.toBe(aHit.bg);
    }

    // Working state: Stop button aligns with the same size, bottom inset, transparent color, and non-overlapping 44px touch target.
    await send.click();
    const stop = page.getByRole('button', { name: 'Stop current turn', exact: true });
    const sendUpdate = page.getByRole('button', { name: 'Send update', exact: true });
    await expect(stop).toBeVisible();
    await composer(page).fill('Steer while working');
    const [cwBox, awBox, schwBox, stopBox, suBox] = await Promise.all([
      box.boundingBox(), attach.boundingBox(), schedule.boundingBox(), stop.boundingBox(), sendUpdate.boundingBox(),
    ]);
    expect([stopBox.width, stopBox.height]).toEqual([visual, visual]);
    expect((cwBox.y + cwBox.height) - (stopBox.y + stopBox.height)).toBeCloseTo(edge, 1);
    expect((cwBox.x + cwBox.width) - (suBox.x + suBox.width)).toBeCloseTo(edge, 1);
    expect(awBox.x - cwBox.x).toBeCloseTo(edge, 1);
    const [schwHit, stopHit, suHit] = await Promise.all([hitBox(schedule), hitBox(stop), hitBox(sendUpdate)]);
    expect(stopHit.bg).toBe('rgba(0, 0, 0, 0)');
    if (touch) {
      for (const [label, h] of [['schedule', schwHit], ['stop', stopHit], ['sendUpdate', suHit]]) {
        expect(h.hitWidth, label).toBeGreaterThanOrEqual(44);
        expect(h.hitHeight, label).toBeGreaterThanOrEqual(44);
      }
      expect(schwHit.right).toBeLessThan(stopHit.left);
      expect(stopHit.right).toBeLessThan(suHit.left);
    }

    // New conversation composer: schedule (with grey fill) and send share identical size, bottom/right insets, and non-overlapping touch hit areas.
    await page.goto(gate.origin);
    await page.getByRole('button', { name: /New session on Development/ }).click();
    await expect(page.getByRole('main', { name: 'New conversation' })).toBeVisible();
    const newSchedule = page.getByRole('button', { name: 'Schedule prompt', exact: true });
    const newSend = page.getByRole('button', { name: 'Send message', exact: true });
    await expect(newSchedule).toBeVisible();
    await composer(page).fill('New conversation draft');
    const [ncBox, nschBox, nsBox] = await Promise.all([box.boundingBox(), newSchedule.boundingBox(), newSend.boundingBox()]);
    expect([nschBox.width, nschBox.height]).toEqual([visual, visual]);
    expect([nsBox.width, nsBox.height]).toEqual([visual, visual]);
    expect((ncBox.x + ncBox.width) - (nsBox.x + nsBox.width)).toBeCloseTo(edge, 1);
    expect((ncBox.y + ncBox.height) - (nschBox.y + nschBox.height)).toBeCloseTo(edge, 1);
    expect((ncBox.y + ncBox.height) - (nsBox.y + nsBox.height)).toBeCloseTo(edge, 1);
    expect(nsBox.x - (nschBox.x + nschBox.width)).toBeGreaterThanOrEqual(6);
    const [nschHit, nsHit] = await Promise.all([hitBox(newSchedule), hitBox(newSend)]);
    expect(nschHit.bg).toBe(aHit.bg);
    expect(nschHit.radius).toBe(nsHit.radius);
    if (touch) {
      expect(nschHit.hitWidth).toBeGreaterThanOrEqual(44);
      expect(nschHit.hitHeight).toBeGreaterThanOrEqual(44);
      expect(nsHit.hitWidth).toBeGreaterThanOrEqual(44);
      expect(nsHit.hitHeight).toBeGreaterThanOrEqual(44);
      expect(nschHit.right).toBeLessThan(nsHit.left);
    }
  });
});
