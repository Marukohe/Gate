import * as React from 'react';
import { DropdownMenu } from 'radix-ui';
import { cn } from '@/lib/utils';

export function Menu(props: React.ComponentProps<typeof DropdownMenu.Root>) {
  return <DropdownMenu.Root modal={false} {...props} />;
}
export const MenuTrigger = DropdownMenu.Trigger;
export function MenuContent({ className, ...props }: React.ComponentProps<typeof DropdownMenu.Content>) {
  // Focus always returns to the trigger. After a pointer choice it must not show a keyboard focus ring there.
  const pointerTrigger = React.useRef<HTMLElement | null>(null);
  return <DropdownMenu.Portal><DropdownMenu.Content sideOffset={4} collisionPadding={12} className={cn('gate-menu', className)}
    onPointerDownCapture={(event) => { pointerTrigger.current = document.getElementById(event.currentTarget.getAttribute('aria-labelledby') ?? ''); }}
    onKeyDownCapture={() => { pointerTrigger.current = null; }}
    onCloseAutoFocus={() => {
      const trigger = pointerTrigger.current;
      if (!trigger) return;
      const clear = () => {
        delete trigger.dataset.pointerFocus;
        trigger.removeEventListener('blur', clear); trigger.removeEventListener('keydown', clear);
      };
      trigger.dataset.pointerFocus = 'true';
      trigger.addEventListener('blur', clear); trigger.addEventListener('keydown', clear);
    }} {...props} /></DropdownMenu.Portal>;
}
export function MenuItem({ className, ...props }: React.ComponentProps<typeof DropdownMenu.Item>) {
  return <DropdownMenu.Item className={cn('gate-menu-item', className)} {...props} />;
}
export function MenuLabel(props: React.ComponentProps<typeof DropdownMenu.Label>) {
  return <DropdownMenu.Label className="gate-menu-label" {...props} />;
}
export function MenuSeparator() { return <DropdownMenu.Separator className="my-1 border-t" />; }
