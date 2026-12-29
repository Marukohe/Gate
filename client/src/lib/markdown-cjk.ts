// Parser-level CJK-friendly flanking rules for emphasis (*, _), strong (**, __), and GFM strikethrough (~, ~~).
// Registered as a remark plugin via micromarkExtensions so source text is never rewritten, no invisible
// characters are inserted, and code blocks, inline code, math, URLs, and escaped markers stay untouched.

type MicromarkCode = number | null;
type MicromarkState = (code: MicromarkCode) => MicromarkState | void;

interface MicromarkToken {
  type: string;
  _open?: boolean;
  _close?: boolean;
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
const UNDERSCORE = 95;
const TILDE = 126;

const WHITESPACE = 1;
const PUNCTUATION = 2;

const UNICODE_PUNCT = /\p{P}|\p{S}/u;
const UNICODE_SPACE = /\s/;
// Scripts that do not separate words with spaces (Han, Hiragana, Katakana, Hangul).
const CJK_SCRIPT = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u;

// Non-CJK-exclusive punctuation allowed to open an emphasized span when preceded by a CJK character.
// Excludes `.`, `/`, `-`, `+` so file globs like `匹配*.ts和*.tsx`, `匹配*-test.ts和*-spec.ts`,
// and `匹配**/*.ts` stay literal.
const SHARED_OPEN_PUNCT = new Set([
  34, // "
  35, // #
  36, // $
  39, // '
  40, // (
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

// Non-CJK-exclusive punctuation allowed to close an emphasized span when followed by a CJK character.
// Excludes `/` and `\` so path globs like `目录src/*和lib/*下的文件` stay literal.
const SHARED_CLOSE_PUNCT = new Set([
  33, // !
  34, // "
  37, // %
  39, // '
  41, // )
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

const cjkAttentionConstruct: MicromarkConstruct = {
  name: 'cjkAttention',
  resolveAll: delegateResolveAll('attention'),
  tokenize(effects, ok) {
    const attentionMarkers = this.parser.constructs.attentionMarkers.null ?? [];
    const previous = this.previous;
    const before = classify(previous);
    let marker: MicromarkCode = null;

    const start: MicromarkState = (code) => {
      marker = code;
      effects.enter('attentionSequence');
      return inside(code);
    };

    const inside: MicromarkState = (code) => {
      if (code === marker) {
        effects.consume(code);
        return inside;
      }
      const token = effects.exit('attentionSequence');
      const after = classify(code);
      const cjkOpen = isCjkOpenFlank(previous, code, after);
      const cjkClose = isCjkCloseFlank(previous, code, before);
      const open = !after || (after === PUNCTUATION && Boolean(before)) || cjkOpen || (code !== null && attentionMarkers.includes(code));
      const close = !before || (before === PUNCTUATION && Boolean(after)) || cjkClose || (previous !== null && attentionMarkers.includes(previous));
      // Allow `_` / `__` between CJK characters (e.g. `请看_注意：_先备份`), while keeping ASCII/mixed `foo_bar_baz` and `变量_1_值` literal.
      const betweenCjk = isCjk(previous) && isCjk(code);
      const openBoundary = Boolean(before) || cjkOpen || betweenCjk;
      const closeBoundary = Boolean(after) || cjkClose || betweenCjk;
      token._open = Boolean(marker === ASTERISK ? open : open && (openBoundary || !close));
      token._close = Boolean(marker === ASTERISK ? close : close && (closeBoundary || !open));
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
      const cjkOpen = isCjkOpenFlank(previous, code, after);
      const cjkClose = isCjkCloseFlank(previous, code, before);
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
 * Remark plugin that extends micromark's attention and GFM strikethrough flanking checks
 * so CJK punctuation and CJK-adjacent punctuation pair cleanly without modifying source text.
 */
export function remarkCjkEmphasis(this: { data(): object }) {
  const data = this.data() as { micromarkExtensions?: MicromarkExtension[] };
  const extensions = data.micromarkExtensions ?? (data.micromarkExtensions = []);
  extensions.push(cjkMicromarkExtension);
}

/**
 * Strips inline Markdown emphasis/code markers for single-line plain-text previews
 * (sidebar team rows, member remarks, Needs-you question previews), while keeping
 * inline code contents, file globs (`*.ts`, `*-test.ts`, `src/*`, `**\/*.tsx`),
 * math (`a * b * c`, `2**3**4`), and `snake_case` intact.
 */
export function plainMarkdownPreview(text: string): string {
  // Mask inline code spans and numeric exponentiation (`2**3**4`, `2**10`) with collision-free tokens
  // so emphasis spanning inline code (e.g. `**请看 `file.ts`** 文档`) pairs cleanly while code internals
  // and exponent asterisks stay intact.
  let sentinel = '\uE000';
  while (text.includes(sentinel)) sentinel += '\uE000';
  const saved: string[] = [];
  const stash = (value: string) => {
    const id = saved.length;
    saved.push(value);
    return `${sentinel}${id}\uE001`;
  };
  let s = text.replace(/`([^`\n]+)`/g, (_match, inner: string) => stash(inner));
  s = s.replace(/(?<=\d)\*\*(?=\d)/g, () => stash('**'));

  s = s.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '$1');
  s = s.replace(/(?<!\/)\*\*(?![/\s])(.+?)(?<=\S)\*\*(?!\/)/g, '$1');
  s = s.replace(/(?<![\w/\\])__(?=\S)(.+?)(?<=\S)__(?![\w/\\])/g, '$1');
  s = s.replace(/(?<![*\w/])\*(?![*.\s/-])(.+?)(?<=\S)\*(?![*\w/])/g, '$1');
  s = s.replace(/(?<![\w/\\])_(?=\S)(.+?)(?<=\S)_(?![\w/\\])/g, '$1');
  // Clean up dangling markers left by server-side truncation (e.g. "**正在处理中…" or "`file…").
  s = s.replace(/(?<!\/)\*\*(?![/\s])/g, '').replace(/`/g, '');

  if (saved.length) {
    const restore = new RegExp(`${sentinel}(\\d+)\uE001`, 'g');
    s = s.replace(restore, (_match, index: string) => saved[Number(index)] ?? '');
  }
  return s.replace(/\s+/g, ' ').trim();
}
