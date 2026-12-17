import { promises as fs } from 'node:fs';
import { expect } from 'playwright/test';
import { test } from './gate.mjs';

const pngBytes = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('uploads arbitrary files alongside pasted images and preserves drafts on upload failure', async ({ page, gate }) => {
  await gate.open(page);
  const composer = page.getByLabel('Message', { exact: true });
  const fileInput = page.getByLabel('Attachment files', { exact: true });
  const attachments = page.getByLabel('Attachments', { exact: true });
  await expect(page.getByRole('button', { name: 'Attach files', exact: true })).toBeVisible();

  // Select a general file (CSV) and paste an image together.
  await fileInput.setInputFiles({ name: 'report.csv', mimeType: 'text/csv', buffer: Buffer.from('k,v\na,1\n') });
  await expect(attachments.getByText('report.csv', { exact: true })).toBeVisible();

  await composer.evaluate((input, bytes) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(bytes)], 'pasted.png', { type: 'image/png' }));
    const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { items: transfer.items, files: transfer.files } });
    input.dispatchEvent(event);
  }, [...pngBytes]);
  await expect(attachments.getByRole('img', { name: 'pasted.png' })).toBeVisible();

  // Shell commands reject file attachments as well as images.
  await composer.fill('!ls');
  await expect(page.getByText('Remove attachments before running a shell command.', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Run shell command', exact: true })).toBeDisabled();

  // Failed upload keeps text, image, and file drafts without starting a turn.
  await composer.fill('Analyze both attachments');
  await page.route('**/files/upload', route => route.fulfill({
    status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'Upload disk full' }),
  }));
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByRole('alert').getByText('Upload disk full')).toBeVisible();
  expect(gate.native.writes).toHaveLength(0);
  await expect(composer).toHaveValue('Analyze both attachments');
  await expect(attachments.getByText('report.csv', { exact: true })).toBeVisible();
  await expect(attachments.getByRole('img', { name: 'pasted.png' })).toBeVisible();

  // Unroute and send: file uploads to ~/.gate/uploads and both file path & image reach turn/start.
  await page.unroute('**/files/upload');
  let uploadedPath = '';
  try {
    await page.getByRole('button', { name: 'Send message', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Stop current turn', exact: true })).toBeVisible();
    await expect(attachments).toHaveCount(0);

    expect(gate.native.writes).toHaveLength(1);
    const input = gate.native.writes[0].params.input;
    const textPart = input.find(part => part.type === 'text');
    const imagePart = input.find(part => part.type === 'image');
    expect(imagePart?.url).toMatch(/^data:image\/png;base64,/);
    const match = textPart?.text?.match(/Attached files:\n- (\/.+\/.gate\/uploads\/[^\n]+-report\.csv) \(report\.csv\)/);
    expect(match).toBeTruthy();
    uploadedPath = match[1];
    expect(textPart.text.startsWith('Analyze both attachments\n\nAttached files:\n')).toBe(true);

    const diskContent = await fs.readFile(uploadedPath, 'utf8');
    expect(diskContent).toBe('k,v\na,1\n');
    const stat = await fs.stat(uploadedPath);
    expect(stat.mode & 0o777).toBe(0o600);
  } finally {
    if (uploadedPath) await fs.rm(uploadedPath, { force: true });
  }
});
