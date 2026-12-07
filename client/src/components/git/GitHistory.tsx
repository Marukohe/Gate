import { useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import { historyGraph } from './history-graph';
import type { GitCommit, GitHistory as HistoryPage, GitRef } from '../../../../server/src/types';

const graphColors = ['#3b82f6', '#c084fc', '#14b8a6', '#f59e0b', '#ec4899', '#84a620'];
const refStyles: Record<GitRef['kind'], string> = {
  head: 'bg-primary text-primary-foreground',
  branch: 'bg-blue-500/15 text-blue-800 dark:text-blue-200',
  remote: 'bg-violet-500/15 text-violet-800 dark:text-violet-200',
  tag: 'bg-amber-500/15 text-amber-800 dark:text-amber-200',
};
const rowHeight = 44;
const laneWidth = 14;
const laneX = (column: number) => laneWidth * (column + 0.5);
const lineColor = (color: number) => graphColors[color === 0 ? 0 : 1 + (color - 1) % (graphColors.length - 1)];
const dateFormat = new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

function commitDate(date: string) {
  const time = new Date(date);
  return Number.isNaN(time.getTime()) ? date : dateFormat.format(time);
}

function CommitRefs({ refs, wrap }: { refs: GitRef[]; wrap?: boolean }) {
  if (!refs.length) return null;
  return <div className={`flex min-w-0 gap-1 ${wrap ? 'flex-wrap' : 'overflow-hidden'}`}>
    {refs.map(({ kind, name }) => <span key={`${kind}:${name}`} className={`min-w-0 max-w-36 shrink-0 truncate rounded px-1.5 py-0.5 text-[10px] leading-none ${refStyles[kind]}`}
      title={name}>{name}</span>)}
  </div>;
}

export function CommitMetadata({ commit }: { commit: GitCommit }) {
  return <div className="space-y-1.5 border-b px-3 py-2 text-xs">
    <p className="wrap-anywhere font-medium">{commit.subject || 'No subject'}</p>
    <p className="wrap-anywhere font-mono text-[10px] text-muted-foreground">{commit.hash}</p>
    <p className="text-muted-foreground">{commit.author} · {commitDate(commit.date)}</p>
    <CommitRefs refs={commit.refs} wrap />
    {commit.parents.length > 1 && <p className="text-muted-foreground">Merge diff against its first parent</p>}
  </div>;
}

function CommitGraphRow({ row, columns }: { row: ReturnType<typeof historyGraph>['rows'][number]; columns: number }) {
  const center = rowHeight / 2;
  const x = laneX(row.column);
  const color = lineColor(row.color);
  return <svg data-graph-row="" aria-hidden="true" width={columns * laneWidth} height={rowHeight} className="shrink-0" fill="none" strokeWidth="1.5">
    {row.passing.map(({ from, to, color }) => <path key={from} stroke={lineColor(color)}
      d={`M ${laneX(from)} 0 C ${laneX(from)} ${center}, ${laneX(to)} ${center}, ${laneX(to)} ${rowHeight}`} />)}
    {row.incoming && <path stroke={color} d={`M ${x} 0 V ${center}`} />}
    {row.outgoing.map(({ to, color }) => <path data-parent-edge="" key={to} stroke={lineColor(color)}
      d={`M ${x} ${center} C ${x} ${center + 9}, ${laneX(to)} ${center + 9}, ${laneX(to)} ${rowHeight}`} />)}
    <circle cx={x} cy={center} r="4" fill={color} className="stroke-background" />
    {row.isHead && <circle cx={x} cy={center} r="5.5" stroke={color} />}
  </svg>;
}

export function GitHistory({ initial, base, hidden, onCommit }: {
  initial: HistoryPage; base: string; hidden: boolean; onCommit: (commit: GitCommit) => void;
}) {
  const [pages, setPages] = useState<HistoryPage[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const pending = useRef<AbortController | null>(null);
  const graph = useMemo(() => {
    const commits = [initial, ...pages].flatMap((page) => page.commits);
    const head = initial.head ?? commits.find((commit) => commit.refs.some((ref) => ref.kind === 'head'))?.hash;
    return historyGraph(commits, head ?? null);
  }, [initial, pages]);
  const last = pages.at(-1) ?? initial;
  const cursor = last.nextCursor;
  useEffect(() => () => pending.current?.abort(), []);

  async function loadOlder() {
    if (!cursor || pending.current) return;
    const controller = new AbortController(); pending.current = controller;
    setLoading(true); setError('');
    try {
      const query = new URLSearchParams({ cursor, scope: initial.scope ?? 'all' });
      const page = await api<HistoryPage | null>(`${base}/history?${query}`, { signal: controller.signal });
      if (!page) throw new Error('The Git working tree is no longer available.');
      if (!controller.signal.aborted) setPages((previous) => [...previous, page]);
    } catch (error) {
      if (!controller.signal.aborted) setError((error as Error).message);
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  }

  return <div hidden={hidden}>
    {!graph.rows.length && <p className="p-3 text-xs text-muted-foreground">{last.truncated ? 'The Git history exceeded the response limit.' : 'No commits yet.'}</p>}
    <ol aria-label="Commit history" style={{ minWidth: graph.columns * laneWidth + 180 }}>
      {graph.rows.map((row) => {
        const { hash, subject, author, date, refs } = row.commit;
        const shortHash = hash.slice(0, 8);
        return <li key={hash} className={row.isHead ? 'bg-blue-500/10' : undefined}>
          <button type="button" aria-label={`View commit ${shortHash} · ${subject || 'No subject'}`} onClick={() => onCommit(row.commit)}
            aria-current={row.isHead ? 'true' : undefined}
            title={`${subject || 'No subject'}\n${author} · ${commitDate(date)} · ${hash}${refs.length ? '\n' + refs.map((ref) => ref.name).join(', ') : ''}`}
            className="flex w-full items-center gap-2 px-2 text-left outline-none hover:bg-accent focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
            <CommitGraphRow row={row} columns={graph.columns} />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-xs font-medium">{subject || 'No subject'}</span>
                <span className="text-[10px] text-muted-foreground font-mono">{shortHash}</span>
              </div>
              {refs.length ? <CommitRefs refs={refs} />
                : <p className="truncate text-[10px] text-muted-foreground">{author} · {commitDate(date)}</p>}
            </div>
          </button>
        </li>;
      })}
    </ol>
    {(cursor || error) && <div className="border-t px-3 py-2">
      {error && <p role="alert" className="mb-2 break-words text-xs text-destructive">{error}</p>}
      {cursor && <Button variant="outline" size="sm" disabled={loading} onClick={() => void loadOlder()}>
        {loading ? 'Loading commits…' : 'Load older commits'}
      </Button>}
    </div>}
  </div>;
}
