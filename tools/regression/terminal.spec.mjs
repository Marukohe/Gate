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
