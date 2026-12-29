import { expect } from 'playwright/test';
import { test } from './gate.mjs';

const sampleMarkdown = [
  '已更新为**“稍大”**那版，请确认：',
  '',
  '- **注意：**先备份，请看__注意：__先备份',
  '- 请看**《说明》**第二页和**"beta"**版本',
  '- **完成。**下一步，运行**`npm run build`**命令',
  '- 支持**C++**语言、使用**--fast**选项、编辑**.env**文件、~~“旧版”~~新版',
  '- Read *this* and _that_.',
  '- 请看 *重点* 和 _注意_。',
  '- 单价*(1+税率)*数量',
  '- 长*（宽+高）*2',
  '- Run **/compact** now',
  '- 使用 **/compact** 命令',
  '- **/api/teams** returns',
  '- The **src/** folder',
  '- **/help**: show',
  '- 目录 **src/**：',
  '- 保持 `**“代码”**那版` 和 \\*\\*“转义”\\*\\*那版',
  '- Edit **.env**.',
  '- 匹配**.ts和**.tsx，**注意：**先备份',
  '- 匹配**.ts和**-test.ts',
  '- 匹配src/**和test/**目录',
  '- 进入**src/**目录',
  '- 匹配**.ts和**.tsx',
  '- 匹配**-test.ts和**-spec.ts',
  '- 目录src/*和lib/*下的文件',
  '- 匹配*-test.ts和*-spec.ts',
  '- 匹配*.ts和*.tsx',
  '- Read**“this”**now',
  '- foo**bar:**baz',
].join('\n');

async function assertCjkMarkdown(container) {
  await expect(container.locator('strong', { hasText: '“稍大”' })).toBeVisible();
  await expect(container.locator('strong', { hasText: '注意：' })).toHaveCount(3);
  await expect(container.locator('strong', { hasText: '《说明》' })).toBeVisible();
  await expect(container.locator('strong', { hasText: '"beta"' })).toBeVisible();
  await expect(container.locator('strong', { hasText: '完成。' })).toBeVisible();
  await expect(container.locator('strong code', { hasText: 'npm run build' })).toBeVisible();
  await expect(container.locator('strong', { hasText: 'C++' })).toBeVisible();
  await expect(container.locator('strong', { hasText: '--fast' })).toHaveCount(1);
  await expect(container.locator('strong', { hasText: '.env' })).toHaveCount(2);
  await expect(container.locator('strong', { hasText: '/compact' })).toHaveCount(2);
  await expect(container.locator('strong', { hasText: '/api/teams' })).toBeVisible();
  await expect(container.locator('strong', { hasText: 'src/' })).toHaveCount(2);
  await expect(container.locator('strong', { hasText: '/help' })).toBeVisible();
  await expect(container.locator('del', { hasText: '“旧版”' })).toBeVisible();

  // Standard italic still renders cleanly, while arithmetic keeps all literal asterisks.
  await expect(container.locator('em', { hasText: 'this' })).toBeVisible();
  await expect(container.locator('em', { hasText: 'that' })).toBeVisible();
  await expect(container.locator('em', { hasText: '重点' })).toBeVisible();
  await expect(container.locator('em', { hasText: '注意' })).toBeVisible();
  await expect(container).toContainText('单价*(1+税率)*数量');
  await expect(container).toContainText('长*（宽+高）*2');

  // Standard slash-delimited bold stays bold, while CJK globs and code/escapes stay literal.
  await expect(container).toContainText('Run /compact now');
  await expect(container).toContainText('使用 /compact 命令');
  await expect(container).toContainText('/api/teams returns');
  await expect(container).toContainText('The src/ folder');
  await expect(container).toContainText('/help: show');
  await expect(container).toContainText('目录 src/：');
  await expect(container.locator('code', { hasText: '**“代码”**那版' })).toBeVisible();
  await expect(container).toContainText('**“转义”**那版');
  await expect(container).toContainText('Edit .env.');
  await expect(container).toContainText('匹配**.ts和**.tsx，注意：先备份');
  await expect(container).toContainText('匹配**.ts和**-test.ts');
  await expect(container).toContainText('匹配src/**和test/**目录');
  await expect(container).toContainText('进入**src/**目录');
  await expect(container).toContainText('匹配**.ts和**.tsx');
  await expect(container).toContainText('匹配**-test.ts和**-spec.ts');
  await expect(container).toContainText('目录src/*和lib/*下的文件');
  await expect(container).toContainText('匹配*-test.ts和*-spec.ts');
  await expect(container).toContainText('匹配*.ts和*.tsx');
  await expect(container).toContainText('Read**“this”**now');
  await expect(container).toContainText('foo**bar:**baz');

  // Rendered text must match original text without exposed delimiters or invisible characters.
  const firstParagraph = await container.locator('p').first().innerText();
  expect(firstParagraph).toBe('已更新为“稍大”那版，请确认：');
  expect(firstParagraph).not.toMatch(/\u200A|\u200B|\u200C|\u200D|\uFEFF/);
}

test('standalone session renders CJK strong and standard italic while keeping arithmetic, exponentiation, and globs literal', async ({ page, gate }) => {
  const original = gate.native.request.bind(gate.native);
  gate.native.request = (method, params) => {
    if (method === 'thread/items/list') {
      return {
        data: [
          { item: { id: 'previous', type: 'agentMessage', text: 'Existing history' } },
          { item: { id: 'cjk-sample', type: 'agentMessage', text: sampleMarkdown } },
        ],
        nextCursor: null,
      };
    }
    return original(method, params);
  };

  await gate.open(page);
  const bubble = page.locator('[data-message-id="cjk-sample"] .markdown-prose');
  await expect(bubble).toBeVisible();
  await assertCjkMarkdown(bubble);
});

test('team chat and sidebar team preview stay consistent across CJK strong, standard italic, arithmetic, globs, and paths', async ({ page, gate }) => {
  const now = Date.now();
  const teamSummary = {
    id: 'team-cjk',
    name: 'CJK Demo',
    paused: false,
    running: 0,
    needsUser: 0,
    activeTasks: 0,
    members: [{ id: 'm1', handle: 'Claude', role: 'lead', title: 'Lead' }],
    last: {
      id: 2,
      from: 'm1',
      handle: 'Claude',
      text: '使用 **/compact** 命令，目录 **src/**：Edit **.env**. 匹配**.ts和**-test.ts，匹配**.ts和**.tsx，**注意：**先备份。Read *this* and _that_. 请看 *重点* 和 _注意_。client/src/lib/__tests__/usage.test.ts。',
      createdAt: now - 30_000,
    },
  };
  const teamDetail = {
    team: { id: 'team-cjk', name: 'CJK Demo', goal: 'Demo', handbook: '', createdAt: now - 60_000, paused: false, simpleMode: true },
    members: [{ id: 'm1', handle: 'Claude', role: 'lead', title: 'Lead', serverId: 's1', cwd: '/repo', duty: 'Lead' }],
    tasks: [],
    items: [],
    messages: [
      { id: 1, teamId: 'team-cjk', from: 'user', kind: 'message', text: '检查中文粗体', payload: {}, createdAt: now - 45_000 },
      { id: 2, teamId: 'team-cjk', from: 'm1', kind: 'report', text: sampleMarkdown, payload: {}, createdAt: now - 30_000 },
    ],
    activity: [],
    hasMore: false,
  };

  gate.native.beforeApi = (req, res, next) => {
    if (req.method === 'GET' && req.path === '/teams') {
      res.json({ teams: [teamSummary], sessions: [], images: true, roles: [] });
      return;
    }
    if (req.method === 'GET' && req.path === '/teams/team-cjk') {
      res.json(teamDetail);
      return;
    }
    next();
  };

  await gate.open(page);
  const teamRow = page.locator('.team-row', { hasText: 'CJK Demo' });
  await expect(teamRow).toBeVisible();
  await expect(teamRow.locator('.team-said')).toHaveText(
    'Claude: 使用 /compact 命令，目录 src/：Edit .env. 匹配**.ts和**-test.ts，匹配**.ts和**.tsx，注意：先备份。Read this and that. 请看 重点 和 注意。client/src/lib/__tests__/usage.test.ts。',
  );

  await teamRow.click();
  const teamProse = page.locator('[data-message-id="2"] .markdown-prose');
  await expect(teamProse).toBeVisible();
  await assertCjkMarkdown(teamProse);
});
