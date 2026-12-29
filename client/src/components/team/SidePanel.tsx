import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { focusMovedOn } from '@/lib/utils';

/** What every panel needs from the team page. */
export interface PanelPlace {
  docked: boolean; takeFocus?: boolean; onClose: () => void;
  /** What had the focus before, read when a sheet closes. */
  returnTo?: () => HTMLElement | null;
}

/** Beside the chat when there is room, otherwise a sheet above it that keeps the focus inside. All panels share one width and one title row. */
export function SidePanel({ title, count, docked, takeFocus, returnTo, onClose, onClosed, children }: PanelPlace & {
  title: string; count?: string;
  /** Returns whether it placed the focus itself. */
  onClosed?: () => boolean; children: ReactNode;
}) {
  const opener = useRef<Element | null>(null), aside = useRef<HTMLElement>(null);
  useEffect(() => { if (docked && takeFocus) aside.current?.focus({ preventScroll: true }); }, [docked, takeFocus]);
  const close = <Button type="button" variant="ghost" size="icon-sm" aria-label={`Close ${title.toLowerCase()}`} title="Close" className="text-muted-foreground"><X /></Button>;
  const note = count && <span className="team-panel-count">{count}</span>;
  if (docked) return <aside ref={aside} aria-label={title} tabIndex={-1} className="team-panel outline-none"
    onKeyDown={(event) => { if (event.key === 'Escape' && !event.defaultPrevented) { event.stopPropagation(); onClose(); } }}>
    <div className="team-panel-header"><h2>{title}</h2>{note}<span className="ml-auto" onClick={onClose}>{close}</span></div>{children}</aside>;
  return <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}><Dialog.Portal>
    <Dialog.Overlay className="fixed inset-0 z-40 bg-black/35" />
    <Dialog.Content aria-label={title} aria-describedby={undefined} className="team-panel team-sheet z-50 outline-none"
      onOpenAutoFocus={() => { opener.current = document.activeElement; }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        const target = returnTo?.() ?? opener.current;
        if (!onClosed?.() && !focusMovedOn(event) && target instanceof HTMLElement) target.focus({ preventScroll: true });
      }}>
      <div className="team-panel-header"><Dialog.Title>{title}</Dialog.Title>{note}<span className="ml-auto"><Dialog.Close asChild>{close}</Dialog.Close></span></div>
      {children}
    </Dialog.Content></Dialog.Portal></Dialog.Root>;
}
