import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test('settings notification toggles and task completion alerts work in foreground and background', async ({ page, gate }) => {
  await page.addInitScript(() => {
    const sent = [];
    window.__notifications = sent;
    window.__hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__hidden });
    class FakeNotification {
      static permission = 'default';
      static async requestPermission() {
        FakeNotification.permission = 'granted';
        return 'granted';
      }
      constructor(title, options = {}) {
        sent.push({ title, ...options });
      }
      close() {}
    }
    window.Notification = FakeNotification;
  });

  await gate.open(page);
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
  const desktopSwitch = settings.getByRole('switch', { name: 'Desktop notifications', exact: true });
  const soundSwitch = settings.getByRole('switch', { name: 'Notification sound', exact: true });
  await expect(desktopSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(soundSwitch).toHaveAttribute('aria-checked', 'false');
  await expect(settings.getByRole('button', { name: 'Test notification', exact: true })).toHaveCount(0);

  await desktopSwitch.click();
  await expect(desktopSwitch).toHaveAttribute('aria-checked', 'true');
  await soundSwitch.click();
  await expect(soundSwitch).toHaveAttribute('aria-checked', 'true');

  await settings.getByRole('button', { name: 'Test notification', exact: true }).click();
  const afterTest = await page.evaluate(() => window.__notifications.length);
  expect(afterTest).toBe(1);
  await page.keyboard.press('Escape');

  // Start a turn so the current session transitions idle -> running.
  await page.getByLabel('Message', { exact: true }).fill('Run background check');
  await page.getByRole('button', { name: 'Send message', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Stop current turn', exact: true })).toBeVisible();
  gate.native.peer.emit('event', { method: 'turn/started', params: { threadId: gate.native.thread.id } });
  await expect(page.getByRole('button', { name: 'Running sessions', exact: true })).toContainText('1');

  // Simulate switching away to another tab, then completing the turn over WS.
  await page.evaluate(() => { window.__hidden = true; });
  gate.native.thread.status = { type: 'idle' };
  gate.native.thread.updatedAt += 1;
  gate.native.turns[0].status = 'completed';
  gate.native.peer.emit('event', { method: 'turn/completed', params: { threadId: gate.native.thread.id } });

  await expect.poll(() => page.evaluate(() => window.__notifications.length), { timeout: 5000 }).toBe(2);
  const completed = await page.evaluate(() => window.__notifications[1]);
  expect(completed.title).toBe('Review');
  expect(completed.body).toContain('Task completed');
  expect(completed.silent).toBe(true);
});
