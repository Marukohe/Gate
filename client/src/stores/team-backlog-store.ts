import { create } from 'zustand';
import { ApiError, post } from '@/lib/api';
import type { TeamBacklogEntry } from '@shared/types';
import { useTeamStore } from './team-store';

/** What this browser did with an entry. It stays in its place, because Gate only lists entries nobody decided on. */
export interface BacklogChange {
  entry: TeamBacklogEntry;
  state: 'open' | 'starting' | 'started' | 'dismissed';
  /** A request is under way, so another click does nothing. */
  busy?: boolean;
  taskId?: string; taskNumber?: number;
  error?: string;
  /** Can be decided on although Gate does not list it: the outcome is unknown or the list is not read again yet. */
  retry?: boolean;
  /** The list was read without the entry. */
  left?: boolean;
  /** The list was closed with this row finished, which Gate may still list until the next read. */
  hidden?: boolean;
}
export interface BacklogRow extends BacklogChange { decidable: boolean }

type Changes = Record<number, BacklogChange>;
const none: Changes = {};

export function backlogRows(entries: TeamBacklogEntry[], changes: Changes = none): BacklogRow[] {
  const listed = new Set(entries.map(({ id }) => id));
  return [
    ...entries.map((entry) => ({ ...(changes[entry.id] ?? { state: 'open' }), entry, decidable: true })),
    ...Object.values(changes).filter(({ entry }) => !listed.has(entry.id)).map((change) => ({ ...change, decidable: !!change.retry })),
  ].filter(({ hidden }) => !hidden).sort((a, b) => a.entry.createdAt - b.entry.createdAt || a.entry.id - b.entry.id);
}

export const useBacklogStore = create<{
  changes: Record<string, Changes>;
  /** Read out by screen readers. */
  notice: string;
  start: (team: string, entry: TeamBacklogEntry) => Promise<void>;
  dismiss: (team: string, entry: TeamBacklogEntry) => Promise<void>;
  undo: (team: string, entry: TeamBacklogEntry) => Promise<void>;
  /** Compares with a new list: an entry that left and came back was reopened elsewhere. */
  sync: (team: string, entries: TeamBacklogEntry[]) => void;
  /** The team whose list is on screen. */
  watching: string | null;
  watch: (team: string) => void;
  /** Forgets finished rows once the list is closed. */
  tidy: (team: string) => void;
}>((set, get) => {
  const edit = (team: string, work: (changes: Changes) => void) => set((state) => {
    const changes = { ...state.changes[team] };
    work(changes);
    return { changes: { ...state.changes, [team]: changes } };
  });
  const run = async (team: string, entry: TeamBacklogEntry, action: 'start' | 'dismiss' | 'reopen', during: BacklogChange['state'], failure: string) => {
    if (get().changes[team]?.[entry.id]?.busy) return;
    edit(team, (changes) => { changes[entry.id] = { entry, state: during, busy: true }; });
    try {
      const result = await post<{ taskId: string; taskNumber?: number } | null>(`/teams/${encodeURIComponent(team)}/backlog/${entry.id}/${action}`, {});
      const next: BacklogChange = action === 'start' ? { entry, state: 'started', taskId: result?.taskId, taskNumber: result?.taskNumber }
        : action === 'dismiss' ? { entry, state: 'dismissed' } : { entry, state: 'open', retry: true };
      set({ notice: `${action === 'start' ? `Started as task #${result?.taskNumber}` : action === 'dismiss' ? 'Dismissed' : 'Back in the backlog'}: ${entry.title}` });
      if (action !== 'reopen' && get().watching !== team) next.hidden = true;
      edit(team, (changes) => { changes[entry.id] = next; });
      await useTeamStore.getState().load(team);
      if (action === 'reopen') edit(team, (changes) => { if (changes[entry.id] === next) delete changes[entry.id]; });
    } catch (error) {
      // Every action can be repeated safely, so an unknown outcome keeps its buttons.
      const refused = error instanceof ApiError && error.status < 500;
      const reason = error instanceof ApiError ? error.message : 'Gate did not answer. You can try again.';
      edit(team, (changes) => {
        changes[entry.id] = { entry, state: action === 'reopen' ? 'dismissed' : 'open', error: `${failure} ${reason}`, ...(!refused && { retry: true }) };
      });
      void useTeamStore.getState().load(team);
    }
  };
  return {
    changes: {}, notice: '', watching: null, watch: (team) => set({ watching: team }),
    start: (team, entry) => run(team, entry, 'start', 'starting', 'Could not start this.'),
    dismiss: (team, entry) => run(team, entry, 'dismiss', 'dismissed', 'Could not dismiss this.'),
    undo: (team, entry) => run(team, entry, 'reopen', 'open', 'Could not bring this back.'),
    sync: (team, entries) => {
      const listed = new Set(entries.map(({ id }) => id));
      const moved = Object.values(get().changes[team] ?? none).filter(({ state, busy, left, entry }) =>
        !busy && (state === 'started' || state === 'dismissed') && !!left === listed.has(entry.id));
      if (moved.length) edit(team, (changes) => {
        for (const change of moved) {
          if (change.left || change.hidden) delete changes[change.entry.id];
          else changes[change.entry.id] = { ...change, left: true };
        }
      });
    },
    tidy: (team) => {
      set({ notice: '', watching: null });
      edit(team, (changes) => {
        for (const change of Object.values(changes)) {
          if (change.busy) continue;
          if (change.state === 'open' || change.left) delete changes[change.entry.id];
          else changes[change.entry.id] = { ...change, hidden: true };
        }
      });
    },
  };
});
