import { lazy, memo, Suspense, useCallback, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { ArrowUpCircle, Check, ChevronDown, ChevronsDownUp, ChevronsUpDown, ChevronRight, Ellipsis, Filter, Folder, FolderOpen, Pin, Plus, Server as ServerIcon, Settings2, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Menu, MenuContent, MenuItem, MenuTrigger, MenuSeparator } from '@/components/ui/menu';
import { useBusyTeams } from '@/hooks/use-busy-teams';
import { useInitialWait } from '@/hooks/use-initial-wait';
import { useMonitorStore } from '@/stores/monitor-store';
import { sessionKey } from '@/stores/session-view-store';
import { useTeamStore } from '@/stores/team-store';
import { useUIStore } from '@/stores/ui-store';
import { endpointLabel, groupServers, sameSession, serverLabel, toolName, type ServerGroup, type ServerSession } from '@/lib/server-groups';
import { serverToolUpdates, type ToolUpdateItem } from '@/lib/tool-updates';
import { canStart } from '@/lib/sign-in';
import { PinnedSessions } from './PinnedSessions';
import { SessionRow } from './SessionRow';
import { needsAttention, type SessionTarget } from '@/lib/attention';
import { groupProjects, isPastSession, type ProjectGroup } from '@/lib/project-groups';

const AiTools = lazy(() => import('@/components/server/AiTools').then((m) => ({ default: m.AiTools })));
const SessionFilters = lazy(() => import('./SessionFilters').then((m) => ({ default: m.SessionFilters })));

export type MonitorFilter = 'running' | 'waiting' | null;

function sameServerGroup(a: ServerGroup, b: ServerGroup) {
  if (a === b) return true;
  if (a.key !== b.key || a.name !== b.name || a.host !== b.host || a.port !== b.port || a.gatewayName !== b.gatewayName || a.hasTeamSessions !== b.hasTeamSessions) return false;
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

export function SessionMonitor({ teams, current, onOpen, onNew, onEditServer, onAddServer, serverError, onDismissServerError, statusFilter, onStatusFilter }: {
  onOpen: (serverId: string, sessionId: string) => void; onNew: (serverKey: string) => void; onEditServer: (id: string) => void;
  onAddServer?: () => void; serverError?: string; onDismissServerError?: () => void;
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
  const listRef = useRef<HTMLDivElement>(null);
  const serversStart = useRef<HTMLDivElement>(null);
  const serversTrigger = useRef<HTMLButtonElement>(null);
  const sessionsId = useId();
  const focusServers = useCallback(() => serversTrigger.current?.focus(), []);
  const openSession = useCallback((session: ServerSession) => onOpen(session.connectionId, session.id), [onOpen]);
  const loadingTeams = useTeamStore(state => state.teams === null);
  const listFailed = useTeamStore(state => state.listFailed);
  // A failed first read needs the same space as a slow one, even after the retry succeeds.
  const { waiting: waitForTeams, expired: lateTeams } = useInitialWait(
    !!teams && !!servers && loadingTeams && !error, listFailed ? 0 : 450,
  );
  // A team counts once, however many questions it has.
  const waitingTeams = useTeamStore((state) => state.teams?.filter((team) => team.needsUser).length ?? 0);
  const runningTeams = useBusyTeams().length;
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
    const activity = new Map<string, StateCounts>();
    for (const server of groups) {
      const own = countStates(server.sessions);
      waiting += own.waiting + own.errors;
      running += own.running;
      activity.set(server.key, own);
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
  const onlyTeamsMatch = !statusFiltered.length && (statusFilter === 'waiting' ? waitingTeams : statusFilter === 'running' ? runningTeams : 0) > 0;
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

  // Once sessions paint without the team list, keep a two-team scroll area for late
  // results. A filter is an explicit change of layout and may hide that area.
  const reserveTeams = lateTeams && !statusFilter;
  return <div className="session-monitor" data-reserve-teams={reserveTeams || undefined}>
    <div className="sidebar-controls">
      <div role="group" aria-label="Session summary" className="status-filters">
        {([
          { label: 'Needs you', count: waitingCount + waitingTeams, tone: 'waiting' },
          { label: 'Running', count: runningCount + runningTeams, tone: 'running' },
        ] as const).map(({ label, count, tone }) => {
          const known = !error && !!servers;
          return <button key={label} type="button" className="status-filter" aria-label={label} data-active={known && count > 0 || undefined}
            aria-pressed={statusFilter === tone} onClick={() => onStatusFilter(statusFilter === tone ? null : tone)}>
            <span className="glyph-slot"><span aria-hidden="true" className={`monitor-dot monitor-${known && count ? tone : 'none'}`} /></span>
            <span className="flex-1 truncate">{label}</span><span className="status-count">{known ? count : '—'}</span></button>;
        })}
      </div>
    </div>
    <div ref={listRef} className="sidebar-list">
    {teams}
    {!waitForTeams && <nav aria-label="Server sessions">
    <PinnedSessions groups={groups} visibleGroups={filtering ? [] : groups} current={current} stale={!!error}
      choosing={choosingPins} onChoosing={setChoosingPins} onFocusFallback={focusServers} onOpen={openSession} />
    <div ref={serversStart} />
    {/* A status filter lists each match once, below its server's name. */}
    {!!servers?.length && (!filtering || activeServer) && <div className="sidebar-section-header">
      <Menu>
        <MenuTrigger asChild><button ref={serversTrigger} type="button" className="servers-trigger" disabled={!groups.length}
          aria-label={activeServer ? `Servers, showing ${serverLabel(activeServer)}` : 'Servers'} title="Show one server, collapse all or choose pinned sessions">
          <span className={`truncate ${activeServer ? 'text-foreground' : ''}`}>{activeServer?.name ?? 'Servers'}</span>
          {!activeServer && groups.length > 0 && <span className="tabular-nums">{groups.length}</span>}<ChevronDown aria-hidden="true" className="size-3.5 shrink-0" />
        </button></MenuTrigger>
        <MenuContent align="start" className="w-64" aria-label="Servers menu">
          {showSwitcher && <><MenuItem onSelect={() => selectServer(null)}>
            <Check aria-hidden="true" className={activeServerKey === null ? '' : 'opacity-0'} /><span className="flex-1">All servers</span><small>{groups.length}</small></MenuItem>
          {groups.map((server) => {
            const act = groupActivity.get(server.key);
            return <MenuItem key={server.key} title={serverLabel(server)} onSelect={() => selectServer(server.key)}>
              <Check aria-hidden="true" className={activeServerKey === server.key ? '' : 'opacity-0'} />
              <span className="min-w-0 flex-1 truncate">{duplicateNames.has(server.name) ? serverLabel(server) : server.name}</span>
              {act && <Activity activity={act} />}<small>{server.sessions.length}</small></MenuItem>;
          })}<MenuSeparator /></>}
          <MenuItem onSelect={() => { setSelectedServerKey(null); setCollapsedServers(allCollapsed ? [] : groups.map((server) => server.key)); }}>
            {allCollapsed ? <ChevronsUpDown aria-hidden="true" /> : <ChevronsDownUp aria-hidden="true" />}{allCollapsed ? 'Expand all servers' : 'Collapse all servers'}</MenuItem>
          <MenuItem disabled={!groups.some((server) => server.sessions.length)} onSelect={() => setChoosingPins(true)}><Pin aria-hidden="true" />Choose pinned sessions…</MenuItem>
        </MenuContent>
      </Menu>
      {activeServer && <Button variant="ghost" size="icon-sm" className="sidebar-action" aria-label="Back to all servers" title="Back to all servers" onClick={() => selectServer(null)}><X /></Button>}
      {onAddServer && <Button variant="ghost" size="icon-sm" className="sidebar-action" aria-label="Add server" title="Add server" onClick={onAddServer}><Plus /></Button>}
    </div>}
    {error && <p role="alert" className="sidebar-note text-destructive">Updates paused. {error} Retrying automatically.</p>}
    {serverError && <div role="alert" className="sidebar-note flex items-start justify-between gap-2 text-destructive">
      <span className="min-w-0 flex-1 break-words">{serverError}</span>
      {onDismissServerError && <button type="button" aria-label="Dismiss error" className="shrink-0 rounded p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring" onClick={onDismissServerError}><X className="size-3.5" /></button>}
    </div>}
    {gateways.filter((gateway) => gateway.error).map((gateway) => <p key={gateway.id} role="status"
      className="sidebar-note text-destructive">{gateway.name} · {gateway.error}</p>)}
    {!servers && !error && <p className="py-12 text-center text-sm text-muted-foreground">Connecting to your servers…</p>}
    {servers?.length === 0 && <div className="sidebar-section"><div className="sidebar-section-header"><h2>Servers</h2></div><div className="sidebar-box monitor-empty">
      <p className="text-[13px] text-muted-foreground">Servers and their sessions appear here.</p>
      {onAddServer && <Button size="sm" variant="outline" className="mt-2.5" onClick={onAddServer}><Plus />Add server</Button>}
    </div></div>}
    {filtered.map((server, index) => {
      const serverSelected = current && server.connections.some((c) => c.id === current.serverId) ? currentKey : null;
      const toolUpdates = serverToolUpdates(server, skippedToolUpdates);
      return <ServerSection key={server.key} server={server} showGateway={severalGateways} activity={groupActivity.get(server.key)} contentId={`${sessionsId}-${index}`}
        expanded={filtering || activeServerKey !== null || !collapsedSet?.has(server.key)} filtering={filtering} stale={!!error}
        selectedKey={serverSelected} toolUpdates={toolUpdates} onToggleCollapse={handleToggleCollapse} onFilter={setFilterServer}
        onInstall={setInstallAccount} onOpen={openSession} onNew={onNew} onEditServer={onEditServer} />;
    })}
    {servers && !error && filtering && !filtered.length && !onlyTeamsMatch && <div role="status" className="py-12 text-center text-sm text-muted-foreground">
      <p>{statusFilter === 'running'
        ? (activeServer ? `No sessions are running on ${activeServer.name}.` : 'No sessions are running.')
        : (activeServer ? `No sessions need your attention on ${activeServer.name}.` : 'No sessions need your attention.')}</p>
      {activeServer && statusFiltered.length > 0 && <Button variant="ghost" size="sm" className="mt-2" onClick={() => selectServer(null)}>Show all servers</Button>}
    </div>}
    </nav>}
    </div>
  {installAccount && <Suspense fallback={null}><AiTools accountId={installAccount} onClose={() => setInstallAccount(undefined)} /></Suspense>}
  {filteringServer && <Suspense fallback={null}><SessionFilters connections={filteringServer.connections} serverName={serverLabel(filteringServer)}
    onClose={() => setFilterServer(null)} onChanged={refresh} /></Suspense>}
  </div>;
}

type StateCounts = { waiting: number; errors: number; running: number };
function countStates(sessions: ServerSession[]): StateCounts {
  const counts = { waiting: 0, errors: 0, running: 0 };
  for (const session of sessions) {
    if (session.state === 'error') counts.errors++;
    else if (needsAttention(session)) counts.waiting++;
    if (session.state === 'running') counts.running++;
  }
  return counts;
}

// Coloured dot plus count in the Servers menu, shown only for states that are present.
function Activity({ activity: { waiting, errors, running } }: { activity: StateCounts }) {
  return <span className="flex shrink-0 items-center gap-2 text-[11px] text-foreground tabular-nums">
    {([['waiting', waiting, 'need you'], ['error', errors, 'failed'], ['running', running, 'running']] as const).filter(([, count]) => count > 0).map(([tone, count, label]) =>
      <span key={tone} className="flex items-center gap-1" title={`${count} ${label}`}><span aria-hidden="true" className={`monitor-dot monitor-${tone}`} />{count}<span className="sr-only">{label}</span></span>)}
  </span>;
}

// What a folded server or repository contains, the most urgent first. Where space is short, later parts shrink to a dot and a number.
function Summary({ counts: { waiting, errors, running }, problem, quiet }: { counts: StateCounts; problem?: string; quiet: string }) {
  const parts = [
    waiting > 0 && { tone: 'waiting', count: waiting, words: ` need${waiting === 1 ? 's' : ''} you` },
    problem && { tone: 'error', count: '', words: problem },
    errors > 0 && { tone: 'error', count: errors, words: ' failed' },
    running > 0 && { tone: 'running', count: running, words: ' running' },
  ].filter((part) => !!part);
  if (!parts.length) return quiet;
  return <span className="row-summary" title={parts.map(({ count, words }) => count + words).join(' · ')}>
    {parts.map(({ tone, count, words }) => <span key={tone + words} data-tone={tone} data-problem={words === problem || undefined}>
      <span aria-hidden="true" className={`monitor-dot monitor-${tone}`} />{count}<span className="words">{words}</span></span>)}
  </span>;
}

// One failed account or tool must not hide what still works on the same server.
function serverProblem({ accounts, connections }: ServerGroup) {
  const failedAccounts = accounts.filter((account) => account.error).length;
  const failedTools = connections.filter((c) => c.error);
  if (failedAccounts === accounts.length && connections.every((c) => c.error || (accounts.length > 0 && c.state !== 'connected'))) return { down: true, text: 'Cannot connect' };
  if (failedAccounts) return { down: false, text: `${failedAccounts} account${failedAccounts > 1 ? 's' : ''} failed` };
  if (failedTools.length) return { down: false, text: `${failedTools.length === 1 ? toolName(failedTools[0]) : `${failedTools.length} tools`} failed` };
  return { down: false, text: '' };
}
const noActivity: StateCounts = { waiting: 0, errors: 0, running: 0 };

const ServerSection = memo(function ServerSection({
  server, showGateway, activity, contentId, expanded, filtering, stale, selectedKey, toolUpdates,
  onToggleCollapse, onFilter, onInstall, onOpen, onNew, onEditServer,
}: {
  server: ServerGroup; showGateway: boolean; activity?: StateCounts; contentId: string; expanded: boolean; filtering: boolean; stale: boolean;
  selectedKey: string | null; toolUpdates: ToolUpdateItem[];
  onToggleCollapse: (key: string) => void; onFilter: (key: string) => void; onInstall: (id: string) => void;
  onOpen: (session: ServerSession) => void; onNew: (key: string) => void; onEditServer: (id: string) => void;
}) {
  const name = serverLabel(server);
  const installable = server.accounts.filter(account => account.installableTools?.length);
  const filtered = server.connections.some((c) => c.hasFilters);
  const projects = groupProjects(server.sessions);
  const problem = serverProblem(server);
  const settingUp = server.accounts.some((account) => !account.error && account.state === 'connecting');
  const quiet = toolUpdates.length ? 'Update available' : '';
  const gateway = showGateway && server.gatewayName && <span className="server-gateway"><span>{server.gatewayName}</span></span>;
  return <section aria-label={`${name} sessions`} className="server-group">
    {/* A status filter lists what matches on each server without its repositories. */}
    {filtering ? <div className="sidebar-section-header"><h2 aria-label={`Matching sessions on ${name}`} className="flex min-w-0 gap-2"><span className="truncate">{server.name}</span>{gateway}</h2></div> : null}
    <div className={filtering ? 'sidebar-box' : 'server-body'}>
    {!filtering && <div className="server-group-header" data-expanded={expanded || undefined}>
      <h2 className="min-w-0 flex-1">
        <button type="button" className="server-group-toggle" aria-expanded={expanded} aria-controls={contentId}
          aria-label={`${expanded ? 'Collapse' : 'Expand'} ${name}`}
          title={endpointLabel([...new Set([...server.accounts, ...server.connections].map((c) => c.username))].join(', '), server.host, server.port)}
          onClick={() => onToggleCollapse(server.key)}>
          <span className="glyph-slot"><ServerIcon aria-hidden="true" /></span>
          <span className="server-line">
            <span className="server-title">
              <span className="truncate font-semibold">{server.name}</span>
              {gateway}
              {server.sessions.length > 0 && <span className="sidebar-meta">{server.sessions.length}</span>}
            </span>
            {/* Open servers show their sessions below, so only a problem is repeated here. */}
            <span className="row-status">{stale && !problem.text ? 'Status unavailable'
              : <Summary counts={expanded || stale || problem.down || !activity ? noActivity : activity} problem={problem.text} quiet={quiet} />}</span>
          </span>
          {expanded ? <ChevronDown aria-hidden="true" className="row-chevron" /> : <ChevronRight aria-hidden="true" className="row-chevron" />}
        </button>
      </h2>
      <span className="row-actions">
        {server.connections.some(canStart) && <Button variant="ghost" size="icon-sm" className="sidebar-action" title="New conversation" aria-label={`New session on ${name}`} onClick={() => onNew(server.key)}><Plus /></Button>}
        <Menu>
          <MenuTrigger asChild><Button variant="ghost" size="icon-sm" className="sidebar-action relative" aria-label={`Manage ${name}`} title="Server actions">
            <Ellipsis />{toolUpdates.length > 0 && <span aria-hidden="true" className="update-dot" />}</Button></MenuTrigger>
          <MenuContent align="end" className="w-56">
            {server.connections.length > 0 && <MenuItem aria-label={`Filter sessions on ${name}`} onSelect={() => onFilter(server.key)}><Filter /><span className="flex-1">Filter sessions</span>{filtered && <small>On</small>}</MenuItem>}
            <MenuItem aria-label={`Edit ${name}`} onSelect={() => onEditServer((server.accounts[0] ?? server.connections[0]).id)}><Settings2 />Server settings</MenuItem>
            {toolUpdates.length > 0 && <MenuItem aria-label={`Update AI tools on ${name}`} onSelect={() => onInstall(toolUpdates[0].accountId)}><ArrowUpCircle /><span className="flex-1">Update AI tools</span><small>{toolUpdates.length}</small></MenuItem>}
          </MenuContent>
        </Menu>
      </span>
    </div>}
    <div id={contentId} hidden={!expanded}>
      {/* Each SSH account is served by a Gate deployed on it; show its setup state until that Gate answers. */}
      {server.accounts.map((account) => account.error
        ? <p key={account.id} role="alert" className="sidebar-note text-destructive">{server.accounts.length > 1 && account.username + ' · '}{account.error}</p>
        : account.state === 'connecting' ? <p key={account.id} className="sidebar-note text-muted-foreground">Setting up Gate{server.accounts.length > 1 && ` for ${account.username}`}…</p> : null)}
      {server.connections.map((connection) => connection.error
        ? <p key={connection.id} role="alert" className="sidebar-note text-destructive">{toolName(connection)} · {connection.error}</p>
        : connection.state === 'connecting' && !settingUp ? <p key={connection.id} className="sidebar-note text-muted-foreground">Connecting to {toolName(connection)}…</p> : null)}
      {projects.map((project) => {
        const projectSelected = selectedKey && project.sessions.some((s) => sessionKey(s.connectionId, s.id) === selectedKey) ? selectedKey : null;
        return <ProjectSessions key={project.path} project={project} selectedKey={projectSelected} filtering={filtering} stale={stale} onOpen={onOpen} />;
      })}
      {!server.connections.length && !settingUp && installable.map(account =>
        <Button key={account.id} variant="outline" size="sm" className="server-start" onClick={() => onInstall(account.id)}>
          <Plus />Install AI tool{installable.length > 1 && ' · ' + account.username}
        </Button>)}
      {!server.connections.length && !installable.length && !problem.down && !settingUp && <p className="sidebar-note text-muted-foreground">No tools found. Open server settings to set a tool path.</p>}
      {!server.sessions.length && server.connections.some(canStart) && (!filtering && !filtered && !server.hasTeamSessions
        ? <Button variant="outline" size="sm" className="server-start" onClick={() => onNew(server.key)}><Plus />New conversation</Button>
        : <p className="sidebar-note text-muted-foreground">{filtering ? 'No matching sessions.' : filtered ? 'No visible sessions.' : 'Only team sessions here. They open from their team.'}</p>)}
      {server.connections.some((c) => c.hasMore) && <p className="sidebar-note text-muted-foreground">Showing the most recent sessions.</p>}
      {filtered && !filtering && <button type="button" className="sidebar-row hidden-note" onClick={() => onFilter(server.key)}>
        <span className="glyph-slot"><Filter aria-hidden="true" /></span>Some sessions are hidden by filters</button>}
    </div>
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

const ProjectSessions = memo(function ProjectSessions({ project, selectedKey, filtering, stale, onOpen }: {
  project: ProjectGroup<ServerSession>; selectedKey: string | null; filtering: boolean; stale: boolean;
  onOpen: (session: ServerSession) => void;
}) {
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const sessionsId = useId();
  const hasActive = project.sessions.some((session) => !isPastSession(session) || needsAttention(session));
  // Expansion applies to the whole folder, including saved sessions arriving from another tool.
  const expanded = filtering || (expandedOverride ?? (hasActive || selectedKey !== null));
  const visible = expanded ? project.sessions : [];
  const total = project.sessions.length;
  return <div className="project-group" data-folded={!expanded || undefined} role="group" aria-label={`Project ${project.path || project.name}`}>
    {!filtering && <h3>
      <button type="button" className="project-heading" title={project.path || 'Directory unavailable'}
        aria-controls={sessionsId}
        aria-expanded={expanded}
        aria-label={`${expanded ? 'Collapse sessions in' : 'Show all sessions in'} ${project.name}${project.context ? ` (${project.context})` : ''}`}
        onClick={() => setExpandedOverride(!expanded)}>
        <span className="glyph-slot">{expanded ? <FolderOpen aria-hidden="true" /> : <Folder aria-hidden="true" />}</span>
        <span className="project-name min-w-0 flex-1 truncate">{project.name}
          {project.context && <span className="ml-1.5 text-xs font-normal text-muted-foreground">· {project.context}</span>}
        </span>
        <span className="row-status">{expanded ? total : stale ? 'Status unavailable'
          : <Summary counts={countStates(project.sessions)} quiet={`${total} session${total === 1 ? '' : 's'}`} />}</span>
        {expanded ? <ChevronDown aria-hidden="true" className="row-chevron" /> : <ChevronRight aria-hidden="true" className="row-chevron" />}
      </button>
    </h3>}
    <div id={sessionsId} className="project-sessions">
      {visible.map((session) => {
        const key = sessionKey(session.connectionId, session.id);
        return <SessionRow key={key} rowKey={key} session={session} selected={selectedKey === key} stale={stale} onOpen={onOpen} />;
      })}
    </div>
  </div>;
}, (previous, next) => {
  if (previous.selectedKey !== next.selectedKey || previous.filtering !== next.filtering || previous.stale !== next.stale ||
    previous.onOpen !== next.onOpen) return false;
  const a = previous.project, b = next.project;
  if (a === b) return true;
  if (a.path !== b.path || a.name !== b.name || a.context !== b.context || a.sessions.length !== b.sessions.length) return false;
  for (let i = 0; i < a.sessions.length; i++) if (!sameSession(a.sessions[i], b.sessions[i])) return false;
  return true;
});
