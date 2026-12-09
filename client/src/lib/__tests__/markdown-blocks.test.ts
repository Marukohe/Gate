import { describe, expect, it } from 'vitest';
import { splitStableMarkdownBlocks } from '../markdown-blocks';

describe('splitStableMarkdownBlocks', () => {
  it('splits independent paragraphs and fenced code blocks while keeping fences intact', () => {
    const text = [
      'First paragraph with enough content to exceed the short-message threshold so block splitting activates cleanly for streaming replies.',
      '```ts\nfunction demo() {\n\n  return 1;\n}\n```',
      'Second paragraph after the code block with **bold** text and more details to confirm independent block boundaries.',
    ].join('\n\n');
    const blocks = splitStableMarkdownBlocks(text);
    expect(blocks).toHaveLength(3);
    expect(blocks[1]).toContain('return 1;');
    expect(blocks[2]).toContain('Second paragraph');
  });

  it('keeps loose ordered lists together so numbering does not reset', () => {
    const text = [
      '1. First ordered item with a long description so the total text easily exceeds the minimum splitting threshold for streaming.',
      '2. Second ordered item with another long description that should stay inside the same list block.',
      '3. Third ordered item completing the loose list without resetting numbering.',
      'Trailing paragraph outside the list.',
    ].join('\n\n');
    const blocks = splitStableMarkdownBlocks(text);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toContain('3. Third ordered item');
    expect(blocks[1]).toBe('Trailing paragraph outside the list.');
  });

  it('does not split documents with reference link definitions or footnotes', () => {
    const refDoc = 'A long paragraph referencing [Gate][g] with enough characters to exceed the 256 character threshold easily when streaming output arrives from an agent.\n\nSecond paragraph also referencing [Gate][g] in detail.\n\n[g]: https://example.com';
    expect(splitStableMarkdownBlocks(refDoc)).toEqual([refDoc]);

    const footnoteDoc = 'A long paragraph with a footnote[^1] and enough characters to exceed the 256 character threshold easily when streaming output arrives from an agent.\n\n[^1]: Footnote body text.';
    expect(splitStableMarkdownBlocks(footnoteDoc)).toEqual([footnoteDoc]);
  });
});
