import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test('switching sessions releases old message trees and ended terminals', async ({ page, gate }) => {
  test.setTimeout(90_000);
  const native = gate.native;
  const request = native.request.bind(native);
  const threads = Array.from({ length: 10 }, (_, n) => ({ ...native.thread, id: 'thread-' + n, name: 'Thread ' + n }));
  native.request = (method, params) => {
    if (method === 'thread/list') return { data: [native.thread, ...threads], nextCursor: null };
    const thread = threads.find(t => t.id === params?.threadId);
    if (thread && (method === 'thread/read' || method === 'thread/resume')) return { thread };
    if (thread && method === 'thread/items/list') {
      return { data: [{ item: { id: thread.id, type: 'agentMessage', text: thread.name } }], nextCursor: null };
    }
    return request(method, params);
  };
  let connections = 0;
  await page.routeWebSocket('**/ws/terminal?*', socket => {
    connections++;
    socket.onClose(() => connections--);
    socket.onMessage(() => {});
    socket.send(JSON.stringify({ type: 'ready', cwd: '/repo', terminalId: 'fixture' }));
  });
  await gate.open(page);
  const input = page.getByLabel('Message', { exact: true });
  await input.fill('Keep this draft');
  // Count the document roots retaining detached terminals, independent of GC timing.
  await page.evaluate(() => {
    const listeners = { mousedown: new Set(), mouseup: new Set() };
    const add = document.addEventListener;
    const remove = document.removeEventListener;
    document.addEventListener = function (type, fn, options) {
      if (Object.hasOwn(listeners, type)) listeners[type].add(fn);
      return add.call(this, type, fn, options);
    };
    document.removeEventListener = function (type, fn, options) {
      if (Object.hasOwn(listeners, type)) listeners[type].delete(fn);
      return remove.call(this, type, fn, options);
    };
    window.mouseListeners = () => [listeners.mousedown.size, listeners.mouseup.size];
  });
  for (let round = 0; round < 5; round++) {
    await page.getByRole('button', { name: 'Open terminal', exact: true }).click();
    const canvas = page.locator('.terminal-screen canvas');
    await expect(canvas).toBeVisible();
    await canvas.evaluate(node => { window.lastScreen = node; });
    await expect.poll(() => connections).toBe(1);
    await page.getByRole('button', { name: 'End terminal', exact: true }).click();
    await expect(canvas).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => window.lastScreen.width * window.lastScreen.height)).toBe(0);
    await expect.poll(() => connections).toBe(0);
    for (const thread of threads) {
      await page.evaluate(id => { location.hash = location.hash.replace(/[^/]+$/, id); }, thread.id);
      await expect(page.locator('[data-message-id]')).toHaveAttribute('data-message-id', thread.id);
    }
    await page.evaluate(() => { location.hash = location.hash.replace(/[^/]+$/, 'native'); });
    await expect(input).toHaveValue('Keep this draft');
    await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
  }
  await expect(page.locator('.terminal-screen')).toHaveCount(0);
  expect(await page.evaluate(() => window.mouseListeners())).toEqual([0, 0]);
});

test('a large screenshot uses a disposable thumbnail and keeps the original for zoom', async ({ page, gate }) => {
  const url = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1600;
    canvas.height = 900;
    canvas.getContext('2d').fillRect(0, 0, 800, 450);
    return canvas.toDataURL();
  });
  const code = 'const fn = print("Gate", 42);';
  const native = gate.native;
  const request = native.request.bind(native);
  native.request = (method, params) => {
    if (params?.threadId === 'shots') {
      if (method === 'thread/read' || method === 'thread/resume') return { thread: { ...native.thread, id: 'shots' } };
      if (method === 'thread/items/list') return { data: [
        { item: { id: 'code', type: 'agentMessage', text: '```js\n' + code + '\n```' } },
        { item: { id: 'picture', type: 'userMessage', content: [{ type: 'image', url }] } },
      ], nextCursor: null };
    }
    return request(method, params);
  };
  await gate.open(page);
  await page.evaluate(() => { location.hash = location.hash.replace(/native$/, 'shots'); });
  const block = page.locator('.code-block-code');
  await expect(block.locator('.hl-keyword')).toHaveText('const');
  await expect(block.locator('.hl-punctuation')).toHaveCount(0);
  await expect(block).toHaveText(code);
  const picture = page.getByRole('img', { name: 'Attached image 1', exact: true });
  await expect.poll(() => picture.evaluate(img => img.naturalWidth)).toBe(576);
  const thumbnail = await picture.getAttribute('src');
  expect(thumbnail).toMatch(/^blob:/);
  await picture.click();
  const full = page.getByRole('img', { name: 'Attached image 1, full size' });
  await expect.poll(() => full.evaluate(img => img.naturalWidth)).toBe(1600);
  await page.keyboard.press('Escape');
  await page.evaluate(() => { location.hash = location.hash.replace(/shots$/, 'native'); });
  await expect(page.getByText('Existing history', { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(src => fetch(src).then(() => true, () => false), thumbnail)).toBe(false);
});
