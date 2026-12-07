import { memo, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Markdown } from '@/components/Markdown';
import { htmlPreview } from '@/lib/html-preview';

export const RenderedFile = memo(function RenderedFile({ text, kind, endpoint, directory, allowScripts = false, onAllowScripts }: {
  text: string; kind: 'markdown' | 'html'; endpoint: string; directory: string;
  allowScripts?: boolean; onAllowScripts?: (allow: boolean) => void;
}) {
  const [preview, setPreview] = useState<{
    text: string; endpoint: string; directory: string; allowScripts: boolean; html: string; hasScripts: boolean; error?: string;
  } | null>(null);
  useEffect(() => {
    if (kind !== 'html') return;
    const controller = new AbortController();
    void htmlPreview(text, endpoint, directory, controller.signal, { allowScripts }).then((result) => {
      if (!controller.signal.aborted) {
        setPreview({ text, endpoint, directory, allowScripts, html: result.html, hasScripts: result.hasScripts });
      }
    }).catch((error: Error) => {
      if (!controller.signal.aborted) {
        setPreview({ text, endpoint, directory, allowScripts, html: '', hasScripts: true, error: error.message || 'Could not prepare HTML preview.' });
      }
    });
    return () => controller.abort();
  }, [text, kind, endpoint, directory, allowScripts]);
  const current = preview?.text === text && preview.endpoint === endpoint &&
    preview.directory === directory && preview.allowScripts === allowScripts ? preview : null;
  if (kind !== 'html') {
    return <div aria-label="Markdown preview" className="p-4 text-sm"><Markdown text={text} fileEndpoint={endpoint} directory={directory} /></div>;
  }
  if (!current) return <p role="status" className="p-4 text-sm text-muted-foreground">Loading preview…</p>;
  return <div className="flex h-full min-h-0 flex-col">
    {(current.hasScripts || allowScripts) && onAllowScripts && (
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="min-w-0">
          {allowScripts ? 'Running scripts in an isolated sandbox.' : 'Scripts are disabled in static preview.'}
        </span>
        <Button size="xs" variant="outline" onClick={() => onAllowScripts(!allowScripts)}>
          {allowScripts ? 'Stop scripts' : 'Run scripts'}
        </Button>
      </div>
    )}
    {current.error ? <p role="alert" className="p-4 text-sm text-destructive">{current.error}</p> : <iframe
      key={allowScripts ? 'scripts' : 'static'}
      title="HTML preview"
      sandbox={allowScripts ? 'allow-scripts' : ''}
      referrerPolicy="no-referrer"
      srcDoc={current.html}
      className="block min-h-0 w-full flex-1 border-0 bg-white"
    />}
  </div>;
});
