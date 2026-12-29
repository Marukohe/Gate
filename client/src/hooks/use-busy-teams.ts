import { useMemo } from 'react';
import { busyTeams } from '@/lib/team-sessions';
import { useMonitorStore } from '@/stores/monitor-store';
import { useTeamStore } from '@/stores/team-store';

export function useBusyTeams() {
  const teams = useTeamStore((state) => state.teams);
  const sessions = useTeamStore((state) => state.sessions);
  const servers = useMonitorStore((state) => state.servers);
  return useMemo(() => busyTeams(teams, servers, sessions), [teams, servers, sessions]);
}
