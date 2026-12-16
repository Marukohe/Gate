// Split streaming Markdown into independent top-level blocks so completed prefixes stay cached
// while only the actively growing tail re-parses each animation frame.
const REF_DEF_RE = /^[ ]{0,3}\[[^\]]+\]:\s/;
const FOOTNOTE_RE = /\[\^/;
const FENCE_RE = /^[ ]{0,3}(`{3,}|~{3,})/;
const LIST_ITEM_RE = /^[ ]{0,3}(?:[-*+]|\d+[.)])\s/;
const BLOCKQUOTE_RE = /^[ ]{0,3}>/;
const INDENTED_RE = /^(?: {2,}|\t)/;

export function splitStableMarkdownBlocks(text: string): string[] {
  if (text.length < 256 || REF_DEF_RE.test(text) || FOOTNOTE_RE.test(text)) return [text];
  // Quick scan for multi-line reference definitions before splitting.
  if (/\n[ ]{0,3}\[[^\]]+\]:\s/.test(text)) return [text];

  const lines = text.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let fenceChar = '';
  let fenceLen = 0;
  let inDisplayMath = false;
  let inHtmlComment = false;
  let inList = false;

  const flush = () => {
    const chunk = current.join('\n').trimEnd();
    if (chunk) blocks.push(chunk);
    current = [];
    inList = false;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (fenceChar) {
      current.push(line);
      const trimmed = line.trim();
      if (trimmed.length >= fenceLen && trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
          trimmed.split('').every(ch => ch === fenceChar)) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    if (inDisplayMath) {
      current.push(line);
      if (/^[ ]{0,3}\$\$[ \t]*$/.test(line)) inDisplayMath = false;
      continue;
    }

    if (inHtmlComment) {
      current.push(line);
      if (line.includes('-->')) inHtmlComment = false;
      continue;
    }

    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const ch = marker[0];
      // Backtick fences cannot contain backticks in their info string.
      const rest = line.slice(fenceMatch[0].length);
      if (ch === '~' || !rest.includes('`')) {
        fenceChar = ch;
        fenceLen = marker.length;
        current.push(line);
        continue;
      }
    }

    if (/^[ ]{0,3}\$\$[ \t]*$/.test(line)) {
      inDisplayMath = true;
      current.push(line);
      continue;
    }

    if (line.includes('<!--') && !line.includes('-->')) {
      inHtmlComment = true;
      current.push(line);
      continue;
    }

    if (/^\s*$/.test(line)) {
      // Look ahead to the next non-blank line to avoid splitting loose lists, indented continuations, or blockquotes.
      let nextIdx = i + 1;
      while (nextIdx < lines.length && /^\s*$/.test(lines[nextIdx])) nextIdx++;
      const nextLine = nextIdx < lines.length ? lines[nextIdx] : '';
      const continueCurrent =
        !nextLine ||
        INDENTED_RE.test(nextLine) ||
        BLOCKQUOTE_RE.test(nextLine) ||
        (inList && LIST_ITEM_RE.test(nextLine));
      if (continueCurrent) {
        current.push(line);
      } else {
        flush();
        i = nextIdx - 1;
      }
      continue;
    }

    if (LIST_ITEM_RE.test(line)) inList = true;
    current.push(line);
  }

  flush();
  return blocks.length > 1 ? blocks : [text];
}
