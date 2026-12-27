import { useEffect, useRef } from 'react';
import { Plus, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useEvents } from '@/hooks/use-events';
import { playNotificationChime, sendBrowserNotification } from '@/lib/notifications';
import { useTeamStore } from '@/stores/team-store';
import { useUIStore } from '@/stores/ui-store';
import type { TeamSummary } from '@shared/types';
import { TeamAvatar } from './TeamAvatar';

const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }), day = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
function when(at: number) {
  const date = new Date(at).toDateString(), yesterday = new Date();
  if (date === yesterday.toDateString()) return clock.format(at);
  yesterday.setDate(yesterday.getDate() - 1);
  return date === yesterday.toDateString() ? 'Yesterday' : day.format(at);
}
// `latest` may be a question that is already answered, so only what was said last is quoted here.
function sentence({ id, last, members }: TeamSummary) {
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

export function TeamList({ current, waitingOnly, onOpen }: { current: string | null; waitingOnly: boolean; onOpen: (id: string) => void }) {
  const teams = useTeamStore((state) => state.teams);
  const refresh = useTeamStore((state) => state.refresh);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    void refresh();
    const poll = setInterval(() => { if (!document.hidden) void refresh(); }, 15_000);
    return () => { clearInterval(poll); clearTimeout(timer.current); };
  }, [refresh]);
  const seen = useRef<Map<string, number> | null>(null);
  useEffect(() => {
    if (!teams) return;
    const previous = seen.current;
    seen.current = new Map(teams.map((team) => [team.id, team.latest?.id ?? 0]));
    if (!previous) return;
    const { desktopNotifications, notificationSound } = useUIStore.getState();
    for (const { id, name, latest } of teams) {
      // A question that was answered before this refresh no longer needs a notice.
      if (!latest || latest.id <= (previous.get(id) ?? 0) || (current === id && !document.hidden)) continue;
      const attention = latest.kind === 'question';
      if (desktopNotifications) {
        sendBrowserNotification({ serverId: 'team', threadId: id, serverName: 'Team', toolName: attention ? 'Needs you' : 'Task finished',
          kind: attention ? 'attention' : 'completed', message: latest.text, title: name }, (_server, team) => onOpen(team), notificationSound);
      }
      if (notificationSound) playNotificationChime(attention ? 'attention' : 'completed');
    }
  }, [teams, current, onOpen]);
  useEvents((event) => {
    if (event.type !== 'team' && event.type !== 'connected') return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void refresh(), 200);
  });
  // Stay mounted while filtered out: this component also keeps the team counts and notices current.
  const shown = waitingOnly ? teams?.filter((team) => team.needsUser) : teams;
  if (waitingOnly && !shown?.length) return null;
  return <nav aria-label="Teams" className="sidebar-section shrink-0">
    <div className="sidebar-section-header">
      <h2>Teams</h2>
      <Button variant="ghost" size="icon-sm" className="sidebar-action" aria-label="New team" title="New team" onClick={() => onOpen('new')}><Plus /></Button>
    </div>
    <div className="max-h-56 overflow-y-auto">
      {shown?.map((team) => {
        const { label, tone } = status(team), said = sentence(team).replace(/\*\*|`/g, '').replace(/\s+/g, ' ').trim();
        return <button key={team.id} type="button" aria-current={current === team.id ? 'page' : undefined} onClick={() => onOpen(team.id)}
          className={`sidebar-row ${said ? 'team-row' : ''}`}>
          {team.members?.length ? <TeamAvatar members={team.members} tone={tone === 'waiting' || tone === 'running' ? tone : undefined} />
            : <span className="glyph-slot"><span className={`monitor-dot monitor-${tone}`} aria-hidden="true" /></span>}
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2"><span className="team-name min-w-0 flex-1 truncate">{team.name}</span>
              {label ? <span className={`shrink-0 text-[11px] ${team.needsUser ? 'font-medium monitor-waiting' : 'text-muted-foreground'}`}>{label}</span>
                : team.last && <span aria-hidden="true" className="shrink-0 text-[11px] text-muted-foreground">{when(team.last.createdAt)}</span>}</span>
            {said && <span className="team-said" aria-hidden="true">{said}</span>}</span>
        </button>;
      })}
      {teams?.length === 0 && <button type="button" onClick={() => onOpen('new')}
        className="sidebar-row text-muted-foreground"><Users className="size-4" />Set up your first team</button>}
    </div>
  </nav>;
}
