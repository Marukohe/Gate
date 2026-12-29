import { useEffect, useRef } from 'react';
import { Plus, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useBusyTeams } from '@/hooks/use-busy-teams';
import { useEvents } from '@/hooks/use-events';
import { plainMarkdownPreview } from '@/lib/markdown-cjk';
import { playNotificationChime, sendBrowserNotification, type SessionNoticeKind } from '@/lib/notifications';
import type { SessionTarget } from '@/lib/attention';
import { waitingSessionKey, waitingSessionPreview } from '@/lib/team-sessions';
import { useTeamStore } from '@/stores/team-store';
import { useUIStore } from '@/stores/ui-store';
import type { TeamSummary } from '@shared/types';
import { warmFigures } from './figures';
import { shortDate } from './labels';
import { TeamAvatar } from './TeamAvatar';

// `latest` may be a question that is already answered, so quote `last` — except when only
// native member sessions are waiting, where `waitingSessions` holds the live list.
function sentence({ id, last, members, needsUser, waitingSessions }: TeamSummary) {
  if (waitingSessions?.length && needsUser <= waitingSessions.length) {
    return waitingSessionPreview(waitingSessions);
  }
  // Only servers that list the members are known to report `last`.
  if (!last) return members ? 'What should the team do?' : '';
  const speaker = last.from === 'user' ? 'You' : last.from === 'gate' ? 'Gate' : last.handle ?? useTeamStore.getState().details[id]?.members.find((member) => member.id === last.from)?.handle;
  return `${speaker ? `${speaker}: ` : ''}${last.text}`;
}

function status(team: TeamSummary) {
  if (team.needsUser) return { label: `${team.needsUser} question${team.needsUser === 1 ? '' : 's'}`, tone: 'waiting' };
  if (team.paused) return { label: 'Paused', tone: 'saved' };
  if (team.running) return { label: `${team.running} working`, tone: 'running' };
  if (team.activeTasks) return { label: `${team.activeTasks} open`, tone: 'idle' };
  return { label: '', tone: 'saved' };
}

export function TeamList({ current, selected, currentSession, filter, onOpen }: {
  /** The open team, which needs no notices. */
  current: string | null;
  /** The open team, or the team of the open session. */
  selected: string | null;
  /** The open native session, so its own wait needs no duplicate notice. */
  currentSession?: SessionTarget | null;
  filter: 'running' | 'waiting' | null; onOpen: (id: string) => void;
}) {
  const busy = useBusyTeams();
  const teams = useTeamStore((state) => state.teams);
  const listStale = useTeamStore((state) => state.listStale);
  const refresh = useTeamStore((state) => state.refresh);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => { void refresh(); }, [refresh]);
  const shouldPoll = Boolean(teams?.length) || listStale;
  useEffect(() => {
    if (!shouldPoll) return;
    const poll = setInterval(() => { if (!document.hidden) void refresh(); }, 15_000);
    return () => { clearInterval(poll); };
  }, [shouldPoll, refresh]);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!teams) return;
    const wait = setTimeout(() => void warmFigures(teams.flatMap(({ members }) => members ?? []), useTeamStore.getState().roles), 300);
    return () => clearTimeout(wait);
  }, [teams]);
  const seen = useRef<Map<string, number> | null>(null);
  const seenWaits = useRef<Map<string, Set<string>> | null>(null);
  useEffect(() => {
    if (!teams) return;
    const previous = seen.current;
    const previousWaits = seenWaits.current;
    seen.current = new Map(teams.map((team) => [team.id, team.latest?.id ?? 0]));
    seenWaits.current = new Map(teams.map((team) => [team.id, new Set(team.waitingSessions?.map(waitingSessionKey) ?? [])]));
    if (!previous || !previousWaits) return;
    const { desktopNotifications, notificationSound } = useUIStore.getState();
    let chimeKind: SessionNoticeKind | null = null;
    for (const { id, name, latest, waitingSessions } of teams) {
      const hiddenOrAway = current !== id || document.hidden;
      // A question that was answered before this refresh no longer needs a notice.
      let alerted = false;
      if (latest && latest.id > (previous.get(id) ?? 0) && hiddenOrAway) {
        const attention = latest.kind === 'question';
        alerted = attention;
        if (desktopNotifications) {
          sendBrowserNotification({ serverId: 'team', threadId: id, serverName: 'Team', toolName: attention ? 'Needs you' : 'Task finished',
            kind: attention ? 'attention' : 'completed', message: latest.text, title: name }, (_server, team) => onOpen(team), notificationSound);
        }
        if (notificationSound) chimeKind = attention ? 'attention' : (chimeKind ?? 'completed');
      }
      const prevTeamWaits = previousWaits.get(id);
      const addedWaits = (waitingSessions ?? []).filter((wait) => {
        if (prevTeamWaits?.has(waitingSessionKey(wait))) return false;
        if (!document.hidden && currentSession && currentSession.serverId === wait.serverId && currentSession.threadId === wait.sessionId) return false;
        return true;
      });
      if (addedWaits.length && hiddenOrAway) {
        if (desktopNotifications && !alerted) {
          sendBrowserNotification({ serverId: 'team', threadId: id, serverName: 'Team', toolName: 'Needs you',
            kind: 'attention', message: waitingSessionPreview(addedWaits), title: name }, (_server, team) => onOpen(team), notificationSound);
        }
        if (notificationSound) chimeKind = 'attention';
      }
    }
    if (chimeKind) playNotificationChime(chimeKind);
  }, [teams, current, currentSession, onOpen]);
  useEvents((event) => {
    if (event.type !== 'team' && event.type !== 'connected') return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void refresh(), 200);
  });
  // Stay mounted while filtered out: this component also keeps the team counts and notices current.
  const shown = filter === 'waiting' ? teams?.filter((team) => team.needsUser) : filter === 'running' ? busy : teams;
  if (filter && !shown?.length) return null;
  return <nav aria-label="Teams" className="sidebar-section">
    <div className="sidebar-section-header">
      <h2>Teams</h2>
      <Button variant="ghost" size="icon-sm" className="sidebar-action" aria-label="New team" title="New team" onClick={() => onOpen('new')}><Plus /></Button>
    </div>
    <div className="sidebar-box team-list">
      {shown?.map((team) => {
        const { label, tone } = status(team), said = plainMarkdownPreview(sentence(team));
        return <button key={team.id} type="button" aria-current={selected !== team.id ? undefined : current ? 'page' : 'true'} onClick={() => onOpen(team.id)}
          className="sidebar-row team-row">
          {team.members?.length ? <TeamAvatar members={team.members} tone={tone === 'waiting' || tone === 'running' ? tone : undefined} />
            : <span className="glyph-slot"><span className={`monitor-dot monitor-${tone}`} aria-hidden="true" /></span>}
          <span className="min-w-0 flex-1">
            <span className="flex items-baseline gap-2"><span className="team-name min-w-0 flex-1 truncate">{team.name}</span>
              {label ? <span className={`sidebar-meta ${team.needsUser ? 'monitor-waiting' : ''}`}>{label}</span>
                : team.last && <span aria-hidden="true" className="sidebar-meta">{shortDate(team.last.createdAt)}</span>}</span>
            {said && <span className="team-said" aria-hidden="true">{said}</span>}</span>
        </button>;
      })}
      {teams?.length === 0 && <button type="button" onClick={() => onOpen('new')}
        className="sidebar-row"><span className="glyph-slot"><Users aria-hidden="true" /></span>Set up your first team</button>}
    </div>
  </nav>;
}
