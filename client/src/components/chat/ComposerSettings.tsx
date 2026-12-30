import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, SlidersHorizontal } from 'lucide-react';
import { Popover } from 'radix-ui';
import { Button } from '@/components/ui/button';

// Model, reasoning, speed and usage. A composer narrower than 480px opens all of them from one button (index.css decides which shows).
export function ComposerSettings({ ready, name, model, effort, speed, usage }: {
  ready: boolean; name: string; model: ReactNode; effort: ReactNode; speed: ReactNode; usage: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open || !trigger.current) return;
    // Turning a phone can hide the button while its settings are open.
    const observer = new ResizeObserver(() => { if (!trigger.current?.offsetWidth) setOpen(false); });
    observer.observe(trigger.current);
    return () => observer.disconnect();
  }, [open]);
  return <div className={`compose-settings ${ready ? '' : 'invisible'}`}>
    <div className="compose-wide">
      {model}
      {speed ? <Popover.Root>
        <Popover.Trigger asChild>
          <Button type="button" variant="ghost" size="xs" aria-label="Reasoning settings"><SlidersHorizontal aria-hidden="true" />Reasoning</Button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content aria-label="Reasoning settings" side="top" align="center" sideOffset={8} collisionPadding={12} className="gate-pop compose-choices">
            {effort && <div><span>Reasoning</span>{effort}</div>}
            <div><span>Speed</span>{speed}</div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root> : effort}
      {usage}
    </div>
    {(model || effort || speed || usage) && <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <Button ref={trigger} type="button" variant="ghost" size="xs" className="compose-narrow" aria-label={`Model settings, ${name}`}>
          <span className="truncate">{name}</span><ChevronDown aria-hidden="true" />
        </Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content aria-label="Model settings" side="top" align="start" sideOffset={8} collisionPadding={12} className="gate-pop compose-choices"
          onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement).focus({ preventScroll: true }); }}>
          {model && <div><span>Model</span>{model}</div>}
          {effort && <div><span>Reasoning</span>{effort}</div>}
          {speed && <div><span>Speed</span>{speed}</div>}
          {usage && <div><span>Usage</span>{usage}</div>}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>}
  </div>;
}
