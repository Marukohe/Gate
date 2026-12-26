import * as React from 'react';
import { DropdownMenu } from 'radix-ui';
import { cn } from '@/lib/utils';

export const Menu = DropdownMenu.Root;
export const MenuTrigger = DropdownMenu.Trigger;
export function MenuContent({ className, ...props }: React.ComponentProps<typeof DropdownMenu.Content>) {
  // A menu closed with the pointer must not leave a keyboard focus ring on its trigger.
  const pointer = React.useRef(false);
  return <DropdownMenu.Portal><DropdownMenu.Content sideOffset={4} collisionPadding={12} className={cn('gate-menu', className)}
    onPointerDownCapture={() => { pointer.current = true; }} onKeyDownCapture={() => { pointer.current = false; }}
    onCloseAutoFocus={(event) => { if (pointer.current) event.preventDefault(); }} {...props} /></DropdownMenu.Portal>;
}
export function MenuItem({ className, ...props }: React.ComponentProps<typeof DropdownMenu.Item>) {
  return <DropdownMenu.Item className={cn('gate-menu-item', className)} {...props} />;
}
export function MenuLabel(props: React.ComponentProps<typeof DropdownMenu.Label>) {
  return <DropdownMenu.Label className="gate-menu-label" {...props} />;
}
export function MenuSeparator() { return <DropdownMenu.Separator className="my-1 border-t" />; }
