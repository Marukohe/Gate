import type { ComponentProps } from 'react';
import { Check } from 'lucide-react';
import { cn } from '@/lib/utils';

export function Checkbox({ className, ...props }: Omit<ComponentProps<'input'>, 'type'>) {
  return <span className={cn('relative inline-grid size-4 shrink-0 place-items-center', className)}>
    <input {...props} type="checkbox"
      className="peer size-full appearance-none rounded-[3px] border border-muted-foreground/60 bg-background checked:border-primary checked:bg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:opacity-45 forced-colors:appearance-auto" />
    <Check aria-hidden="true" strokeWidth={2.5}
      className="pointer-events-none absolute hidden size-3 text-primary-foreground peer-checked:block peer-disabled:opacity-45 forced-colors:hidden" />
  </span>;
}
