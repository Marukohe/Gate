// Parser-level CJK-friendly flanking rules for strong (**, __) and GFM strikethrough (~~).
// Single-marker emphasis (* and _) keeps standard CommonMark rules so Chinese arithmetic expressions
// like `单价*(1+税率)*数量` and `长*（宽+高）*2` never lose multiplication signs.
// Registered as a remark plugin via micromarkExtensions so source text is never rewritten, no invisible
// characters are inserted, and code blocks, inline code, math, URLs, and escaped markers stay untouched.

type MicromarkCode = number | null;
type MicromarkState = (code: MicromarkCode) => MicromarkState | void;

interface MicromarkToken {
  type: string;
  start: unknown;
  end: unknown;
  _open?: boolean;
  _close?: boolean;
  _cjkDotDashOpen?: boolean;
}

interface MicromarkEffects {
  enter(type: string): MicromarkToken;
  exit(type: string): MicromarkToken;
  consume(code: MicromarkCode): void;
}

interface MicromarkConstruct {
  name?: string;
  tokenize: (this: MicromarkTokenizeContext, effects: MicromarkEffects, ok: MicromarkState, nok: MicromarkState) => MicromarkState;
  resolveAll?: (events: unknown[], context: MicromarkTokenizeContext) => unknown[];
}

interface MicromarkTokenizeContext {
  previous: MicromarkCode;
  events: [string, MicromarkToken, MicromarkTokenizeContext][];
  sliceSerialize(token: { start: unknown; end: unknown }): string;
  parser: {
    constructs: {
      attentionMarkers: { null?: number[] };
      insideSpan: { null?: MicromarkConstruct[] };
    };
  };
}

interface MicromarkExtension {
  text?: Record<number, MicromarkConstruct>;
}

const ASTERISK = 42;
const HYPHEN = 45;
const DOT = 46;
const SLASH = 47;
const UNDERSCORE = 95;
const TILDE = 126;

const WHITESPACE = 1;
const PUNCTUATION = 2;

const UNICODE_PUNCT = /\p{P}|\p{S}/u;
const UNICODE_SPACE = /\s/;
// Scripts that do not separate words with spaces (Han, Hiragana, Katakana, Hangul).
const CJK_SCRIPT = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u;

// Non-CJK-exclusive punctuation allowed to open a strong/strikethrough span (`**`, `__`, `~~`)
// when preceded by a CJK character. Includes `.`, `-`, `+` for common tech terms (`**.env**`,
// `**--fast**`, `**+1**`), while excluding `/` so globs like `**/*.ts` stay untouched.
const SHARED_OPEN_PUNCT = new Set([
  34, // "
  35, // #
  36, // $
  39, // '
  40, // (
  43, // +
  45, // -
  46, // .
  60, // <
  64, // @
  91, // [
  96, // `
  123, // {
  0x00B7, // ·
  0x2014, // —
  0x2018, // ‘
  0x201C, // “
  0x2026, // …
]);

// Non-CJK-exclusive punctuation allowed to close a strong/strikethrough span (`**`, `__`, `~~`)
// when followed by a CJK character. Includes `+` for `**C++**语言`, while excluding `/` and `\`
// so path globs like `匹配src/**和test/**目录` stay literal.
const SHARED_CLOSE_PUNCT = new Set([
  33, // !
  34, // "
  37, // %
  39, // '
  41, // )
  43, // +
  44, // ,
  46, // .
  58, // :
  59, // ;
  62, // >
  63, // ?
  93, // ]
  96, // `
  125, // }
  0x00B7, // ·
  0x2014, // —
  0x2019, // ’
  0x201D, // ”
  0x2026, // …
]);

function classify(code: MicromarkCode): 0 | 1 | 2 {
  if (code === null || code < 0 || code === 32) return WHITESPACE;
  const ch = String.fromCharCode(code);
  if (UNICODE_SPACE.test(ch)) return WHITESPACE;
  if (UNICODE_PUNCT.test(ch)) return PUNCTUATION;
  return 0;
}

function isAsciiDigit(code: MicromarkCode): boolean {
  return code !== null && code >= 48 && code <= 57;
}

function isCjk(code: MicromarkCode): boolean {
  if (code === null || code < 0x1100) return false;
  if (code >= 0x4E00 && code <= 0x9FFF) return true;
  return CJK_SCRIPT.test(String.fromCharCode(code));
}

// Punctuation exclusive to CJK/fullwidth typography (never used in pure English prose, unlike “ ” ‘ ’).
function isExclusiveCjkPunct(code: MicromarkCode): boolean {
  if (code === null || code < 0x3001) return false;
  // CJK Symbols and Punctuation (excluding U+3000 ideographic space), Vertical/Compatibility/Small Forms, Fullwidth punctuation.
  if (code >= 0x3001 && code <= 0x303F) return true;
  if (code >= 0xFE10 && code <= 0xFE1F) return true;
  if (code >= 0xFE30 && code <= 0xFE6F) return true;
  if (
    (code >= 0xFF01 && code <= 0xFF0F) ||
    (code >= 0xFF1A && code <= 0xFF20) ||
    (code >= 0xFF3B && code <= 0xFF40) ||
    (code >= 0xFF5B && code <= 0xFF65)
  ) return true;
  return false;
}

function isCjkOpenFlank(previous: MicromarkCode, code: MicromarkCode, afterClass: 0 | 1 | 2): boolean {
  if (afterClass !== PUNCTUATION || code === null) return false;
  return isExclusiveCjkPunct(code) || (isCjk(previous) && SHARED_OPEN_PUNCT.has(code));
}

function isCjkCloseFlank(previous: MicromarkCode, code: MicromarkCode, beforeClass: 0 | 1 | 2): boolean {
  if (beforeClass !== PUNCTUATION || previous === null) return false;
  return isExclusiveCjkPunct(previous) || (isCjk(code) && SHARED_CLOSE_PUNCT.has(previous));
}

function delegateResolveAll(name: string) {
  return (events: unknown[], context: MicromarkTokenizeContext): unknown[] => {
    const builtin = context.parser.constructs.insideSpan.null?.find((construct) => construct.name === name);
    return builtin?.resolveAll ? builtin.resolveAll(events, context) : events;
  };
}

// Compact dot/dash tech token allowed inside CJK-adjacent `**.env**` / `**--fast**` bold spans
// (ASCII identifier/path chars ending in alphanumeric, so globs like `**.ts和**.tsx`, `**.ts,` or `**.tsx，` never open bold).
const COMPACT_DOT_DASH_TOKEN = /^[.-][A-Za-z0-9._/+=-]*[A-Za-z0-9]$/;

const cjkAttentionConstruct: MicromarkConstruct = {
  name: 'cjkAttention',
  resolveAll(events, context) {
    // Only allow CJK-preceded `**.` / `**-` runs to open when immediately closed by `**` around a compact
    // tech token (e.g. `编辑**.env**文件`, `使用**--fast**选项`). Globs (`匹配**.ts和**.tsx`,
    // `匹配**.ts和**-test.ts`, `匹配**.ts和**.tsx，**注意：**先备份`) cannot open bold spans.
    const typed = events as [string, MicromarkToken, MicromarkTokenizeContext][];
    const seqTokens: MicromarkToken[] = [];
    for (let i = 0; i < typed.length; i++) {
      if (typed[i][0] === 'enter' && typed[i][1].type === 'attentionSequence') {
        seqTokens.push(typed[i][1]);
      }
    }
    for (let i = 0; i < seqTokens.length; i++) {
      const current = seqTokens[i];
      if (!current._cjkDotDashOpen) continue;
      const next = seqTokens[i + 1];
      const between = next && next._close && !next._cjkDotDashOpen && context.sliceSerialize(next).startsWith('**')
        ? context.sliceSerialize({ start: current.end, end: next.start })
        : '';
      if (!COMPACT_DOT_DASH_TOKEN.test(between)) {
        current._open = false;
      }
    }
    const builtin = context.parser.constructs.insideSpan.null?.find((construct) => construct.name === 'attention');
    return builtin?.resolveAll ? builtin.resolveAll(events, context) : events;
  },
  tokenize(effects, ok) {
    const attentionMarkers = this.parser.constructs.attentionMarkers.null ?? [];
    const previous = this.previous;
    const before = classify(previous);
    let marker: MicromarkCode = null;
    let size = 0;

    const start: MicromarkState = (code) => {
      marker = code;
      effects.enter('attentionSequence');
      return inside(code);
    };

    const inside: MicromarkState = (code) => {
      if (code === marker) {
        effects.consume(code);
        size++;
        return inside;
      }
      const token = effects.exit('attentionSequence');
      // Keep numeric exponentiation (`2**3**4`), directory/recursive globs (`src/**`, `**/*.ts`),
      // and slash-dot globs (`/*.tsx`) literal so they never pair with later bold spans
      // and rendered Markdown matches plain-text previews.
      if (
        (marker === ASTERISK && size === 2 && isAsciiDigit(previous) && isAsciiDigit(code)) ||
        (marker === ASTERISK && size === 2 && (previous === SLASH || code === SLASH)) ||
        (marker === ASTERISK && size === 1 && previous === SLASH && code === DOT)
      ) {
        token._open = false;
        token._close = false;
        return ok(code);
      }
      const after = classify(code);
      // Only relax strong sequences (`**`, `__`, length >= 2); keep single `*` / `_` strictly CommonMark
      // so arithmetic like `单价*(1+税率)*数量` and `长*（宽+高）*2` keep their multiplication signs.
      const allowCjk = size >= 2;
      const cjkOpen = allowCjk && isCjkOpenFlank(previous, code, after);
      const cjkClose = allowCjk && isCjkCloseFlank(previous, code, before);
      const open = !after || (after === PUNCTUATION && Boolean(before)) || cjkOpen || (code !== null && attentionMarkers.includes(code));
      const close = !before || (before === PUNCTUATION && Boolean(after)) || cjkClose || (previous !== null && attentionMarkers.includes(previous));
      // Allow `__` between CJK characters (e.g. `请看__注意：__先备份`), while keeping single `_` and ASCII/mixed snake_case standard.
      const betweenCjk = allowCjk && isCjk(previous) && isCjk(code);
      const openBoundary = Boolean(before) || cjkOpen || betweenCjk;
      const closeBoundary = Boolean(after) || cjkClose || betweenCjk;
      token._open = Boolean(marker === ASTERISK ? open : open && (openBoundary || !close));
      token._close = Boolean(marker === ASTERISK ? close : close && (closeBoundary || !open));
      if (marker === ASTERISK && size >= 2 && cjkOpen && (code === DOT || code === HYPHEN)) {
        token._cjkDotDashOpen = true;
      }
      return ok(code);
    };

    return start;
  },
};

const cjkStrikethroughConstruct: MicromarkConstruct = {
  name: 'cjkStrikethrough',
  resolveAll: delegateResolveAll('strikethrough'),
  tokenize(effects, ok, nok) {
    const previous = this.previous;
    const events = this.events;
    let size = 0;

    const start: MicromarkState = (code) => {
      if (previous === TILDE && events.length > 0 && events[events.length - 1][1].type !== 'characterEscape') {
        return nok(code);
      }
      effects.enter('strikethroughSequenceTemporary');
      return more(code);
    };

    const more: MicromarkState = (code) => {
      if (code === TILDE) {
        if (size > 1) return nok(code);
        effects.consume(code);
        size++;
        return more;
      }
      const token = effects.exit('strikethroughSequenceTemporary');
      const before = classify(previous);
      const after = classify(code);
      const allowCjk = size >= 2;
      const cjkOpen = allowCjk && isCjkOpenFlank(previous, code, after);
      const cjkClose = allowCjk && isCjkCloseFlank(previous, code, before);
      token._open = Boolean(!after || (after === PUNCTUATION && Boolean(before)) || cjkOpen);
      token._close = Boolean(!before || (before === PUNCTUATION && Boolean(after)) || cjkClose);
      return ok(code);
    };

    return start;
  },
};

const cjkMicromarkExtension: MicromarkExtension = {
  text: {
    [ASTERISK]: cjkAttentionConstruct,
    [UNDERSCORE]: cjkAttentionConstruct,
    [TILDE]: cjkStrikethroughConstruct,
  },
};

/**
 * Remark plugin that extends micromark's strong (`**`, `__`) and GFM strikethrough (`~~`) flanking checks
 * so CJK punctuation and CJK-adjacent punctuation pair cleanly without modifying source text.
 */
export function remarkCjkEmphasis(this: { data(): object }) {
  const data = this.data() as { micromarkExtensions?: MicromarkExtension[] };
  const extensions = data.micromarkExtensions ?? (data.micromarkExtensions = []);
  extensions.push(cjkMicromarkExtension);
}

function stripStrongAsterisks(s: string): string {
  interface AsteriskRun {
    start: number;
    end: number;
    remaining: number;
    open: boolean;
    close: boolean;
    cjkDotDashOpen: boolean;
  }

  const runs: AsteriskRun[] = [];
  for (const match of s.matchAll(/\*{2,}/g)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    const prevCode = start > 0 ? s.charCodeAt(start - 1) : null;
    const nextCode = end < s.length ? s.charCodeAt(end) : null;
    const before = classify(prevCode);
    const after = classify(nextCode);
    const cjkOpen = isCjkOpenFlank(prevCode, nextCode, after);
    const cjkClose = isCjkCloseFlank(prevCode, nextCode, before);
    const open = !after || (after === PUNCTUATION && Boolean(before)) || cjkOpen;
    const close = !before || (before === PUNCTUATION && Boolean(after)) || cjkClose;
    runs.push({
      start,
      end,
      remaining: match[0].length,
      open,
      close,
      cjkDotDashOpen: cjkOpen && (nextCode === DOT || nextCode === HYPHEN),
    });
  }
  if (runs.length < 2) return s;

  for (let i = 0; i < runs.length; i++) {
    const current = runs[i];
    if (!current.cjkDotDashOpen) continue;
    const next = runs[i + 1];
    const between = next && next.close && !next.cjkDotDashOpen ? s.slice(current.end, next.start) : '';
    if (!COMPACT_DOT_DASH_TOKEN.test(between)) {
      current.open = false;
    }
  }

  const stack: AsteriskRun[] = [];
  let prevEnd = 0;
  for (const run of runs) {
    if (s.slice(prevEnd, run.start).includes('\n\n')) {
      stack.length = 0;
    }
    prevEnd = run.end;
    while (run.close && run.remaining >= 2 && stack.length > 0) {
      const opener = stack[stack.length - 1];
      if (run.start === opener.end) break;
      const take = Math.min(opener.remaining, run.remaining);
      opener.remaining -= take;
      run.remaining -= take;
      if (opener.remaining < 2) stack.pop();
    }
    if (run.open && run.remaining >= 2) {
      stack.push(run);
    }
  }

  let out = '';
  let cursor = 0;
  for (const run of runs) {
    out += s.slice(cursor, run.start);
    if (run.remaining > 0) out += '*'.repeat(run.remaining);
    cursor = run.end;
  }
  out += s.slice(cursor);
  return out;
}

/**
 * Strips inline Markdown strong/italic/strikethrough/code markers for single-line plain-text previews
 * (sidebar team rows, member remarks, Needs-you question previews), matching rendered Markdown:
 * keeps arithmetic (`单价*(1+税率)*数量`, `长*（宽+高）*2`, `2**3**4`), inline code contents,
 * file globs (`*.ts`, `**.ts`, `**-test.ts`, `src/**`, `**\/*.tsx`), and path underscores (`__tests__`) intact.
 */
export function plainMarkdownPreview(text: string): string {
  // Mask inline code spans, numeric exponentiation, and directory/recursive globs with collision-free
  // tokens. Inline code keeps surrounding backticks during strong pairing so boundary flanking checks
  // match the Markdown parser (e.g. `运行**`npm run build`**命令` and `**请看 `file.ts`** 文档`).
  let sentinel = '\uE000';
  while (text.includes(sentinel)) sentinel += '\uE000';
  const saved: string[] = [];
  const stash = (value: string) => {
    const id = saved.length;
    saved.push(value);
    return `${sentinel}${id}\uE001`;
  };
  let s = text.replace(/`([^`\n]+)`/g, (_match, inner: string) => `\`${stash(inner)}\``);
  s = s.replace(/(?<=\d)\*\*(?=\d)/g, () => stash('**'));
  s = s.replace(/\/\*\*(?!\*)/g, () => stash('/**'));
  s = s.replace(/(?<!\*)\*\*\//g, () => stash('**/'));

  s = s.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '$1');
  s = stripStrongAsterisks(s);
  s = s.replace(/(?<![\w/\\])__(?=\S)(.+?)(?<=\S)__(?![\w/\\])/g, '$1');
  // Strip standard space-bounded italic (`Read *this* and _that_.`, `请看 *重点* 和 _注意_。`)
  // without touching CJK-adjacent arithmetic (`单价*(1+税率)*数量`, `长*（宽+高）*2`) or globs.
  s = s.replace(/(^|\s)\*(?![\s*\p{P}\p{S}])([^*\n]+?)(?<![\s*])\*(?=$|\s|[\p{P}\p{S}])/gu, '$1$2');
  s = s.replace(/(^|\s)_(?![\s_\p{P}\p{S}])([^_\n]+?)(?<![\s_])_(?=$|\s|[\p{P}\p{S}])/gu, '$1$2');
  // Clean up dangling markers left by server-side truncation ending with ellipsis (e.g. "**正在处理中…" or "`file…").
  s = s.replace(/(?<!\/)\*\*(?![/\s.-])([^*\n]+…)$/, '$1').replace(/`/g, '');

  if (saved.length) {
    const restore = new RegExp(`${sentinel}(\\d+)\uE001`, 'g');
    s = s.replace(restore, (_match, index: string) => saved[Number(index)] ?? '');
  }
  return s.replace(/\s+/g, ' ').trim();
}
