import { useEffect, useRef, useState } from 'react';
import { Maximize2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { renderMermaid } from '@/lib/mermaid';
import { useUIStore } from '@/stores/ui-store';
import { CodeBlock } from './CodeBlock';

export function MermaidBlock({ code }: { code: string }) {
  const dark = useUIStore(state => state.darkMode);
  const block = useRef<HTMLDivElement>(null);
  const [source, setSource] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [result, setResult] = useState<{ code: string; src: string | null }>();
  const canRender = code.length <= 50000 && !!code.trim();
  const src = result?.code === code ? result.src : undefined;

  useEffect(() => {
    if (!canRender) return;
    // Avoid parsing every streaming token or every diagram in a long history.
    let timer: number;
    let cancel: (() => void) | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      timer = window.setTimeout(() => {
        cancel = renderMermaid(code, dark, src => setResult({ code, src }));
      }, 200);
    }, { rootMargin: '400px' });
    observer.observe(block.current!);
    return () => {
      observer.disconnect();
      clearTimeout(timer);
      cancel?.();
    };
  }, [code, dark, canRender]);

  return <div ref={block}>
    <CodeBlock code={code} language="mermaid" actions={src && <>
      <Button size="xs" variant="ghost" aria-label={source ? 'Show Mermaid diagram' : 'Show Mermaid source'}
        onClick={() => setSource(!source)}>{source ? 'Diagram' : 'Source'}</Button>
      <Button size="icon-xs" variant="ghost" aria-label="Expand diagram" onClick={() => setExpanded(true)}><Maximize2 /></Button>
    </>}>
      {canRender && src === undefined ? <div role="status" className="p-4 text-xs text-muted-foreground">Rendering diagram…</div>
      : src && !source ? <button type="button" aria-label="View Mermaid diagram" onClick={() => setExpanded(true)}
        className="block w-full cursor-zoom-in p-2">
        <img alt="Mermaid diagram" className="mx-auto max-h-[60dvh] object-contain" src={src}
          onError={() => setResult({ code, src: null })} />
      </button> : undefined}
    </CodeBlock>
    {src && <Dialog open={expanded} onOpenChange={setExpanded}>
      <DialogContent aria-describedby={undefined} className="max-h-[92dvh] gap-2 p-4 sm:max-w-[94vw]">
        <DialogTitle className="text-sm">Mermaid diagram</DialogTitle>
        <div className="min-w-0 overflow-auto">
          <img className="mx-auto max-w-none" alt="Expanded Mermaid diagram" src={src} />
        </div>
      </DialogContent>
    </Dialog>}
  </div>;
}
