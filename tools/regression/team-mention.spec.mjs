import { expect } from 'playwright/test';
import { test } from './gate.mjs';

test.use({ deviceScaleFactor: 3 });
const handles = ['iOS', 'Designer', 'Will', '设计师'];
const text = `正文里的 @iOS 和 @Designer，还有 @Will、@设计师。

@iOS 在段落开头。

- @iOS：列表开头
- @Designer：列表开头
- @设计师：列表开头
- 列表中间的 @Will 和 @设计师

1. @Designer 编号列表

   @iOS 第二段

> @iOS 在引用里

| 成员 | 状态 |
| --- | --- |
| @Designer | 完成 |

### @iOS 标题`;

// Reads the drawn pixels, because a letter in a pseudo-element has no box to measure.
// `dx`/`dy` go from the circle's centre to the letter's, `off` from the tag's middle to the circle's, all in CSS pixels.
async function measure(page, tag, letters = null) {
  if (letters) await tag.locator('.team-at').evaluate((element, value) => { element.dataset.initial = value; }, letters);
  const png = (await tag.screenshot({ animations: 'disabled' })).toString('base64');
  return tag.evaluate(async (element, data) => {
    const image = new Image();
    image.src = 'data:image/png;base64,' + data;
    await image.decode();
    const canvas = Object.assign(document.createElement('canvas'), { width: image.width, height: image.height });
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const rgb = (color) => { context.fillStyle = color; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data]; };
    const style = getComputedStyle(element.querySelector('.team-at'), '::before');
    const fill = rgb(style.backgroundColor), ink = rgb(style.color);
    context.drawImage(image, 0, 0);
    const box = element.getBoundingClientRect(), scale = devicePixelRatio;
    const { data: pixels } = context.getImageData(0, 0, image.width, image.height);
    const near = (x, y, color) => [0, 1, 2].every((part) => Math.abs(pixels[(y * image.width + x) * 4 + part] - color[part]) < 40);
    const bounds = (test, [left, top, right, bottom]) => {
      const found = [Infinity, Infinity, -Infinity, -Infinity];
      for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) if (test(x, y)) {
        found[0] = Math.min(found[0], x); found[1] = Math.min(found[1], y); found[2] = Math.max(found[2], x + 1); found[3] = Math.max(found[3], y + 1);
      }
      return found;
    };
    // The name has the circle's colour in light mode, so stop before it.
    const end = Math.round((parseFloat(getComputedStyle(element).paddingLeft) + 15) * scale);
    const circle = bounds((x, y) => near(x, y, fill), [0, 0, end, image.height]);
    const [cx, cy, r] = [(circle[0] + circle[2]) / 2, (circle[1] + circle[3]) / 2, (circle[2] - circle[0]) / 2];
    const letter = bounds((x, y) => Math.hypot(x + 0.5 - cx, y + 0.5 - cy) < r - 2 && near(x, y, ink), circle);
    return { width: (circle[2] - circle[0]) / scale, height: (circle[3] - circle[1]) / scale, letter: (letter[3] - letter[1]) / scale,
      dx: ((letter[0] + letter[2]) / 2 - cx) / scale, dy: ((letter[1] + letter[3]) / 2 - cy) / scale,
      off: (cy - image.height / 2) / scale, tag: box.height };
  }, png);
}

async function open(page, gate) {
  const store = gate.teamStore, serverId = gate.serverUrl.split('/').at(-1);
  const { id } = store.createTeam('Tags', 'Ship', ['Lead', ...handles].map((handle, index) =>
    ({ handle, role: index ? 'developer' : 'lead', duty: '', serverId, cwd: '/repo' })));
  store.updateTeam(id, { paused: true });
  const [lead] = store.members(id);
  store.addMessage({ teamId: id, from: 'user', kind: 'chat', text: '@Designer 请和 @iOS 看一下' });
  store.addMessage({ teamId: id, from: lead.id, kind: 'chat', text });
  await gate.open(page);
  await page.getByRole('navigation', { name: 'Teams' }).getByRole('button', { name: /^Tags/ }).click();
  const log = page.getByRole('log', { name: 'Group messages' });
  await expect(log.locator('h3 .team-mention')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return log;
}

for (const colorScheme of ['light', 'dark']) test(`the letter of a member tag stays in the middle of its circle in ${colorScheme} mode`, async ({ page, gate }) => {
  await page.emulateMedia({ colorScheme });
  const log = await open(page, gate);
  const tags = log.locator('button.team-mention');
  await expect(tags).toHaveCount(17);
  const check = (value, name) => {
    for (const side of [value.width, value.height]) expect(Math.abs(side - 15), name).toBeLessThanOrEqual(0.7);
    expect(value.letter, name).toBeGreaterThan(5);
    expect(Math.abs(value.dx), name).toBeLessThanOrEqual(1);
    expect(Math.abs(value.dy), name).toBeLessThanOrEqual(1);
    expect(Math.abs(value.off), name).toBeLessThanOrEqual(0.7);
  };
  for (let index = 0; index < 17; index++) {
    const value = await measure(page, tags.nth(index));
    check(value, `tag ${index}: ${JSON.stringify(value)}`);
  }
  // The likely cause on macOS: the bullet's line was laid out inside the circle. It must not be a box that can take one.
  expect(await log.locator('li .team-at').first().evaluate((element) => {
    const { position, display } = getComputedStyle(element, '::before');
    return { position, display };
  })).toEqual({ position: 'absolute', display: 'block' });
  // A bullet's taller line at the start of the tag, other letters and other fonts do not move the letter either.
  const first = log.locator('li button.team-mention').first();
  await first.evaluate((element) => {
    const line = Object.assign(document.createElement('span'), { textContent: '\u200b' });
    line.style.lineHeight = '1.625rem';
    element.prepend(line);
  });
  check(await measure(page, first), 'taller line');
  for (const letters of ['W', 'QA', '设']) check(await measure(page, first, letters), letters);
  for (const font of ['serif', 'DejaVu Sans', 'Liberation Sans', 'Noto Sans CJK SC']) {
    await first.evaluate((element, family) => { element.style.fontFamily = family; }, font);
    check(await measure(page, first, 'D'), font);
  }
  // The @ stays in the text for copying and screen readers.
  await expect(log.locator('li button.team-mention').nth(1)).toHaveText('@Designer');
});
