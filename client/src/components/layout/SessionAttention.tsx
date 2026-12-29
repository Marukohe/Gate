import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Popover } from 'radix-ui';
import { Activity, CheckCircle2, CircleAlert, X } from 'lucide-react';
import { useBusyTeams } from '@/hooks/use-busy-teams';
import { api } from '@/lib/api';
import { plainMarkdownPreview } from '@/lib/markdown-cjk';
import { useMonitorStore } from '@/stores/monitor-store';
import { useTeamStore } from '@/stores/team-store';
import { useUIStore } from '@/stores/ui-store';
import { sessionKey } from '@/stores/session-view-store';
import { needsAttention, otherSessions, type AttentionSession, type SessionTarget } from '@/lib/attention';
import { waitingSessionKey, waitingSessionPreview } from '@/lib/team-sessions';
import {
  attentionLabel,
  detectSessionNotice,
  playNotificationChime,
  sendBrowserNotification,
  snapshotOf,
  type SessionNotice,
  type SessionNoticeKind,
  type SessionSnapshot,
} from '@/lib/notifications';
import { ToolTag } from '@/components/monitor/ToolTag';
import type { MonitorServer, SessionState, TeamDetail, TeamMessage, TeamSummary } from '@shared/types';

const questionState = ({ needsUser, latest, waitingSessions }: TeamSummary) =>
  `${needsUser}:${latest?.id ?? 0}:${waitingSessions?.map(waitingSessionKey).join(',') ?? ''}`;

// The start of each team's newest open question, or the member(s) waiting in their own session.
// The team list cannot tell which group question is still open, since another browser may have answered it,
// so read the teams while the list is open. Show nothing that is not confirmed.
function useTeamQuestions(teams: TeamSummary[], active: boolean) {
  const [previews, setPreviews] = useState<Record<string, { state: string; text: string }>>({});
  const wanted = active ? JSON.stringify(teams.map((team) => [team.id, questionState(team)])) : '[]';
  useEffect(() => {
    const request = new AbortController();
    for (const [id, state] of JSON.parse(wanted) as [string, string][]) {
      // The team store also keeps older pages, whose questions may have been answered since.
      void api<TeamDetail & { questions?: TeamMessage[] }>(`/teams/${encodeURIComponent(id)}`, { signal: request.signal, cache: 'no-store' })
        .then(({ questions, messages, waitingSessions }) => {
          if (request.signal.aborted) return;
          // An older Gate returns only its newest page of messages.
          const question = (questions ?? messages).filter(({ kind, payload }) => kind === 'question' && payload.open).at(-1);
          const text = question
            ? plainMarkdownPreview(question.text.slice(0, 600)).slice(0, 300)
            : waitingSessionPreview(waitingSessions);
          setPreviews((old) => ({ ...old, [id]: { state, text } }));
        }).catch(() => { /* The row stays general without a confirmed question. */ });
    }
    return () => { request.abort(); setPreviews({}); };
  }, [wanted]);
  return (team: TeamSummary) => previews[team.id]?.state === questionState(team) ? previews[team.id].text : '';
}

const pairKey = (serverId: string, threadId: string) => `${serverId}\0${threadId}`;

export const SessionAttention = memo(function SessionAttention({ current, onOpen, onOpenTeam }: {
  current: SessionTarget | null; onOpen: (serverId: string, threadId: string) => void;
  onOpenTeam: (id: string) => void;
}) {
  const servers = useMonitorStore((state) => state.servers);
  const error = useMonitorStore((state) => state.error);
  const teams = useTeamStore((state) => state.teams);
  const waitingTeams = useMemo(() => teams?.filter((team) => team.needsUser) ?? [], [teams]);
  const runningTeams = useBusyTeams();
  const [panel, setPanel] = useState<'waiting' | 'running' | null>(null);
  const teamQuestion = useTeamQuestions(waitingTeams, panel === 'waiting');
  const [notices, setNotices] = useState<SessionNotice[]>([]);
  const previous = useRef(new Map<string, SessionSnapshot>());
  // The last state of each session while it belonged to a team.
  const inTeam = useRef(new Map<string, SessionState>());
  const onOpenRef = useRef(onOpen);
  useEffect(() => { onOpenRef.current = onOpen; }, [onOpen]);
  const [lastCurrent, setLastCurrent] = useState(current);
  // Visiting a thread consumes its notice, including navigation through Next or browser Back.
  if (lastCurrent !== current) {
    setLastCurrent(current);
    setNotices((old) => {
      if (!old.length) return old;
      if (!current) return [];
      const next = old.filter((item) => item.serverId !== current.serverId || item.threadId !== current.threadId);
      return next.length === old.length ? old : next;
    });
  }
  const { waiting, running, anyDisconnected } = useMemo(() => {
    const waiting: AttentionSession[] = [];
    const running: AttentionSession[] = [];
    if (!error && servers) {
      const candidates = otherSessions(servers, null);
      for (let i = 0; i < candidates.length; i++) {
        const item = candidates[i];
        if (needsAttention(item.session)) waiting.push(item);
        if (item.session.state === 'running') running.push(item);
      }
    }
    const anyDisconnected = !!servers?.some((server) => server.state !== 'connected');
    return { waiting, running, anyDisconnected };
  }, [servers, error]);
  useEffect(() => {
    const rememberTeams = (servers: MonitorServer[]) => {
      for (const server of servers) for (const session of server.sessions) {
        if (!session.teamId || session.state === 'unknown') continue;
        const key = pairKey(server.id, session.id);
        previous.current.delete(key);
        inTeam.current.set(key, session.state);
      }
    };
    rememberTeams(useMonitorStore.getState().servers ?? []);
    for (const item of otherSessions(useMonitorStore.getState().servers, null)) {
      const key = pairKey(item.serverId, item.threadId);
      if (item.session.state !== 'unknown' && !previous.current.has(key)) previous.current.set(key, snapshotOf(item));
    }
    return useMonitorStore.subscribe((state, prev) => {
      if (state.servers === prev.servers && state.error === prev.error) return;
      const { servers, error } = state;
      if (!servers || error) { setNotices((old) => old.length ? [] : old); return; }
      const { desktopNotifications, notificationSound } = useUIStore.getState();
      const incoming: SessionNotice[] = [];
      const latestByKey = new Map<string, AttentionSession>();
      let chimeKind: SessionNoticeKind | null = null;
      const all = otherSessions(servers, null);
      for (let i = 0; i < all.length; i++) {
        const item = all[i];
        if (item.session.state === 'unknown') continue;
        const key = pairKey(item.serverId, item.threadId);
        latestByKey.set(key, item);
        // A session that left its team starts afresh. The turn it still runs belongs to the team, later ones do not.
        if (inTeam.current.get(key) === 'running' && item.session.state === 'running') continue;
        inTeam.current.delete(key);
        const before = previous.current.get(key);
        previous.current.set(key, snapshotOf(item));
        // First observation and reconnection establish a baseline, rather than a new alert.
        const detected = detectSessionNotice(before, item);
        if (!detected) continue;
        // An older Gate does not mark team sessions. A team announces its own results; its members finish many turns on the way.
        if (detected.kind === 'completed' && !state.marksTeamSessions && useTeamStore.getState().sessions.has(sessionKey(item.serverId, item.threadId))) continue;
        const isCurrent = !!current && current.serverId === item.serverId && current.threadId === item.threadId;
        if (!isCurrent || document.hidden) {
          if (desktopNotifications) {
            sendBrowserNotification(
              { ...detected, title: item.session.name },
              (serverId, threadId) => onOpenRef.current(serverId, threadId),
              notificationSound,
            );
          }
          if (notificationSound) chimeKind = detected.kind === 'attention' ? 'attention' : (chimeKind ?? 'completed');
        }
        if (current && !isCurrent) incoming.push(detected);
      }
      rememberTeams(servers);
      if (chimeKind) playNotificationChime(chimeKind);
      setNotices((old) => {
        if (!old.length && !incoming.length) return old;
        const incomingKeys = new Set(incoming.map((item) => pairKey(item.serverId, item.threadId)));
        const kept = old.filter((item) => {
          const key = pairKey(item.serverId, item.threadId);
          if (incomingKeys.has(key)) return false;
          const latest = latestByKey.get(key);
          if (!latest) return false;
          if (item.kind === 'completed') return latest.session.state !== 'running' && !attentionLabel(latest);
          return attentionLabel(latest) === attentionLabel(item);
        });
        if (!incoming.length && kept.length === old.length) return old;
        return [...kept, ...incoming].slice(-4);
      });
    });
  }, [current]);
  const notice = error ? undefined : notices.find((item) => item.serverId !== current?.serverId || item.threadId !== current?.threadId);
  const noticeId = notice?.noticeKey ?? '';
  useEffect(() => {
    if (!noticeId) return;
    const timer = setTimeout(() => setNotices((old) => old.filter((item) => item.noticeKey !== noticeId)), 8000);
    return () => clearTimeout(timer);
  }, [noticeId]);
  const open = (item: SessionTarget) => {
    setPanel(null);
    setNotices((old) => old.filter((notice) => notice.serverId !== item.serverId || notice.threadId !== item.threadId));
    onOpen(item.serverId, item.threadId);
  };
  // Place the notice under Needs you, which moves as the side panes open and resize.
  const waitingButton = useRef<HTMLButtonElement>(null);
  const [noticeAt, setNoticeAt] = useState<{ top: number; left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const button = waitingButton.current;
    if (!noticeId || !button) return;
    const place = () => {
      const rect = button.getBoundingClientRect();
      if (!rect.width) { setNoticeAt(null); return; }
      const width = Math.min(384, innerWidth - 32);
      setNoticeAt({ top: rect.bottom + 8, left: Math.max(16, Math.min(rect.left, innerWidth - width - 16)), width });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(button.closest('header') ?? document.body);
    addEventListener('resize', place);
    return () => { observer.disconnect(); removeEventListener('resize', place); };
  }, [noticeId, current]);
  if (!current) return null;
  return <>
    <div className="ml-auto flex shrink-0 items-center gap-1" aria-label="Session status">
      {(['waiting', 'running'] as const).map((kind) => {
        const items = kind === 'waiting' ? waiting : running;
        const groups = kind === 'waiting' ? waitingTeams : runningTeams;
        const label = kind === 'waiting' ? 'Needs you' : 'Running';
        const listLabel = kind === 'waiting' ? 'Sessions and teams needing you' : 'Running sessions and teams';
        return <Popover.Root key={kind} open={panel === kind} onOpenChange={(value) => setPanel(value ? kind : null)}>
          <Popover.Trigger asChild><button ref={kind === 'waiting' ? waitingButton : undefined} type="button" aria-label={listLabel} title={listLabel}
            className={`inline-flex items-center gap-0.5 rounded-md px-0.5 py-1.5 text-[11px] @lg/session-heading:gap-1 font-semibold hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring @lg/session-heading:px-2 @lg/session-heading:text-xs monitor-${kind}`}>
            {kind === 'waiting' ? <CircleAlert className="size-3.5 @lg/session-heading:hidden" aria-hidden="true" /> : <Activity className="size-3.5 @lg/session-heading:hidden" aria-hidden="true" />}
            <span className="sr-only @lg/session-heading:not-sr-only">{label}</span><span className="min-w-[2ch] text-left tabular-nums">{error || !servers ? '—' : items.length + groups.length}</span>
          </button></Popover.Trigger>
          <Popover.Portal><Popover.Content align="end" sideOffset={12} collisionPadding={16}
            aria-label={listLabel} className="z-50 w-[min(24rem,calc(100vw-2rem))] rounded-xl border bg-popover p-2 text-popover-foreground shadow-lg outline-none">
            <div className="flex items-center justify-between px-2 py-2"><h2 className="text-sm font-semibold">{label}</h2>
              <Popover.Close aria-label="Close session list" className="rounded p-1 hover:bg-accent"><X className="size-4" /></Popover.Close></div>
            {error ? <p role="status" className="break-words p-2 text-xs text-destructive">Updates paused. {error}</p>
              : <div className="max-h-[50dvh] overflow-y-auto">
              {groups.length > 0 && <h3 className="px-2 pt-1 text-xs font-medium text-muted-foreground">Teams</h3>}
              {groups.map((team) => <button key={team.id} type="button" onClick={() => { setPanel(null); onOpenTeam(team.id); }}
                className="block w-full rounded-lg px-2 py-3 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
                <span className="flex items-center gap-2 text-sm font-medium"><span className="min-w-0 flex-1 truncate">{team.name}</span>
                  <span className="shrink-0 text-xs font-normal text-muted-foreground">{kind === 'waiting' ? `${team.needsUser} question${team.needsUser === 1 ? '' : 's'}` : `${team.running} working`}</span></span>
                <span className="mt-1 block truncate text-xs text-muted-foreground">{kind === 'waiting' ? teamQuestion(team) || 'Waiting for your answer' : `${team.activeTasks} open task${team.activeTasks === 1 ? '' : 's'}`}</span>
              </button>)}
              {groups.length > 0 && items.length > 0 && <h3 className="px-2 pt-2 text-xs font-medium text-muted-foreground">Sessions</h3>}
              {items.map((item) => <button key={sessionKey(item.serverId, item.threadId)}
                type="button" onClick={() => open(item)} disabled={item.serverId === current.serverId && item.threadId === current.threadId}
                className="block w-full rounded-lg px-2 py-3 text-left hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
                <span className="flex items-center gap-2 text-sm font-medium"><span className="min-w-0 flex-1 truncate">{item.session.name}</span>
                  <ToolTag name={item.toolName} />
                  {item.serverId === current.serverId && item.threadId === current.threadId && <span className="text-xs font-normal text-muted-foreground">Current</span>}</span>
                <span className="mt-1 block truncate text-xs text-muted-foreground">{item.serverName} · {item.session.attentionReason || (kind === 'waiting' ? item.session.state === 'error' ? 'Session error' : 'Waiting for you' : 'Running')}</span>
              </button>)}
              {!items.length && !groups.length && <p className="p-2 text-sm text-muted-foreground">{kind === 'waiting' ? 'Nothing needs you.' : 'Nothing is running.'}</p>}
            </div>}
            {anyDisconnected && <p className="border-t px-2 py-2 text-xs text-muted-foreground">Some tools are unavailable; their session status is unknown.</p>}
          </Popover.Content></Popover.Portal>
        </Popover.Root>;
      })}
    </div>
    {notice && <div role="status" aria-live="polite" style={noticeAt ?? undefined}
      className={`fixed z-40 rounded-xl border bg-card p-3 text-card-foreground shadow-lg ${noticeAt ? '' : 'right-4 top-20 w-[calc(100%-2rem)] max-w-sm'}`}>
      <div className="flex items-start gap-2"><div className="min-w-0 flex-1"><div className="flex min-w-0 items-center gap-2">
        {notice.kind === 'completed' && <CheckCircle2 className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden="true" />}
        <p className="truncate text-sm font-semibold">{notice.session.name}</p><ToolTag name={notice.toolName} /></div>
        <p className="mt-1 break-words text-xs text-muted-foreground">{notice.serverName} · {notice.message}</p></div>
        <button type="button" aria-label="Dismiss session notice" className="rounded p-1 hover:bg-accent" onClick={() => setNotices((old) => old.filter((item) => item !== notice))}><X className="size-4" /></button></div>
      <button type="button" className="mt-2 text-xs font-semibold underline" onClick={() => open(notice)}>View session</button>
    </div>}
  </>;
});
