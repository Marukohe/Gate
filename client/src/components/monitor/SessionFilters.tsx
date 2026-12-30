import { useEffect, useState, type FormEvent } from 'react';
import { ChevronRight, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Frame } from '@/components/ui/frame';
import { api } from '@/lib/api';
import type { MonitorServer, VisibilityOptions } from '@shared/types';
import { ToolConnectionSelect } from '@/components/server/ToolConnectionSelect';

export function SessionFilters({ connections, serverName, onClose, onChanged }: {
  connections: MonitorServer[]; serverName: string; onClose: () => void; onChanged: () => void;
}) {
  const [selected, setSelected] = useState(connections[0].id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const serverId = connections.some((c) => c.id === selected) ? selected : connections[0].id;
  return <Frame title="Session filters" note={serverName} about="Saved for everyone using this Gate." view={serverId} busy={busy} error={error} onClose={onClose}
    footer={<><Button type="button" size="sm" variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button size="sm" form="filter-form" disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button></>}>
    {connections.length > 1 && <div className="pt-2.5"><ToolConnectionSelect connections={connections} value={serverId} onChange={(next) => { setError(''); setSelected(next); }} disabled={busy} /></div>}
    <FilterSettings key={serverId} serverId={serverId} busy={busy} setBusy={setBusy} error={error} setError={setError} onClose={onClose} onChanged={onChanged} />
  </Frame>;
}

function FilterSettings({ serverId, busy, setBusy, error, setError, onClose, onChanged }: {
  serverId: string; busy: boolean; setBusy: (value: boolean) => void; error: string; setError: (value: string) => void; onClose: () => void; onChanged: () => void;
}) {
  const base = `/servers/${encodeURIComponent(serverId)}`;
  const [settings, setSettings] = useState<VisibilityOptions | null>(null);
  const [directories, setDirectories] = useState<string[]>([]);
  const [query, setQuery] = useState('');
  const [customDirectory, setCustomDirectory] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    void api<VisibilityOptions>(`${base}/visibility`, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) { setSettings(value); setDirectories(value.excludedDirectories); }
    }).catch((e) => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [base, setError]);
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
    {!settings && !error && <p className="field-help py-6 text-center">Loading filters…</p>}
    {settings && <form id="filter-form" onSubmit={save} className="gap-0!">
      <div className="gate-search"><Search aria-hidden="true" /><input aria-label="Search directories" placeholder="Find a folder to hide" value={query} onChange={(e) => setQuery(e.target.value)} /></div>
      <ul aria-label="Available directories" className="filter-rows">
        {matching.map((path) => <li key={path}><span title={path}>{path}</span>
          <Button type="button" variant="ghost" size="sm" disabled={busy} aria-label={`Hide ${path}`} onClick={() => setDirectories((previous) => [...previous, path])}>Hide</Button></li>)}
        {!matching.length && <li className="field-help justify-center!">{query ? 'No matching folders.' : 'No folders to hide.'}</li>}
      </ul>
      <div className="flex gap-2 pt-2">
        <Input id="custom-filter-directory" aria-label="Add another directory" className="h-8.5 min-w-0 flex-1 text-[13px] pointer-coarse:h-11 pointer-coarse:text-base" value={customDirectory} disabled={busy} maxLength={4096}
          placeholder="Or type a path, such as /srv/archive" onChange={(e) => setCustomDirectory(e.target.value)} onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); addDirectory(); }
          }} />
        <Button type="button" variant="outline" className="h-8.5 text-[13px] pointer-coarse:h-11" disabled={busy || !customDirectory.trim()} onClick={addDirectory}>Hide</Button>
      </div>
      <p className="field-help pt-1.5 pb-3">Folders inside a hidden folder are hidden too{settings.directoryScope === 'account' ? ', for every tool of this SSH account' : ''}.</p>
      <details className="gate-fold" open={!!directories.length}>
        <summary>Hidden folders <small>{directories.length}</small><ChevronRight /></summary>
        <ul aria-label="Blocked directories" className="filter-rows">
          {directories.map((path) => <li key={path}><span title={coveredBy(path) ? `Included by ${coveredBy(path)}` : path}>{path}{coveredBy(path) && <small>inside a hidden folder</small>}</span>
            <Button type="button" variant="ghost" size="sm" disabled={busy || !!coveredBy(path)} aria-label={`Show ${path}`} onClick={() => setDirectories((previous) => previous.filter((directory) => directory !== path))}>Show</Button></li>)}
          {!directories.length && <li className="field-help">Nothing is hidden.</li>}
        </ul>
      </details>
      <details className="gate-fold">
        <summary>Archived sessions <small>{settings.archivedSessions.length}</small><ChevronRight /></summary>
        <ul aria-label="Archived sessions" className="filter-rows">
          {settings.archivedSessions.map((session) => <li key={session.id}><span title={session.cwd}>{session.name}</span>
            <Button type="button" variant="ghost" size="sm" disabled={busy} aria-label={`Restore ${session.name}`} title="Restore to Gate now" onClick={() => void restore(session.id)}>Restore</Button></li>)}
          {!settings.archivedSessions.length && <li className="field-help">No archived sessions.</li>}
        </ul>
        <p className="field-help pb-2.5">Archived only in Gate. The sessions keep running in their tools.</p>
      </details>
    </form>}
  </>;
}
