// Each tool keeps its own colour, so a session's tool is recognised without reading. It is the one use of colour besides state.
const colors: Record<string, string> = {
  codex: 'border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  antigravity: 'border-violet-200 bg-violet-50 text-violet-700 dark:border-violet-800 dark:bg-violet-950 dark:text-violet-300',
  opencode: 'border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300',
  pi: 'border-sky-200 bg-sky-50 text-sky-700 dark:border-sky-800 dark:bg-sky-950 dark:text-sky-300',
  'claude code': 'border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-800 dark:bg-rose-950 dark:text-rose-300',
  'qoder cli': 'border-indigo-200 bg-indigo-50 text-indigo-700 dark:border-indigo-800 dark:bg-indigo-950 dark:text-indigo-300',
};

export function ToolTag({ name, title }: { name: string; title?: string }) {
  const key = name.trim().toLowerCase();
  const color = colors[key === 'agy' ? 'antigravity' : key] ?? 'border-border bg-background text-muted-foreground';
  return <span title={title || name} className={`tool-tag ${color}`}>{name}</span>;
}
