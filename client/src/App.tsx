import { Popover } from 'radix-ui';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { parseRoute } from '@/hooks/use-hash-route';
import { useEvents } from '@/hooks/use-events';
import { useViewport } from '@/hooks/use-viewport';
import { ArrowLeft, CalendarClock, Gauge, LogOut, MessageSquare, Network, PanelLeftClose, Plus, Server as ServerIcon, Settings } from 'lucide-react';
import { GateMark } from '@/components/GateMark';
import { Button } from '@/components/ui/button';
import { SelectMenu } from '@/components/ui/select-menu';
import { AppHeader } from '@/components/layout/AppHeader';
import { GateUpdate } from '@/components/layout/GateUpdate';
import { SidebarResizeHandle } from '@/components/layout/SidebarResizeHandle';
import { GlobalSearch } from '@/components/layout/GlobalSearch';
import { SearchGateButton, SessionTools } from '@/components/layout/SessionTools';
import { SessionMonitor, type MonitorFilter } from '@/components/monitor/SessionMonitor';
import { SessionView } from '@/components/chat/SessionView';
import type { ScheduleTarget } from '@/components/chat/SchedulesDialog';
import { useUIStore } from '@/stores/ui-store';
import { useServerStore, type Server } from '@/stores/server-store';
import { api, post } from '@/lib/api';
import { TeamList } from '@/components/team/TeamList';
import { loadTeamPage } from '@/components/team/load-page';
import { TeamPage } from '@/components/team/TeamPage';
import { useTeamStore } from '@/stores/team-store';
import { useMonitorStore } from '@/stores/monitor-store';
import { needsAttention, otherSessions, type SessionTarget } from '@/lib/attention';
import {
  notificationSupport,
  playNotificationChime,
  requestNotificationPermission,
  sendBrowserNotification,
  type NotificationSupport,
} from '@/lib/notifications';
import { groupServers, serverLabel } from '@/lib/server-groups';
import { fitSidebarWidths, sidebarLimits, type SidebarWidths } from '@/lib/sidebar-widths';
import { findSession } from '@/lib/team-sessions';
import { emptyDraft, emptyView, sessionKey, useSessionViewStore } from '@/stores/session-view-store';
import { askSideQuestion } from '@/lib/side-chat';
import { pendingMessage } from '@/lib/session';
import type { TerminalTarget } from '@/components/terminal/TerminalPane';
import type { Session } from '@shared/types';

const TerminalPane = lazy(() => import('@/components/terminal/TerminalPane'));
const FileBrowser = lazy(() => import('@/components/files/FileBrowser').then((m) => ({ default: m.FileBrowser })));
const GitPanel = lazy(() => import('@/components/git/GitPanel').then((m) => ({ default: m.GitPanel })));
const SideChatPanel = lazy(() => import('@/components/chat/SideChatPanel').then((m) => ({ default: m.SideChatPanel })));
const SchedulesDialog = lazy(() => import('@/components/chat/SchedulesDialog').then((m) => ({ default: m.SchedulesDialog })));
const UsageDialog = lazy(() => import('@/components/layout/UsageDialog').then((m) => ({ default: m.UsageDialog })));
const GatewayDialog = lazy(() => import('@/components/server/GatewayDialog').then((m) => ({ default: m.GatewayDialog })));
const ServerDialog = lazy(() => import('@/components/server/ServerDialog').then((m) => ({ default: m.ServerDialog })));
const NewTeam = lazy(() => import('@/components/team/NewTeam').then((m) => ({ default: m.NewTeam })));
const LeadTeam = lazy(() => import('@/components/team/NewTeam').then((m) => ({ default: m.LeadTeam })));
const NewConversation = lazy(() => import('@/components/chat/NewConversation').then((m) => ({ default: m.NewConversation })));

const mobileQuery = matchMedia('(max-width: 767px)');

export default function App({ onSignOut }: { onSignOut: () => void }) {
  const [view, setView] = useState(() => parseRoute());
  const selected = view && 'threadId' in view ? view : null;
  const draftKey = view && 'draft' in view ? view.draft : null;
  const teamId = view && 'team' in view ? view.team : null;
  // A new team that starts from this conversation.
  const lead = view && 'team' in view ? view.lead : undefined;
  const teamName = useTeamStore((state) => teamId ? state.teams?.find(({ id }) => id === teamId)?.name ?? (teamId === 'new' ? 'New team' : 'Team') : undefined);
  const hasTeams = useTeamStore((state) => !!state.teams?.length);
  // Fetch the page ahead of the first click. A failure shows when the page opens.
  useEffect(() => {
    if (!hasTeams) return;
    const timer = setTimeout(() => void loadTeamPage().catch(() => {}), 300);
    return () => clearTimeout(timer);
  }, [hasTeams]);
  const draft = useSessionViewStore((state) => (draftKey ? state.drafts[draftKey] : undefined) ?? emptyDraft);
  const { width: viewport, mobile, compact } = useViewport();
  const [workspacePane, setWorkspacePane] = useState<'files' | 'git' | 'sidechat' | null>(null);
  const filesOpen = workspacePane === 'files';
  const gitOpen = workspacePane === 'git';
  const sideChatOpen = workspacePane === 'sidechat';
  const [terminalKey, setTerminalKey] = useState<string | null>(null);
  const [terminals, setTerminals] = useState<TerminalTarget[]>([]);
  const toolsOpen = !!selected && (workspacePane !== null || terminalKey !== null);
  const [mobileOpen, setMobileOpen] = useState(() => !parseRoute());
  const sidebarRef = useRef<HTMLElement>(null);
  const desktopOpen = useUIStore((s) => s.sidebarOpen);
  const setDesktopOpen = useUIStore((s) => s.setSidebarOpen);
  const theme = useUIStore((s) => s.theme);
  const setTheme = useUIStore((s) => s.setTheme);
  const desktopNotifications = useUIStore((s) => s.desktopNotifications);
  const setDesktopNotifications = useUIStore((s) => s.setDesktopNotifications);
  const notificationSound = useUIStore((s) => s.notificationSound);
  const setNotificationSound = useUIStore((s) => s.setNotificationSound);
  const [notifySupport, setNotifySupport] = useState<NotificationSupport>(() => notificationSupport());
  const [notifyNote, setNotifyNote] = useState('');
  const desktopActive = desktopNotifications && notifySupport === 'granted';
  const sidebarOpen = mobile ? mobileOpen : desktopOpen && !(toolsOpen && compact);
  const preferredWidths = useUIStore((s) => s.sidebarWidths);
  const setSidebarWidths = useUIStore((s) => s.setSidebarWidths);
  const saveSidebarWidths = useUIStore((s) => s.saveSidebarWidths);
  const rightSidebarOpen = toolsOpen && (!mobile || !sidebarOpen);
  const widths = fitSidebarWidths(preferredWidths, viewport, !!sidebarOpen, rightSidebarOpen);
  const resizeHandle = (side: keyof SidebarWidths) => {
    const otherWidth = side === 'sessions' ? (rightSidebarOpen ? widths.files : 0) : (sidebarOpen ? widths.sessions : 0);
    return <SidebarResizeHandle side={side} width={widths[side]} min={sidebarLimits[side].min}
      label={side === 'files' && (terminalKey !== null || sideChatOpen || gitOpen) ? 'Resize right sidebar' : undefined}
      max={Math.min(sidebarLimits[side].max, viewport - 440 - otherWidth)} defaultWidth={sidebarLimits[side].default}
      onChange={(width) => setSidebarWidths({ ...widths, [side]: width })} onCommit={saveSidebarWidths} />;
  };
  const setSidebarOpen = (open: boolean) => {
    if (mobile) setMobileOpen(open); else setDesktopOpen(open);
  };
  const [monitorFilter, setMonitorFilter] = useState<MonitorFilter>(null);
  const [returnTo, setReturnTo] = useState<SessionTarget | null>(null);
  const [sessionTitleTarget, setSessionTitleTarget] = useState<HTMLDivElement | null>(null);
  const [dialog, setDialog] = useState(false);
  const [showUpdate, setShowUpdate] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [updateNote, setUpdateNote] = useState('');
  const settingsButton = useRef<HTMLButtonElement>(null);
  const [showGateways, setShowGateways] = useState(false);
  const [showUsage, setShowUsage] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [schedules, setSchedules] = useState<ScheduleTarget | 'list' | null>(null);
  const [editing, setEditing] = useState<Server | null>(null);
  const [error, setError] = useState('');
  const searchReturnFocus = useRef<HTMLElement | null>(null);
  const servers = useServerStore((s) => s.servers);
  const setServers = useServerStore((s) => s.setServers);
  const snapshot = useMonitorStore((state) => state.servers);
  const selectedKey = useMemo(() => selected ? sessionKey(selected.serverId, selected.threadId) : null, [selected]);
  const { nativeCwd, sideChatAvailable, sideChatAsking, sideChatCount } = useSessionViewStore(useShallow((state) => {
    const entry = selectedKey ? state.views[selectedKey] ?? emptyView : emptyView;
    return {
      nativeCwd: entry.detail?.session.cwd,
      sideChatAvailable: entry.sideChatAvailable || !!entry.detail?.capabilities?.sideQuestion,
      sideChatAsking: entry.sideChatAsking,
      sideChatCount: entry.sideChat.length,
    };
  }));
  const listed = useMemo(() => findSession(snapshot, selected), [snapshot, selected]);
  const cwd = nativeCwd || listed?.cwd;
  // Filters and limits can leave a session out of the monitor. Then the page it was opened from tells its team.
  const sessionTeam = useTeamStore((state) => {
    const id = selected && (listed ? listed.teamId : selected.fromTeam);
    return id ? state.teams?.find((team) => team.id === id) : undefined;
  });
  const gateways = useMonitorStore((state) => state.gateways);
  const simpleMode = useMonitorStore(state => state.simpleMode);
  const savingSimpleMode = useMonitorStore(state => state.savingSimpleMode);
  const [modeError, setModeError] = useState('');
  const monitorError = useMonitorStore((state) => state.error);
  const groups = useMemo(() => groupServers(snapshot ?? []), [snapshot]);
  const draftGroup = draftKey ? groups.find((group) => group.key === draftKey) : undefined;
  const selectedGroup = selected ? groups.find((group) => group.connections.some((connection) => connection.id === selected.serverId)) : undefined;
  const editingGroup = editing ? groups.find((group) => [...group.accounts, ...group.connections].some((connection) => connection.id === editing.id)) : undefined;
  const pending = useMemo(() => {
    if (monitorError || !returnTo) return [];
    return otherSessions(snapshot, selected).filter(({ session }) => needsAttention(session));
  }, [monitorError, returnTo, snapshot, selected]);
  const returnName = useMemo(() => returnTo
    ? findSession(snapshot, returnTo)?.name ?? 'original session'
    : 'original session', [returnTo, snapshot]);
  useEffect(() => {
    const poll = () => { if (!document.hidden) void useMonitorStore.getState().refresh(); };
    const onVisibility = () => { if (!document.hidden) void useMonitorStore.getState().refresh(); };
    poll();
    const timer = setInterval(poll, 3000);
    document.addEventListener('visibilitychange', onVisibility);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', onVisibility); };
  }, []);
  const bgRefreshTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(bgRefreshTimer.current), []);
  useEvents((event) => {
    if (!document.hidden || event.type !== 'changed') return;
    clearTimeout(bgRefreshTimer.current);
    bgRefreshTimer.current = setTimeout(() => void useMonitorStore.getState().refresh(), 500);
  }, desktopActive || notificationSound);
  const refresh = () => api<Server[]>('/servers').then(setServers).catch((e) => setError(e.message));
  // Installs can finish after the originating dialog has closed or on another browser.
  const installs = useMemo(() => snapshot?.flatMap(server => server.installableTools?.flatMap(({ job }) =>
    job?.phase === 'done' ? [job.id] : []) ?? []).sort().join(',') ?? '', [snapshot]);
  useEffect(() => {
    const controller = new AbortController();
    void api<Server[]>('/servers', { signal: controller.signal }).then(result => {
      if (!controller.signal.aborted) setServers(result);
    }).catch(e => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [setServers, installs]);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
        !(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'k' ||
        (event.target instanceof Element && event.target.closest('[role="dialog"], #session-terminals'))) return;
      event.preventDefault();
      searchReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setShowSearch(true);
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);
  useEffect(() => {
    const change = () => {
      const next = parseRoute();
      setView(next); setMobileOpen(!next); setTerminalKey(null); setError('');
      if (mobileQuery.matches || !next || 'draft' in next || 'team' in next) setWorkspacePane(null);
      else {
        const nextView = useSessionViewStore.getState().views[sessionKey(next.serverId, next.threadId)];
        const nextSupportsSideChat = Boolean(nextView?.sideChatAvailable || nextView?.detail?.capabilities?.sideQuestion);
        setWorkspacePane((current) => current === 'sidechat' && !nextSupportsSideChat ? null : current);
      }
      if (!next) setReturnTo(null);
    };
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  const open = useCallback((serverId: string, threadId: string, message = '', replace = false) => {
    const hash = `#session/${encodeURIComponent(serverId)}/${encodeURIComponent(threadId)}`;
    if (replace) history.replaceState(null, '', hash); else history.pushState(null, '', hash);
    if (mobileQuery.matches) setWorkspacePane(null);
    if (selected?.serverId !== serverId || selected.threadId !== threadId) {
      setTerminalKey(null);
      const nextView = useSessionViewStore.getState().views[sessionKey(serverId, threadId)];
      const nextSupportsSideChat = Boolean(nextView?.sideChatAvailable || nextView?.detail?.capabilities?.sideQuestion);
      setWorkspacePane((current) => current === 'sidechat' && !nextSupportsSideChat ? null : current);
    }
    setView({ serverId, threadId }); setMobileOpen(false); setError(message);
    if (mobileQuery.matches) requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('button[aria-label="Open sidebar"]')?.focus());
  }, [selected]);
  const openFromSidebar = useCallback((serverId: string, threadId: string) => {
    setReturnTo(null); open(serverId, threadId);
  }, [open]);
  const openTeam = useCallback((id: string, replace = false) => {
    const hash = `#team/${encodeURIComponent(id)}`;
    if (replace) history.replaceState(null, '', hash); else history.pushState(null, '', hash);
    setView({ team: id }); setMobileOpen(false); setWorkspacePane(null); setTerminalKey(null); setReturnTo(null); setError('');
  }, []);
  const selectedServer = selected?.serverId, selectedThread = selected?.threadId;
  const startTeam = useCallback(() => {
    if (!selectedServer || !selectedThread) return;
    history.pushState(null, '', `#team/new/${encodeURIComponent(selectedServer)}/${encodeURIComponent(selectedThread)}`);
    setView({ team: 'new', lead: { serverId: selectedServer, threadId: selectedThread } }); setMobileOpen(false); setWorkspacePane(null); setTerminalKey(null); setReturnTo(null); setError('');
  }, [selectedServer, selectedThread]);
  const openMember = (serverId: string, threadId: string) => {
    openFromSidebar(serverId, threadId);
    if (!teamId) return;
    history.replaceState({ fromTeam: teamId }, '');
    setView({ serverId, threadId, fromTeam: teamId });
  };
  const startConversationRef = useRef<(key: string, directory?: string) => void>(() => {});
  startConversationRef.current = (key: string, directory?: string) => {
    const group = groups.find((group) => group.key === key);
    const connected = group?.connections.filter((tool) => tool.state === 'connected') ?? [];
    const tool = connected.find((tool) => tool.id === selected?.serverId) ?? connected[0];
    if (!tool) return;
    const store = useSessionViewStore.getState();
    if (directory && store.drafts[key]?.busy) return;
    if (directory || !store.drafts[key]) store.updateDraft(key, {
      serverId: tool.id,
      directory, error: undefined,
      previousFolder: selected?.serverId === tool.id && cwd ? { serverId: tool.id, path: cwd } : undefined,
    });
    if (draftKey !== key) history.pushState(null, '', `#new/${encodeURIComponent(key)}`);
    setView({ draft: key }); setMobileOpen(false); setWorkspacePane(null); setTerminalKey(null); setReturnTo(null);
  };
  const startConversation = useCallback((key: string, directory?: string) => startConversationRef.current(key, directory), []);
  const sendFirstMessage = async (key: string, serverId: string, directory: string, prompt: string) => {
    const store = useSessionViewStore.getState();
    if (store.drafts[key]?.busy) return;
    const sending = pendingMessage(prompt);
    store.updateDraft(key, { busy: true, sending, text: '', error: undefined });
    try {
      const { session, error } = await post<{ session: Session; error?: string }>(
        `/servers/${encodeURIComponent(serverId)}/sessions`, { cwd: directory, prompt });
      store.update(sessionKey(serverId, session.id), error ? { text: prompt } : { pending: [sending] });
      store.clearDraft(key);
      const current = parseRoute();
      if (current && 'draft' in current && current.draft === key) open(serverId, session.id, error, true);
      void useMonitorStore.getState().refresh();
    } catch (error) {
      store.updateDraft(key, { busy: false, sending: undefined, text: prompt, error: (error as Error).message });
    }
  };
  const sessionPath = (serverId: string, threadId: string) => `/servers/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(threadId)}`;
  const forkConversation = async (serverId: string, threadId: string) => {
    const { session } = await post<{ session: Session }>(`${sessionPath(serverId, threadId)}/fork`, {});
    void useMonitorStore.getState().refresh();
    setReturnTo({ serverId, threadId }); open(serverId, session.id);
  };
  // Prefill the server group's draft with an editable excerpt; the native session starts on the first send.
  const continueConversation = async (serverId: string, threadId: string, directory: string) => {
    const group = groups.find((group) => group.connections.some((connection) => connection.id === serverId));
    if (!group) throw new Error('Server unavailable.');
    if (useSessionViewStore.getState().drafts[group.key]?.busy) throw new Error('Wait for the current draft to finish sending.');
    const { text } = await api<{ text: string; truncated: boolean }>(`${sessionPath(serverId, threadId)}/handoff`);
    startConversationRef.current(group.key, directory || undefined);
    const store = useSessionViewStore.getState();
    const existing = store.drafts[group.key]?.text?.trim();
    store.updateDraft(group.key, { text: `${text}\n\n${existing ? `${existing}\n` : ''}` });
  };
  const add = () => { setEditing(null); setDialog(true); };
  const editServerRef = useRef<(id: string) => Promise<void>>(async () => {});
  editServerRef.current = async (id: string) => {
    try {
      const server = servers.find((entry) => entry.id === id) ?? (await api<Server[]>('/servers')).find((entry) => entry.id === id);
      if (!server) throw new Error('Server settings are unavailable.');
      setEditing(server); setDialog(true);
    } catch (error) { window.alert((error as Error).message); }
  };
  const editServer = useCallback((id: string) => { void editServerRef.current(id); }, []);
  const gatewaysChanged = (removed?: string) => {
    if (removed) setTerminals((items) => items.filter((terminal) => !terminal.serverId.startsWith(`${removed}~`)));
    if (removed && (selected?.serverId.startsWith(`${removed}~`) ||
      draftGroup?.connections.some((connection) => connection.id.startsWith(`${removed}~`)))) {
      history.replaceState(null, '', location.pathname + location.search);
      setView(null); setMobileOpen(true); setWorkspacePane(null); setTerminalKey(null); setReturnTo(null);
    }
    void refresh(); void useMonitorStore.getState().refresh();
  };
  const attentionOpen = (serverId: string, threadId: string) => {
    if (selected && !returnTo) setReturnTo(selected);
    open(serverId, threadId);
  };
  const canReturn = selected && returnTo && (selected.serverId !== returnTo.serverId || selected.threadId !== returnTo.threadId);
  const showSidebar = () => {
    if (compact) { setWorkspacePane(null); setTerminalKey(null); }
    setSidebarOpen(true);
    requestAnimationFrame(() => sidebarRef.current?.querySelector<HTMLButtonElement>('button[aria-label="Close sidebar"]')?.focus());
  };
  const closeSidebar = () => {
    setSidebarOpen(false);
    requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('button[aria-label="Open sidebar"]')?.focus());
  };
  const focusTool = (label: string) => {
    requestAnimationFrame(() => [...document.querySelectorAll<HTMLButtonElement>(`button[aria-label="${label}"]`)]
      .find((button) => button.getClientRects().length)?.focus());
  };
  const closeFiles = () => { setWorkspacePane(null); focusTool('Open files'); };
  const openSearch = () => {
    searchReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setShowSearch(true);
  };
  const closeGit = () => { setWorkspacePane(null); focusTool('Open Git'); };
  const closeSideChat = () => { setWorkspacePane(null); focusTool('Open side chat'); };
  const openSideChat = useCallback((question?: string) => {
    setMobileOpen(false);
    setWorkspacePane('sidechat');
    if (question?.trim() && selected) void askSideQuestion(selected.serverId, selected.threadId, question);
  }, [selected]);
  const closeTerminal = () => { setTerminalKey(null); focusTool('Open terminal'); };
  const toggleTerminal = () => {
    if (terminalKey !== null) { closeTerminal(); return; }
    if (!selected || !cwd) return;
    const account = servers.find((server) => server.id === selected.serverId)?.sshAccountId ?? selected.serverId;
    const key = JSON.stringify([account, cwd]);
    setTerminals((items) => items.some((terminal) => terminal.key === key) ? items : [...items, { ...selected, cwd, key }]);
    setMobileOpen(false);
    setTerminalKey(key);
    if (mobile) focusTool('Hide terminal');
  };
  const tools = {
    onSearch: openSearch,
    sideChatAvailable,
    sideChatOpen,
    sideChatAsking,
    sideChatCount,
    onSideChat: () => { if (sideChatOpen) closeSideChat(); else { setMobileOpen(false); setWorkspacePane('sidechat'); } },
    filesOpen,
    onFiles: () => { if (filesOpen) closeFiles(); else { setMobileOpen(false); setWorkspacePane('files'); } },
    gitOpen, onGit: () => { if (gitOpen) closeGit(); else { setMobileOpen(false); setWorkspacePane('git'); } },
    terminalOpen: terminalKey !== null, onTerminal: toggleTerminal, terminalAvailable: !!cwd,
  };
  return <div className="gate-shell" data-sidebar-open={sidebarOpen} data-tools-open={rightSidebarOpen}
    style={{ '--sessions-width': `${widths.sessions}px`, '--files-width': `${widths.files}px` } as CSSProperties}>
    {/* Keep the monitor and chat mounted when hiding a pane: drafts, scroll and tree state belong to the session. */}
    <aside id="session-sidebar" ref={sidebarRef} aria-label="Sessions" className="gate-sidebar" hidden={!sidebarOpen}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.defaultPrevented && !(event.target as HTMLElement).closest('[role="dialog"]')) {
          event.preventDefault(); closeSidebar();
        }
      }}>
      <div className="sidebar-header">
        <div className="gate-brand"><GateMark /><span>Gate</span></div>
        <div className="flex items-center gap-1">
          {mobile && <SearchGateButton onClick={openSearch} />}
          <GateUpdate gateways={gateways} open={showUpdate} onOpenChange={setShowUpdate} onNote={setUpdateNote} onFocusFallback={() => settingsButton.current?.focus()} />
          <Button variant="ghost" size="icon-sm" aria-label="Close sidebar" title="Close sidebar" aria-controls="session-sidebar"
            aria-expanded={true} onClick={closeSidebar}><PanelLeftClose /></Button>
        </div>
      </div>
      <SessionMonitor teams={<TeamList current={teamId} selected={teamId ?? sessionTeam?.id ?? null} currentSession={selected} filter={monitorFilter} onOpen={openTeam} />} current={selected} statusFilter={monitorFilter} onStatusFilter={setMonitorFilter} onOpen={openFromSidebar}
        onNew={startConversation}
        onEditServer={editServer}
        onAddServer={add} />
      <div className="sidebar-footer">
        <Button variant="ghost" size="icon-sm" aria-label="Usage overview" title="Usage" onClick={() => setShowUsage(true)}><Gauge /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Scheduled prompts" title="Scheduled prompts" onClick={() => setSchedules('list')}><CalendarClock /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Gateways" title="Gateways" onClick={() => { setShowGateways(true); void refresh(); }}><Network /></Button>
        <Popover.Root open={showSettings} onOpenChange={(isOpen) => { setShowSettings(isOpen); if (isOpen) { setNotifySupport(notificationSupport()); setNotifyNote(''); } }}>
          <Popover.Trigger asChild>
            <Button ref={settingsButton} variant="ghost" size="icon-sm" aria-label="Settings" title="Settings"
              className="ml-auto data-[state=open]:bg-accent"><Settings /></Button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content side="top" align="end" sideOffset={8} collisionPadding={12} aria-label="Settings"
              className="z-50 w-72 max-w-[calc(100vw-1.5rem)] space-y-2 rounded-lg border bg-popover p-3 text-popover-foreground">
              <h2 className="px-2 text-sm font-semibold">Settings</h2>
              <div className="flex items-center justify-between gap-3 px-2 text-sm font-medium">
                <label htmlFor="gate-theme">Theme</label>
                <SelectMenu id="gate-theme" aria-label="Theme" className="h-8 w-28 px-2" side="top" value={theme}
                  options={[{ value: 'system', label: 'System' }, { value: 'light', label: 'Light' }, { value: 'dark', label: 'Dark' }]}
                  onValueChange={value => setTheme(value === 'dark' || value === 'light' ? value : 'system')} />
              </div>
              <Button variant="ghost" className="group h-auto w-full justify-between gap-3 px-2 py-2 text-left whitespace-normal"
                role="switch" aria-checked={simpleMode} aria-label="Simple mode"
                disabled={savingSimpleMode || !snapshot} onClick={() => {
                  setModeError('');
                  void useMonitorStore.getState().saveSimpleMode(!simpleMode).catch(error => setModeError(error.message));
                }}>
                <span>Simple mode</span>
                <span aria-hidden="true" className="relative h-5 w-8 shrink-0 rounded-full border border-muted-foreground/40 bg-muted group-aria-checked:border-emerald-600 group-aria-checked:bg-emerald-600">
                  <span className="absolute top-0.5 left-0.5 size-3.5 rounded-full bg-muted-foreground motion-safe:transition-transform group-aria-checked:translate-x-3 group-aria-checked:bg-white" />
                </span>
              </Button>
              {modeError && <p role="alert" className="px-2 text-xs text-destructive">{modeError}</p>}
              <div className="border-t pt-2 space-y-1">
                <Button variant="ghost" className="group h-auto w-full justify-between gap-3 px-2 py-2 text-left whitespace-normal"
                  role="switch" aria-checked={desktopActive} aria-label="Desktop notifications"
                  onClick={() => {
                    if (desktopActive || desktopNotifications) {
                      setDesktopNotifications(false);
                      setNotifyNote('');
                      return;
                    }
                    void requestNotificationPermission().then((status) => {
                      setNotifySupport(status);
                      if (status === 'granted') {
                        setDesktopNotifications(true);
                        setNotifyNote('');
                      } else {
                        setDesktopNotifications(false);
                        setNotifyNote(
                          status === 'insecure' ? 'Desktop notifications require HTTPS or localhost.'
                            : status === 'denied' ? 'Notifications are blocked in your browser settings.'
                              : 'Browser notifications are not supported here.',
                        );
                      }
                    });
                  }}>
                  <span>Desktop notifications</span>
                  <span aria-hidden="true" className="relative h-5 w-8 shrink-0 rounded-full border border-muted-foreground/40 bg-muted group-aria-checked:border-emerald-600 group-aria-checked:bg-emerald-600">
                    <span className="absolute top-0.5 left-0.5 size-3.5 rounded-full bg-muted-foreground motion-safe:transition-transform group-aria-checked:translate-x-3 group-aria-checked:bg-white" />
                  </span>
                </Button>
                <Button variant="ghost" className="group h-auto w-full justify-between gap-3 px-2 py-2 text-left whitespace-normal"
                  role="switch" aria-checked={notificationSound} aria-label="Notification sound"
                  onClick={() => {
                    const next = !notificationSound;
                    setNotificationSound(next);
                    if (next) playNotificationChime('completed');
                  }}>
                  <span>Notification sound</span>
                  <span aria-hidden="true" className="relative h-5 w-8 shrink-0 rounded-full border border-muted-foreground/40 bg-muted group-aria-checked:border-emerald-600 group-aria-checked:bg-emerald-600">
                    <span className="absolute top-0.5 left-0.5 size-3.5 rounded-full bg-muted-foreground motion-safe:transition-transform group-aria-checked:translate-x-3 group-aria-checked:bg-white" />
                  </span>
                </Button>
                {(notifyNote || notifySupport === 'insecure') && (
                  <p role="status" className="px-2 text-xs text-muted-foreground">
                    {notifyNote || 'Desktop notifications require HTTPS or localhost. In-page alerts and sound still work.'}
                  </p>
                )}
                {(desktopActive || notificationSound) && (
                  <div className="px-2 pt-1">
                    <Button variant="outline" size="sm" className="w-full" onClick={() => {
                      if (desktopActive) {
                        sendBrowserNotification(
                          { serverId: '', threadId: '', serverName: 'Gate', toolName: 'Test', kind: 'completed', message: 'Task completed', title: 'Test notification' },
                          undefined,
                          notificationSound,
                        );
                      }
                      if (notificationSound) playNotificationChime('completed');
                    }}>Test notification</Button>
                  </div>
                )}
              </div>
              <div className="border-t pt-2"><Button variant="ghost" className="h-9 w-full justify-between px-2" aria-label="Update Gate"
                onClick={() => { setShowSettings(false); setShowUpdate(true); }}>Update Gate<span className="text-xs font-normal text-muted-foreground">{updateNote}</span></Button>
              <Button variant="ghost" className="h-9 w-full justify-between px-2 has-[>svg]:px-2" onClick={onSignOut}>Sign out<LogOut className="text-muted-foreground" /></Button></div>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      </div>
    </aside>
    {!mobile && sidebarOpen && resizeHandle('sessions')}
    <div className="gate-workspace">
      <AppHeader current={selected} onOpen={attentionOpen} onOpenTeam={openTeam} onShowSidebar={showSidebar} sidebarOpen={!!sidebarOpen}
        tools={tools} draftServer={teamName ?? (draftGroup && serverLabel(draftGroup))} team={teamId && teamId !== 'new' ? teamName : undefined} creatingTeam={teamId === 'new'}
        sessionTitleRef={setSessionTitleTarget}
        back={lead ? { label: `Back to ${findSession(snapshot, lead)?.name ?? 'the conversation'}`, run: () => open(lead.serverId, lead.threadId) } : sessionTeam ? { label: `Return to ${sessionTeam.name}`, text: sessionTeam.name, run: () => openTeam(sessionTeam.id) } : canReturn && returnTo ? { label: `Return to ${returnName}`, run: () => { open(returnTo.serverId, returnTo.threadId); setReturnTo(null); } } : undefined}
        next={canReturn && pending[0] ? { count: pending.length, run: () => open(pending[0].serverId, pending[0].threadId) } : undefined} />
      <div className="min-h-0 flex-1">
        {selected ? <SessionView key={`${selected.serverId}:${selected.threadId}`} {...selected} initialError={error} visible={!mobile || (!sidebarOpen && !rightSidebarOpen)}
          serverName={selectedGroup ? serverLabel(selectedGroup) : servers.find((s) => s.id === selected.serverId)?.name ?? 'Server'}
          headerTarget={sessionTitleTarget} onSchedule={setSchedules}
          onOpenSideChat={openSideChat}
          onFork={() => forkConversation(selected.serverId, selected.threadId)}
          onContinue={(directory) => continueConversation(selected.serverId, selected.threadId, directory)}
          onStartTeam={(listed ? listed.teamId : selected.fromTeam) ? undefined : startTeam} />
          : teamId ? teamId === 'new' ? <Suspense fallback={null}>{lead ? <LeadTeam key={sessionKey(lead.serverId, lead.threadId)} {...lead} onCreated={openTeam} /> : <NewTeam onCreated={openTeam} />}</Suspense>
            : <TeamPage key={teamId} id={teamId} visible={!mobile || !sidebarOpen} headerTarget={sessionTitleTarget} onSearch={tools.onSearch} onOpenSession={openMember} onClosed={() => {
              history.replaceState(null, '', location.pathname + location.search); setView(null); setMobileOpen(true);
            }} />
          : draftKey ? draftGroup ? <Suspense fallback={null}><NewConversation key={draftKey} group={draftGroup} draft={draft}
            onChange={(patch) => useSessionViewStore.getState().updateDraft(draftKey, patch)}
            onSchedule={(serverId, cwd, prompt) => setSchedules({ serverId, cwd, prompt })}
            onSend={(...args) => void sendFirstMessage(draftKey, ...args)} /></Suspense>
            : <p role="status" className="p-6 text-sm text-muted-foreground">{snapshot ? 'Server unavailable.' : 'Connecting to your server…'}</p>
          : snapshot?.length === 0 ? <main className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <ServerIcon className="mb-1 size-8 text-muted-foreground/50" />
            <h1 className="text-lg font-medium tracking-tight">Add your first server</h1>
            <p className="max-w-sm text-sm leading-relaxed text-muted-foreground">
              Connect this machine without SSH, or add a remote SSH server to start managing your AI sessions.
            </p>
            <Button className="mt-2" onClick={add}><Plus />Add server</Button>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          </main>
          : <main className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
            <MessageSquare className="mb-1 size-7 text-muted-foreground/50" />
            <h1 className="text-lg font-medium tracking-tight">Choose a session</h1>
            <p className="max-w-xs text-sm leading-relaxed text-muted-foreground">Open a conversation from the sidebar, or start one on a server.</p>
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          </main>}
      </div>
    </div>
    {!mobile && rightSidebarOpen && resizeHandle('files')}
    <div id="session-tools" className="right-sidebar" hidden={!rightSidebarOpen}>
      {mobile && <div className="gate-header shrink-0">
        <Button size="icon-sm" variant="ghost" aria-label="Back to conversation" title="Back to conversation"
          onClick={() => { setWorkspacePane(null); setTerminalKey(null); focusTool(terminalKey ? 'Open terminal' : sideChatOpen ? 'Open side chat' : gitOpen ? 'Open Git' : 'Open files'); }}><ArrowLeft /></Button>
        <div className="flex-1" />
        <SessionTools {...tools} />
      </div>}
      {selected && sideChatOpen && <Suspense fallback={null}><SideChatPanel key={`sidechat:${selected.serverId}:${selected.threadId}`} {...selected} open={rightSidebarOpen} onClose={closeSideChat} /></Suspense>}
      {selected && filesOpen && <Suspense fallback={null}><FileBrowser key={`${selected.serverId}:${selected.threadId}`} {...selected} open={rightSidebarOpen} onClose={closeFiles} /></Suspense>}
      {selected && gitOpen && <Suspense fallback={null}><GitPanel key={`git:${selected.serverId}:${selected.threadId}`} {...selected} open={rightSidebarOpen} onClose={closeGit}
        onStart={selectedGroup ? (path) => startConversation(selectedGroup.key, path) : undefined} /></Suspense>}
      <div id="session-terminals" className="terminal-stack" hidden={terminalKey === null}>
        {terminals.map((target) => <Suspense key={target.key} fallback={target.key === terminalKey && <p role="status" className="p-3 text-sm text-muted-foreground">Loading terminal…</p>}>
          <TerminalPane target={target} open={rightSidebarOpen && target.key === terminalKey} onHide={closeTerminal}
            onEnd={() => { setTerminals((items) => items.filter((item) => item.key !== target.key)); closeTerminal(); }} />
        </Suspense>)}
      </div>
    </div>
    {showSearch && <GlobalSearch servers={snapshot} scope={selected} cwd={cwd} onClose={() => setShowSearch(false)}
      onRestoreFocus={() => {
        const target = searchReturnFocus.current;
        searchReturnFocus.current = null;
        if (target?.getClientRects().length) target.focus({ preventScroll: true });
      }}
      onSession={({ serverId, threadId }) => {
        searchReturnFocus.current = null; setShowSearch(false); setReturnTo(null); open(serverId, threadId);
        if (!mobile) focusTool('Search Gate');
      }}
      onFile={({ path, line }) => {
        if (!selected) return;
        searchReturnFocus.current = null;
        useSessionViewStore.getState().update(sessionKey(selected.serverId, selected.threadId), {
          files: { directory: path.slice(0, path.lastIndexOf('/')) || '/', file: path, line },
        });
        setMobileOpen(false); setWorkspacePane('files'); setShowSearch(false);
        focusTool('Close files');
      }} />}
    {showUsage && <Suspense fallback={null}><UsageDialog groups={groups} onClose={() => setShowUsage(false)} /></Suspense>}
    {showGateways && <Suspense fallback={null}><GatewayDialog gateways={gateways}
      onClose={() => setShowGateways(false)} onSaved={gatewaysChanged} /></Suspense>}
    {schedules && <Suspense fallback={null}><SchedulesDialog initial={schedules === 'list' ? null : schedules} groups={groups} onClose={() => setSchedules(null)}
      onOpenSession={(serverId, threadId) => { setSchedules(null); setReturnTo(null); open(serverId, threadId); }} /></Suspense>}
    {dialog && <Suspense fallback={null}><ServerDialog open={dialog} onOpenChange={setDialog} editServer={editing} accounts={editingGroup?.accounts}
      connections={editingGroup?.connections.filter((connection) => !servers.find((server) => server.id === connection.id)?.sshAccountId)}
      accountTools={servers.filter((server) => server.sshAccountId && server.sshAccountId === editing?.id)}
      onSelectConnection={(id) => setEditing(servers.find((server) => server.id === id) ?? editing)}
      onSaved={() => { void refresh(); void useMonitorStore.getState().refresh(); }} /></Suspense>}
  </div>;
}
