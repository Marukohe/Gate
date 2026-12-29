import { memo, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { ChevronRight } from 'lucide-react';
import { CodeBlock } from './chat/CodeBlock';
import { MermaidBlock } from './chat/MermaidBlock';
import { ScrollableTable } from './chat/ScrollableTable';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from './ui/dialog';
import { FoldLongCode } from '@/lib/fold-long-code';
import { messageUrl } from '@/lib/message-url';
import { splitStableMarkdownBlocks } from '@/lib/markdown-blocks';
import { remarkCjkEmphasis } from '@/lib/markdown-cjk';
import { hasMathSyntax, normalizeMathDelimiters } from '@/lib/markdown-math';

type MathPluginBundle = {
  remarkPlugins: NonNullable<Options['remarkPlugins']>;
  rehypePlugins: NonNullable<Options['rehypePlugins']>;
};

// Lets a caller mark up its own words. The ID tells cached results of different settings apart.
export interface TextPlugin { id: string; applies: (text: string) => boolean; plugin: () => (tree: never) => void }

const LONG_CODE = 8;
function Block({ code, language }: { code: string; language?: string }) {
  const fold = useContext(FoldLongCode), [open, setOpen] = useState(false);
  const lines = code.split('\n').length, block = <CodeBlock code={code} language={language ?? 'text'} />;
  if (!fold || lines <= LONG_CODE) return block;
  const log = !language || /^(text|txt|log|console|output|plaintext)$/i.test(language);
  return <details open={open} className="team-details my-2" onToggle={(event) => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open); }}>
    <summary className="inline-flex min-h-7 cursor-pointer items-center gap-1 rounded text-sm text-muted-foreground hover:text-foreground"><ChevronRight className="size-3" aria-hidden="true" />{log ? 'Log' : 'Code'}, {lines} lines</summary>
    {open ? block : <pre className="text-xs whitespace-pre-wrap">{code}</pre>}</details>;
}

const baseRemarkPlugins: NonNullable<Options['remarkPlugins']> = [remarkGfm, remarkCjkEmphasis];
let loadedMath: MathPluginBundle | null = null;
let mathLoader: Promise<MathPluginBundle> | null = null;

function loadMathPlugins(): Promise<MathPluginBundle> {
  if (loadedMath) return Promise.resolve(loadedMath);
  if (!mathLoader) {
    mathLoader = import('./math-plugins').then(({ mathRemarkPlugins, mathRehypePlugins }) => {
      const bundle: MathPluginBundle = {
        remarkPlugins: [...baseRemarkPlugins, ...mathRemarkPlugins],
        rehypePlugins: [...mathRehypePlugins],
      };
      loadedMath = bundle;
      return bundle;
    }).catch((error) => {
      mathLoader = null;
      throw error;
    });
  }
  return mathLoader;
}

const PLAIN_TEXT = /^[^\r\n*_`#[\]()<>~|:\\&!+=>\u0024-]+$/;
const MARKDOWN_CACHE_MAX = 256;
const MARKDOWN_CACHE_TEXT_LIMIT = 32_000;
const markdownCache = new Map<string, ReactNode>();

function isPlainParagraph(text: string) {
  return text.length > 0 && text.length < 4000 && PLAIN_TEXT.test(text) && text.trim() === text &&
    !/^\d+\./.test(text) && !text.includes('www.') && !text.includes('http');
}

function MarkdownImage({ src, alt }: { src?: string; alt?: string }) {
  const [open, setOpen] = useState(false);
  const label = alt || 'Session image';
  return <>
    <img
      src={src}
      alt={label}
      loading="lazy"
      className="markdown-image"
      onClick={(event) => {
        if (!src || event.currentTarget.closest('a')) return;
        setOpen(true);
      }}
    />
    {src && open && <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-4xl" aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{label}</DialogTitle></DialogHeader>
        <img src={src} alt={`${label}, full size`} className="max-h-[80dvh] w-full object-contain" />
      </DialogContent>
    </Dialog>}
  </>;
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
    return language || code.includes('\n') ? <Block code={code} language={language} />
      : <code className="break-all rounded bg-muted px-1 py-0.5" {...props}>{children}</code>;
  },
  pre({ children }) { return <>{children}</>; },
  table({ children }) { return <ScrollableTable>{children}</ScrollableTable>; },
  a({ href, children }) { return <a href={href} target={href?.startsWith('#') ? undefined : '_blank'} rel="noopener noreferrer">{children}</a>; },
  img({ src, alt }) { return <MarkdownImage src={src} alt={alt} />; },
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
      children: code, remarkPlugins: baseRemarkPlugins, components: tablePreviewComponents,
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
  math: MathPluginBundle | null,
  words?: TextPlugin,
): ReactNode {
  if (!text) return null;
  const marked = words?.applies(text) ? words : undefined;
  if (!marked && isPlainParagraph(text)) return <p>{text}</p>;
  const withMath = math && hasMathSyntax(text);
  const effectiveCacheable = cacheable && (!hasMathSyntax(text) || !!math);
  const cacheKey = effectiveCacheable && text.length <= MARKDOWN_CACHE_TEXT_LIMIT
    ? `${withMath ? '1' : '0'}\0${fileEndpoint}\0${directory ?? ''}\0${marked?.id ?? ''}\0${text}` : '';
  if (cacheKey) {
    const hit = markdownCache.get(cacheKey);
    if (hit !== undefined) {
      markdownCache.delete(cacheKey);
      markdownCache.set(cacheKey, hit);
      return hit;
    }
  }
  const source = withMath ? normalizeMathDelimiters(text) : text;
  const tree = ReactMarkdown({
    remarkPlugins: [...withMath ? math.remarkPlugins : baseRemarkPlugins, ...marked ? [marked.plugin as () => () => void] : []],
    rehypePlugins: withMath ? math.rehypePlugins : undefined,
    components,
    urlTransform: transformUrl,
    children: source,
  });
  if (cacheKey) {
    if (markdownCache.size >= MARKDOWN_CACHE_MAX) {
      const oldest = markdownCache.keys().next().value;
      if (oldest !== undefined) markdownCache.delete(oldest);
    }
    markdownCache.set(cacheKey, tree);
  }
  return tree;
}

const MarkdownChunk = memo(function MarkdownChunk({ text, fileEndpoint, directory, transformUrl, cacheable, math }: {
  text: string; fileEndpoint: string; directory?: string; transformUrl: (url: string) => string; cacheable: boolean; math: MathPluginBundle | null;
}) {
  return <>{useMemo(
    () => renderMarkdownChunk(text, fileEndpoint, directory, transformUrl, cacheable, math),
    [text, fileEndpoint, directory, transformUrl, cacheable, math],
  )}</>;
});

export const Markdown = memo(function Markdown({ text, fileEndpoint, directory, streaming, words }: {
  text: string; fileEndpoint: string; directory?: string; streaming?: boolean; words?: TextPlugin;
}) {
  const transformUrl = useCallback((url: string) => messageUrl(url, fileEndpoint, directory), [fileEndpoint, directory]);
  const needsMath = useMemo(() => hasMathSyntax(text), [text]);
  const [math, setMath] = useState<MathPluginBundle | null>(() => loadedMath);
  useEffect(() => {
    if (!needsMath || math) return;
    let active = true;
    void loadMathPlugins().then((bundle) => { if (active) setMath(bundle); }).catch(() => {});
    return () => { active = false; };
  }, [needsMath, math]);
  const content = useMemo(() => {
    if (!text) return null;
    if (!streaming) return renderMarkdownChunk(text, fileEndpoint, directory, transformUrl, true, math, words);
    const blocks = splitStableMarkdownBlocks(text);
    if (blocks.length === 1) return renderMarkdownChunk(blocks[0], fileEndpoint, directory, transformUrl, false, math);
    const last = blocks.length - 1;
    return blocks.map((block, index) => (
      <MarkdownChunk
        key={index}
        text={block}
        fileEndpoint={fileEndpoint}
        directory={directory}
        transformUrl={transformUrl}
        cacheable={index < last}
        math={math}
      />
    ));
  }, [text, fileEndpoint, directory, transformUrl, streaming, math, words]);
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
