// Tool names are labels, not states, so they stay neutral.
export function ToolTag({ name, title }: { name: string; title?: string }) {
  return <span title={title || name} className="tool-tag">{name}</span>;
}
