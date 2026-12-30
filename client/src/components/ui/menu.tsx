import * as React from 'react';
import { DropdownMenu } from 'radix-ui';
import { cn, focusMovedOn } from '@/lib/utils';

export function Menu(props: React.ComponentProps<typeof DropdownMenu.Root>) {
  return <DropdownMenu.Root modal={false} {...props} />;
}
// After a tap Safari still sends a mouse press, which would move the focus from the open menu to the dialog behind it and close the menu.
export function MenuTrigger(props: React.ComponentProps<typeof DropdownMenu.Trigger>) {
  return <DropdownMenu.Trigger onMouseDown={(event) => event.preventDefault()} {...props} />;
}
// Radix mounts the rows each time a menu opens. Keep those until it closes, so a refresh cannot move one under the pointer.
function OpeningRows({ children }: { children: React.ReactNode }) {
  const [rows] = React.useState(children);
  return rows;
}
export function MenuContent({ className, children, ...props }: React.ComponentProps<typeof DropdownMenu.Content>) {
  // Focus returns to the trigger unless the user has moved on. After a pointer choice it must not show a keyboard focus ring there.
  const pointerTrigger = React.useRef<HTMLElement | null>(null);
  return <DropdownMenu.Portal><DropdownMenu.Content sideOffset={4} collisionPadding={12} className={cn('gate-menu', className)}
    onPointerDownCapture={(event) => { pointerTrigger.current = document.getElementById(event.currentTarget.getAttribute('aria-labelledby') ?? ''); }}
    onKeyDownCapture={() => { pointerTrigger.current = null; }}
    onCloseAutoFocus={(event) => {
      if (focusMovedOn(event)) { event.preventDefault(); return; }
      const trigger = pointerTrigger.current;
      if (!trigger) return;
      const clear = () => {
        delete trigger.dataset.pointerFocus;
        trigger.removeEventListener('blur', clear); trigger.removeEventListener('keydown', clear);
      };
      trigger.dataset.pointerFocus = 'true';
      trigger.addEventListener('blur', clear); trigger.addEventListener('keydown', clear);
    }} {...props}><OpeningRows>{children}</OpeningRows></DropdownMenu.Content></DropdownMenu.Portal>;
}
export function MenuItem({ className, ...props }: React.ComponentProps<typeof DropdownMenu.Item>) {
  return <DropdownMenu.Item className={cn('gate-menu-item', className)} {...props} />;
}
export function MenuLabel(props: React.ComponentProps<typeof DropdownMenu.Label>) {
  return <DropdownMenu.Label className="gate-menu-label" {...props} />;
}
export function MenuSeparator() { return <DropdownMenu.Separator className="my-1 border-t" />; }
