import { create } from 'zustand';
import { api } from '@/lib/api';
import type { TeamDetail, TeamSummary } from '@shared/types';

export interface TeamDraft { text: string; taskId?: string }
const emptyDraft: TeamDraft = { text: '' };

// Older pages stay loaded while the newest page refreshes.
function merge(previous: TeamDetail | undefined, next: TeamDetail): TeamDetail {
  const first = next.messages[0]?.id;
  const older = first === undefined ? [] : previous?.messages.filter(({ id }) => id < first) ?? [];
  return older.length ? { ...next, messages: [...older, ...next.messages], hasMore: previous!.hasMore } : next;
}

export const useTeamStore = create<{
  teams: TeamSummary[] | null;
  // Session keys the teams work in.
  sessions: Set<string>;
  details: Record<string, TeamDetail>;
  errors: Record<string, string>;
  drafts: Record<string, TeamDraft>;
  setDraft: (id: string, patch: Partial<TeamDraft>) => void;
  refresh: () => Promise<void>;
  load: (id: string) => Promise<void>;
  loadOlder: (id: string) => Promise<void>;
}>((set, get) => ({
  teams: null, sessions: new Set(), details: {}, errors: {}, drafts: {},
  setDraft: (id, patch) => set((state) => ({ drafts: { ...state.drafts, [id]: { ...(state.drafts[id] ?? emptyDraft), ...patch } } })),
  refresh: async () => {
    try {
      const { teams, sessions } = await api<{ teams: TeamSummary[]; sessions: string[] }>('/teams');
      set({ teams, sessions: new Set(sessions) });
    } catch { /* Keep the last list; the monitor reports connection errors. */ }
  },
  load: async (id) => {
    try {
      const detail = await api<TeamDetail>(`/teams/${encodeURIComponent(id)}`);
      set((state) => ({ details: { ...state.details, [id]: merge(state.details[id], detail) }, errors: { ...state.errors, [id]: '' } }));
    } catch (error) { set((state) => ({ errors: { ...state.errors, [id]: (error as Error).message } })); }
  },
  loadOlder: async (id) => {
    const current = get().details[id];
    if (!current?.hasMore || !current.messages.length) return;
    const page = await api<TeamDetail>(`/teams/${encodeURIComponent(id)}?before=${current.messages[0].id}`);
    set((state) => {
      const latest = state.details[id];
      const first = latest.messages[0]?.id ?? Infinity;
      return { details: { ...state.details, [id]: { ...latest, hasMore: page.hasMore,
        messages: [...page.messages.filter((message) => message.id < first), ...latest.messages] } } };
    });
  },
}));
