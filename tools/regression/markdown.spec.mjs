import { expect } from 'playwright/test';
import { test } from './gate.mjs';

const source = [
  '**size=7**',
  '',
  '| case | scalar | m4+m1 | m8+m1 |',
  '| --- | ---: | ---: | ---: |',
  '| fillByteArray | 14.425 | 13.892 (+3.70%) | 14.500 (-0.52%) |',
].join('\n');

test('fenced Markdown tables preserve columns, source lines and copied text', async ({ page, gate }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await gate.open(page);
  await expect.poll(() => gate.sockets.clients.size).toBe(1);
  function show(language, text) {
    gate.native.peer.emit('event', { method: 'item/completed', params: {
      threadId: 'native', item: { id: 'table', type: 'agentMessage', text: ['```' + language, text, '```'].join('\n') },
    } });
  }
  show('markdown', source);
  const message = page.locator('[data-message-id="table"]');
  const table = message.getByRole('table');
  await expect(table.getByRole('columnheader')).toHaveText(['case', 'scalar', 'm4+m1', 'm8+m1']);
  await expect(table.getByRole('cell')).toHaveText(['fillByteArray', '14.425', '13.892 (+3.70%)', '14.500 (-0.52%)']);
  expect(await table.evaluate(node => node.parentElement.scrollWidth > node.parentElement.clientWidth)).toBe(true);
  await message.getByRole('button', { name: 'Wrap' }).click();
  expect(await table.evaluate(node => node.parentElement.scrollWidth <= node.parentElement.clientWidth)).toBe(true);

  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async text => { window.copied = text; } },
  }));
  await message.getByRole('button', { name: 'Copy code' }).click();
  expect(await page.evaluate(() => window.copied)).toBe(source);
  await message.getByRole('button', { name: 'Source' }).click();
  const code = message.locator('pre code');
  await code.locator('span').first().waitFor();
  // Prism's table tokens used to pick up display: table, adding a line per separator.
  expect(await code.innerText()).toBe(source);
  await message.getByRole('button', { name: 'Preview' }).click();
  await expect(table).toBeVisible();

  show('md', source + '\n\n![Example](/example.png)');
  await expect(message.getByText('Example', { exact: true })).toBeVisible();
  await expect(table).toBeVisible();
  await expect(message.locator('img')).toHaveCount(0);
  show('md', 'A | B\nplain text');
  await expect(code).toHaveText('A | B\nplain text');
  await expect(table).toHaveCount(0);
});

test('renders inline and display LaTeX math with KaTeX while leaving code blocks untouched', async ({ page, gate }) => {
  await gate.open(page);
  await expect.poll(() => gate.sockets.clients.size).toBe(1);
  gate.native.peer.emit('event', {
    method: 'item/completed',
    params: {
      threadId: 'native',
      item: {
        id: 'math-msg',
        type: 'agentMessage',
        text: [
          'Inline $E = mc^2$ and \\(\\alpha + \\beta\\).',
          '',
          '$$\\text{波动} = \\frac{\\max(\\text{各轮分数}) - \\min(\\text{各轮分数})}{\\text{median}(\\text{各轮分数})} \\times 100\\%$$',
          '',
          '```tex',
          '$$raw_code$$',
          '```',
        ].join('\n'),
      },
    },
  });
  const message = page.locator('[data-message-id="math-msg"]');
  await expect(message.locator('.katex-display')).toHaveCount(1);
  await expect(message.locator('.katex')).toHaveCount(3);
  await expect(message.locator('.katex-display')).toContainText('波动');
  await expect(message.locator('pre code')).toContainText('$$raw_code$$');
});

test('constrains large Markdown images inline and opens a full-size preview on click', async ({ page, gate }) => {
  const tallSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="750" height="1624"><rect width="750" height="1624" fill="#1f2937"/></svg>';
  gate.native.files.set('/repo/phone.svg', tallSvg);
  await gate.open(page);
  await expect.poll(() => gate.sockets.clients.size).toBe(1);
  gate.native.peer.emit('event', {
    method: 'item/completed',
    params: {
      threadId: 'native',
      item: { id: 'img-msg', type: 'agentMessage', text: 'Preview:\n\n![Phone screenshot](phone.svg)' },
    },
  });
  const img = page.locator('[data-message-id="img-msg"]').getByRole('img', { name: 'Phone screenshot', exact: true });
  await expect(img).toBeVisible();
  await expect.poll(async () => img.evaluate(el => el.complete && el.naturalHeight > 0)).toBe(true);
  const box = await img.boundingBox();
  expect(box.height).toBeLessThanOrEqual(321);
  expect(box.width).toBeLessThanOrEqual(385);
  await img.click();
  const dialog = page.getByRole('dialog', { name: 'Phone screenshot', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('img', { name: 'Phone screenshot, full size', exact: true })).toBeVisible();
});
