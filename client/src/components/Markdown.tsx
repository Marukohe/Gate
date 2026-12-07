import { memo, useCallback, useMemo, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CodeBlock } from './chat/CodeBlock';
import { MermaidBlock } from './chat/MermaidBlock';
import { ScrollableTable } from './chat/ScrollableTable';
import { messageUrl } from '@/lib/message-url';

const remarkPlugins = [remarkGfm];
const PLAIN_TEXT = /^[^\r\n*_`#[\]()<>~|:\\&!+=>-]+$/;
const MARKDOWN_CACHE_MAX = 256;
const MARKDOWN_CACHE_TEXT_LIMIT = 32_000;
const markdownCache = new Map<string, ReactNode>();

function isPlainParagraph(text: string) {
  return text.length > 0 && text.length < 4000 && PLAIN_TEXT.test(text) && text.trim() === text &&
    !/^\d+\./.test(text) && !text.includes('www.') && !text.includes('http');
}

// Stable renderers preserve code blocks and table state while surrounding views update.
const components: Components = {
  code({ className, children, ...props }) {
    const language = /language-([^\s]+)/.exec(className ?? '')?.[1];
    const code = String(children).replace(/\n$/, '');
    if (language?.toLowerCase() === 'mermaid') return <MermaidBlock code={code} />;
    return language || code.includes('\n') ? <CodeBlock code={code} language={language ?? 'text'} />
      : <code className="break-all rounded bg-muted px-1 py-0.5" {...props}>{children}</code>;
  },
  pre({ children }) { return <>{children}</>; },
  table({ children }) { return <ScrollableTable>{children}</ScrollableTable>; },
  a({ href, children }) { return <a href={href} target={href?.startsWith('#') ? undefined : '_blank'} rel="noopener noreferrer">{children}</a>; },
  img({ src, alt }) { return <img src={src} alt={alt || 'Session image'} loading="lazy" />; },
};

export const Markdown = memo(function Markdown({ text, fileEndpoint, directory }: {
  text: string; fileEndpoint: string; directory?: string;
}) {
  const transformUrl = useCallback((url: string) => messageUrl(url, fileEndpoint, directory), [fileEndpoint, directory]);
  const content = useMemo(() => {
    if (!text) return null;
    if (isPlainParagraph(text)) return <p>{text}</p>;
    const cacheKey = text.length <= MARKDOWN_CACHE_TEXT_LIMIT ? `${fileEndpoint}\0${directory ?? ''}\0${text}` : '';
    if (cacheKey) {
      const hit = markdownCache.get(cacheKey);
      if (hit !== undefined) {
        markdownCache.delete(cacheKey);
        markdownCache.set(cacheKey, hit);
        return hit;
      }
    }
    const tree = ReactMarkdown({ remarkPlugins, components, urlTransform: transformUrl, children: text });
    if (cacheKey) {
      if (markdownCache.size >= MARKDOWN_CACHE_MAX) {
        const oldest = markdownCache.keys().next().value;
        if (oldest !== undefined) markdownCache.delete(oldest);
      }
      markdownCache.set(cacheKey, tree);
    }
    return tree;
  }, [text, fileEndpoint, directory, transformUrl]);
  return <div className="markdown-prose" onClick={directory ? (event) => {
    const href = (event.target as Element).closest('a')?.getAttribute('href');
    if (!href?.startsWith('#')) return;
    // Document anchors must not change Gate's session route.
    event.preventDefault();
    let anchor = href.slice(1);
    try { anchor = decodeURIComponent(anchor); } catch { /* Keep literal malformed escapes. */ }
    const heading = [...event.currentTarget.querySelectorAll('h1,h2,h3,h4,h5,h6')].find((node) =>
      node.textContent?.trim().toLowerCase().replace(/[^\p{L}\p{N}_\s-]/gu, '').replace(/\s+/g, '-') === anchor);
    heading?.scrollIntoView({ block: 'nearest' });
  } : undefined}>
    {content}
  </div>;
});
