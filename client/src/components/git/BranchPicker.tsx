import { useState } from 'react';
import { Check, ChevronDown, GitBranch, GitBranchPlus, FolderPlus } from 'lucide-react';
import { Popover } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { useGitRead } from '@/hooks/use-git-read';
import { post } from '@/lib/api';
import type { GitWorktrees } from '../../../../server/src/types';
import type { ConversationDraft } from '@/stores/session-view-store';
import { BranchForm } from './BranchForm';

export function BranchPicker({ serverId, cwd, busy, onChange }: {
  serverId: string; cwd: string; busy: boolean; onChange: (patch: Partial<ConversationDraft>) => void;
}) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState<'branch' | 'worktree'>();
  const [revision, setRevision] = useState(0);
  const base = `/servers/${encodeURIComponent(serverId)}/git`;
  const { value, loading, error } = useGitRead<GitWorktrees | null>(`${base}/worktrees?${new URLSearchParams({ cwd })}`, revision);
  const current = value?.worktrees.find(tree => tree.path === value.root);
  if (!open && !value) return null;
  const name = current?.branch ?? current?.head?.slice(0, 8) ?? 'Git';
  const canCreate = !!current?.head && !/^0+$/.test(current.head);

  function select(directory: string) {
    onChange({ serverId, directory, error: undefined });
    setOpen(false);
    setMode(undefined);
  }

  async function create(branch: string, directory?: string) {
    if (!current || !canCreate || busy) return;
    onChange({ busy: true, error: undefined });
    try {
      await post(`${base}/branches`, { cwd, mode, branch, directory, head: current.head, fromBranch: current.branch });
      select(directory ?? cwd);
      if (!directory) setRevision(previous => previous + 1);
    } finally { onChange({ busy: false }); }
  }

  return <Popover.Root open={open} onOpenChange={next => {
    if (busy) return;
    setOpen(next);
    setMode(undefined);
    if (next) setRevision(previous => previous + 1);
  }}>
    <Popover.Trigger asChild>
      <Button type="button" size="sm" variant="outline" aria-label="Branches and worktrees" title={name}
        disabled={busy} className="min-w-0 max-w-[32%] shrink px-2 font-normal">
        <GitBranch /><span className="truncate">{name}</span><ChevronDown className="hidden sm:block" />
      </Button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content side="top" align="start" sideOffset={8} collisionPadding={12} aria-label="Branches and worktrees"
        className="z-50 max-h-[var(--radix-popover-content-available-height)] w-[min(23rem,calc(100vw-1.5rem))] space-y-2 overflow-y-auto rounded-xl border bg-popover p-2 text-popover-foreground shadow-lg">
        {loading ? <p role="status" className="p-2 text-sm">Checking worktrees…</p>
          : !value ? <p role="alert" className="break-words p-2 text-sm">{error ?? 'Outside a Git working tree.'}</p>
          : mode ? <>
            <div className="flex items-center gap-2 px-2 pt-1 text-xs text-muted-foreground">
              <GitBranch className="size-3.5 shrink-0" /><span className="truncate">From {name}</span>
            </div>
            <BranchForm root={value.root} mode={mode} onCreate={create} onCancel={() => setMode(undefined)} />
          </> : <>
            <div className="grid grid-cols-2 gap-1">
              <Button size="sm" variant="ghost" disabled={!canCreate} onClick={() => setMode('branch')}><GitBranchPlus />New branch</Button>
              <Button size="sm" variant="ghost" disabled={!canCreate} onClick={() => setMode('worktree')}><FolderPlus />New worktree</Button>
            </div>
            {!canCreate && <p className="px-2 text-xs text-muted-foreground">A starting commit is required.</p>}
            <div className="border-t pt-1">
              {value.worktrees.filter(tree => !tree.bare && !tree.prunable).map(tree =>
                <button key={tree.path} type="button" disabled={tree === current} onClick={() => select(tree.path)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-2 text-left enabled:hover:bg-accent disabled:bg-muted">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{tree.branch ?? `Detached ${tree.head?.slice(0, 8)}`}</span>
                    <span className="block truncate text-xs text-muted-foreground" title={tree.path}>{tree.path}</span>
                  </span>
                  {tree === current && <Check className="size-4 shrink-0" />}
                </button>)}
            </div>
            {value.truncated && <p className="px-2 text-xs text-muted-foreground">Worktree list truncated.</p>}
          </>}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
