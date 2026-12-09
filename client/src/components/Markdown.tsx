import { memo, useCallback, useMemo, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { CodeBlock } from './chat/CodeBlock';
import { MermaidBlock } from './chat/MermaidBlock';
import { ScrollableTable } from './chat/ScrollableTable';
import { Button } from './ui/button';
import { messageUrl } from '@/lib/message-url';
import { splitStableMarkdownBlocks } from '@/lib/markdown-blocks';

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
    if (language && /^(md|markdown)$/i.test(language) && code.includes('|')) {
      return <MarkdownTableBlock code={code} language={language} />;
    }
    return language || code.includes('\n') ? <CodeBlock code={code} language={language ?? 'text'} />
      : <code className="break-all rounded bg-muted px-1 py-0.5" {...props}>{children}</code>;
  },
  pre({ children }) { return <>{children}</>; },
  table({ children }) { return <ScrollableTable>{children}</ScrollableTable>; },
  a({ href, children }) { return <a href={href} target={href?.startsWith('#') ? undefined : '_blank'} rel="noopener noreferrer">{children}</a>; },
  img({ src, alt }) { return <img src={src} alt={alt || 'Session image'} loading="lazy" />; },
};

// Fenced examples are inert. Render table formatting without fetching images,
// navigating links or recursively interpreting nested code fences.
const tablePreviewComponents: Components = {
  table: components.table,
  a: ({ children }) => <>{children}</>,
  img: ({ alt }) => <>{alt}</>,
};

function MarkdownTableBlock({ code, language }: { code: string; language: string }) {
  const [source, setSource] = useState(false);
  const preview = useMemo(() => {
    let hasTable = false;
    const content = ReactMarkdown({
      children: code, remarkPlugins, components: tablePreviewComponents,
      allowElement(node) {
        if (node.tagName === 'table') hasTable = true;
        return true;
      },
    });
    return hasTable ? content : null;
  }, [code]);

  return <CodeBlock code={code} language={language} actions={preview &&
    <Button size="xs" variant="ghost" onClick={() => setSource(!source)}>
      {source ? 'Preview' : 'Source'}
    </Button>}>
    {preview && !source ? <div className="markdown-prose px-3 py-2">{preview}</div> : undefined}
  </CodeBlock>;
}

function renderMarkdownChunk(
  text: string,
  fileEndpoint: string,
  directory: string | undefined,
  transformUrl: (url: string) => string,
  cacheable: boolean,
): ReactNode {
  if (!text) return null;
  if (isPlainParagraph(text)) return <p>{text}</p>;
  const cacheKey = cacheable && text.length <= MARKDOWN_CACHE_TEXT_LIMIT ? `${fileEndpoint}\0${directory ?? ''}\0${text}` : '';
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
}

const MarkdownChunk = memo(function MarkdownChunk({ text, fileEndpoint, directory, transformUrl, cacheable }: {
  text: string; fileEndpoint: string; directory?: string; transformUrl: (url: string) => string; cacheable: boolean;
}) {
  return <>{useMemo(
    () => renderMarkdownChunk(text, fileEndpoint, directory, transformUrl, cacheable),
    [text, fileEndpoint, directory, transformUrl, cacheable],
  )}</>;
});

export const Markdown = memo(function Markdown({ text, fileEndpoint, directory, streaming }: {
  text: string; fileEndpoint: string; directory?: string; streaming?: boolean;
}) {
  const transformUrl = useCallback((url: string) => messageUrl(url, fileEndpoint, directory), [fileEndpoint, directory]);
  const content = useMemo(() => {
    if (!text) return null;
    if (!streaming) return renderMarkdownChunk(text, fileEndpoint, directory, transformUrl, true);
    const blocks = splitStableMarkdownBlocks(text);
    if (blocks.length === 1) return renderMarkdownChunk(blocks[0], fileEndpoint, directory, transformUrl, false);
    const last = blocks.length - 1;
    return blocks.map((block, index) => (
      <MarkdownChunk
        key={index}
        text={block}
        fileEndpoint={fileEndpoint}
        directory={directory}
        transformUrl={transformUrl}
        cacheable={index < last}
      />
    ));
  }, [text, fileEndpoint, directory, transformUrl, streaming]);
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
