import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test('terminal keeps the last row visible through composition and resizing', async ({ page, gate, browserName }) => {
  let socket;
  let rows = 0;
  await page.routeWebSocket('**/ws/terminal?*', ws => {
    socket = ws;
    ws.onMessage(data => {
      if (typeof data === 'string') rows = JSON.parse(data).rows;
    });
    ws.send(JSON.stringify({ type: 'ready', cwd: '/repo', terminalId: 'fixture' }));
  });
  await gate.open(page);
  await page.getByRole('button', { name: 'Open terminal', exact: true }).click();
  const canvas = page.locator('.terminal-screen canvas');
  await canvas.click();
  await expect.poll(() => rows).toBeGreaterThan(0);

  let blue = 200;
  async function checkBottomRow() {
    // A distinct color per write ensures we check the newly painted bottom row.
    blue += 1;
    socket.send(Buffer.from('output\r\n'.repeat(120) + '\x1b[48;2;17;111;' + blue + 'm    \x1b[0m'));
    await expect.poll(() => canvas.evaluate(node => {
      const pixel = node.getContext('2d').getImageData(2, node.height - 2, 1, 1).data;
      return Array.from(pixel.slice(0, 3));
    })).toEqual([17, 111, blue]);
    const bounds = await canvas.evaluate(node => {
      const screen = node.parentElement;
      const area = screen.getBoundingClientRect();
      const box = node.getBoundingClientRect();
      return { top: box.top - area.top, padding: parseFloat(getComputedStyle(screen).paddingTop),
        bottom: area.bottom - box.bottom };
    });
    expect(bounds.top).toBeCloseTo(bounds.padding, 1);
    expect(bounds.bottom).toBeGreaterThanOrEqual(0);
  }

  await checkBottomRow();
  if (browserName === 'chromium') {
    const ime = await page.context().newCDPSession(page);
    await ime.send('Input.imeSetComposition', { text: 'ni', selectionStart: 2, selectionEnd: 2 });
    await checkBottomRow();
    await ime.send('Input.imeSetComposition', { text: '', selectionStart: 0, selectionEnd: 0 });
    await ime.detach();
  }
  // An editable host can retain a placeholder before the canvas after IME cancellation.
  await canvas.evaluate(node => node.before(document.createElement('br')));
  await checkBottomRow();
  const fullRows = rows;
  await page.setViewportSize({ width: 1280, height: 540 });
  await expect.poll(() => rows).toBeLessThan(fullRows);
  await checkBottomRow();
});

test('terminal shows its last column after resizing, scrolling, folding, reconnecting and a new theme', async ({ page, gate }) => {
  let socket;
  let cols = 0;
  const urls = [];
  await page.routeWebSocket('**/ws/terminal?*', (ws) => {
    socket = ws;
    urls.push(new URL(ws.url()).searchParams);
    ws.onMessage((data) => { if (typeof data === 'string') cols = JSON.parse(data).cols; });
    ws.send(JSON.stringify({ type: 'ready', cwd: '/repo', terminalId: 'fixture' }));
  });
  await gate.open(page);
  const toggle = page.getByRole('button', { name: 'Open terminal', exact: true });
  await toggle.click();
  const canvas = page.locator('.terminal-screen canvas');
  await expect.poll(() => cols).toBeGreaterThan(0);
  // One coloured cell at the end of the first row, then plain text below it that never touches that row again.
  await page.waitForTimeout(300);
  socket.send(Buffer.from('\x1b[?7l' + ' '.repeat(cols - 1) + '\x1b[48;2;17;111;201m \x1b[0m\x1b[?7h\r\nkept'));
  const cell = () => canvas.evaluate((node) => {
    const scale = node.width / node.getBoundingClientRect().width;
    const row = node.getContext('2d').getImageData(0, Math.round(4 * scale), node.width, 1).data;
    let count = 0;
    for (let at = 0; at < row.length; at += 4) if (row[at] === 17 && row[at + 1] === 111 && row[at + 2] === 201) count++;
    return count / scale;
  });
  const edge = () => canvas.evaluate((node) => Array.from(node.getContext('2d').getImageData(node.width - 2, 2, 1, 1).data.slice(0, 3)));
  await expect.poll(cell).toBe(8);
  // A new height redraws everything without new output.
  await page.setViewportSize({ width: 1280, height: 560 });
  await page.waitForTimeout(300);
  await expect.poll(cell).toBe(8);
  await page.getByRole('button', { name: 'Close terminal', exact: true }).click();
  await expect(canvas).toBeHidden();
  await toggle.click();
  await expect(canvas).toBeVisible();
  await expect.poll(cell).toBe(8);
  socket.close({ code: 4001, reason: 'Lost' });
  await expect.poll(() => urls.length).toBe(2);
  expect(urls[1].get('resume')).toBe('fixture');
  await expect.poll(cell).toBe(8);
  // The strip beside the columns follows the theme too.
  const before = await edge();
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('group', { name: 'Theme' }).getByRole('button', { name: 'Dark', exact: true }).click();
  await expect.poll(edge).not.toEqual(before);
  await expect.poll(cell).toBe(8);
  await page.keyboard.press('Escape');
  // Scrolling shows the scrollbar for a moment. It leaves the columns alone while visible and afterwards.
  socket.send(Buffer.from('\x1b[2J\x1b[H' + ('\x1b[48;2;17;111;201m' + ' '.repeat(cols) + '\x1b[0m\r\n').repeat(120)));
  await expect.poll(cell).toBe(cols * 8);
  await canvas.hover();
  await page.mouse.wheel(0, -400);
  await page.waitForTimeout(500);
  expect(await cell()).toBe(cols * 8);
  await page.waitForTimeout(2200);
  expect(await cell()).toBe(cols * 8);
});
