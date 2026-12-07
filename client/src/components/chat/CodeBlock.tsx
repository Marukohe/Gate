import { Check, Copy } from 'lucide-react';
import { memo, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';

interface CodeBlockProps {
  code: string;
  language?: string;
  actions?: ReactNode;
  children?: ReactNode;
}

type HighlighterProps = { code: string; language: string };
let loadedHighlighter: ComponentType<HighlighterProps> | null = null;
let highlighterPromise: Promise<ComponentType<HighlighterProps>> | null = null;
function loadHighlighter() {
  if (!highlighterPromise) {
    highlighterPromise = import('./HighlightedCode').then((mod) => {
      loadedHighlighter = mod.default;
      return mod.default;
    });
  }
  return highlighterPromise;
}

const visibilityCallbacks = new WeakMap<Element, () => void>();
let sharedObserver: IntersectionObserver | null = null;
function observeNearViewport(element: Element, onVisible: () => void) {
  if (typeof IntersectionObserver === 'undefined') {
    onVisible();
    return () => {};
  }
  if (!sharedObserver) {
    sharedObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const cb = visibilityCallbacks.get(entry.target);
        if (cb) {
          visibilityCallbacks.delete(entry.target);
          sharedObserver?.unobserve(entry.target);
          cb();
        }
      }
    }, { rootMargin: '400px 0px' });
  }
  visibilityCallbacks.set(element, onVisible);
  sharedObserver.observe(element);
  return () => {
    visibilityCallbacks.delete(element);
    sharedObserver?.unobserve(element);
  };
}

export const CodeBlock = memo(function CodeBlock({ code, language, actions, children }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const [visible, setVisible] = useState(false);
  const [Highlighter, setHighlighter] = useState<ComponentType<HighlighterProps> | null>(() => loadedHighlighter);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (children || visible) return;
    const node = containerRef.current;
    if (!node) return;
    return observeNearViewport(node, () => setVisible(true));
  }, [children, visible]);

  useEffect(() => {
    if (children || !visible || Highlighter) return;
    let active = true;
    void loadHighlighter().then((Component) => {
      if (active) setHighlighter(() => Component);
    });
    return () => { active = false; };
  }, [children, visible, Highlighter]);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      // Fallback for non-secure contexts (HTTP on non-localhost)
      const ta = document.createElement('textarea');
      ta.value = code;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const displayLang = language ?? 'text';

  return (
    <div ref={containerRef} className="my-2 overflow-hidden rounded-lg border border-border">
      <div className="flex items-center justify-between border-b border-border bg-muted/50 px-3 py-1">
        <span className="mr-auto text-xs text-muted-foreground">{displayLang}</span>
        {actions}
        <Button
          aria-label="Copy code"
          variant="ghost"
          size="icon"
          className="h-6 w-6"
          onClick={handleCopy}
        >
          {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
        </Button>
      </div>
      {children ?? <div className="overflow-x-auto">
        {visible && Highlighter ? (
          <Highlighter code={code} language={displayLang} />
        ) : (
          <pre className="code-block-pre">
            <code className="code-block-code">{code}</code>
          </pre>
        )}
      </div>}
    </div>
  );
});
