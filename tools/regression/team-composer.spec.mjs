import { expect } from 'playwright/test';
import { test } from './gate.mjs';

for (const [name, width, touch] of [['mouse', 1280, false], ['touch', 390, true]]) test.describe(() => {
  test.use({ hasTouch: touch, isMobile: touch });
  test(`the attach button of a team takes presses around its fill and shows them (${name})`, async ({ page, gate }) => {
    const serverId = gate.serverUrl.split('/').at(-1);
    const { id } = gate.teamStore.createTeam('Shop', 'Build', [{ handle: 'Mira', role: 'lead', duty: '', serverId, cwd: '/repo' }]);
    await gate.open(page);
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${gate.origin}/#team/${id}`);
    const attach = page.getByRole('button', { name: 'Attach images', exact: true }), input = page.getByLabel('Message the team', { exact: true });
    await expect(attach).toBeVisible();
    const box = await attach.boundingBox(), field = await input.boundingBox(), row = await page.locator('.team-compose').boundingBox();
    expect([box.width, box.height]).toEqual([32, 32]);
    expect(row.height).toBe(touch ? 50 : 46);
    const press = (x, y) => touch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
    const middle = box.y + box.height / 2, room = touch ? 5 : 3;
    // Each side of the fill, up to 44px across on touch.
    for (const [x, y] of [[box.x - room, middle], [box.x + box.width + 3, middle], [box.x + 16, box.y - room], [box.x + 16, box.y + box.height + room]]) {
      const chooser = page.waitForEvent('filechooser');
      await press(x, y);
      await chooser;
    }
    await input.evaluate((element) => element.blur());
    // The first letter belongs to the text.
    await press(field.x + 9, middle);
    await expect(input).toBeFocused();

    const look = () => attach.evaluate((element) => { const { backgroundColor, color } = getComputedStyle(element); return { backgroundColor, color }; });
    await page.mouse.move(5, 5);
    const still = await look();
    await page.mouse.move(box.x + 16, middle);
    await page.mouse.down();
    await expect.poll(async () => { const now = await look(); return now.backgroundColor !== still.backgroundColor && now.color !== still.color; }).toBe(true);
    await page.mouse.up();
  });
});
