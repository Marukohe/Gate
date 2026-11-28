import type { ComponentProps } from 'react';
import { ChevronDown } from 'lucide-react';

interface Option { value: string; label: string; title?: string }
const textStyles = 'truncate border pl-2 pr-7 text-xs';

export function ComposerSelect({ value, options, ...props }: Pick<ComponentProps<'select'>, 'aria-label' | 'onChange' | 'disabled' | 'title'> & {
  value: string; options: Option[];
}) {
  const label = (options.find((option) => option.value === value) ?? options[0])?.label;
  return <span className="relative inline-flex h-7 min-w-0 max-w-full">
    {/* Native selects size to the longest option. The current label sets the available width. */}
    <span aria-hidden="true" className={`invisible min-w-0 ${textStyles}`}>{label}</span>
    <select {...props} value={value}
      className={`peer absolute inset-0 h-full w-full appearance-none rounded-md bg-background outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 ${textStyles}`}>
      {options.map(({ value, label, title }) => <option key={value} value={value} title={title}>{label}</option>)}
    </select>
    <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 size-3.5 -translate-y-1/2 peer-disabled:opacity-60" />
  </span>;
}
