import { Pin, PinOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useUIStore } from '@/stores/ui-store';

export function SessionPinButton({ sessionKey, label = 'session', className, disabled, onToggle }: {
  sessionKey: string; label?: string; className?: string; disabled?: boolean; onToggle?: () => void;
}) {
  const pinned = useUIStore((state) => state.pinnedSessions.includes(sessionKey));
  const togglePin = useUIStore((state) => state.toggleSessionPin);
  const action = pinned ? 'Unpin' : 'Pin';
  const Icon = pinned ? PinOff : Pin;
  return <Button type="button" variant="ghost" size="icon-xs" className={cn('text-muted-foreground', className)}
    aria-label={`${action} ${label}`} title={`${action} session`} data-pinned={pinned} disabled={disabled}
    onClick={() => { togglePin(sessionKey); onToggle?.(); }}>
    <Icon aria-hidden="true" />
  </Button>;
}
