import { memo, useEffect, useState, type ReactNode } from 'react';
import { PrismAsyncLight as SyntaxHighlighter, type SyntaxHighlighterProps } from 'react-syntax-highlighter';
import { codeLanguageAliases } from '@/lib/code-languages';

type AstNode = Parameters<NonNullable<SyntaxHighlighterProps['renderer']>>[0]['rows'][number];

const EMPTY_STYLE = {};
const STREAM_HIGHLIGHT_MS = 120;

function renderNode(node: AstNode, key: number): ReactNode {
  if (node.type === 'text') return node.value;
  const classes = node.properties?.className;
  const children = node.children?.map((child, index) => renderNode(child, index));
  if (!Array.isArray(classes) || !classes.length) return children;
  let className = '';
  for (let i = 0; i < classes.length; i++) {
    const token = String(classes[i]);
    if (token === 'token') continue;
    className += className ? ` hl-${token}` : `hl-${token}`;
  }
  return className ? <span key={key} className={className}>{children}</span> : children;
}

const renderTokens: NonNullable<SyntaxHighlighterProps['renderer']> = ({ rows }) =>
  rows.map((node, index) => renderNode(node, index));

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
