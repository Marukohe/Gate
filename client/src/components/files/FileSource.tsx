import { memo, useMemo, type CSSProperties, type ReactNode } from 'react';
import { PrismAsyncLight, type SyntaxHighlighterProps } from 'react-syntax-highlighter';
import { oneDark, oneLight } from 'react-syntax-highlighter/dist/esm/styles/prism';
import { useUIStore } from '@/stores/ui-store';
import { fileHighlightLanguage } from '@shared/file-language';

type AstNode = Parameters<NonNullable<SyntaxHighlighterProps['renderer']>>[0]['rows'][number];
type Stylesheet = Record<string, CSSProperties>;

const styleCache = new WeakMap<Stylesheet, Map<string, CSSProperties | undefined>>();

function tokenStyle(classes: readonly (string | number)[], stylesheet: Stylesheet): CSSProperties | undefined {
  let cache = styleCache.get(stylesheet);
  if (!cache) {
    cache = new Map();
    styleCache.set(stylesheet, cache);
  }
  const key = classes.length === 2 && classes[0] === 'token' ? String(classes[1]) : classes.join(' ');
  if (cache.has(key)) return cache.get(key);
  let merged: CSSProperties | undefined;
  const names: string[] = [];
  for (let i = 0; i < classes.length; i++) {
    const name = String(classes[i]);
    if (name === 'token') continue;
    names.push(name);
    const entry = stylesheet[name];
    if (entry) merged = merged ? { ...merged, ...entry } : entry;
  }
  if (names.length > 1) {
    for (let i = 0; i < names.length; i++) {
      for (let j = 0; j < names.length; j++) {
        if (i === j) continue;
        const entry = stylesheet[`${names[i]}.${names[j]}`];
        if (entry) merged = merged ? { ...merged, ...entry } : entry;
      }
    }
  }
  cache.set(key, merged);
  return merged;
}

function renderSourceNode(node: AstNode, stylesheet: Stylesheet, key: number): ReactNode {
  if (node.type === 'text') return node.value;
  const classes = node.properties?.className;
  const children = node.children?.map((child, index) => renderSourceNode(child, stylesheet, index));
  if (!Array.isArray(classes) || !classes.length) return children;
  const style = tokenStyle(classes, stylesheet);
  const className = classes.includes('token') ? 'token' : undefined;
  return <span key={key} className={className} style={style}>{children}</span>;
}

// One row per source line keeps the gutter aligned through wrapping and out of copied text.
function sourceLine(content: ReactNode, index: number) {
  return <span className="file-line" key={index}>
    <span className="file-line-number" aria-hidden="true">{index + 1}</span>
    <span className="file-line-content">{content}</span>
  </span>;
}

function plainLines(text: string) {
  const lines = text.split('\n');
  return lines.map((line, index) => sourceLine(index < lines.length - 1 ? `${line}\n` : line, index));
}

const renderHighlightedLines: NonNullable<SyntaxHighlighterProps['renderer']> = ({ rows, stylesheet }) =>
  rows.map((row, index) => sourceLine(renderSourceNode(row, stylesheet as Stylesheet, index), index));

function SourceContent({ children }: { children: ReactNode }) {
  return children;
}

function SourceCode({ children }: { children: ReactNode }) {
  // Prism passes through source text until its asynchronous tokenizer is ready.
  return typeof children === 'string' ? plainLines(children) : children;
}

const FileSourceBody = memo(function FileSourceBody({ language, text, dark }: {
  language: string | undefined; text: string; dark: boolean;
}) {
  return language
    ? <PrismAsyncLight language={language} style={dark ? oneDark : oneLight} PreTag={SourceContent} CodeTag={SourceCode}
        renderer={renderHighlightedLines}>{text}</PrismAsyncLight>
    : <>{plainLines(text)}</>;
});

export const FileSource = memo(function FileSource({ filename, text, wrap }: { filename: string; text: string; wrap: boolean }) {
  const dark = useUIStore((state) => state.darkMode);
  const language = fileHighlightLanguage(filename, text.length);
  const lineNumberWidth = useMemo(() => {
    let lines = 1;
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
    return `${Math.max(2, String(lines).length)}ch`;
  }, [text]);

  return <pre aria-label="File content" className="file-text" data-wrap={wrap} tabIndex={0}
    style={{ '--line-number-width': lineNumberWidth } as CSSProperties}>
    <FileSourceBody language={language} text={text} dark={dark} />
  </pre>;
});
