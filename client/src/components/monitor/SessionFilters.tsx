import { useEffect, useState, type FormEvent } from 'react';
import { ArchiveRestore } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { api } from '@/lib/api';
import type { MonitorServer, VisibilityOptions } from '../../../../server/src/types';
import { ToolConnectionSelect } from '@/components/server/ToolConnectionSelect';

export function SessionFilters({ connections, serverName, onClose, onChanged }: {
  connections: MonitorServer[]; serverName: string; onClose: () => void; onChanged: () => void;
}) {
  const [selected, setSelected] = useState(connections[0].id);
  const [busy, setBusy] = useState(false);
  const serverId = connections.some((c) => c.id === selected) ? selected : connections[0].id;
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent className="max-h-[90dvh] overflow-y-auto rounded-2xl">
      <DialogHeader><DialogTitle>Session filters</DialogTitle><DialogDescription>{serverName} · Saved for everyone using this Gate.</DialogDescription></DialogHeader>
      {connections.length > 1 && <ToolConnectionSelect connections={connections} value={serverId} onChange={setSelected} disabled={busy} />}
      <FilterSettings key={serverId} serverId={serverId} busy={busy} setBusy={setBusy} onClose={onClose} onChanged={onChanged} />
    </DialogContent>
  </Dialog>;
}

function FilterSettings({ serverId, busy, setBusy, onClose, onChanged }: {
  serverId: string; busy: boolean; setBusy: (value: boolean) => void; onClose: () => void; onChanged: () => void;
}) {
  const base = `/servers/${encodeURIComponent(serverId)}`;
  const [settings, setSettings] = useState<VisibilityOptions | null>(null);
  const [directories, setDirectories] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [customDirectory, setCustomDirectory] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    void api<VisibilityOptions>(`${base}/visibility`, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) { setSettings(value); setDirectories(value.excludedDirectories); }
    }).catch((e) => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [base]);
  function selectedDirectories() {
    const path = customDirectory.trim();
    if (!path) return directories;
    if (!path.startsWith('/') || path.length > 4096 || /[\0\r\n]/.test(path)) throw new Error('Use an absolute directory path.');
    return [...new Set([...directories, path.replace(/\/+$/, '') || '/'])];
  }
  function addDirectory() {
    setError('');
    try {
      const next = selectedDirectories();
      setDirectories(next);
      setSettings((previous) => previous ? { ...previous, directories: [...new Set([...previous.directories, ...next])].sort() } : previous);
      setCustomDirectory(''); setQuery('');
    } catch (e) { setError((e as Error).message); }
  }
  async function save(event: FormEvent) {
    event.preventDefault(); setBusy(true); setError('');
    try {
      await api(`${base}/visibility`, { method: 'PUT', body: JSON.stringify({
        excludedDirectories: selectedDirectories(),
      }) });
      onChanged(); onClose();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function restore(id: string) {
    setBusy(true); setError('');
    try {
      await api(`${base}/sessions/${encodeURIComponent(id)}/archive`, { method: 'DELETE' });
      setSettings((previous) => previous ? { ...previous, archivedSessions: previous.archivedSessions.filter((s) => s.id !== id) } : previous);
      onChanged();
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  const coveredBy = (path: string) => directories.find((directory) =>
    path !== directory && path.startsWith(directory === '/' ? '/' : `${directory}/`));
  const available = (settings?.directories ?? []).filter((path) => !directories.includes(path) && !coveredBy(path));
  const matching = available.filter((path) => path.toLowerCase().includes(query.trim().toLowerCase()));
  return <>
      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      {!settings && !error && <p className="text-sm text-muted-foreground">Loading filters…</p>}
      {settings && <>
        <form onSubmit={save} className="space-y-4">
          <fieldset className="min-w-0 space-y-3">
            <legend className="text-sm font-medium">Available directories ({available.length})</legend>
            <Input aria-label="Search directories" placeholder="Find a directory…" value={query} onChange={(e) => setQuery(e.target.value)} />
            <ul aria-label="Available directories" className="max-h-48 overflow-y-auto rounded-lg border">
              {matching.map((path) => <li key={path} className="flex min-h-11 items-center gap-3 px-3 py-2">
                <span className="min-w-0 flex-1 break-words text-xs">{path}</span>
                <Button type="button" variant="ghost" size="sm" className="shrink-0" disabled={busy}
                  aria-label={`Hide ${path}`} onClick={() => setDirectories((previous) => [...previous, path])}>Hide</Button>
              </li>)}
              {!matching.length && <li className="px-3 py-4 text-xs text-muted-foreground">
                {query ? 'No matching directories.' : 'No available directories.'}
              </li>}
            </ul>
          </fieldset>
          <div className="space-y-2">
            <label htmlFor="custom-filter-directory" className="text-sm font-medium">Add another directory</label>
            <div className="flex gap-2">
              <Input id="custom-filter-directory" className="min-w-0 flex-1" value={customDirectory} disabled={busy} maxLength={4096}
                placeholder="/path/to/parent" onChange={(e) => setCustomDirectory(e.target.value)} onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addDirectory(); }
                }} />
              <Button type="button" variant="outline" disabled={busy || !customDirectory.trim()} onClick={addDirectory}>Add</Button>
            </div>
            <p className="text-xs text-muted-foreground">
              {settings.directoryScope === 'account' && 'Shared by tools on the same SSH host, port, and username. '}
              A parent path also hides future subdirectories.
            </p>
          </div>
          <details className="border-t pt-3">
            <summary className="cursor-pointer text-sm">Blocked directories ({directories.length})</summary>
            <ul aria-label="Blocked directories" className="mt-3 max-h-48 overflow-y-auto">
              {directories.map((path) => <li key={path} className="flex min-h-11 items-center gap-3 py-2">
                <span className="min-w-0 flex-1 break-words text-xs" title={coveredBy(path) ? `Included by ${coveredBy(path)}` : path}>{path}
                  {coveredBy(path) && <span className="ml-2 text-muted-foreground">(included by parent)</span>}
                </span>
                <Button type="button" variant="ghost" size="sm" className="shrink-0" disabled={busy || !!coveredBy(path)}
                  aria-label={`Show ${path}`} onClick={() => setDirectories((previous) => previous.filter((directory) => directory !== path))}>Show</Button>
              </li>)}
              {!directories.length && <li className="py-3 text-xs text-muted-foreground">No blocked directories.</li>}
            </ul>
          </details>
          <Button className="w-full" disabled={busy}>{busy ? 'Saving…' : 'Save filters'}</Button>
        </form>
        <details className="border-t pt-3">
          <summary className="cursor-pointer text-sm">Archived sessions ({settings.archivedSessions.length})</summary>
          <p className="mt-2 text-xs text-muted-foreground">Hidden only in Gate. Sessions keep running. Restore takes effect immediately; directory filters still apply.</p>
          <div className="mt-3 max-h-64 overflow-y-auto">
            {settings.archivedSessions.map((session) => <div key={session.id} className="flex items-center gap-3 py-2">
              <span className="min-w-0 flex-1 truncate text-sm" title={session.cwd}>{session.name}</span>
              <Button type="button" variant="ghost" size="icon-sm" disabled={busy} aria-label={`Restore ${session.name}`}
                title="Restore to Gate" onClick={() => void restore(session.id)}><ArchiveRestore /></Button>
            </div>)}
            {!settings.archivedSessions.length && <p className="text-xs text-muted-foreground">No archived sessions.</p>}
          </div>
        </details>
      </>}
  </>;
}
