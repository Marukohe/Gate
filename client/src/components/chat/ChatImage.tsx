import { useEffect, useRef, useState } from 'react';
import { largePng, requestThumbnail } from './thumbnail';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';

export function ChatImage({ src, index }: { src: string; index: number }) {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  // WebKit decodes data URLs well beyond the viewport, even with loading="lazy".
  // Keep the fixed-size button in the layout and defer thumbnail work until nearby.
  const resize = largePng(src) && typeof IntersectionObserver !== 'undefined';
  const [preview, setPreview] = useState<string>();
  useEffect(() => {
    if (!resize || !button.current) return;
    let cancel: (() => void) | undefined;
    let disposed = false;
    const observer = new IntersectionObserver(entries => {
      if (disposed || cancel || !entries.at(-1)?.isIntersecting) return;
      observer.disconnect();
      cancel = requestThumbnail(src, setPreview);
    }, {
      root: button.current.closest('[aria-label="Conversation"]'), rootMargin: '160px 0px',
    });
    observer.observe(button.current);
    return () => { disposed = true; observer.disconnect(); cancel?.(); };
  }, [src, resize]);
  const thumbnail = resize ? preview : src;
  return <>
    <button ref={button} type="button" aria-label={`Preview image ${index + 1}`} onClick={() => setOpen(true)} disabled={!src || failed}
      className="flex h-36 w-48 max-w-full items-center justify-center overflow-hidden rounded-lg border bg-background/50 focus-visible:ring-2 focus-visible:ring-ring">
      {!src || failed ? <span className="text-xs text-muted-foreground">Image unavailable</span>
        : thumbnail && <img src={thumbnail} alt={`Attached image ${index + 1}`} loading="lazy" onError={() => setFailed(true)} className="size-full object-contain" />}
    </button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="sm:max-w-4xl" aria-describedby={undefined}><DialogHeader><DialogTitle>Image {index + 1}</DialogTitle></DialogHeader>
        <img src={src} alt={`Attached image ${index + 1}, full size`} className="max-h-[75dvh] w-full object-contain" />
      </DialogContent>
    </Dialog>
  </>;
}
