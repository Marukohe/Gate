import { useState } from 'react';
import { Check, Copy, ExternalLink } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import type { TerminalLink } from './terminal-links';

async function copyLink(value: string, button: HTMLButtonElement) {
  if (navigator.clipboard) {
    try { await navigator.clipboard.writeText(value); return true; }
    catch { /* Local network installations can require the selection-based fallback. */ }
  }
  const dialog = button.closest('[role="dialog"]');
  if (!dialog) return false;
  const field = document.createElement('textarea');
  field.value = value;
  field.readOnly = true;
  field.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
  dialog.appendChild(field);
  field.select();
  try { return document.execCommand('copy'); }
  catch { return false; }
  finally { field.remove(); button.focus({ preventScroll: true }); }
}

export function TerminalLinks({ links, onClose, onRestoreFocus }: {
  links: TerminalLink[]; onClose: () => void; onRestoreFocus: () => void;
}) {
  const [copied, setCopied] = useState('');
  const [manualCopy, setManualCopy] = useState('');
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[min(75dvh,32rem)] grid-rows-[auto_minmax(0,1fr)] gap-3"
      onCloseAutoFocus={(event) => { event.preventDefault(); onRestoreFocus(); }}>
      <DialogHeader className="pr-6">
        <DialogTitle>Terminal links</DialogTitle>
        <DialogDescription className="sr-only">Open or copy visible URLs and recent terminal hyperlinks.</DialogDescription>
      </DialogHeader>
      {links.length ? <ul className="divide-y overflow-y-auto">
        {links.map(({ url, href }) => <li key={url} className="py-2">
          <div className="flex items-center gap-2">
            <a href={href} target="_blank" rel="noreferrer"
              className="flex min-w-0 flex-1 items-center gap-2 rounded text-sm underline-offset-4 hover:underline focus-visible:underline">
              <ExternalLink className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="break-all">{url}</span>
            </a>
            <Button type="button" size="icon" variant="ghost" aria-label={copied === url ? 'Copied link' : 'Copy link'}
              title={copied === url ? 'Copied' : 'Copy link'} onClick={async (event) => {
                const ok = await copyLink(url, event.currentTarget);
                setCopied(ok ? url : '');
                setManualCopy(ok ? '' : url);
              }}>{copied === url ? <Check /> : <Copy />}</Button>
          </div>
          {manualCopy === url && <Input readOnly autoFocus value={url} aria-label="Select link to copy"
            onFocus={(event) => event.currentTarget.select()} />}
        </li>)}
      </ul> : <p className="text-sm text-muted-foreground">No terminal links found.</p>}
    </DialogContent>
  </Dialog>;
}
