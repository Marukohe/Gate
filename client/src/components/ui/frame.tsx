import * as React from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { cn, focusByInput, focusMovedOn } from '@/lib/utils';

/** Where the focus goes in a frame: to the first text field with a mouse, otherwise to the body, so no button looks chosen and no keyboard covers a sheet. */
function focusBody(body: HTMLElement | null) {
  const fields = body?.querySelectorAll<HTMLElement>('input:not([type="checkbox"], [type="radio"], [type="file"], [type="hidden"], :disabled), textarea:not(:disabled)');
  const field = matchMedia('(pointer: fine)').matches ? [...fields ?? []].find((element) => element.getClientRects().length) : undefined;
  (field ?? body)?.focus({ preventScroll: true });
}

/**
 * The frame of a dialog: a title row, a body that scrolls and, where something is saved, a row of buttons. A sheet on phones.
 * `note` is small text beside the title, `about` says more to screen readers only. Change `view` when the body shows another page.
 * `error` stays in view above the buttons. While `busy` the dialog cannot be closed.
 */
export function Frame({ open = true, title, note, about, hasDescription, view, trigger, actions, footer, error, size = 'md', busy = false, onClose, onOpenAutoFocus, onCloseAutoFocus, onPaste, onDragOver, onDrop, children }: {
  open?: boolean; title: React.ReactNode; note?: React.ReactNode; about?: string; hasDescription?: boolean; view?: string; trigger?: React.ReactNode; actions?: React.ReactNode;
  footer?: React.ReactNode; error?: React.ReactNode; size?: 'sm' | 'md' | 'lg'; busy?: boolean; onClose: () => void;
  onOpenAutoFocus?: (event: Event) => void; onCloseAutoFocus?: (event: Event) => void;
  onPaste?: React.ClipboardEventHandler<HTMLDivElement>; onDragOver?: React.DragEventHandler<HTMLDivElement>; onDrop?: React.DragEventHandler<HTMLDivElement>;
  children: React.ReactNode;
}) {
  const body = React.useRef<HTMLDivElement>(null), shown = React.useRef(view);
  React.useEffect(() => {
    const turned = shown.current !== view;
    shown.current = view;
    // A button that goes away or is disabled takes the focus with it.
    if (turned) focusBody(body.current);
    else if (!busy && body.current && document.activeElement === document.body) body.current.focus({ preventScroll: true });
  }, [view, busy]);
  return <Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
    {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
    <DialogContent showCloseButton={false} className="team-dialog gate-frame" data-size={size}
      {...!note && !about && !hasDescription && { 'aria-describedby': undefined }}
      onEscapeKeyDown={(event) => { if (busy) event.preventDefault(); }}
      onInteractOutside={(event) => { if (busy) event.preventDefault(); }}
      onOpenAutoFocus={(event) => {
        if (onOpenAutoFocus) { onOpenAutoFocus(event); return; }
        event.preventDefault();
        focusBody(body.current);
      }}
      onCloseAutoFocus={onCloseAutoFocus}
      onPaste={onPaste} onDragOver={onDragOver} onDrop={onDrop}>
      <div className="frame-top">
        <DialogTitle className="frame-title">{title}</DialogTitle>
        {about ? <><DialogDescription className="sr-only">{about}</DialogDescription>{note && <span className="frame-note">{note}</span>}</>
          : note && <DialogDescription className="frame-note">{note}</DialogDescription>}
        <div className="frame-actions">{actions}
          <Button type="button" variant="ghost" size="icon-sm" aria-label="Close" title="Close" disabled={busy} onClick={onClose}><X /></Button></div>
      </div>
      <div ref={body} tabIndex={-1} className="frame-body">{children}</div>
      {(footer || error) && <div className="frame-foot">{error && <div role="alert" className="frame-error">{error}</div>}{footer}</div>}
    </DialogContent>
  </Dialog>;
}

/**
 * Shared confirmation dialog built on Frame. Focuses the safe button on open, with a focus ring only for the keyboard,
 * prevents duplicate clicks, keeps slow requests locked, shows errors in place,
 * and blocks execution if `staleReason` becomes non-empty before confirmation.
 */
export function ConfirmDialog({
  open,
  title,
  body,
  confirmLabel,
  pendingLabel,
  cancelLabel = 'Cancel',
  tone = 'danger',
  staleReason,
  returnTo,
  confirmReturnTo,
  onClose,
  onConfirm,
}: {
  open: boolean;
  title: string;
  body: React.ReactNode;
  confirmLabel: string;
  pendingLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'default';
  staleReason?: string;
  returnTo?: () => HTMLElement | null | undefined;
  confirmReturnTo?: () => HTMLElement | null | undefined;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
}) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const inFlight = React.useRef(false);
  const alive = React.useRef(true);
  const closedByConfirm = React.useRef(false);
  const cancelRef = React.useRef<HTMLButtonElement>(null);

  React.useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  React.useEffect(() => {
    if (!open) return;
    setError('');
    setBusy(false);
    inFlight.current = false;
    closedByConfirm.current = false;
  }, [open]);

  async function run() {
    if (inFlight.current || busy || staleReason) return;
    inFlight.current = true;
    setBusy(true);
    setError('');
    try {
      await onConfirm();
      closedByConfirm.current = true;
      if (alive.current) onClose();
    } catch (failure) {
      if (alive.current) setError((failure as Error)?.message || 'Request failed.');
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }

  return <Frame open={open} size="sm" title={title} hasDescription busy={busy} error={staleReason || error || undefined}
    onClose={() => { if (!busy) onClose(); }}
    onOpenAutoFocus={(event) => {
      event.preventDefault();
      if (cancelRef.current) focusByInput(cancelRef.current);
    }}
    onCloseAutoFocus={(event) => {
      if (focusMovedOn(event)) { event.preventDefault(); return; }
      const target = closedByConfirm.current ? confirmReturnTo?.() : returnTo?.();
      if (target?.isConnected) {
        event.preventDefault();
        target.focus({ preventScroll: true });
      }
    }}
    footer={<>
      <Button ref={cancelRef} type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>{cancelLabel}</Button>
      <Button type="button" size="sm" variant={tone === 'danger' ? 'ghost' : 'default'}
        className={tone === 'danger' ? 'danger' : undefined}
        disabled={busy || !!staleReason} onClick={() => void run()}>
        {busy ? (pendingLabel ?? `${confirmLabel}…`) : confirmLabel}
      </Button>
    </>}>
    <DialogDescription className="confirm-body">{body}</DialogDescription>
  </Frame>;
}

/** A switch on its own. In a row that is a switch as a whole, put `role="switch"` on the row and only the `team-switch` mark at its end. */
export function Switch({ checked, className, ...props }: React.ComponentProps<'button'> & { checked: boolean }) {
  return <button type="button" role="switch" aria-checked={checked} className={cn('gate-switch', className)} {...props}><span aria-hidden="true" className="team-switch" /></button>;
}

/** Two or three fixed choices side by side. */
export function Segments<T extends string>({ value, onChange, options, label }: {
  value: T; onChange: (value: T) => void; options: readonly { value: T; label: string }[]; label: string;
}) {
  return <div role="group" aria-label={label} className="gate-segments">
    {options.map((option) => <button key={option.value} type="button" aria-pressed={value === option.value} onClick={() => onChange(option.value)}>{option.label}</button>)}
  </div>;
}
