import { useEffect, useState } from 'react';
import { ArrowUp, ChevronDown, Folder, House } from 'lucide-react';
import { Popover } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { absoluteDirectory, readFolders } from '@/lib/folders';
import type { FolderListing } from '../../../../server/src/types';

const folderName = (path: string) => path.split('/').filter(Boolean).at(-1) || path;

export function FolderPicker({ serverId, path, recent, disabled, onSelect }: {
  serverId: string; path: string; recent: string[]; disabled: boolean; onSelect: (path: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild>
      <Button type="button" size="sm" variant="outline" aria-label="Working directory" title={path || 'Choose folder'}
        className="min-w-0 max-w-full shrink font-normal" disabled={disabled}>
        <Folder /><span className="truncate">{path ? folderName(path) : 'Choose folder'}</span><ChevronDown />
      </Button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content side="top" align="start" sideOffset={8} collisionPadding={12} aria-label="Choose folder"
        className="z-50 w-[min(23rem,calc(100vw-1.5rem))] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto rounded-xl border bg-popover p-3 text-popover-foreground shadow-lg outline-none">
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
    setTarget({ path }); setEntered(path); setListing(null); setError('');
  };
  const current = listing?.path ?? target.path;
  const parent = current.replace(/\/+$/, '').split('/').slice(0, -1).join('/') || '/';
  const go = absoluteDirectory(entered) || entered === '.';
  return <div className="space-y-2.5">
    <form className="flex min-w-0 gap-1" onSubmit={(event) => { event.preventDefault(); if (go) browse(entered); }}>
      <Button type="button" size="icon-sm" variant="ghost" aria-label="Home folder" title="Home folder" onClick={() => browse('.')}><House /></Button>
      <Button type="button" size="icon-sm" variant="ghost" aria-label="Parent folder" title="Parent folder"
        disabled={!absoluteDirectory(current) || current === '/'} onClick={() => browse(parent)}><ArrowUp /></Button>
      <Input aria-label="Folder path" className="h-8 min-w-0 flex-1 px-2 font-mono text-xs" value={entered}
        maxLength={4096} placeholder="/home/me/project" onChange={(event) => setEntered(event.target.value)} />
      <Button size="sm" variant="ghost" disabled={!go}>Go</Button>
    </form>
    {recent.length > 0 && <select aria-label="Recent folders" value="" onChange={(event) => onSelect(event.target.value)}
      className="h-8 w-full min-w-0 truncate rounded-md border bg-background px-2 text-xs">
      <option value="" disabled>Recent folders</option>
      {recent.map((path) => <option key={path} value={path}>{path}</option>)}
    </select>}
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
    <div className="flex justify-end border-t pt-2">
      <Button size="sm" disabled={!absoluteDirectory(entered)} onClick={() => onSelect(entered)}>Use folder</Button>
    </div>
  </div>;
}
