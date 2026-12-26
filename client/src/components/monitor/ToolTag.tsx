// Tool names are labels, not states, so they stay neutral.
export function ToolTag({ name, title }: { name: string; title?: string }) {
  return <span title={title || name} className="max-w-24 shrink-0 truncate text-[11px] text-muted-foreground">{name}</span>;
}
