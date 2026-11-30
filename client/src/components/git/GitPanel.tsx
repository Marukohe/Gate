import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { ArrowDown, ArrowLeft, ArrowUp, GitBranch, LoaderCircle, MessageSquarePlus, PanelRightClose, Plus, RefreshCw, WrapText } from 'lucide-react';
import { FileSource } from '@/components/files/FileSource';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api, post } from '@/lib/api';
import { useUIStore } from '@/stores/ui-store';
import { CommitMetadata, GitHistory } from './GitHistory';
import type { GitChange, GitCommit, GitDiff, GitDiffKind, GitHistory as HistoryPage, GitStatus, GitSyncAction, GitSyncResult, GitWorktrees } from '../../../../server/src/types';

interface ChangeSelection { change: GitChange; kind: GitDiffKind }
const tabs = [{ id: 'changes', label: 'Changes' }, { id: 'history', label: 'History' }, { id: 'worktrees', label: 'Worktrees' }] as const;
const conflicts = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const syncActions = [{ action: 'pull', label: 'Pull', Icon: ArrowDown }, { action: 'push', label: 'Push', Icon: ArrowUp }] as const;

function useGitRead<T>(url: string | null, revision: number): { value?: T; error?: string; loading: boolean } {
  const key = JSON.stringify([url, revision]);
  const [result, setResult] = useState<{ key: string; value?: T; error?: string }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void api<T>(url, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) setResult({ key, value });
    }).catch((error) => {
      if (!controller.signal.aborted) setResult({ key, error: error.message });
    });
    return () => controller.abort();
  }, [key, url]);
  return result?.key === key ? { ...result, loading: false } : { loading: url !== null };
}

function DiffBody({ diff, wrap, empty }: { diff: GitDiff; wrap: boolean; empty: string }) {
  return <>
    {diff.text ? <FileSource filename="changes.diff" text={diff.text} wrap={wrap} />
      : <p className="p-3 text-xs text-muted-foreground">{empty}</p>}
    {diff.truncated && <p className="p-3 text-xs text-muted-foreground">Showing the first part of the diff.</p>}
  </>;
}

function ChangeList({ status, onSelect }: { status: GitStatus; onSelect: (selection: ChangeSelection) => void }) {
  const groups: { name: string; kind: GitDiffKind; files: GitChange[]; code: (change: GitChange) => string }[] = [
    { name: 'Conflicts', kind: 'unstaged', files: [], code: () => 'U' },
    { name: 'Staged', kind: 'staged', files: [], code: (change) => change.index },
    { name: 'Unstaged', kind: 'unstaged', files: [], code: (change) => change.worktree },
    { name: 'Untracked', kind: 'untracked', files: [], code: () => '?' },
  ];
  const [unmerged, staged, unstaged, untracked] = groups;
  for (const change of status.changes) {
    if (conflicts.has(change.index + change.worktree)) unmerged.files.push(change);
    else if (change.index === '?') untracked.files.push(change);
    else {
      if (change.index !== ' ') staged.files.push(change);
      if (change.worktree !== ' ') unstaged.files.push(change);
    }
  }

  return <div className="space-y-3 p-2">
    {!status.changes.length && <p className="px-2 py-3 text-xs text-muted-foreground">No local changes.</p>}
    {groups.filter((group) => group.files.length).map(({ name, kind, files, code }) => <section aria-label={name} key={name}>
      <h3 className="flex items-center justify-between px-2 py-1.5 text-xs font-semibold">{name}
        <span className="font-normal tabular-nums text-muted-foreground">{files.length}</span>
      </h3>
      <ul>{files.map((change) => <li key={change.path}>
        <button type="button" className="file-entry" title={change.originalPath ? `${change.originalPath} → ${change.path}` : change.path}
          aria-label={`View ${name.toLowerCase()} diff for ${change.path}`} onClick={() => onSelect({ change, kind })}>
          <span aria-hidden="true" className={`w-4 shrink-0 text-center font-mono ${kind === 'staged' ? 'text-emerald-700 dark:text-emerald-400' : 'text-muted-foreground'}`}>{code(change)}</span>
          <span className="min-w-0 flex-1 truncate">{change.path}</span>
        </button>
      </li>)}</ul>
    </section>)}
    {status.truncated && <p className="px-2 text-xs text-muted-foreground">Showing the first part of the change list.</p>}
  </div>;
}

function WorktreeList({ data, base, onCreated, onStart }: {
  data: GitWorktrees; base: string; onCreated: () => void; onStart?: (path: string) => void;
}) {
  const [form, setForm] = useState(false);
  const [branch, setBranch] = useState('');
  const [directory, setDirectory] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const path = directory ?? (branch.trim() ? `${data.root}-${branch.trim().replaceAll('/', '-')}` : '');
  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !branch.trim() || !path.startsWith('/')) return;
    setBusy(true); setError('');
    try {
      await post(`${base}/worktrees`, { branch: branch.trim(), directory: path });
      setForm(false); setBranch(''); setDirectory(null); onCreated();
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  };
  return <div className="space-y-2 p-2">
    {form ? <form className="space-y-3 rounded-md border p-3" onSubmit={(event) => void create(event)}>
      <label className="grid gap-1.5 text-xs font-medium">New branch<Input autoFocus required value={branch}
        disabled={busy} maxLength={512} placeholder="feature/my-change" onChange={(event) => setBranch(event.target.value)} /></label>
      <label className="grid gap-1.5 text-xs font-medium">Worktree directory<Input required value={path} disabled={busy}
        maxLength={4096} className="font-mono text-xs" placeholder="/path/to/worktree" onChange={(event) => setDirectory(event.target.value)} /></label>
      <p className="text-xs text-muted-foreground">Starts from the current HEAD.</p>
      {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => { setForm(false); setError(''); }}>Cancel</Button>
        <Button type="submit" size="sm" disabled={busy || !branch.trim() || !path.startsWith('/')}>{busy ? 'Creating…' : 'Create worktree'}</Button>
      </div>
    </form> : <Button size="sm" variant="outline" onClick={() => setForm(true)}><Plus /> New worktree</Button>}
    <ul aria-label="Worktrees" className="divide-y">
      {data.worktrees.map((tree) => <li key={tree.path} className="flex min-w-0 items-center gap-2 px-2 py-2.5">
        <GitBranch aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-xs font-medium" title={tree.branch ?? undefined}>{tree.branch ?? (tree.bare ? 'Bare' : `Detached ${tree.head?.slice(0, 7) ?? 'HEAD'}`)}</span>
            {tree.path === data.root && <span className="shrink-0 rounded bg-secondary px-1.5 py-0.5 text-[10px] text-secondary-foreground">Current</span>}
          </div>
          <p className="truncate text-[11px] text-muted-foreground" title={tree.path}>{tree.path}</p>
          {(tree.prunable || tree.locked) && <p className="text-[11px] text-muted-foreground">{tree.prunable ? 'Directory missing' : 'Locked'}</p>}
        </div>
        {onStart && !tree.bare && !tree.prunable && <Button size="icon-sm" variant="ghost"
          aria-label={`New conversation in ${tree.path}`} title="New conversation here" onClick={() => onStart(tree.path)}><MessageSquarePlus /></Button>}
      </li>)}
    </ul>
    {data.truncated && <p className="px-2 text-xs text-muted-foreground">Showing the first part of the worktree list.</p>}
  </div>;
}

export function GitPanel({ serverId, threadId, open, onClose, onStart }: {
  serverId: string; threadId: string; open: boolean; onClose: () => void; onStart?: (path: string) => void;
}) {
  const [tab, setTab] = useState<(typeof tabs)[number]['id']>('changes');
  const [selection, setSelection] = useState<ChangeSelection | null>(null);
  const [commit, setCommit] = useState<GitCommit | null>(null);
  const [revision, setRevision] = useState(0);
  const [syncing, setSyncing] = useState<GitSyncAction | null>(null);
  const [syncResult, setSyncResult] = useState<{ label: string; result?: GitSyncResult; error?: string }>();
  const wrap = useUIStore((state) => state.fileWrap);
  const toggleWrap = useUIStore((state) => state.toggleFileWrap);
  const close = useRef<HTMLButtonElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const historyScroll = useRef({ top: 0, left: 0 });
  const base = `/servers/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(threadId)}/git`;
  const params = selection && new URLSearchParams({ kind: selection.kind, path: selection.change.path,
    ...(selection.change.originalPath ? { originalPath: selection.change.originalPath } : {}) });
  const status = useGitRead<GitStatus | null>(open ? `${base}/status` : null, revision);
  const { branch, upstream } = status.value ?? {};
  const trees = useGitRead<GitWorktrees | null>(open && tab === 'worktrees' ? `${base}/worktrees` : null, revision);
  const history = useGitRead<HistoryPage | null>(open && tab === 'history' ? `${base}/history` : null, revision);
  const diff = useGitRead<GitDiff>(open && params ? `${base}/diff?${params}` : null, revision);
  const commitDiff = useGitRead<GitDiff>(open && commit ? `${base}/commit?${new URLSearchParams({ hash: commit.hash })}` : null, revision);
  const result = selection ? diff : commit ? commitDiff : tab === 'changes' ? status : tab === 'worktrees' ? trees : history;
  const selectCommit = (next: GitCommit) => {
    historyScroll.current = { top: viewport.current?.scrollTop ?? 0, left: viewport.current?.scrollLeft ?? 0 };
    setCommit(next);
  };
  const refresh = () => setRevision((value) => value + 1);
  const synchronize = async (action: GitSyncAction, label: string) => {
    if (syncing || !branch || !upstream) return;
    const target = `${label} · ${upstream}`;
    setSyncResult(undefined);
    setSyncing(action);
    try {
      const result = await post<GitSyncResult>(`${base}/sync`, { action, branch, upstream });
      setSyncResult({ label: target, result });
    } catch (error) {
      setSyncResult({ label: target, error: (error as Error).message });
    } finally {
      refresh();
      setSyncing(null);
    }
  };
  useEffect(() => { if (open) close.current?.focus({ preventScroll: true }); }, [open]);
  useEffect(() => {
    if (!syncResult?.result) return;
    const timeout = setTimeout(() => {
      setSyncResult((current) => current === syncResult ? undefined : current);
    }, 4_000);
    return () => clearTimeout(timeout);
  }, [syncResult]);
  useLayoutEffect(() => {
    if (open && tab === 'history') viewport.current?.scrollTo(commit ? { top: 0, left: 0 } : historyScroll.current);
  }, [open, commit, tab]);

  return <aside id="session-git" aria-label="Session Git" className="file-sidebar" hidden={!open} onKeyDown={(event) => {
    if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
      event.preventDefault();
      if (selection) setSelection(null);
      else if (commit) setCommit(null);
      else onClose();
    }
  }}>
    <div className="file-sidebar-header">
      <GitBranch className="size-4 text-muted-foreground" /><h2 className="min-w-0 flex-1 text-sm font-semibold">Git</h2>
      {upstream !== undefined && syncActions.map(({ action, label, Icon }) => <Button key={action} size="sm" variant="ghost"
        aria-label={label} title={upstream ? `${label} · ${upstream}` : label}
        disabled={!branch || !upstream || !!syncing} aria-busy={syncing === action} onClick={() => void synchronize(action, label)}>
        {syncing === action ? <LoaderCircle className="motion-safe:animate-spin" /> : <Icon />}{label}
      </Button>)}
      <Button size="icon-sm" variant="ghost" aria-label="Refresh Git" title="Refresh Git" disabled={result.loading} onClick={refresh}><RefreshCw /></Button>
      <Button ref={close} size="icon-sm" variant="ghost" aria-label="Close Git" title="Close Git" onClick={onClose}><PanelRightClose /></Button>
    </div>
    <div className="flex min-w-0 items-center gap-1 border-b px-2 py-2" role="group" aria-label="Git views">
      {tabs.map(({ id, label }) => <Button key={id} size="sm" variant={tab === id ? 'secondary' : 'ghost'} aria-pressed={tab === id}
        onClick={() => {
          if (tab !== id) historyScroll.current = { top: 0, left: 0 };
          setTab(id); setSelection(null); setCommit(null);
        }}>{label}</Button>)}
      {status.value && <span className="ml-auto truncate px-1 text-xs text-muted-foreground"
        title={upstream ? `${branch} → ${upstream}`
          : upstream === null && branch ? `${branch} · No upstream configured` : status.value.root}>
        {upstream ?? branch ?? 'Detached HEAD'}</span>}
    </div>
    {syncResult && <div role={syncResult.error ? 'alert' : 'status'}
      className={`max-h-40 overflow-auto border-b px-3 py-2 text-xs ${syncResult.error ? 'text-destructive' : 'text-muted-foreground'}`}>
      <p className="break-words font-medium">{syncResult.label} {syncResult.error ? 'failed' : 'complete'}</p>
      {(syncResult.error || syncResult.result?.output) && <pre className="mt-1 whitespace-pre-wrap break-all font-mono">
        {syncResult.error || syncResult.result?.output}
      </pre>}
      {syncResult.result?.truncated && <p className="mt-1">Showing the first part of the Git output.</p>}
    </div>}
    {(selection || commit) && <div className="flex min-w-0 items-center gap-1 border-b px-2 py-1">
      <Button size="icon-sm" variant="ghost" aria-label={commit ? 'Back to history' : 'Back to changes'} title={commit ? 'Back to history' : 'Back to changes'}
        onClick={() => { setCommit(null); setSelection(null); }}><ArrowLeft /></Button>
      <span className="min-w-0 flex-1 truncate text-xs font-medium" title={selection?.change.path}>{commit ? 'Commit diff' : selection?.change.path}</span>
      <Button size="icon-sm" variant={wrap ? 'secondary' : 'ghost'} aria-label="Wrap diff" aria-pressed={wrap} onClick={toggleWrap}><WrapText /></Button>
    </div>}
    <div ref={viewport} className="min-h-0 flex-1 overflow-auto" aria-busy={result.loading}>
      {commit && <CommitMetadata commit={commit} />}
      {result.loading && <p role="status" className="flex items-center gap-2 p-3 text-xs text-muted-foreground"><LoaderCircle className="size-3.5 motion-safe:animate-spin" /> Loading Git…</p>}
      {result.error && <p role="alert" className="p-3 text-xs break-words text-destructive">{result.error}</p>}
      {result.value === null && <p className="p-3 text-xs text-muted-foreground">This session is outside a Git working tree.</p>}
      {selection && diff.value && <DiffBody diff={diff.value} wrap={wrap} empty="No diff for this file. Refresh the change list." />}
      {commit && commitDiff.value && <DiffBody diff={commitDiff.value} wrap={wrap} empty="No file changes in this commit." />}
      {tab === 'changes' && !selection && status.value && <ChangeList status={status.value} onSelect={setSelection} />}
      {tab === 'worktrees' && trees.value && <WorktreeList data={trees.value} base={base} onCreated={refresh} onStart={onStart} />}
      {tab === 'history' && history.value && <GitHistory key={revision} initial={history.value} base={base} hidden={!!commit} onCommit={selectCommit} />}
    </div>
  </aside>;
}
