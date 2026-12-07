import { memo, useEffect, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Markdown } from '@/components/Markdown';
import { post } from '@/lib/api';
import { htmlPreview } from '@/lib/html-preview';

interface PreviewResponse {
  port?: number;
  origin?: string;
  path: string;
}

function resolveNativeUrl(response: PreviewResponse): string | null {
  if (!response?.path?.startsWith('/p/')) return null;
  if (response.origin) {
    try {
      const target = new URL(response.origin);
      if ((target.protocol === 'http:' || target.protocol === 'https:') && target.origin !== location.origin) {
        return `${target.origin}${response.path}`;
      }
    } catch { return null; }
    return null;
  }
  if (location.protocol !== 'http:' || !response.port) return null;
  const currentPort = location.port || '80';
  if (String(response.port) === currentPort) return null;
  const host = location.hostname.includes(':') ? `[${location.hostname}]` : location.hostname;
  return `http://${host}:${response.port}${response.path}`;
}

export const RenderedFile = memo(function RenderedFile({
  text, kind, endpoint, directory, previewEndpoint, filePath, revision = 0, allowScripts = false, onAllowScripts,
}: {
  text: string; kind: 'markdown' | 'html'; endpoint: string; directory: string;
  previewEndpoint?: string; filePath?: string; revision?: number;
  allowScripts?: boolean; onAllowScripts?: (allow: boolean) => void;
}) {
  const [preferStatic, setPreferStatic] = useState(false);
  const [lastFile, setLastFile] = useState(filePath);
  if (filePath !== lastFile) {
    setLastFile(filePath);
    setPreferStatic(false);
  }

  const wantNative = kind === 'html' && !preferStatic && !!previewEndpoint && !!filePath;
  const [nativeState, setNativeState] = useState<{
    key: string; url: string | null;
  } | null>(null);
  const nativeKey = wantNative ? JSON.stringify([previewEndpoint, filePath, revision]) : '';

  useEffect(() => {
    if (!wantNative || !previewEndpoint || !filePath) return;
    let active = true;
    const key = JSON.stringify([previewEndpoint, filePath, revision]);
    void post<PreviewResponse>(previewEndpoint, { path: filePath })
      .then((res) => { if (active) setNativeState({ key, url: resolveNativeUrl(res) }); })
      .catch(() => { if (active) setNativeState({ key, url: null }); });
    return () => { active = false; };
  }, [wantNative, previewEndpoint, filePath, revision]);

  const nativeResolved = wantNative && nativeState?.key === nativeKey;
  const nativeUrl = nativeResolved ? nativeState.url : null;
  const needSrcDoc = kind === 'html' && (!wantNative || (nativeResolved && !nativeUrl));

  const [preview, setPreview] = useState<{
    text: string; endpoint: string; directory: string; allowScripts: boolean; html: string; hasScripts: boolean; error?: string;
  } | null>(null);
  useEffect(() => {
    if (!needSrcDoc) return;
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
  }, [needSrcDoc, text, endpoint, directory, allowScripts]);

  if (kind !== 'html') {
    return <div aria-label="Markdown preview" className="p-4 text-sm"><Markdown text={text} fileEndpoint={endpoint} directory={directory} /></div>;
  }
  if (wantNative && !nativeResolved) {
    return <p role="status" className="p-4 text-sm text-muted-foreground">Loading preview…</p>;
  }
  if (nativeUrl) {
    return <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="min-w-0">Isolated native preview</span>
        <div className="flex items-center gap-1.5">
          <a href={nativeUrl} target="_blank" rel="noreferrer" aria-label="Open preview in new tab"
            className="inline-flex h-6 items-center gap-1 rounded-md border bg-background px-2 text-xs font-medium text-foreground hover:bg-accent">
            <ExternalLink className="size-3" /><span>Open tab</span>
          </a>
          <Button size="xs" variant="outline" onClick={() => { setPreferStatic(true); onAllowScripts?.(false); }}>Static</Button>
        </div>
      </div>
      <iframe
        key={nativeUrl}
        title="HTML preview"
        src={nativeUrl}
        sandbox="allow-scripts allow-same-origin allow-forms allow-modals"
        referrerPolicy="no-referrer"
        className="block min-h-0 w-full flex-1 border-0 bg-white"
      />
    </div>;
  }

  const current = preview?.text === text && preview.endpoint === endpoint &&
    preview.directory === directory && preview.allowScripts === allowScripts ? preview : null;
  if (!current) return <p role="status" className="p-4 text-sm text-muted-foreground">Loading preview…</p>;
  return <div className="flex h-full min-h-0 flex-col">
    {(current.hasScripts || allowScripts || preferStatic) && onAllowScripts && (
      <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
        <span className="min-w-0">
          {allowScripts ? 'Running scripts in an isolated sandbox.' : 'Scripts are disabled in static preview.'}
        </span>
        <div className="flex items-center gap-1.5">
          {preferStatic && previewEndpoint && filePath && (
            <Button size="xs" variant="outline" onClick={() => setPreferStatic(false)}>Native preview</Button>
          )}
          <Button size="xs" variant="outline" onClick={() => onAllowScripts(!allowScripts)}>
            {allowScripts ? 'Stop scripts' : 'Run scripts'}
          </Button>
        </div>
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
