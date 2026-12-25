import { useEffect, useRef } from 'react';
import { Plus, Users } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useEvents } from '@/hooks/use-events';
import { playNotificationChime, sendBrowserNotification } from '@/lib/notifications';
import { useTeamStore } from '@/stores/team-store';
import { useUIStore } from '@/stores/ui-store';
import type { TeamSummary } from '@shared/types';

function status(team: TeamSummary) {
  if (team.needsUser) return { label: `${team.needsUser} need${team.needsUser === 1 ? 's' : ''} you`, tone: 'bg-amber-500' };
  if (team.paused) return { label: 'Paused', tone: 'bg-muted-foreground/40' };
  if (team.running) return { label: `${team.running} working`, tone: 'bg-emerald-500' };
  if (team.activeTasks) return { label: `${team.activeTasks} open`, tone: 'bg-sky-500' };
  return { label: '', tone: 'bg-muted-foreground/30' };
}

export function TeamList({ current, onOpen }: { current: string | null; onOpen: (id: string) => void }) {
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
  return <nav aria-label="Teams" className="shrink-0 px-2 pb-2">
    <div className="flex items-center justify-between pr-1 pl-2">
      <h2 className="text-xs font-semibold text-muted-foreground">Teams</h2>
      <Button variant="ghost" size="icon-sm" aria-label="New team" title="New team" onClick={() => onOpen('new')}><Plus /></Button>
    </div>
    <div className="max-h-44 overflow-y-auto">
      {teams?.map((team) => {
        const { label, tone } = status(team);
        return <button key={team.id} type="button" aria-current={current === team.id ? 'page' : undefined} onClick={() => onOpen(team.id)}
          className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent aria-[current=page]:bg-accent">
          <span className={`size-2 shrink-0 rounded-full ${tone}`} aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">{team.name}</span>
          {label && <span className={`shrink-0 text-xs ${team.needsUser ? 'font-medium text-amber-700 dark:text-amber-300' : 'text-muted-foreground'}`}>{label}</span>}
        </button>;
      })}
      {teams?.length === 0 && <button type="button" onClick={() => onOpen('new')}
        className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-muted-foreground hover:bg-accent"><Users className="size-4" />Set up your first team</button>}
    </div>
  </nav>;
}
