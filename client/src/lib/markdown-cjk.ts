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

// ASCII punctuation allowed to start an emphasized span right after a CJK character.
// Excludes `.` and `/` so file globs like `匹配*.ts和*.tsx` and `匹配**/*.ts和**/*.tsx` stay literal.
const ASCII_OPEN_PUNCT = new Set([
  33, // !
  34, // "
  35, // #
  36, // $
  39, // '
  40, // (
  43, // +
  45, // -
  60, // <
  63, // ?
  64, // @
  91, // [
  123, // {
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
  return CJK_SCRIPT.test(String.fromCharCode(code));
}

function isCjkPunct(code: MicromarkCode): boolean {
  if (code === null || code < 0x00B7) return false;
  if (code === 0x00B7) return true; // ·
  if (code < 0x2014) return false;
  if (
    code === 0x2014 || // —
    code === 0x2018 || // ‘
    code === 0x2019 || // ’
    code === 0x201C || // “
    code === 0x201D || // ”
    code === 0x2026 // …
  ) return true;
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
  return isCjkPunct(code) || (isCjk(previous) && ASCII_OPEN_PUNCT.has(code));
}

function isCjkCloseFlank(previous: MicromarkCode, code: MicromarkCode, beforeClass: 0 | 1 | 2): boolean {
  if (beforeClass !== PUNCTUATION || previous === null) return false;
  return isCjkPunct(previous) || isCjk(code);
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
      const openBoundary = Boolean(before) || cjkOpen;
      const closeBoundary = Boolean(after) || cjkClose;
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
 * file globs (`*.ts`, `**\/*.tsx`), math (`a * b * c`, `2**3**4`), and `snake_case` intact.
 */
export function plainMarkdownPreview(text: string): string {
  // Unwrap inline code spans without stripping literal markers inside code.
  const out = text.split(/(`[^`\n]+`)/g).map((part) => {
    if (part.length >= 2 && part.startsWith('`') && part.endsWith('`')) return part.slice(1, -1);
    let s = part;
    s = s.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '$1');
    s = s.replace(/(?<![\d/])\*\*(?![/\s])(.+?)(?<=\S)\*\*(?![\d/])/g, '$1');
    s = s.replace(/(?<!\w)__(?=\S)(.+?)(?<=\S)__(?!\w)/g, '$1');
    s = s.replace(/(?<![*\w/])\*(?![*.\s/])(.+?)(?<=\S)\*(?![*\w/])/g, '$1');
    s = s.replace(/(?<!\w)_(?=\S)(.+?)(?<=\S)_(?!\w)/g, '$1');
    // Clean up dangling markers left by server-side truncation (e.g. "**正在处理中…" or "`file…").
    return s.replace(/(?<![\d/])\*\*(?![/\s])/g, '').replace(/`/g, '');
  }).join('');
  return out.replace(/\s+/g, ' ').trim();
}
