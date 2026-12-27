import { memo, useEffect, useState, type ReactNode } from 'react';
import { PrismAsyncLight as SyntaxHighlighter, type SyntaxHighlighterProps } from 'react-syntax-highlighter';
import { codeLanguageAliases } from '@/lib/code-languages';

type AstNode = Parameters<NonNullable<SyntaxHighlighterProps['renderer']>>[0]['rows'][number];

const EMPTY_STYLE = {};
const STREAM_HIGHLIGHT_MS = 120;

// Prism wraps every comma, parenthesis and semicolon. Punctuation inherits
// its surrounding color, so keep it in the same text node as adjacent text.
function renderNodes(nodes: AstNode[], out: ReactNode[] = []): ReactNode[] {
  for (const node of nodes) {
    if (node.type === 'text') {
      const last = out.at(-1);
      if (typeof last === 'string') out[out.length - 1] = last + node.value;
      else out.push(node.value);
      continue;
    }
    const classes = node.properties?.className;
    const names = Array.isArray(classes) ? classes.filter(name => name !== 'token' && name !== 'punctuation') : [];
    if (names.length) {
      out.push(<span key={out.length} className={`hl-${names.join(' hl-')}`}>{renderNodes(node.children ?? [])}</span>);
    } else if (node.children) renderNodes(node.children, out);
  }
  return out;
}

const renderTokens: NonNullable<SyntaxHighlighterProps['renderer']> = ({ rows }) => renderNodes(rows);

function PassThrough({ children }: { children?: ReactNode }) {
  return children ?? null;
}

const PrismTokens = memo(function PrismTokens({ code, language }: { code: string; language: string }) {
  return (
    <SyntaxHighlighter
      language={language}
      style={EMPTY_STYLE}
      useInlineStyles={false}
      wrapLines={false}
      PreTag={PassThrough}
      CodeTag={PassThrough}
      renderer={renderTokens}
    >
      {code}
    </SyntaxHighlighter>
  );
});

export const HighlightedCode = memo(function HighlightedCode({ code, language }: {
  code: string; language: string;
}) {
  const [settledCode, setSettledCode] = useState(code);

  useEffect(() => {
    if (code === settledCode) return;
    const timer = window.setTimeout(() => setSettledCode(code), STREAM_HIGHLIGHT_MS);
    return () => window.clearTimeout(timer);
  }, [code, settledCode]);

  const resolved = codeLanguageAliases[language] ?? language;
  const prefixMatch = code !== settledCode && settledCode.length > 0 && code.startsWith(settledCode);

  return (
    <pre className="code-block-pre">
      <code className="code-block-code">
        {code === settledCode ? (
          <PrismTokens code={settledCode} language={resolved} />
        ) : prefixMatch ? (
          <>
            <PrismTokens code={settledCode} language={resolved} />
            {code.slice(settledCode.length)}
          </>
        ) : code}
      </code>
    </pre>
  );
});
export default HighlightedCode;
