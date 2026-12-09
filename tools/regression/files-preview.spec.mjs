import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test('file preview renders native isolated HTML on demand and switches cleanly to static mode', async ({ page, gate }) => {
  gate.native.files.set('/repo/index.html', `<!doctype html>
<html>
  <head>
    <link rel="stylesheet" href="/assets/app.css" />
    <script type="module" src="/assets/app.js"></script>
  </head>
  <body>
    <div id="root">static-fallback</div>
  </body>
</html>`);
  gate.native.files.set('/repo/assets/app.css', '#root { color: rgb(15, 118, 110); }');
  gate.native.files.set('/repo/assets/app.js', `
    localStorage.setItem('preview-key', 'native-ok');
    document.getElementById('root').textContent = localStorage.getItem('preview-key');
    try { window.parent.previewEscaped = true; } catch {}
  `);

  await gate.open(page);
  await page.getByRole('button', { name: 'Open files', exact: true }).click();
  const files = page.getByRole('complementary', { name: 'Session files', exact: true });
  await files.getByRole('button', { name: 'Open file index.html', exact: true }).click();
  await expect(files.getByLabel('File content', { exact: true })).toContainText('static-fallback');

  // Preview starts the isolated cross-origin server on demand and renders JS + CSS + localStorage natively.
  expect(gate.htmlPreview.port()).toBeUndefined();
  await files.getByRole('button', { name: 'Preview', exact: true }).click();
  const frame = page.frameLocator('iframe[title="HTML preview"]');
  await expect(frame.getByText('native-ok', { exact: true })).toBeVisible();
  expect(gate.htmlPreview.port()).toBeGreaterThan(0);
  await expect(frame.locator('#root')).toHaveCSS('color', 'rgb(15, 118, 110)');
  expect(await files.locator('iframe').evaluate((el) => el.contentDocument)).toBeNull();
  expect(await page.evaluate(() => window.previewEscaped)).toBeUndefined();

  // Switching to Static disables scripts inside sandbox="" without losing the file.
  await files.getByRole('button', { name: 'Static', exact: true }).click();
  await expect(frame.getByText('static-fallback', { exact: true })).toBeVisible();
  await expect(files.locator('iframe')).toHaveAttribute('sandbox', '');
});
