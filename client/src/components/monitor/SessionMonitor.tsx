import { lazy, memo, Suspense, useCallback, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Archive, ArrowUpCircle, Check, ChevronDown, ChevronsDownUp, ChevronsUpDown, Ellipsis, Filter, ChevronRight, Pin, Plus, Server as ServerIcon, Settings2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Menu, MenuContent, MenuItem, MenuTrigger, MenuSeparator } from '@/components/ui/menu';
import { useInitialWait } from '@/hooks/use-initial-wait';
import { post } from '@/lib/api';
import { useMonitorStore } from '@/stores/monitor-store';
import { sessionKey } from '@/stores/session-view-store';
import { useTeamStore } from '@/stores/team-store';
import { useUIStore } from '@/stores/ui-store';
import { endpointLabel, groupServers, serverLabel, toolName, type ServerGroup, type ServerSession } from '@/lib/server-groups';
import { serverToolUpdates, type ToolUpdateItem } from '@/lib/tool-updates';
import { PinnedSessions } from './PinnedSessions';
import { SessionLink } from './SessionLink';
import { SessionPinButton } from './SessionPinButton';
import { needsAttention, type SessionTarget } from '@/lib/attention';
import { groupProjects, isPastSession, type ProjectGroup } from '@/lib/project-groups';

const AiTools = lazy(() => import('@/components/server/AiTools').then((m) => ({ default: m.AiTools })));
const SessionFilters = lazy(() => import('./SessionFilters').then((m) => ({ default: m.SessionFilters })));

export type MonitorFilter = 'running' | 'waiting' | null;

async function archiveSession(session: ServerSession) {
  await post(`/servers/${encodeURIComponent(session.connectionId)}/sessions/${encodeURIComponent(session.id)}/archive`, { name: session.name, cwd: session.cwd });
  await useMonitorStore.getState().refresh();
}

function sameSession(a: ServerSession, b: ServerSession) {
  return a === b || (
    a.id === b.id && a.connectionId === b.connectionId && a.name === b.name && a.state === b.state &&
    a.cwd === b.cwd && a.projectPath === b.projectPath && a.preview === b.preview && a.updatedAt === b.updatedAt &&
    a.canInput === b.canInput && a.model === b.model && a.effort === b.effort && a.serviceTier === b.serviceTier &&
    a.attentionReason === b.attentionReason && a.toolName === b.toolName && a.toolNote === b.toolNote && a.username === b.username
  );
}

function sameServerGroup(a: ServerGroup, b: ServerGroup) {
  if (a === b) return true;
  if (a.key !== b.key || a.name !== b.name || a.host !== b.host || a.port !== b.port || a.gatewayName !== b.gatewayName) return false;
  if (a.accounts.length !== b.accounts.length || a.connections.length !== b.connections.length || a.sessions.length !== b.sessions.length) return false;
  for (let i = 0; i < a.accounts.length; i++) {
    const x = a.accounts[i], y = b.accounts[i];
    if (x.id !== y.id || x.username !== y.username || x.state !== y.state || x.error !== y.error) return false;
    const xt = x.installableTools ?? [], yt = y.installableTools ?? [];
    if (xt.length !== yt.length) return false;
    for (let j = 0; j < xt.length; j++) {
      if (xt[j].id !== yt[j].id || xt[j].version !== yt[j].version || xt[j].latest !== yt[j].latest ||
          xt[j].job?.id !== yt[j].job?.id || xt[j].job?.phase !== yt[j].job?.phase || xt[j].job?.error !== yt[j].job?.error) return false;
    }
  }
  for (let i = 0; i < a.connections.length; i++) {
    const x = a.connections[i], y = b.connections[i];
    if (x.id !== y.id || x.state !== y.state || x.error !== y.error || x.hasFilters !== y.hasFilters || x.hasMore !== y.hasMore || x.username !== y.username) return false;
  }
  for (let i = 0; i < a.sessions.length; i++) if (!sameSession(a.sessions[i], b.sessions[i])) return false;
  return true;
}

export function SessionMonitor({ teams, current, onOpen, onNew, onEditServer, onAddServer, statusFilter, onStatusFilter }: {
  onOpen: (serverId: string, sessionId: string) => void; onNew: (serverKey: string) => void; onEditServer: (id: string) => void;
  onAddServer?: () => void;
  // The status filters above cover the teams too.
  teams?: ReactNode;
  current: SessionTarget | null; statusFilter: MonitorFilter; onStatusFilter: (filter: MonitorFilter) => void;
}) {
  const { servers, gateways, error, refresh } = useMonitorStore(useShallow((state) => ({
    servers: state.servers,
    gateways: state.gateways,
    error: state.error,
    refresh: state.refresh,
  })));
  const collapsedServers = useUIStore((state) => state.collapsedServers);
  const toggleServerCollapsed = useUIStore((state) => state.toggleServerCollapsed);
  const setCollapsedServers = useUIStore((state) => state.setCollapsedServers);
  const selectedServerKey = useUIStore((state) => state.selectedServerKey);
  const setSelectedServerKey = useUIStore((state) => state.setSelectedServerKey);
  const skippedToolUpdates = useUIStore((state) => state.skippedToolUpdates);
  const [installAccount, setInstallAccount] = useState<string>();
  const [filterServer, setFilterServer] = useState<string | null>(null);
  const [choosingPins, setChoosingPins] = useState(false);
  const severalGateways = new Set((servers ?? []).map((server) => server.gatewayId ?? server.gatewayName ?? '')).size > 1;
  const listRef = useRef<HTMLElement>(null);
  const serversStart = useRef<HTMLDivElement>(null);
  const serversTrigger = useRef<HTMLButtonElement>(null);
  const sessionsId = useId();
  const openSession = useCallback((session: ServerSession) => onOpen(session.connectionId, session.id), [onOpen]);
  const loadingTeams = useTeamStore(state => state.teams === null);
  const listFailed = useTeamStore(state => state.listFailed);
  // A failed first read needs the same space as a slow one, even after the retry succeeds.
  const { waiting: waitForTeams, expired: lateTeams } = useInitialWait(
    !!teams && !!servers && loadingTeams && !error, listFailed ? 0 : 450,
  );
  // A team counts once, however many questions it has.
  const waitingTeams = useTeamStore((state) => state.teams?.filter((team) => team.needsUser).length ?? 0);
  const groups = useMemo(() => groupServers(servers ?? []), [servers]);
  const duplicateNames = useMemo(() => {
    const seen = new Set<string>();
    const dupes = new Set<string>();
    for (const server of groups) {
      if (seen.has(server.name)) dupes.add(server.name);
      else seen.add(server.name);
    }
    return dupes;
  }, [groups]);
  const { waitingCount, runningCount, groupActivity } = useMemo(() => {
    let waiting = 0, running = 0;
    const activity = new Map<string, { waiting: number; running: number }>();
    for (const server of groups) {
      let w = 0, r = 0;
      for (const session of server.sessions) {
        if (needsAttention(session)) { waiting++; w++; }
        if (session.state === 'running') { running++; r++; }
      }
      activity.set(server.key, { waiting: w, running: r });
    }
    return { waitingCount: waiting, runningCount: running, groupActivity: activity };
  }, [groups]);
  const activeServerKey = selectedServerKey && groups.some((server) => server.key === selectedServerKey) ? selectedServerKey : null;
  const activeServer = activeServerKey ? groups.find((server) => server.key === activeServerKey) : undefined;
  const filteringServer = filterServer ? groups.find((s) => s.key === filterServer) : undefined;
  const filtering = statusFilter !== null;
  const statusFiltered = useMemo(() => filtering ? groups.map((server) => ({ ...server,
    sessions: server.sessions.filter((session) => !error && (statusFilter === 'waiting' ? needsAttention(session) : session.state === statusFilter)),
  })).filter((server) => server.sessions.length || server.connections.some((connection) => connection.error)) : groups, [filtering, groups, error, statusFilter]);
  const filtered = useMemo(() => activeServerKey ? statusFiltered.filter((server) => server.key === activeServerKey) : statusFiltered, [activeServerKey, statusFiltered]);
  const onlyTeamsWait = statusFilter === 'waiting' && waitingTeams > 0 && !statusFiltered.length;
  const currentKey = current ? sessionKey(current.serverId, current.threadId) : null;
  const collapsedSet = useMemo(() => collapsedServers.length ? new Set(collapsedServers) : null, [collapsedServers]);
  const allCollapsed = groups.length > 0 && groups.every((server) => collapsedSet?.has(server.key));
  const showSwitcher = groups.length > 1;
  const selectServer = useCallback((key: string | null) => {
    setSelectedServerKey(key);
    const list = listRef.current;
    const start = serversStart.current;
    // The heading sticks, so measure the fixed point above it.
    const above = list && start ? start.getBoundingClientRect().top - list.getBoundingClientRect().top : 0;
    if (list && above < 0) list.scrollTo({ top: list.scrollTop + above });
  }, [setSelectedServerKey]);
  const handleToggleCollapse = useCallback((key: string) => {
    if (activeServerKey === key) {
      setSelectedServerKey(null);
      return;
    }
    toggleServerCollapsed(key);
  }, [activeServerKey, setSelectedServerKey, toggleServerCollapsed]);

  // Once sessions paint without the team list, keep a two-row scroll area for late
  // results. A filter is an explicit change of layout and may hide that area.
  const reserveTeams = lateTeams && !statusFilter;
  return <div className={`session-monitor ${reserveTeams ? '[&>nav.sidebar-section>div:last-child]:h-[6.5rem]' : ''}`}>
    <div className="sidebar-controls">
      <div role="group" aria-label="Session summary" className="flex items-center gap-1">
        {([
          { label: 'Needs you', count: waitingCount + waitingTeams, tone: 'waiting' },
          { label: 'Running', count: runningCount, tone: 'running' },
        ] as const).map(({ label, count, tone }) => {
          const known = !error && !!servers;
          return <button key={label} type="button" className="status-filter" aria-label={label} data-active={known && count > 0 || undefined}
            aria-pressed={statusFilter === tone} onClick={() => onStatusFilter(statusFilter === tone ? null : tone)}>
            <span className="glyph-slot"><span aria-hidden="true" className={`monitor-dot monitor-${known && count ? tone : 'none'}`} /></span>
            <span>{label}</span><span className="min-w-4 text-left tabular-nums">{known ? count : '—'}</span></button>;
        })}
      </div>
    </div>
    {teams}
    {!waitForTeams && <nav ref={listRef} aria-label="Server sessions" className="sidebar-list" data-has-switcher={showSwitcher || undefined}>
    <PinnedSessions groups={groups} visibleGroups={statusFiltered} current={current} stale={!!error}
      choosing={choosingPins} onChoosing={setChoosingPins} onFocusFallback={() => serversTrigger.current?.focus()} onOpen={openSession} />
    <div ref={serversStart} />
    {!!servers?.length && <div className="sidebar-section-header servers-heading">
      <Menu>
        <MenuTrigger asChild><button ref={serversTrigger} type="button" className="servers-trigger" disabled={!groups.length}
          aria-label={activeServer ? `Servers, showing ${serverLabel(activeServer)}` : 'Servers'} title="Show one server, collapse all or choose pinned sessions">
          <span className={`truncate ${activeServer ? 'text-foreground' : ''}`}>{activeServer?.name ?? 'Servers'}</span>
          {!activeServer && groups.length > 0 && <span className="font-normal tabular-nums">{groups.length}</span>}<ChevronDown aria-hidden="true" className="size-3.5 shrink-0" />
        </button></MenuTrigger>
        <MenuContent align="start" className="w-64" aria-label="Servers menu">
          {showSwitcher && <><MenuItem onSelect={() => selectServer(null)}>
            <Check aria-hidden="true" className={activeServerKey === null ? '' : 'opacity-0'} /><span className="flex-1">All servers</span><small>{groups.length}</small></MenuItem>
          {groups.map((server) => {
            const act = groupActivity.get(server.key);
            return <MenuItem key={server.key} title={serverLabel(server)} onSelect={() => selectServer(server.key)}>
              <Check aria-hidden="true" className={activeServerKey === server.key ? '' : 'opacity-0'} />
              <span className="min-w-0 flex-1 truncate">{duplicateNames.has(server.name) ? serverLabel(server) : server.name}</span>
              <Activity activity={act} /><small>{server.sessions.length}</small></MenuItem>;
          })}<MenuSeparator /></>}
          <MenuItem onSelect={() => { setSelectedServerKey(null); setCollapsedServers(allCollapsed ? [] : groups.map((server) => server.key)); }}>
            {allCollapsed ? <ChevronsUpDown aria-hidden="true" /> : <ChevronsDownUp aria-hidden="true" />}{allCollapsed ? 'Expand all servers' : 'Collapse all servers'}</MenuItem>
          <MenuItem disabled={!groups.some((server) => server.sessions.length)} onSelect={() => setChoosingPins(true)}><Pin aria-hidden="true" />Choose pinned sessions…</MenuItem>
        </MenuContent>
      </Menu>
      {activeServer && <Button variant="ghost" size="icon-sm" className="sidebar-action" aria-label="Back to all servers" title="Back to all servers" onClick={() => selectServer(null)}><X /></Button>}
      {onAddServer && <Button variant="ghost" size="icon-sm" className="sidebar-action" aria-label="Add server" title="Add server" onClick={onAddServer}><Plus /></Button>}
    </div>}
    {error && <p role="alert" className="break-words text-sm text-destructive">Updates paused. {error} Retrying automatically.</p>}
    {gateways.filter((gateway) => gateway.error).map((gateway) => <p key={gateway.id} role="status"
      className="break-words px-2 py-2 text-xs text-destructive">{gateway.name} · {gateway.error}</p>)}
    {!servers && !error && <p className="py-12 text-center text-sm text-muted-foreground">Connecting to your servers…</p>}
    {servers?.length === 0 && <div className="monitor-empty"><ServerIcon className="mx-auto mb-4 size-7 text-muted-foreground" />
      <h2 className="font-medium">Your servers. Your sessions.</h2>
      <p className="mt-2 text-sm text-muted-foreground">Connect this machine or an SSH server to see its sessions.</p>
      {onAddServer && <Button className="mt-5" onClick={onAddServer}><Plus />Add server</Button>}
    </div>}
    {filtered.map((server, index) => {
      const serverSelected = current && server.connections.some((c) => c.id === current.serverId) ? currentKey : null;
      const toolUpdates = serverToolUpdates(server, skippedToolUpdates);
      return <ServerSection key={server.key} server={server} showGateway={severalGateways} activity={groupActivity.get(server.key)} contentId={`${sessionsId}-${index}`}
        expanded={filtering || activeServerKey !== null || !collapsedSet?.has(server.key)} filtering={filtering} stale={!!error}
        selectedKey={serverSelected} toolUpdates={toolUpdates} onToggleCollapse={handleToggleCollapse} onFilter={setFilterServer}
        onInstall={setInstallAccount} onOpen={openSession} onNew={onNew} onEditServer={onEditServer} />;
    })}
    {servers && !error && filtering && !filtered.length && !onlyTeamsWait && <div role="status" className="py-12 text-center text-sm text-muted-foreground">
      <p>{statusFilter === 'running'
        ? (activeServer ? `No sessions are running on ${activeServer.name}.` : 'No sessions are running.')
        : (activeServer ? `No sessions need your attention on ${activeServer.name}.` : 'No sessions need your attention.')}</p>
      {activeServer && statusFiltered.length > 0 && <Button variant="ghost" size="sm" className="mt-2" onClick={() => selectServer(null)}>Show all servers</Button>}
    </div>}
    </nav>}
  {installAccount && <Suspense fallback={null}><AiTools accountId={installAccount} onClose={() => setInstallAccount(undefined)} /></Suspense>}
  {filteringServer && <Suspense fallback={null}><SessionFilters connections={filteringServer.connections} serverName={serverLabel(filteringServer)}
    onClose={() => setFilterServer(null)} onChanged={refresh} /></Suspense>}
  </div>;
}

// Coloured dot plus count, shown only for states that are present.
function Activity({ activity }: { activity?: { waiting: number; running: number; errors?: number } }) {
  if (!activity) return null;
  return <span className="flex shrink-0 items-center gap-2 text-[11px] text-foreground tabular-nums">
    {([['waiting', activity.waiting, 'need you'], ['error', activity.errors ?? 0, 'error'], ['running', activity.running, 'running']] as const).filter(([, count]) => count > 0).map(([tone, count, label]) =>
      <span key={tone} className="flex items-center gap-1" title={`${count} ${label}`}><span aria-hidden="true" className={`monitor-dot monitor-${tone}`} />{count}<span className="sr-only">{label}</span></span>)}
  </span>;
}

const ServerSection = memo(function ServerSection({
  server, showGateway, activity, contentId, expanded, filtering, stale, selectedKey, toolUpdates,
  onToggleCollapse, onFilter, onInstall, onOpen, onNew, onEditServer,
}: {
  server: ServerGroup; showGateway: boolean; activity?: { waiting: number; running: number }; contentId: string; expanded: boolean; filtering: boolean; stale: boolean;
  selectedKey: string | null; toolUpdates: ToolUpdateItem[];
  onToggleCollapse: (key: string) => void; onFilter: (key: string) => void; onInstall: (id: string) => void;
  onOpen: (session: ServerSession) => void; onNew: (key: string) => void; onEditServer: (id: string) => void;
}) {
  const name = serverLabel(server);
  const installable = server.accounts.filter(account => account.installableTools?.length);
  const filtered = server.connections.some((c) => c.hasFilters);
  const projects = groupProjects(server.sessions);
  return <section aria-label={`${name} sessions`} className="server-group">
    <div className="server-group-header">
      <h2 className="min-w-0 flex-1">
        <button type="button" className="server-group-toggle" aria-expanded={expanded} aria-controls={contentId}
          aria-label={`${filtering ? 'Matching sessions on' : expanded ? 'Collapse' : 'Expand'} ${name}`}
          title={endpointLabel([...new Set([...server.accounts, ...server.connections].map((c) => c.username))].join(', '), server.host, server.port)}
          disabled={filtering} onClick={() => onToggleCollapse(server.key)}>
          <span className="glyph-slot"><ChevronRight aria-hidden="true" className={`size-3.5 text-muted-foreground ${expanded ? 'rotate-90' : ''}`} /></span>
          <span className="truncate text-[13px] font-semibold">{server.name}</span>
          {showGateway && server.gatewayName && <span className="min-w-0 shrink-[9999] truncate text-[11px] text-muted-foreground">{server.gatewayName}</span>}
          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">{server.sessions.length}</span>
          {filtered && <span title="Session filters are on" className="shrink-0 text-muted-foreground"><Filter aria-hidden="true" className="size-3" /></span>}
          <span className="ml-auto" />{!expanded && <Activity activity={activity} />}
        </button>
      </h2>
      <Menu>
        <MenuTrigger asChild><Button variant="ghost" size="icon-sm" className="sidebar-action relative" aria-label={`Manage ${name}`} title="Server actions">
          <Ellipsis />{toolUpdates.length > 0 && <span aria-hidden="true" className="monitor-dot monitor-waiting absolute top-1 right-1" />}</Button></MenuTrigger>
        <MenuContent align="end" className="w-56">
          {server.connections.length > 0 && <MenuItem aria-label={`Filter sessions on ${name}`} onSelect={() => onFilter(server.key)}><Filter /><span className="flex-1">Filter sessions</span>{filtered && <small>On</small>}</MenuItem>}
          <MenuItem aria-label={`Edit ${name}`} onSelect={() => onEditServer((server.accounts[0] ?? server.connections[0]).id)}><Settings2 />Server settings</MenuItem>
          {toolUpdates.length > 0 && <MenuItem aria-label={`Update AI tools on ${name}`} onSelect={() => onInstall(toolUpdates[0].accountId)}><ArrowUpCircle /><span className="flex-1">Update AI tools</span><small>{toolUpdates.length}</small></MenuItem>}
        </MenuContent>
      </Menu>
      {server.connections.some((c) => c.state === 'connected') && <Button variant="ghost" size="icon-sm" className="sidebar-action" title="New conversation" aria-label={`New session on ${name}`} onClick={() => onNew(server.key)}><Plus /></Button>}
    </div>
    <div id={contentId} hidden={!expanded}>
      {/* Each SSH account is served by a Gate deployed on it; show its setup state until that Gate answers. */}
      {server.accounts.map((account) => account.error
        ? <p key={account.id} role="alert" className="sidebar-note text-destructive">{account.username} · {account.error}</p>
        : account.state === 'connecting' ? <p key={account.id} className="sidebar-note text-muted-foreground">Setting up Gate for {account.username}…</p> : null)}
      {server.connections.map((connection) => connection.error
        ? <p key={connection.id} role="alert" className="sidebar-note text-destructive">{toolName(connection)} · {connection.error}</p>
        : connection.state === 'connecting' ? <p key={connection.id} className="sidebar-note text-muted-foreground">Connecting to {toolName(connection)}…</p> : null)}
      {projects.map((project) => {
        const projectSelected = selectedKey && project.sessions.some((s) => sessionKey(s.connectionId, s.id) === selectedKey) ? selectedKey : null;
        return <ProjectSessions key={project.path} project={project} selectedKey={projectSelected}
          filtering={filtering} stale={stale} onOpen={onOpen} onArchive={archiveSession} />;
      })}
      {!server.connections.length && installable.map(account =>
        <Button key={account.id} variant="outline" size="sm" className="my-1 ml-8" onClick={() => onInstall(account.id)}>
          <Plus />Install AI tool{installable.length > 1 && ' · ' + account.username}
        </Button>)}
      {!server.connections.length && !installable.length && <p className="sidebar-note text-muted-foreground">No tools found. Open server settings to set a tool path.</p>}
      {!server.sessions.length && server.connections.some((c) => c.state === 'connected') && <p className="sidebar-note text-muted-foreground">{filtering ? 'No matching sessions.' : server.connections.some((c) => c.hasFilters) ? 'No visible sessions. Check your session filters.' : 'No sessions yet. Start one here or in your terminal.'}</p>}
      {server.connections.some((c) => c.hasMore) && <p className="sidebar-note text-muted-foreground">Showing the most recent sessions.</p>}
    </div>
  </section>;
}, (prev, next) =>
  prev.expanded === next.expanded && prev.showGateway === next.showGateway && prev.filtering === next.filtering && prev.stale === next.stale &&
  prev.selectedKey === next.selectedKey && prev.contentId === next.contentId &&
  prev.onToggleCollapse === next.onToggleCollapse && prev.onFilter === next.onFilter &&
  prev.onInstall === next.onInstall && prev.onOpen === next.onOpen && prev.onNew === next.onNew &&
  prev.onEditServer === next.onEditServer &&
  prev.toolUpdates.length === next.toolUpdates.length &&
  prev.toolUpdates.every((item, i) => item.key === next.toolUpdates[i]?.key && item.latest === next.toolUpdates[i]?.latest && item.version === next.toolUpdates[i]?.version) &&
  sameServerGroup(prev.server, next.server));

const ProjectSessions = memo(function ProjectSessions({ project, selectedKey, filtering, stale, onOpen, onArchive }: {
  project: ProjectGroup<ServerSession>; selectedKey: string | null; filtering: boolean; stale: boolean;
  onOpen: (session: ServerSession) => void; onArchive: (session: ServerSession) => Promise<void>;
}) {
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const sessionsId = useId();
  let waiting = 0, running = 0, errors = 0, hasActive = false;
  for (const session of project.sessions) {
    if (session.state === 'error') errors++;
    else if (needsAttention(session)) waiting++;
    if (session.state === 'running') running++;
    if (!hasActive && (!isPastSession(session) || needsAttention(session))) hasActive = true;
  }
  // Expansion applies to the whole folder, including saved sessions arriving from another tool.
  const expanded = filtering || (expandedOverride ?? (hasActive || selectedKey !== null));
  const visible = expanded ? project.sessions : [];
  const summary = stale ? 'Status unavailable' : [waiting && `${waiting} need you`, errors && `${errors} error`, running && `${running} running`].filter(Boolean).join(' · ');
  return <div className="project-group" role="group" aria-label={`Project ${project.path || project.name}`}>
    <h3 data-expanded={expanded || undefined}>
      <button type="button" className="project-heading" title={project.path || 'Directory unavailable'}
        disabled={filtering} aria-controls={sessionsId}
        aria-expanded={expanded}
        aria-label={`${filtering ? 'Matching sessions in' : expanded ? 'Collapse sessions in' : 'Show all sessions in'} ${project.name}${project.context ? ` (${project.context})` : ''}`}
        onClick={() => setExpandedOverride(!expanded)}>
        <span className="glyph-slot"><ChevronRight aria-hidden="true" className={`size-3.5 text-muted-foreground ${expanded ? 'rotate-90' : ''}`} /></span>
        <span className="min-w-0 flex-1 truncate font-semibold">{project.name}
          {project.context && <span className="ml-2 text-xs font-normal text-muted-foreground">· {project.context}</span>}
        </span>
        <span className="project-summary truncate text-muted-foreground" title={summary}>
          {stale ? summary : waiting || errors || running ? <Activity activity={{ waiting, running, errors }} /> : project.sessions.length}
        </span>
      </button>
    </h3>
    <div id={sessionsId} className="project-sessions">
      {visible.map((session) => {
        const key = sessionKey(session.connectionId, session.id);
        return <SessionRow key={key} rowKey={key} session={session}
          selected={selectedKey === key} stale={stale} onOpen={onOpen} onArchive={onArchive} />;
      })}
    </div>
  </div>;
}, (previous, next) => {
  if (previous.selectedKey !== next.selectedKey || previous.filtering !== next.filtering || previous.stale !== next.stale ||
    previous.onOpen !== next.onOpen || previous.onArchive !== next.onArchive) return false;
  const a = previous.project, b = next.project;
  if (a === b) return true;
  if (a.path !== b.path || a.name !== b.name || a.context !== b.context || a.sessions.length !== b.sessions.length) return false;
  for (let i = 0; i < a.sessions.length; i++) if (!sameSession(a.sessions[i], b.sessions[i])) return false;
  return true;
});

const SessionRow = memo(function SessionRow({ rowKey, session, selected, stale, onOpen, onArchive }: {
  rowKey: string; session: ServerSession; selected: boolean; stale: boolean;
  onOpen: (session: ServerSession) => void; onArchive: (session: ServerSession) => Promise<void>;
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
      <SessionPinButton sessionKey={rowKey} label={`${session.name} · ${session.toolName}`} className="session-action" />
      <Button variant="ghost" size="icon-sm" className="session-action text-muted-foreground" disabled={busy}
        aria-label={`Archive ${session.name}`} title="Archive in Gate" onClick={() => void archive()}><Archive /></Button>
    </div>
    {error && <p role="alert" className="break-words px-3 pb-2 text-xs text-destructive">{error}</p>}
  </div>;
}, (prev, next) =>
  prev.rowKey === next.rowKey && prev.selected === next.selected && prev.stale === next.stale &&
  prev.onOpen === next.onOpen && prev.onArchive === next.onArchive && sameSession(prev.session, next.session));
