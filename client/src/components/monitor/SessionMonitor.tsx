import { memo, useCallback, useId, useState } from 'react';
import { Archive, Filter, ChevronRight, Folder, Plus, Server as ServerIcon, Settings2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { post } from '@/lib/api';
import { useMonitorStore } from '@/stores/monitor-store';
import { sessionKey } from '@/stores/session-view-store';
import { useUIStore } from '@/stores/ui-store';
import { groupServers, serverLabel, toolName, type ServerSession } from '@/lib/server-groups';
import { PinnedSessions } from './PinnedSessions';
import { AiTools } from '@/components/server/AiTools';
import { SessionFilters } from './SessionFilters';
import { SessionLink } from './SessionLink';
import { SessionPinButton } from './SessionPinButton';
import { needsAttention, type SessionTarget } from '@/lib/attention';
import { groupProjects, isPastSession, type ProjectGroup } from '@/lib/project-groups';
export type MonitorFilter = 'running' | 'waiting' | null;
async function archiveSession(session: ServerSession) {
  await post(`/servers/${encodeURIComponent(session.connectionId)}/sessions/${encodeURIComponent(session.id)}/archive`, { name: session.name, cwd: session.cwd });
  await useMonitorStore.getState().refresh();
}
export function SessionMonitor({ current, onOpen, onNew, onEditServer, statusFilter, onStatusFilter }: {
  onOpen: (serverId: string, sessionId: string) => void; onNew: (serverKey: string) => void; onEditServer: (id: string) => void;
  current: SessionTarget | null; statusFilter: MonitorFilter; onStatusFilter: (filter: MonitorFilter) => void;
}) {
  const { servers, gateways, error, refresh } = useMonitorStore();
  const collapsedServers = useUIStore((state) => state.collapsedServers);
  const toggleServerCollapsed = useUIStore((state) => state.toggleServerCollapsed);
  const [installAccount, setInstallAccount] = useState<string>();
  const [filterServer, setFilterServer] = useState<string | null>(null);
  const sessionsId = useId();
  const openSession = useCallback((session: ServerSession) => onOpen(session.connectionId, session.id), [onOpen]);
  const groups = groupServers(servers ?? []);
  const sessions = groups.flatMap((s) => s.sessions);
  const filteringServer = groups.find((s) => s.key === filterServer);
  const filtering = statusFilter !== null;
  const filtered = filtering ? groups.map((server) => ({ ...server,
    sessions: server.sessions.filter((session) => !error && (statusFilter === 'waiting' ? needsAttention(session) : session.state === statusFilter)),
  })).filter((server) => server.sessions.length || server.connections.some((connection) => connection.error)) : groups;
  return <div className="session-monitor">
    <div className="sidebar-controls">
      <div role="group" aria-label="Session summary" className="grid grid-cols-3 gap-1.5">
        {([
          { label: 'Needs you', count: sessions.filter(needsAttention).length, tone: 'waiting' },
          { label: 'Running', count: sessions.filter((s) => s.state === 'running').length, tone: 'running' },
          { label: 'Servers', count: groups.length, tone: 'unknown' },
        ] as const).map(({ label, count, tone }) => {
          const className = `monitor-summary monitor-${error || !servers ? 'unknown' : tone}`;
          const content = <><span>{label}</span><span className="font-semibold tabular-nums">{error || !servers ? '—' : count}</span></>;
          return tone === 'unknown' ? <div key={label} className={className}>{content}</div>
            : <button key={label} className={className} aria-label={label} aria-pressed={statusFilter === tone} onClick={() => onStatusFilter(statusFilter === tone ? null : tone)}>{content}</button>;
        })}
      </div>
    </div>
    <nav aria-label="Server sessions" className="sidebar-list">
    <PinnedSessions groups={groups} visibleGroups={filtered} current={current} stale={!!error}
      onOpen={openSession} />
    {error && <p role="alert" className="break-words text-sm text-destructive">Updates paused. {error} Retrying automatically.</p>}
    {gateways.filter((gateway) => gateway.error).map((gateway) => <p key={gateway.id} role="status"
      className="break-words px-2 py-2 text-xs text-destructive">{gateway.name} · {gateway.error}</p>)}
    {!servers && !error && <p className="py-12 text-center text-sm text-muted-foreground">Connecting to your servers…</p>}
    {servers?.length === 0 && <div className="monitor-empty"><ServerIcon className="mx-auto mb-4 size-7 text-muted-foreground" />
      <h2 className="font-medium">Your servers. Your sessions.</h2><p className="mt-2 text-sm text-muted-foreground">Add a server below to see its sessions.</p></div>}
    {filtered.map((server, index) => {
      const name = serverLabel(server);
      const installable = server.accounts.filter(account => account.installableTools?.length);
      const expanded = filtering || !collapsedServers.includes(server.key);
      const contentId = `${sessionsId}-${index}`;
      return <section key={server.key} aria-label={`${name} sessions`} className="server-group">
        <div className="server-group-header">
          <h2 className="min-w-0 flex-1">
            <button type="button" className="server-group-toggle" aria-expanded={expanded} aria-controls={contentId}
              aria-label={`${filtering ? 'Matching sessions on' : expanded ? 'Collapse' : 'Expand'} ${name}`}
              title={`${[...new Set([...server.accounts, ...server.connections].map((c) => c.username))].join(', ')}@${server.host}:${server.port}`}
              disabled={filtering} onClick={() => toggleServerCollapsed(server.key)}>
              <ChevronRight aria-hidden="true" className={`size-3.5 shrink-0 text-muted-foreground ${expanded ? 'rotate-90' : ''}`} />
              <ServerIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-2"><span className="truncate font-semibold">{server.name}</span>
                  <span className="shrink-0 font-normal text-muted-foreground tabular-nums">{server.sessions.length}</span></span>
                {server.gatewayName && <span className="block truncate text-[10px] text-muted-foreground">{server.gatewayName}</span>}
              </span>
            </button>
          </h2>
          {server.connections.length > 0 && <Button variant="ghost" size="icon-sm" aria-label={`Filter sessions on ${name}`} title="Session filters"
            className={server.connections.some((c) => c.hasFilters) ? 'text-primary bg-accent' : ''} onClick={() => setFilterServer(server.key)}><Filter /></Button>}
          <Button variant="ghost" size="icon-sm" aria-label={`Edit ${name}`} onClick={() => onEditServer((server.accounts[0] ?? server.connections[0]).id)}><Settings2 /></Button>
          {server.connections.some((c) => c.state === 'connected') && <Button variant="ghost" size="icon-sm" title="New conversation" aria-label={`New session on ${name}`} onClick={() => onNew(server.key)}><Plus /></Button>}
        </div>
        <div id={contentId} hidden={!expanded}>
          {server.connections.map((connection) => connection.error
            ? <p key={connection.id} role="alert" className="break-words border-b px-5 py-3 text-xs text-destructive">{toolName(connection)} · {connection.error}</p>
            : connection.state === 'connecting' ? <p key={connection.id} className="px-5 py-3 text-xs text-muted-foreground">Connecting to {toolName(connection)}…</p> : null)}
          {groupProjects(server.sessions).map((project) => <ProjectSessions key={project.path} project={project}
            current={current} filtering={filtering} stale={!!error} onOpen={openSession} onArchive={archiveSession} />)}
          {!server.connections.length && installable.map(account =>
            <Button key={account.id} variant="outline" size="sm" className="mx-4 my-2" onClick={() => setInstallAccount(account.id)}>
              <Plus />Install AI tool{installable.length > 1 && ' · ' + account.username}
            </Button>)}
          {!server.connections.length && !installable.length && <p className="px-5 py-3 text-xs text-muted-foreground">No tools found. Open server settings to set a tool path.</p>}
          {!server.sessions.length && server.connections.some((c) => c.state === 'connected') && <p className="px-5 py-8 text-sm text-muted-foreground">{filtering ? 'No matching sessions.' : server.connections.some((c) => c.hasFilters) ? 'No visible sessions. Check your session filters.' : 'No sessions yet. Start one here or in your terminal.'}</p>}
          {server.connections.some((c) => c.hasMore) && <p className="px-5 py-3 text-xs text-muted-foreground">Showing the most recent sessions.</p>}
        </div>
      </section>;
    })}
    {servers && !error && filtering && !filtered.length && <p role="status" className="py-12 text-center text-sm text-muted-foreground">
      {statusFilter === 'running' ? 'No sessions are running.' : 'No sessions need your attention.'}
    </p>}
    </nav>
  {installAccount && <AiTools accountId={installAccount} onClose={() => setInstallAccount(undefined)} />}
  {filteringServer && <SessionFilters connections={filteringServer.connections} serverName={serverLabel(filteringServer)}
    onClose={() => setFilterServer(null)} onChanged={refresh} />}
  </div>;
}

const ProjectSessions = memo(function ProjectSessions({ project, current, filtering, stale, onOpen, onArchive }: {
  project: ProjectGroup<ServerSession>; current: SessionTarget | null; filtering: boolean; stale: boolean; onOpen: (session: ServerSession) => void; onArchive: (session: ServerSession) => Promise<void>;
}) {
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const sessionsId = useId();
  // Expansion applies to the whole folder, including saved sessions arriving from another tool.
  const expanded = filtering || (expandedOverride ?? project.sessions.some((session) =>
    !isPastSession(session) || needsAttention(session) || (current?.serverId === session.connectionId && current.threadId === session.id)));
  const visible = expanded ? project.sessions : [];
  const waiting = project.sessions.filter((session) => session.state !== 'error' && needsAttention(session)).length;
  const running = project.sessions.filter((session) => session.state === 'running').length;
  const errors = project.sessions.filter((session) => session.state === 'error').length;
  const summary = stale ? 'Status unavailable' : [waiting && `${waiting} need you`, errors && `${errors} error`, running && `${running} running`].filter(Boolean).join(' · ');
  return <div className="project-group" role="group" aria-label={`Project ${project.path || project.name}`}>
    <h3>
      <button type="button" className="project-heading" title={project.path || 'Directory unavailable'}
        disabled={filtering} aria-controls={sessionsId}
        aria-expanded={expanded}
        aria-label={`${filtering ? 'Matching sessions in' : expanded ? 'Collapse sessions in' : 'Show all sessions in'} ${project.name}${project.context ? ` (${project.context})` : ''}`}
        onClick={() => setExpandedOverride(!expanded)}>
        <Folder aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate font-semibold">{project.name}
          {project.context && <span className="ml-2 text-xs font-normal text-muted-foreground">· {project.context}</span>}
        </span>
        <span className="project-summary truncate text-muted-foreground" title={summary}>
          {summary || `${project.sessions.length} ${project.sessions.length === 1 ? 'session' : 'sessions'}`}
        </span>
        <ChevronRight aria-hidden="true" className={`size-3.5 shrink-0 text-muted-foreground ${expanded ? 'rotate-90' : ''}`} />
      </button>
    </h3>
    <div id={sessionsId} className="project-sessions">
      {visible.map((session) => <SessionRow key={sessionKey(session.connectionId, session.id)} session={session}
        selected={current?.serverId === session.connectionId && current.threadId === session.id} stale={stale} onOpen={onOpen} onArchive={onArchive} />)}
    </div>
  </div>;
}, (previous, next) => {
  if (previous.current !== next.current || previous.filtering !== next.filtering || previous.stale !== next.stale ||
    previous.onOpen !== next.onOpen || previous.onArchive !== next.onArchive) return false;
  const a = previous.project, b = next.project;
  return a.path === b.path && a.name === b.name && a.context === b.context && a.sessions.length === b.sessions.length &&
    a.sessions.every((session, index) => {
      // Each changed HTTP snapshot has fresh objects, including sessions in unaffected folders.
      const other = b.sessions[index];
      const keys = Object.keys(session) as (keyof ServerSession)[];
      return keys.length === Object.keys(other).length && keys.every(key => Object.hasOwn(other, key) && session[key] === other[key]);
    });
});

function SessionRow({ session, selected, stale, onOpen, onArchive }: {
  session: ServerSession; selected: boolean; stale: boolean; onOpen: (session: ServerSession) => void; onArchive: (session: ServerSession) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function archive() {
    setBusy(true); setError('');
    try { await onArchive(session); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return <div className="project-session">
    <div className="session-row" data-selected={selected}>
      <SessionLink session={session} selected={selected} stale={stale} onOpen={onOpen} />
      <SessionPinButton sessionKey={sessionKey(session.connectionId, session.id)} label={`${session.name} · ${session.toolName}`} className="h-7" />
      <Button variant="ghost" size="icon-sm" className="session-archive shrink-0 text-muted-foreground" disabled={busy}
        aria-label={`Archive ${session.name}`} title="Archive in Gate" onClick={() => void archive()}><Archive /></Button>
    </div>
    {error && <p role="alert" className="break-words px-3 pb-2 text-xs text-destructive">{error}</p>}
  </div>;
}
