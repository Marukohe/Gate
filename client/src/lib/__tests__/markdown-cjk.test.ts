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

function visibleText(html: string): string {
  return html.replace(/<[^>]+>/g, '');
}

describe('remarkCjkEmphasis', () => {
  it('renders CJK strong and strikethrough with Chinese or English punctuation, code spans, and tech tokens', () => {
    expect(render('**“稍大”**那版')).toBe('<p><strong>“稍大”</strong>那版</p>');
    expect(render('请看**“稍大”**那版')).toBe('<p>请看<strong>“稍大”</strong>那版</p>');
    expect(render('**注意：**先备份')).toBe('<p><strong>注意：</strong>先备份</p>');
    expect(render('请看**《说明》**第二页')).toBe('<p>请看<strong>《说明》</strong>第二页</p>');
    expect(render('**完成。**下一步')).toBe('<p><strong>完成。</strong>下一步</p>');
    expect(render('请看**"beta"**版本')).toBe('<p>请看<strong>&quot;beta&quot;</strong>版本</p>');
    expect(render('**注意:**先备份')).toBe('<p><strong>注意:</strong>先备份</p>');
    expect(render('**注意：**API会返回404')).toBe('<p><strong>注意：</strong>API会返回404</p>');
    expect(render('请看**（重点）**和**【注意】**说明')).toBe('<p>请看<strong>（重点）</strong>和<strong>【注意】</strong>说明</p>');
    expect(render('请看__注意：__先备份')).toBe('<p>请看<strong>注意：</strong>先备份</p>');
    expect(render('请看__《说明》__第二页')).toBe('<p>请看<strong>《说明》</strong>第二页</p>');
    expect(render('~~“旧版”~~新版')).toBe('<p><del>“旧版”</del>新版</p>');
    expect(render('请看~~《旧版》~~新版')).toBe('<p>请看<del>《旧版》</del>新版</p>');
    expect(render('***“既粗又斜”***那版')).toBe('<p><em><strong>“既粗又斜”</strong></em>那版</p>');
    expect(render('运行**`npm run build`**命令')).toBe('<p>运行<strong><code>npm run build</code></strong>命令</p>');
    expect(render('**`file.ts`**文档')).toBe('<p><strong><code>file.ts</code></strong>文档</p>');
    expect(render('**先看`a.ts`**再改')).toBe('<p><strong>先看<code>a.ts</code></strong>再改</p>');
    expect(render('**C++**语言')).toBe('<p><strong>C++</strong>语言</p>');
    expect(render('使用**--fast**选项')).toBe('<p>使用<strong>--fast</strong>选项</p>');
    expect(render('编辑**.env**文件')).toBe('<p>编辑<strong>.env</strong>文件</p>');
    expect(render('编辑**.env**和**.env.local**文件')).toBe('<p>编辑<strong>.env</strong>和<strong>.env.local</strong>文件</p>');
    expect(render('Edit **.env**.')).toBe('<p>Edit <strong>.env</strong>.</p>');
    expect(render('**中文**.')).toBe('<p><strong>中文</strong>.</p>');
    expect(render('请看**版本**-v2')).toBe('<p>请看<strong>版本</strong>-v2</p>');
    expect(render('Run **/compact** now')).toBe('<p>Run <strong>/compact</strong> now</p>');
    expect(render('使用 **/compact** 命令')).toBe('<p>使用 <strong>/compact</strong> 命令</p>');
    expect(render('**/api/teams** returns')).toBe('<p><strong>/api/teams</strong> returns</p>');
    expect(render('The **src/** folder')).toBe('<p>The <strong>src/</strong> folder</p>');
    expect(render('- **/help**: show')).toBe('<ul>\n<li><strong>/help</strong>: show</li>\n</ul>');
    expect(render('目录 **src/**：')).toBe('<p>目录 <strong>src/</strong>：</p>');
    expect(render('匹配**.ts和**.tsx，**注意：**先备份')).toBe('<p>匹配**.ts和**.tsx，<strong>注意：</strong>先备份</p>');
    expect(render('匹配**.ts,**注意：**先备份')).toBe('<p>匹配**.ts,<strong>注意：</strong>先备份</p>');
  });

  it('never loses any strong, emphasis, or strikethrough recognized by standard CommonMark', () => {
    const paritySamples = [
      'Run **/compact** now',
      '使用 **/compact** 命令',
      '**/api/teams** returns',
      'The **src/** folder',
      '- **/help**: show',
      '目录 **src/**：',
      '**foo**/**bar**',
      'Edit **.env**.',
      '**中文**.',
      '请看**版本**-v2',
      'Hello **world**, *italic*, _under_, ~~strike~~, and `code`.',
      'Read *this* and _that_.',
      '请看 *重点* 和 _注意_。',
      '普通 **粗体** 和 **多个** 词组。',
      '（**括号里**）和 “**引号里**”',
      '2**3**4',
      '**/*.ts 和 **/*.tsx',
      '匹配src/**和test/**目录，使用**--fast**选项。',
      '已更新为**“稍大”**那版，同时 **保留** *斜体* 和 ~~删除线~~。',
    ];
    const extractTags = (html: string) => html.match(/<(strong|em|del)>.*?<\/\1>/g) ?? [];
    for (const sample of paritySamples) {
      const baselineTags = extractTags(renderDefault(sample));
      const actualHtml = render(sample);
      for (const tag of baselineTags) {
        expect(actualHtml, `baseline tag missing for: ${sample}`).toContain(tag);
      }
    }
  });

  it('keeps single * and _ on standard CommonMark rules so Chinese arithmetic keeps multiplication signs', () => {
    const singleMarkerCases = [
      '单价*(1+税率)*数量',
      '长*（宽+高）*2',
      '*“斜体”*文字',
      '请看*《说明》*第二页',
      '请看_注意：_先备份',
      '请看_“斜体”_文字',
      'Read *this* and _that_.',
      '请看 *重点* 和 _注意_。',
    ];
    for (const sample of singleMarkerCases) {
      expect(render(sample)).toBe(renderDefault(sample));
    }
    expect(render('单价*(1+税率)*数量')).toBe('<p>单价*(1+税率)*数量</p>');
    expect(render('长*（宽+高）*2')).toBe('<p>长*（宽+高）*2</p>');
    expect(render('Read *this* and _that_.')).toBe('<p>Read <em>this</em> and <em>that</em>.</p>');
    expect(render('请看 *重点* 和 _注意_。')).toBe('<p>请看 <em>重点</em> 和 <em>注意</em>。</p>');
  });

  it('inserts no invisible characters into rendered text', () => {
    const html = render('已更新为**“稍大”**那版，**注意：**先备份，请看**《说明》**第二页。');
    expect(html).not.toMatch(/\u200A|\u200B|\u200C|\u200D|\uFEFF/);
    expect(visibleText(html)).toBe('已更新为“稍大”那版，注意：先备份，请看《说明》第二页。');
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

  it('matches standard CommonMark on pure English, 2**3**4, and globs while keeping CJK globs literal', () => {
    const literalPreserved = [
      '2 ** 3 ** 4',
      'a * b * c',
      '匹配*.ts和*.tsx',
      '匹配**.ts和**.tsx',
      '匹配**.ts和**-test.ts',
      '匹配**-test.ts和**-spec.ts',
      '匹配src/**和test/**目录',
      '进入**src/**目录',
      '目录src/*和lib/*下的文件',
      '匹配*-test.ts和*-spec.ts',
      'foo_bar_baz',
      '变量_1_值',
    ];
    for (const sample of literalPreserved) {
      expect(visibleText(render(sample))).toBe(sample);
      expect(plainMarkdownPreview(sample)).toBe(sample);
    }

    const standardUnchanged = [
      '2**3**4',
      '**/*.ts 和 **/*.tsx',
      'a**"b"**c',
      'Read**“this”**now',
      'run**`cmd`**now',
      'edit**.env**file',
      'use**--fast**flag',
      'use**C++**now',
      'foo**bar:**baz',
      'a*"b"*c',
      '~~"old"~~new',
      'Hello **world**, *italic*, _under_, ~~strike~~, and `code`.',
      'Run **/compact** now',
      '使用 **/compact** 命令',
      '**/api/teams** returns',
      'The **src/** folder',
      '- **/help**: show',
      '目录 **src/**：',
    ];
    for (const sample of standardUnchanged) {
      expect(render(sample)).toBe(renderDefault(sample));
    }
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
  it('strips strong, standard italic, strikethrough, and code backticks cleanly while preserving arithmetic, globs, code internals, and path underscores', () => {
    expect(plainMarkdownPreview('**“稍大”**那版')).toBe('“稍大”那版');
    expect(plainMarkdownPreview('**C++**语言、使用**--fast**选项、编辑**.env**文件')).toBe('C++语言、使用--fast选项、编辑.env文件');
    expect(plainMarkdownPreview('已更新为**“稍大”**那版，支持~~“旧版”~~新版对比。')).toBe(
      '已更新为“稍大”那版，支持“旧版”新版对比。',
    );
    expect(plainMarkdownPreview('Read *this* and _that_.')).toBe('Read this and that.');
    expect(plainMarkdownPreview('请看 *重点* 和 _注意_。')).toBe('请看 重点 和 注意。');
    expect(plainMarkdownPreview('单价*(1+税率)*数量 和 长*（宽+高）*2')).toBe('单价*(1+税率)*数量 和 长*（宽+高）*2');
    expect(plainMarkdownPreview('匹配src/**和test/**目录')).toBe('匹配src/**和test/**目录');
    expect(plainMarkdownPreview('进入**src/**目录')).toBe('进入**src/**目录');
    expect(plainMarkdownPreview('**/*.ts 和 **/*.tsx')).toBe('**/*.ts 和 **/*.tsx');
    expect(plainMarkdownPreview('Edit **.env**.')).toBe('Edit .env.');
    expect(plainMarkdownPreview('**中文**.')).toBe('中文.');
    expect(plainMarkdownPreview('请看**版本**-v2')).toBe('请看版本-v2');
    expect(plainMarkdownPreview('Run **/compact** now')).toBe('Run /compact now');
    expect(plainMarkdownPreview('使用 **/compact** 命令')).toBe('使用 /compact 命令');
    expect(plainMarkdownPreview('**/api/teams** returns')).toBe('/api/teams returns');
    expect(plainMarkdownPreview('The **src/** folder')).toBe('The src/ folder');
    expect(plainMarkdownPreview('- **/help**: show')).toBe('- /help: show');
    expect(plainMarkdownPreview('目录 **src/**：')).toBe('目录 src/：');
    expect(plainMarkdownPreview('***“既粗又斜”***那版')).toBe('“既粗又斜”那版');
    expect(plainMarkdownPreview('Read**“this”**now')).toBe('Read**“this”**now');
    expect(plainMarkdownPreview('匹配**.ts和**.tsx，**注意：**先备份')).toBe('匹配**.ts和**.tsx，注意：先备份');
    expect(plainMarkdownPreview('匹配**.ts,**注意：**先备份')).toBe('匹配**.ts,注意：先备份');
    expect(plainMarkdownPreview('匹配**.ts和**-test.ts')).toBe('匹配**.ts和**-test.ts');
    expect(plainMarkdownPreview('运行**`npm run build`**命令')).toBe('运行npm run build命令');
    expect(plainMarkdownPreview('匹配**.ts和**.tsx 和 匹配**-test.ts和**-spec.ts')).toBe(
      '匹配**.ts和**.tsx 和 匹配**-test.ts和**-spec.ts',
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
