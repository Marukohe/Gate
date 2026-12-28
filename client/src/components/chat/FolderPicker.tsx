import { useEffect, useState, type FormEvent } from 'react';
import { ArrowUp, ChevronDown, Folder, FolderPlus, House, LoaderCircle, X } from 'lucide-react';
import { Popover } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { SelectMenu } from '@/components/ui/select-menu';
import { absoluteDirectory, createFolder, readFolders } from '@/lib/folders';
import type { FolderListing } from '@shared/types';

const folderName = (path: string) => path.split('/').filter(Boolean).at(-1) || path;

export function FolderPicker({ serverId, path, recent, disabled, onSelect }: {
  serverId: string; path: string; recent: string[]; disabled: boolean; onSelect: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild>
      <Button type="button" size="sm" variant="outline" aria-label="Working directory" title={path || 'Choose folder'}
        className="min-w-0 max-w-full shrink font-normal shadow-none" disabled={disabled}>
        <Folder /><span className="truncate">{path ? folderName(path) : 'Choose folder'}</span><ChevronDown />
      </Button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content side="top" align="start" sideOffset={8} collisionPadding={12} aria-label="Choose folder"
        className="z-50 w-[min(23rem,calc(100vw-1.5rem))] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto rounded-md border bg-popover p-3 text-popover-foreground outline-none">
        <FolderMenu key={serverId} {...{ serverId, path, recent }} onSelect={(path) => { onSelect(path); setOpen(false); }} />
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

function FolderMenu({ serverId, path, recent, onSelect }: {
  serverId: string; path: string; recent: string[]; onSelect: (path: string) => void;
}) {
  const [target, setTarget] = useState({ path: path || '.' });
  const [entered, setEntered] = useState(path);
  const [listing, setListing] = useState<FolderListing | null>(null);
  const [error, setError] = useState('');
  const [creatingOpen, setCreatingOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void readFolders(serverId, target.path, controller.signal).then((value) => {
      if (controller.signal.aborted) return;
      setListing(value);
      setEntered((previous) => previous === target.path || !previous ? value.path : previous);
    }).catch((error: Error) => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [serverId, target]);
  const browse = (path: string) => {
    setTarget({ path }); setEntered(path); setListing(null); setError(''); setCreateError('');
  };
  const current = listing?.path ?? target.path;
  const parent = current.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/';
  const go = absoluteDirectory(entered) || entered === '.';
  const canCreateHere = absoluteDirectory(current);
  async function submitCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed || !canCreateHere || creating) return;
    setCreating(true); setCreateError('');
    try {
      const created = await createFolder(serverId, current, trimmed);
      setNewName('');
      setCreatingOpen(false);
      browse(created.path);
    } catch (err) {
      setCreateError((err as Error).message);
    } finally {
      setCreating(false);
    }
  }
  return <div className="space-y-2.5">
    <form className="flex min-w-0 gap-1" onSubmit={(event) => { event.preventDefault(); if (go) browse(entered); }}>
      <Button type="button" size="icon-sm" variant="ghost" aria-label="Home folder" title="Home folder" onClick={() => browse('.')}><House /></Button>
      <Button type="button" size="icon-sm" variant="ghost" aria-label="Parent folder" title="Parent folder"
        disabled={!absoluteDirectory(current) || current === '/'} onClick={() => browse(parent)}><ArrowUp /></Button>
      <Input aria-label="Folder path" className="h-8 min-w-0 flex-1 px-2 shadow-none font-mono text-xs" value={entered}
        maxLength={4096} placeholder="/home/me/project" onChange={(event) => setEntered(event.target.value)} />
      <Button size="sm" variant="ghost" disabled={!go}>Go</Button>
    </form>
    {recent.length > 0 && <SelectMenu aria-label="Recent folders" value="" placeholder="Recent folders" onValueChange={onSelect}
      className="h-8 px-2 text-xs" options={recent.map((path) => ({ value: path, label: path, title: path }))} />}
    <div className="max-h-44 overflow-y-auto" aria-label="Folders">
      {error ? <p role="status" className="break-words px-2 py-2 text-xs text-muted-foreground">{error}</p>
        : !listing ? <p role="status" className="px-2 py-2 text-xs text-muted-foreground">Loading folders…</p>
          : <>
            {listing.folders.map((name) => <button key={name} type="button" className="file-entry" aria-label={`Open folder ${name}`}
              onClick={() => browse(`${current.replace(/\/+$/, '')}/${name}`)}>
              <Folder className="size-3.5 shrink-0 text-muted-foreground" /><span className="min-w-0 truncate" title={name}>{name}</span>
            </button>)}
            {listing.folders.length === 0 && <p className="px-2 py-2 text-xs text-muted-foreground">No folders here.</p>}
            {listing.truncated && <p className="px-2 py-2 text-xs text-muted-foreground">Listing truncated.</p>}
          </>}
    </div>
    {creatingOpen && <form className="space-y-1.5 border-t pt-2" onSubmit={(event) => void submitCreate(event)}>
      <div className="flex min-w-0 items-center gap-1">
        <Input autoFocus aria-label="New folder name" className="h-8 min-w-0 flex-1 px-2 shadow-none text-xs"
          value={newName} maxLength={255} placeholder="New folder name" disabled={creating}
          onChange={(event) => { setNewName(event.target.value); if (createError) setCreateError(''); }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') {
              event.stopPropagation();
              setCreatingOpen(false); setNewName(''); setCreateError('');
            }
          }} />
        <Button type="submit" size="sm" disabled={creating || !newName.trim() || !canCreateHere}>
          {creating ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" /> : 'Create'}
        </Button>
        <Button type="button" size="icon-sm" variant="ghost" aria-label="Cancel new folder" disabled={creating}
          onClick={() => { setCreatingOpen(false); setNewName(''); setCreateError(''); }}>
          <X className="size-3.5" />
        </Button>
      </div>
      {createError && <p role="alert" className="break-words text-xs text-destructive">{createError}</p>}
    </form>}
    <div className="flex items-center justify-between gap-2 border-t pt-2">
      <Button type="button" size="sm" variant="ghost" disabled={!canCreateHere || creating}
        onClick={() => { setCreatingOpen((open) => !open); setCreateError(''); }}>
        <FolderPlus className="size-3.5" />New folder
      </Button>
      <Button size="sm" disabled={!absoluteDirectory(entered) || creating} onClick={() => onSelect(entered)}>Use folder</Button>
    </div>
  </div>;
}
