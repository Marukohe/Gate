import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { describe, expect, it } from 'vitest';
import { plainMarkdownPreview, remarkCjkEmphasis } from '../markdown-cjk';

function render(markdown: string, withMath = false): string {
  return renderToStaticMarkup(
    ReactMarkdown({
      remarkPlugins: withMath ? [remarkGfm, remarkCjkEmphasis, remarkMath] : [remarkGfm, remarkCjkEmphasis],
      children: markdown,
    }),
  );
}

function renderDefault(markdown: string): string {
  return renderToStaticMarkup(
    ReactMarkdown({
      remarkPlugins: [remarkGfm],
      children: markdown,
    }),
  );
}

describe('remarkCjkEmphasis', () => {
  it('renders CJK bold, italic, and strikethrough with Chinese or English punctuation adjacent to CJK characters', () => {
    expect(render('**“稍大”**那版')).toBe('<p><strong>“稍大”</strong>那版</p>');
    expect(render('请看**“稍大”**那版')).toBe('<p>请看<strong>“稍大”</strong>那版</p>');
    expect(render('**注意：**先备份')).toBe('<p><strong>注意：</strong>先备份</p>');
    expect(render('请看**《说明》**第二页')).toBe('<p>请看<strong>《说明》</strong>第二页</p>');
    expect(render('**完成。**下一步')).toBe('<p><strong>完成。</strong>下一步</p>');
    expect(render('请看**"beta"**版本')).toBe('<p>请看<strong>&quot;beta&quot;</strong>版本</p>');
    expect(render('**注意:**先备份')).toBe('<p><strong>注意:</strong>先备份</p>');
    expect(render('**注意：**API会返回404')).toBe('<p><strong>注意：</strong>API会返回404</p>');
    expect(render('请看**（重点）**和**【注意】**说明')).toBe('<p>请看<strong>（重点）</strong>和<strong>【注意】</strong>说明</p>');
    expect(render('*“斜体”*文字')).toBe('<p><em>“斜体”</em>文字</p>');
    expect(render('请看*《说明》*第二页')).toBe('<p>请看<em>《说明》</em>第二页</p>');
    expect(render('请看_“斜体”_文字')).toBe('<p>请看<em>“斜体”</em>文字</p>');
    expect(render('请看_注意：_先备份')).toBe('<p>请看<em>注意：</em>先备份</p>');
    expect(render('请看__注意：__先备份')).toBe('<p>请看<strong>注意：</strong>先备份</p>');
    expect(render('请看__《说明》__第二页')).toBe('<p>请看<strong>《说明》</strong>第二页</p>');
    expect(render('~~“旧版”~~新版')).toBe('<p><del>“旧版”</del>新版</p>');
    expect(render('请看~~《旧版》~~新版')).toBe('<p>请看<del>《旧版》</del>新版</p>');
    expect(render('***“既粗又斜”***那版')).toBe('<p><em><strong>“既粗又斜”</strong></em>那版</p>');
    expect(render('运行**`npm run build`**命令')).toBe('<p>运行<strong><code>npm run build</code></strong>命令</p>');
    expect(render('**`file.ts`**文档')).toBe('<p><strong><code>file.ts</code></strong>文档</p>');
    expect(render('**先看`a.ts`**再改')).toBe('<p><strong>先看<code>a.ts</code></strong>再改</p>');
  });

  it('inserts no invisible characters into rendered text', () => {
    const html = render('已更新为**“稍大”**那版，**注意：**先备份，请看**《说明》**第二页。');
    expect(html).not.toMatch(/\u200A|\u200B|\u200C|\u200D|\uFEFF/);
    expect(html.replace(/<[^>]+>/g, '')).toBe('已更新为“稍大”那版，注意：先备份，请看《说明》第二页。');
  });

  it('preserves code blocks, inline code, math, links, tables, and escaped markers', () => {
    expect(render('`**“代码”**那版`')).toBe('<p><code>**“代码”**那版</code></p>');
    expect(render('```md\n**“稍大”**那版\n```')).toContain('**“稍大”**那版');
    expect(render('```md\n**“稍大”**那版\n```')).not.toContain('<strong>');
    expect(render('\\*\\*“转义”\\*\\*那版')).toBe('<p>**“转义”**那版</p>');
    expect(render('\\*“转义”\\*那版')).toBe('<p>*“转义”*那版</p>');
    expect(render('\\~\\~“转义”\\~\\~那版')).toBe('<p>~~“转义”~~那版</p>');
    expect(render('[**“稍大”**那版](https://example.com/**a**)')).toBe(
      '<p><a href="https://example.com/**a**"><strong>“稍大”</strong>那版</a></p>',
    );
    expect(render('| 列 |\n| --- |\n| **“稍大”**那版 |')).toContain('<td><strong>“稍大”</strong>那版</td>');
    // Inline math stays math, not bold.
    const mathHtml = render('公式 $a * b + c * d$ 和 **“稍大”**那版', true);
    expect(mathHtml).toContain('<strong>“稍大”</strong>那版');
    expect(mathHtml).not.toContain('<em>');
  });

  it('does not alter 2**3**4, file globs, snake_case, or pure English Markdown behavior', () => {
    const unchanged = [
      '2**3**4',
      '2 ** 3 ** 4',
      'a * b * c',
      '*.ts and **/*.tsx',
      '匹配*.ts和*.tsx',
      '匹配**/*.ts和**/*.tsx',
      '目录src/*和lib/*下的文件',
      '匹配*-test.ts和*-spec.ts',
      'foo_bar_baz',
      '变量_1_值',
      'a**"b"**c',
      'Read**“this”**now',
      'run**`cmd`**now',
      'foo**bar:**baz',
      'a*"b"*c',
      '~~"old"~~new',
      'Hello **world**, *italic*, ~~strike~~, and `code`.',
    ];
    for (const sample of unchanged) {
      expect(render(sample)).toBe(renderDefault(sample));
    }
    expect(render('匹配*.ts和*.tsx')).toBe('<p>匹配*.ts和*.tsx</p>');
    expect(render('匹配**/*.ts')).toBe('<p>匹配**/*.ts</p>');
    expect(render('目录src/*和lib/*下的文件')).toBe('<p>目录src/*和lib/*下的文件</p>');
    expect(render('匹配*-test.ts和*-spec.ts')).toBe('<p>匹配*-test.ts和*-spec.ts</p>');
    expect(render('Read**“this”**now')).toBe('<p>Read**“this”**now</p>');
    expect(render('foo**bar:**baz')).toBe('<p>foo**bar:**baz</p>');
  });

  it('stays stable during streaming without flashing back to asterisks once closed', () => {
    expect(render('**“稍大')).toBe('<p>**“稍大</p>');
    expect(render('**“稍大”')).toBe('<p>**“稍大”</p>');
    expect(render('**“稍大”**')).toBe('<p><strong>“稍大”</strong></p>');
    expect(render('**“稍大”**那')).toBe('<p><strong>“稍大”</strong>那</p>');
    expect(render('**“稍大”**那版')).toBe('<p><strong>“稍大”</strong>那版</p>');
  });
});

describe('plainMarkdownPreview', () => {
  it('strips bold, italic, strikethrough, and code backticks cleanly while preserving code internals, globs, and math', () => {
    expect(plainMarkdownPreview('**“稍大”**那版')).toBe('“稍大”那版');
    expect(plainMarkdownPreview('已更新为**“稍大”**那版，支持*“斜体”*和~~“旧版”~~新版对比。')).toBe(
      '已更新为“稍大”那版，支持“斜体”和“旧版”新版对比。',
    );
    expect(plainMarkdownPreview('**请看 `file.ts`** 文档')).toBe('请看 file.ts 文档');
    expect(plainMarkdownPreview('**请看 `**star**`** 文档')).toBe('请看 **star** 文档');
    expect(plainMarkdownPreview('修复 #135**重点**内容')).toBe('修复 #135重点内容');
    expect(plainMarkdownPreview('iOS 18**已支持**这个功能')).toBe('iOS 18已支持这个功能');
    expect(plainMarkdownPreview('client/src/lib/__tests__/usage.test.ts')).toBe('client/src/lib/__tests__/usage.test.ts');
    expect(plainMarkdownPreview('foo/__init__.py 和 dir/_private_/a.ts')).toBe('foo/__init__.py 和 dir/_private_/a.ts');
    expect(plainMarkdownPreview('**Done:**\n\n`refund.ts` works.')).toBe('Done: refund.ts works.');
    expect(plainMarkdownPreview('`**“代码”**` 保持原样')).toBe('**“代码”** 保持原样');
    expect(plainMarkdownPreview('目录src/*和lib/*下的文件、匹配*-test.ts和*-spec.ts、*.ts 和 **/*.tsx')).toBe(
      '目录src/*和lib/*下的文件、匹配*-test.ts和*-spec.ts、*.ts 和 **/*.tsx',
    );
    expect(plainMarkdownPreview('2**3**4 和 a * b * c 和 foo_bar_baz')).toBe('2**3**4 和 a * b * c 和 foo_bar_baz');
    expect(plainMarkdownPreview('**正在处理中…')).toBe('正在处理中…');
  });
});
