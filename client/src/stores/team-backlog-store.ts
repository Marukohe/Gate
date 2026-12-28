import { create } from 'zustand';
import { ApiError, post } from '@/lib/api';
import type { TeamBacklogEntry } from '@shared/types';
import { lastDetailRead, onDetailRead, useTeamStore } from './team-store';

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
  /** The latest read of the list when the request ended. Only later reads can tell what became of the entry. */
  after?: number;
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
      edit(team, (changes) => { changes[entry.id] = { ...next, after: lastDetailRead(team) }; });
    } catch (error) {
      // Every action can be repeated safely, so an unknown outcome keeps its buttons.
      const refused = error instanceof ApiError && error.status < 500;
      const reason = error instanceof ApiError ? error.message : 'Gate did not answer. You can try again.';
      edit(team, (changes) => {
        changes[entry.id] = { entry, state: action === 'reopen' ? 'dismissed' : 'open', error: `${failure} ${reason}`, after: lastDetailRead(team), ...(!refused && { retry: true }) };
      });
    }
    void useTeamStore.getState().load(team);
  };
  // Gate's list decides once it was read after the request. Until then the row shows what this browser did.
  onDetailRead((team, { backlog }, read) => {
    if (!backlog || !get().changes[team]) return;
    const listed = new Set(backlog.map(({ id }) => id));
    const outdated = Object.values(get().changes[team]).filter(({ entry, state, busy, error, hidden, after = 0 }) => !busy && read > after && (
      // A listed entry is open, whatever was done here. The reason for a failed start or dismissal stays.
      listed.has(entry.id) ? state !== 'open' || !error : hidden || (state === 'open' && !error)));
    if (!outdated.length) return;
    edit(team, (changes) => { for (const { entry } of outdated) delete changes[entry.id]; });
    // The alert about an unanswered Undo goes away with this.
    const returned = outdated.find(({ entry, error, hidden }) => error && !hidden && listed.has(entry.id));
    if (returned) set({ notice: `Back in the backlog: ${returned.entry.title}` });
  });
  return {
    changes: {}, notice: '', watching: null, watch: (team) => set({ watching: team }),
    start: (team, entry) => run(team, entry, 'start', 'starting', 'Could not start this.'),
    dismiss: (team, entry) => run(team, entry, 'dismiss', 'dismissed', 'Could not dismiss this.'),
    undo: (team, entry) => run(team, entry, 'reopen', 'open', 'Could not bring this back.'),
    tidy: (team) => {
      set({ notice: '', watching: null });
      edit(team, (changes) => {
        for (const change of Object.values(changes)) {
          if (change.busy) continue;
          if (change.state === 'open') delete changes[change.entry.id];
          else changes[change.entry.id] = { ...change, hidden: true };
        }
      });
    },
  };
});
