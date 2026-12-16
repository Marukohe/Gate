// Detect and normalize LaTeX math delimiters outside code fences and inline code spans.
// Supports $$...$$, $...$, \[...\], and \(...\), and promotes standalone single-line $$...$$
// paragraphs to multiline display blocks so remark-math renders them as display equations.

const MATH_SIGNAL_RE = /\$\$|\\\[|\\\(|(?<![\\$])\$(?!\s)[^$\n]+?(?<!\s)\$(?![$\d])/;

function mapProse(text: string, transform: (prose: string) => string): string {
  const lines = text.split('\n');
  const out: string[] = [];
  let proseLines: string[] = [];
  let fenceChar = '';
  let fenceLen = 0;

  const transformInline = (prose: string) => {
    let result = '';
    let i = 0;
    let plainStart = 0;
    while (i < prose.length) {
      if (prose[i] === '`') {
        let ticks = 0;
        while (i + ticks < prose.length && prose[i + ticks] === '`') ticks++;
        const delim = '`'.repeat(ticks);
        const close = prose.indexOf(delim, i + ticks);
        if (close !== -1) {
          if (i > plainStart) result += transform(prose.slice(plainStart, i));
          result += prose.slice(i, close + ticks);
          i = close + ticks;
          plainStart = i;
          continue;
        }
        i += ticks;
        continue;
      }
      i++;
    }
    if (plainStart < prose.length) result += transform(prose.slice(plainStart));
    return result;
  };

  const flushProse = () => {
    if (!proseLines.length) return;
    out.push(transformInline(proseLines.join('\n')));
    proseLines = [];
  };

  for (const line of lines) {
    if (fenceChar) {
      out.push(line);
      const trimmed = line.trim();
      if (trimmed.length >= fenceLen && trimmed.startsWith(fenceChar.repeat(fenceLen)) &&
          trimmed.split('').every((ch) => ch === fenceChar)) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    const fence = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      const marker = fence[1];
      const ch = marker[0];
      const rest = line.slice(fence[0].length);
      if (ch === '~' || !rest.includes('`')) {
        flushProse();
        fenceChar = ch;
        fenceLen = marker.length;
        out.push(line);
        continue;
      }
    }
    proseLines.push(line);
  }
  flushProse();
  return out.join('\n');
}

export function hasMathSyntax(text: string): boolean {
  if (!text.includes('$') && !text.includes('\\[') && !text.includes('\\(')) return false;
  let found = false;
  mapProse(text, (prose) => {
    if (!found && MATH_SIGNAL_RE.test(prose)) found = true;
    return prose;
  });
  return found;
}

export function normalizeMathDelimiters(text: string): string {
  if (!hasMathSyntax(text)) return text;
  return mapProse(text, (prose) => {
    // Convert \[ ... \] display math to $$\n...\n$$
    let next = prose.replace(/\\\[([\s\S]+?)\\\]/g, (_match, expr: string) => `\n$$\n${expr.trim()}\n$$\n`);
    // Convert \( ... \) inline math to $...$
    next = next.replace(/\\\((.+?)\\\)/g, (_match, expr: string) => `$${expr.trim()}$`);
    // Promote standalone single-line $$...$$ paragraphs to multiline display math blocks for remark-math.
    next = next.replace(/^([ \t]*)\$\$([^\n]+?)\$\$([ \t]*)$/gm, (_match, indent: string, expr: string) => {
      const trimmed = expr.trim();
      return trimmed ? `${indent}$$\n${indent}${trimmed}\n${indent}$$` : _match;
    });
    return next;
  });
}
