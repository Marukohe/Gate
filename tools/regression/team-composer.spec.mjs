import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test.use({ serviceWorkers: 'block' });

async function hitArea(locator) {
  return locator.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const cx = Math.floor(r.left + r.width / 2);
    const cy = Math.floor(r.top + r.height / 2);
    const hits = (x, y) => {
      const target = document.elementFromPoint(x, y);
      return !!target && el.contains(target);
    };
    let left = cx;
    while (left - 1 >= 0 && hits(left - 1, cy)) left -= 1;
    let right = cx;
    while (right + 1 < window.innerWidth && hits(right + 1, cy)) right += 1;
    let top = cy;
    while (top - 1 >= 0 && hits(cx, top - 1)) top -= 1;
    let bottom = cy;
    while (bottom + 1 < window.innerHeight && hits(cx, bottom + 1)) bottom += 1;
    return {
      hitWidth: hits(cx, cy) ? right - left + 1 : 0,
      hitHeight: hits(cx, cy) ? bottom - top + 1 : 0,
    };
  });
}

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

  test(`send and attach buttons are symmetric with equal border insets and 44px touch targets (${name})`, async ({ page, gate }) => {
    const serverId = gate.serverUrl.split('/').at(-1);
    const { id } = gate.teamStore.createTeam('Shop', 'Build', [{ handle: 'Mira', role: 'lead', duty: '', serverId, cwd: '/repo' }]);
    await gate.open(page);
    await page.setViewportSize({ width, height: 844 });
    await page.goto(`${gate.origin}/#team/${id}`);

    const compose = page.locator('.team-compose');
    const attach = page.getByRole('button', { name: 'Attach images', exact: true });
    const send = page.getByRole('button', { name: 'Send to the team', exact: true });
    const input = page.getByLabel('Message the team', { exact: true });
    await expect(attach).toBeVisible();
    await expect(send).toBeVisible();

    const measureEdges = async () => {
      const [c, a, s] = await Promise.all([compose.boundingBox(), attach.boundingBox(), send.boundingBox()]);
      const [aStyle, sStyle] = await Promise.all([
        attach.evaluate((el) => ({ radius: getComputedStyle(el).borderRadius, icon: el.querySelector('svg')?.getBoundingClientRect() })),
        send.evaluate((el) => ({ radius: getComputedStyle(el).borderRadius, icon: el.querySelector('svg')?.getBoundingClientRect() })),
      ]);
      return {
        composeHeight: c.height,
        attach: { width: a.width, height: a.height, top: a.y - c.y, bottom: (c.y + c.height) - (a.y + a.height), outer: a.x - c.x, radius: aStyle.radius, iconW: aStyle.icon?.width, iconH: aStyle.icon?.height },
        send: { width: s.width, height: s.height, top: s.y - c.y, bottom: (c.y + c.height) - (s.y + s.height), outer: (c.x + c.width) - (s.x + s.width), radius: sStyle.radius, iconW: sStyle.icon?.width, iconH: sStyle.icon?.height },
      };
    };

    // Single-line (empty): same 32x32 size, radius, icon size, and identical top/bottom/outer distances to composer border.
    const empty = await measureEdges();
    const expectedEdge = touch ? 9 : 7; // 1px border + 2px padding + 6px/4px room
    expect(empty.composeHeight).toBe(touch ? 50 : 46);
    expect([empty.attach.width, empty.attach.height]).toEqual([32, 32]);
    expect([empty.send.width, empty.send.height]).toEqual([32, 32]);
    expect(empty.send.radius).toBe(empty.attach.radius);
    expect([empty.send.iconW, empty.send.iconH]).toEqual([empty.attach.iconW, empty.attach.iconH]);
    expect(empty.attach.top).toBeCloseTo(expectedEdge, 1);
    expect(empty.send.top).toBeCloseTo(expectedEdge, 1);
    expect(empty.attach.bottom).toBeCloseTo(expectedEdge, 1);
    expect(empty.send.bottom).toBeCloseTo(expectedEdge, 1);
    expect(empty.attach.outer).toBeCloseTo(expectedEdge, 1);
    expect(empty.send.outer).toBeCloseTo(expectedEdge, 1);

    // Multi-line: both buttons remain pinned to the bottom with symmetric bottom and outer insets.
    await input.fill('Line one\nLine two\nLine three');
    const multi = await measureEdges();
    expect(multi.composeHeight).toBeGreaterThan(empty.composeHeight);
    expect([multi.send.width, multi.send.height]).toEqual([32, 32]);
    expect(multi.attach.bottom).toBeCloseTo(expectedEdge, 1);
    expect(multi.send.bottom).toBeCloseTo(expectedEdge, 1);
    expect(multi.attach.outer).toBeCloseTo(expectedEdge, 1);
    expect(multi.send.outer).toBeCloseTo(expectedEdge, 1);
    expect(multi.send.top).toBeCloseTo(multi.attach.top, 1);

    // Hit area: on touch both buttons reach >= 44x44 without covering the text inside MentionInput.
    await input.fill('Symmetric send check');
    const [attachHit, sendHit, fieldBox, sendBox] = await Promise.all([
      hitArea(attach), hitArea(send), input.boundingBox(), send.boundingBox(),
    ]);
    if (touch) {
      expect(attachHit.hitWidth).toBeGreaterThanOrEqual(44);
      expect(attachHit.hitHeight).toBeGreaterThanOrEqual(44);
      expect(sendHit.hitWidth).toBeGreaterThanOrEqual(44);
      expect(sendHit.hitHeight).toBeGreaterThanOrEqual(44);
    }
    // Right edge of the text area still belongs to the input, not the send button.
    const textRightTarget = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, {
      x: fieldBox.x + fieldBox.width - 9,
      y: sendBox.y + sendBox.height / 2,
    });
    expect(textRightTarget).toBe('TEXTAREA');

    // Tapping/clicking the outer padding beside the send fill submits the message.
    const press = (x, y) => touch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
    const room = touch ? 5 : 3;
    await press(sendBox.x + sendBox.width + room, sendBox.y + sendBox.height / 2);
    await expect(page.getByRole('log', { name: 'Group messages' })).toContainText('Symmetric send check');
    await expect(input).toHaveValue('');

    // Older server without image attachments keeps the left slot and right send button symmetric.
    await page.route('**/api/teams', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      delete body.images;
      await route.fulfill({ response, json: body });
    });
    await page.reload();
    await expect(send).toBeVisible();
    await expect(attach).toHaveCount(0);
    const [cOld, slotOld, sOld] = await Promise.all([
      compose.boundingBox(),
      page.locator('.team-compose-slot').boundingBox(),
      send.boundingBox(),
    ]);
    expect(cOld.height).toBe(touch ? 50 : 46);
    expect([slotOld.width, slotOld.height]).toEqual([32, 32]);
    expect([sOld.width, sOld.height]).toEqual([32, 32]);
    expect(slotOld.x - cOld.x).toBeCloseTo((cOld.x + cOld.width) - (sOld.x + sOld.width), 1);
    expect(slotOld.y - cOld.y).toBeCloseTo(sOld.y - cOld.y, 1);
  });
});
