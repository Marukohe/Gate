import type { ComponentProps } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { Select } from 'radix-ui';
import { cn } from '@/lib/utils';

interface SelectOption {
  value: string;
  label: string;
  title?: string;
  description?: string;
  /** Small text at the end of the row, such as what is missing before it can be used. */
  hint?: string;
  disabled?: boolean;
}

type SelectMenuProps = Pick<ComponentProps<typeof Select.Trigger>, 'aria-label' | 'id' | 'title' | 'className' | 'disabled'> & {
  value: string;
  onValueChange: (value: string) => void;
  options: readonly SelectOption[];
  placeholder?: string;
  side?: 'top' | 'bottom';
};

export function SelectMenu({ value, onValueChange, options, placeholder, side = 'bottom', className, disabled, ...props }: SelectMenuProps) {
  const selected = options.find((option) => option.value === value);
  // Radix reserves the empty string for placeholders. A prefixed value keeps empty options selectable.
  return <Select.Root value={selected ? `:${value}` : ''} disabled={disabled} 
    // Inside a form Radix reports an empty value while the chosen option is not listed yet. That is not a choice.
    onValueChange={(next) => { if (next) onValueChange(next.slice(1)); }}>
    <Select.Trigger {...props} className={cn(
      'flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-md border bg-background px-3 text-left text-sm outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-60',
      className,
    )}>
      <span className="min-w-0 truncate">{/* Always given a text, or Radix writes the chosen option into this node itself and breaks the page once ours arrives. */}
        <Select.Value placeholder={placeholder ?? options[0]?.label}>{selected?.label ?? ''}</Select.Value></span>
      <Select.Icon asChild><ChevronDown className="size-3.5 shrink-0 text-muted-foreground" /></Select.Icon>
    </Select.Trigger>
    <Select.Portal>
      <Select.Content position="popper" side={side} align="start" sideOffset={6} collisionPadding={12}
        aria-label={props['aria-label']}
        className="z-[60] max-h-[min(20rem,var(--radix-select-content-available-height))] w-max min-w-[min(var(--radix-select-trigger-width),var(--radix-select-content-available-width))] max-w-[var(--radix-select-content-available-width)] overflow-hidden rounded-lg border border-(--pop-line) bg-popover text-popover-foreground">
        <Select.Viewport className="max-h-[inherit] p-1">
          {options.map((option) => <Select.Item key={option.value} value={`:${option.value}`} disabled={option.disabled} title={option.title} textValue={option.label}
            className="relative flex min-w-0 cursor-pointer items-center rounded-[6px] py-1.5 pr-8 pl-2 text-[13px] pointer-coarse:min-h-11 pointer-coarse:text-sm outline-none select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground">
            <div className="min-w-0 flex-1"><Select.ItemText>{option.hint
              ? <span className="flex items-baseline justify-between gap-5"><span className="min-w-0">{option.label}</span>{' '}<small className="shrink-0 text-xs text-muted-foreground">{option.hint}</small></span>
              : option.label}</Select.ItemText>
              {option.description && <p className="text-xs text-muted-foreground">{option.description}</p>}
            </div>
            <Select.ItemIndicator className="absolute right-2.5"><Check className="size-3.5" /></Select.ItemIndicator>
          </Select.Item>)}
        </Select.Viewport>
      </Select.Content>
    </Select.Portal>
  </Select.Root>;
}
