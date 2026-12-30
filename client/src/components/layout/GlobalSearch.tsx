import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { File, MessageSquare, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { api } from '@/lib/api';
import { otherSessions, type SessionTarget } from '@/lib/attention';
import type { MonitorServer, WorkspaceMatch, WorkspaceSearch } from '@shared/types';

const modes = [
  { prefix: '', label: 'Sessions', placeholder: 'Search sessions…' },
  { prefix: '@', label: '@ Files', placeholder: '@ Search file names and paths…' },
  { prefix: '#', label: '# Text', placeholder: '# Search across workspace files…' },
] as const;

type Result =
  | { kind: 'session'; id: string; title: string; detail: string; target: SessionTarget }
  | { kind: 'file'; id: string; title: string; detail?: string; match: WorkspaceMatch };

interface IndexedSession {
  id: string;
  title: string;
  detail: string;
  target: SessionTarget;
  updatedAt: number;
  name: string;
  haystack: string;
}

function indexSessions(servers: MonitorServer[] | null): IndexedSession[] {
  const connections = new Map(servers?.map((server) => [server.id, server]));
  return otherSessions(servers, null)
    .map(({ serverId, threadId, serverName, toolName, session }) => {
      const title = session.name || 'Untitled session';
      const detail = [serverName, toolName, session.cwd].filter(Boolean).join(' · ');
      const name = title.toLowerCase();
      const connection = connections.get(serverId);
      const haystack = [name, detail, connection?.host, connection?.username, session.projectPath, session.preview].join('\n').toLowerCase();
      const target = { serverId, threadId };
      return { id: JSON.stringify(target), title, detail, target, updatedAt: session.updatedAt, name, haystack };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function sessionResults(indexed: IndexedSession[], query: string): Result[] {
  if (!query) {
    return indexed.slice(0, 60).map(({ id, title, detail, target }) => ({ kind: 'session', id, title, detail, target }));
  }
  const terms = query.toLowerCase().split(/\s+/);
  const nameMatches: IndexedSession[] = [];
  const otherMatches: IndexedSession[] = [];
  for (const entry of indexed) {
    if (terms.every((term) => entry.name.includes(term))) nameMatches.push(entry);
    else if (terms.every((term) => entry.haystack.includes(term))) otherMatches.push(entry);
  }
  return [...nameMatches, ...otherMatches]
    .slice(0, 60)
    .map(({ id, title, detail, target }) => ({ kind: 'session', id, title, detail, target }));
}

export function GlobalSearch({ servers, scope, cwd, onClose, onRestoreFocus, onSession, onFile }: {
  servers: MonitorServer[] | null; scope: SessionTarget | null; cwd?: string;
  onClose: () => void; onRestoreFocus: () => void;
  onSession: (target: SessionTarget) => void; onFile: (match: WorkspaceMatch) => void;
}) {
  const [value, setValue] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [response, setResponse] = useState<{ url: string; data: WorkspaceSearch } | { url: string; error: string }>();
  const input = useRef<HTMLInputElement>(null);
  const listId = useId();
  const mode = modes.find(({ prefix }) => prefix && value.startsWith(prefix)) ?? modes[0];
  const query = value.slice(mode.prefix.length).trim();
  const params = new URLSearchParams({ mode: mode.prefix === '@' ? 'files' : 'text', q: query });
  const url = mode.prefix && scope && query
    ? `/servers/${encodeURIComponent(scope.serverId)}/sessions/${encodeURIComponent(scope.threadId)}/workspace-search?${params}` : '';
  const current = url && response?.url === url ? response : undefined;
  const data = current && 'data' in current ? current.data : undefined;
  const error = current && 'error' in current ? current.error : undefined;
  const loading = !!url && !current;

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      void api<WorkspaceSearch>(url, { signal: controller.signal })
        .then((data) => { if (!controller.signal.aborted) setResponse({ url, data }); })
        .catch((error: Error) => { if (!controller.signal.aborted) setResponse({ url, error: error.message }); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [url]);

  const indexed = useMemo(() => indexSessions(servers), [servers]);
  const results: Result[] = useMemo(() => !mode.prefix ? sessionResults(indexed, query) : data?.matches.map((match) => ({
    kind: 'file' as const, match, id: JSON.stringify([match.path, match.line]),
    title: match.line ? `${match.relativePath}:${match.line}` : match.relativePath,
    detail: match.text,
  })) ?? [], [mode.prefix, indexed, query, data]);
  const active = results.length ? Math.min(activeIndex, results.length - 1) : -1;
  const optionId = (index: number) => `${listId}-${index}`;
  const activeId = active >= 0 ? optionId(active) : undefined;
  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [activeId]);
  const change = (next: string) => { setValue(next); setActiveIndex(0); };
  const choose = (result: Result) => {
    if (result.kind === 'session') onSession(result.target); else onFile(result.match);
  };
  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229 || active < 0) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((active + step + results.length) % results.length);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      choose(results[active]);
    }
  };
  const status = mode.prefix && !scope ? 'Open a session to search its workspace.'
    : mode.prefix && !query ? mode.prefix === '@' ? 'Enter part of a file name or path.' : 'Enter text to find in workspace files.'
    : loading ? 'Searching workspace…'
    : error || (data?.truncated ? 'Search results are limited. Enter a more specific query.'
      : results.length ? '' : !mode.prefix && !servers ? 'Loading sessions…'
        : mode.prefix ? 'No matches in this workspace.' : query ? 'No matching sessions.' : 'No sessions available.');
  const root = data?.root || cwd;
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent className="top-[min(12dvh,6rem)] max-h-[min(70dvh,32rem)] translate-y-0 grid-rows-[auto_auto_minmax(0,1fr)] gate-search-box gap-0 overflow-hidden p-0 sm:max-w-xl"
      onOpenAutoFocus={(event) => { event.preventDefault(); input.current?.focus(); }}
      onCloseAutoFocus={(event) => { event.preventDefault(); onRestoreFocus(); }}>
      <DialogTitle className="sr-only">Search Gate</DialogTitle>
      <DialogDescription className="sr-only">Search sessions, or use @ for workspace files and # for text in files.</DialogDescription>
      <div className="flex items-center gap-3 border-b px-4 pr-11">
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <Input ref={input} role="combobox" aria-label="Search Gate" aria-autocomplete="list" aria-expanded={results.length > 0}
          aria-controls={listId} aria-activedescendant={activeId} autoComplete="off" spellCheck={false} maxLength={201}
          className="h-12 min-w-0 rounded-none border-0 px-0 shadow-none focus-visible:ring-0 dark:bg-transparent"
          value={value} placeholder={mode.placeholder} onChange={(event) => change(event.target.value)} onKeyDown={keys} />
      </div>
      <div className="space-y-1 border-b p-2">
        <div role="group" aria-label="Search mode" className="flex items-center gap-1">
          {modes.map(({ prefix, label }) => <Button key={label} size="xs" variant={prefix === mode.prefix ? 'secondary' : 'ghost'}
            aria-pressed={prefix === mode.prefix} onClick={() => {
              if (prefix !== mode.prefix) change(`${prefix}${query}`);
              input.current?.focus();
            }}>{label}</Button>)}
        </div>
        {mode.prefix && root && <p className="truncate px-2 text-xs text-muted-foreground" title={root}>{root}</p>}
      </div>
      <div className="min-h-0 overflow-y-auto overscroll-contain p-1.5">
        <div id={listId} role="listbox" aria-label="Search results" hidden={!results.length}>
          {results.map((result, index) => {
            const Icon = result.kind === 'session' ? MessageSquare : File;
            return <button key={result.id} type="button" id={optionId(index)} tabIndex={-1} role="option" aria-selected={index === active}
              className="flex w-full min-w-0 items-start gap-3 rounded-md px-3 py-2 text-left hover:bg-accent aria-selected:bg-accent aria-selected:text-accent-foreground"
              onClick={() => choose(result)}>
              <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium" title={result.title}>{result.title}</span>
                {result.detail && <span className="block truncate text-xs text-muted-foreground" title={result.detail}>{result.detail}</span>}
              </span>
            </button>;
          })}
        </div>
        {status && <p role={error ? 'alert' : 'status'} className="px-3 py-2 text-sm text-muted-foreground">{status}</p>}
      </div>
    </DialogContent>
  </Dialog>;
}
