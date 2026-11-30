import { memo, type CSSProperties, type ReactNode } from 'react';
import { createElement, PrismAsyncLight, type SyntaxHighlighterProps } from 'react-syntax-highlighter';
import { oneDark, oneLight } from 'react-syntax-highlighter/dist/esm/styles/prism';
import { useUIStore } from '@/stores/ui-store';
import { fileHighlightLanguage } from '../../../../server/src/file-language';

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

const renderHighlightedLines: NonNullable<SyntaxHighlighterProps['renderer']> = ({ rows, stylesheet, useInlineStyles }) =>
  rows.map((row, index) => sourceLine(createElement({ node: row, stylesheet, useInlineStyles, key: index }), index));

function SourceContent({ children }: { children: ReactNode }) {
  return children;
}

function SourceCode({ children }: { children: ReactNode }) {
  // Prism passes through source text until its asynchronous tokenizer is ready.
  return typeof children === 'string' ? plainLines(children) : children;
}

export const FileSource = memo(function FileSource({ filename, text, wrap }: { filename: string; text: string; wrap: boolean }) {
  const dark = useUIStore((state) => state.darkMode);
  const language = fileHighlightLanguage(filename, text.length);
  const lineCount = text.split('\n').length;

  return <pre aria-label="File content" className="file-text" data-wrap={wrap} tabIndex={0}
    style={{ '--line-number-width': `${Math.max(2, String(lineCount).length)}ch` } as CSSProperties}>
    {language
      ? <PrismAsyncLight language={language} style={dark ? oneDark : oneLight} PreTag={SourceContent} CodeTag={SourceCode}
          renderer={renderHighlightedLines}>{text}</PrismAsyncLight>
      : plainLines(text)}
  </pre>;
});
