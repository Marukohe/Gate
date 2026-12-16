import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test('usage overview dialog renders quota cards with plan, progress bars, countdown, and refresh controls', async ({ page, gate }) => {
  const original = gate.native.request.bind(gate.native);
  let reads = 0;
  gate.native.request = (method, params) => {
    if (method === 'account/rateLimits/read') {
      reads++;
      const resetsAt = Math.floor((Date.now() + (5 * 24 + 21) * 3600_000) / 1000);
      return {
        rateLimits: {
          limitId: 'codex',
          planType: 'pro',
          primary: { usedPercent: reads > 1 ? 10 : 25, windowDurationMins: 300 },
          secondary: { usedPercent: 74, windowDurationMins: 10080, resetsAt },
        },
      };
    }
    return original(method, params);
  };

  await gate.open(page);
  await page.getByRole('button', { name: 'Usage overview', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Usage', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('heading', { name: 'Codex', exact: true })).toBeVisible();
  await expect(dialog.getByText('Pro', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('progressbar', { name: 'Codex 5h remaining' })).toHaveAttribute('aria-valuenow', '75');
  await expect(dialog.getByRole('progressbar', { name: 'Codex 7d remaining' })).toHaveAttribute('aria-valuenow', '26');
  await expect(dialog.getByText('26%', { exact: true })).toBeVisible();
  await expect(dialog.getByText(/5d 2[01]h/)).toBeVisible();

  await dialog.getByRole('button', { name: 'Refresh Codex usage', exact: true }).click();
  await expect(dialog.getByRole('progressbar', { name: 'Codex 5h remaining' })).toHaveAttribute('aria-valuenow', '90');

  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(dialog).toBeHidden();
});
