import { useEffect, useRef, type ReactNode, type RefObject } from 'react';
import { X } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { focusMovedOn } from '@/lib/utils';

/** Beside the chat when there is room, otherwise a sheet above it that keeps the focus inside. */
export function SidePanel({ title, docked, wide, takeFocus, returnTo, onClose, onClosed, children }: {
  title: string; docked: boolean; wide?: boolean; takeFocus?: boolean; returnTo?: RefObject<HTMLElement | null>; onClose: () => void;
  /** Returns whether it placed the focus itself. */
  onClosed?: () => boolean; children: ReactNode;
}) {
  const opener = useRef<Element | null>(null), aside = useRef<HTMLElement>(null);
  useEffect(() => { if (docked && takeFocus) aside.current?.focus({ preventScroll: true }); }, [docked, takeFocus]);
  const close = <Button type="button" variant="ghost" size="icon-sm" aria-label={`Close ${title.toLowerCase()}`} className="text-muted-foreground"><X /></Button>;
  if (docked) return <aside ref={aside} aria-label={title} tabIndex={takeFocus ? -1 : undefined} className="team-members border-l outline-none"
    onKeyDown={(event) => { if (takeFocus && event.key === 'Escape') { event.stopPropagation(); onClose(); } }}>
    <div className="team-members-header"><h2>{title}</h2><span onClick={onClose}>{close}</span></div>{children}</aside>;
  return <Dialog.Root open onOpenChange={(open) => { if (!open) onClose(); }}><Dialog.Portal>
    <Dialog.Overlay className="fixed inset-0 z-40 bg-black/35" />
    <Dialog.Content aria-label={title} aria-describedby={undefined} className={`team-members ${wide ? 'team-members-wide' : ''} fixed inset-y-0 right-0 z-50 max-w-[88vw] border-l outline-none`}
      onOpenAutoFocus={() => { opener.current = document.activeElement; }}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        const target = returnTo?.current ?? opener.current;
        if (!onClosed?.() && !focusMovedOn(event) && target instanceof HTMLElement) target.focus({ preventScroll: true });
      }}>
      <div className="team-members-header"><Dialog.Title>{title}</Dialog.Title><Dialog.Close asChild>{close}</Dialog.Close></div>
      {children}
    </Dialog.Content></Dialog.Portal></Dialog.Root>;
}
