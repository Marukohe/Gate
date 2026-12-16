import { describe, expect, it } from 'vitest';
import { hasMathSyntax, normalizeMathDelimiters } from '../markdown-math';

describe('markdown math detection and normalization', () => {
  it('detects display, inline, and bracketed LaTeX while ignoring code spans and plain currency', () => {
    expect(hasMathSyntax('Plain text without math')).toBe(false);
    expect(hasMathSyntax('Costs $5 and $10 in USD')).toBe(false);
    expect(hasMathSyntax('Range $50-$100')).toBe(false);
    expect(hasMathSyntax('Run `echo $HOME` and `$$x$$`')).toBe(false);
    expect(hasMathSyntax('```sh\necho $$HOME\n```')).toBe(false);

    expect(hasMathSyntax('Inline $E = mc^2$ works')).toBe(true);
    expect(hasMathSyntax('$$\\frac{a}{b}$$')).toBe(true);
    expect(hasMathSyntax('\\[x^2 + y^2 = z^2\\]')).toBe(true);
    expect(hasMathSyntax('Value \\(\\alpha + \\beta\\) here')).toBe(true);
  });

  it('normalizes single-line $$...$$ and \\[...\\] / \\(...\\) without touching code blocks', () => {
    const formula = '$$\\text{波动} = \\frac{\\max(\\text{各轮分数}) - \\min(\\text{各轮分数})}{\\text{median}(\\text{各轮分数})} \\times 100\\%$$';
    expect(normalizeMathDelimiters(formula)).toBe(
      '$$\n\\text{波动} = \\frac{\\max(\\text{各轮分数}) - \\min(\\text{各轮分数})}{\\text{median}(\\text{各轮分数})} \\times 100\\%\n$$',
    );

    const mixed = [
      'Inline \\(x + 1\\) and code `\\(keep\\)`',
      '',
      '\\[\\sum_{i=1}^n i\\]',
      '',
      '```tex',
      '$$raw$$',
      '```',
    ].join('\n');
    const normalized = normalizeMathDelimiters(mixed);
    expect(normalized).toContain('Inline $x + 1$ and code `\\(keep\\)`');
    expect(normalized).toContain('$$\n\\sum_{i=1}^n i\n$$');
    expect(normalized).toContain('```tex\n$$raw$$\n```');
  });
});
