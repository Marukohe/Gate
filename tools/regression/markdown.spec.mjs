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
