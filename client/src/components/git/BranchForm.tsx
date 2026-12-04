import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { absoluteDirectory } from '@/lib/folders';

export function BranchForm({ root, mode, onCreate, onCancel }: {
  root: string; mode: 'branch' | 'worktree';
  onCreate: (branch: string, directory?: string) => Promise<void>; onCancel: () => void;
}) {
  const [branch, setBranch] = useState('');
  const [directory, setDirectory] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const path = directory ?? (branch.trim() ? `${root}-${branch.trim().replaceAll('/', '-')}` : '');
  const worktree = mode === 'worktree';
  const valid = !!branch.trim() && (!worktree || absoluteDirectory(path));
  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !valid) return;
    setBusy(true); setError('');
    try {
      await onCreate(branch.trim(), worktree ? path : undefined);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  };
  return <form className="space-y-3 rounded-md border p-3" onSubmit={(event) => void create(event)}>
      <label className="grid gap-1.5 text-xs font-medium">New branch<Input autoFocus required value={branch}
        disabled={busy} maxLength={512} placeholder="feature/my-change" onChange={(event) => setBranch(event.target.value)} /></label>
      {worktree && <label className="grid gap-1.5 text-xs font-medium">Worktree directory<Input required value={path} disabled={busy}
        maxLength={4096} className="font-mono text-xs" placeholder="/path/to/worktree" onChange={(event) => setDirectory(event.target.value)} /></label>}
      <p className="text-xs text-muted-foreground">{worktree ? 'Starts from the current HEAD.' : 'Switches this directory to the new branch, including other sessions using it.'}</p>
      {error && <p role="alert" className="break-words text-xs text-destructive">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onCancel}>Cancel</Button>
        <Button type="submit" size="sm" disabled={busy || !valid}>{busy ? 'Creating…' : worktree ? 'Create worktree' : 'Create and switch'}</Button>
      </div>
    </form>;
}
