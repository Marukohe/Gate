import { create } from 'zustand';
import { api, ApiError } from '@/lib/api';
import type { ImageAttachment } from '@/lib/image-attachments';
import type { ModelOption, Session, SessionDetail, TeamDelta, TeamDetail, TeamList, TeamMessage, TeamRead, TeamRolePreset, TeamSummary } from '@shared/types';
import { sessionKey } from './session-view-store';

export interface TeamDraft { text: string; taskId?: string; images: ImageAttachment[] }
export interface TeamAnswerDraft { text: string; images: ImageAttachment[] }
export type TeamModelCatalog =
  | { status: 'loading' | 'awaiting-session' }
  | { status: 'ready'; models: ModelOption[]; sessionScoped?: boolean }
  | { status: 'error'; message: string; sessionScoped?: boolean };
const emptyDraft: TeamDraft = { text: '', images: [] };
const emptyAnswerDraft: TeamAnswerDraft = { text: '', images: [] };
const detailRequests = new Map<string, number>();
const detailApplied = new Map<string, number>();
const versions = new Map<string, string>();
const planHeaders = (version = '0') => ({ 'X-Gate-Team-Version': version, 'X-Gate-Team-View': 'plan' });
const history = new Map<string, { request: Promise<boolean>; edits: Map<number, TeamMessage>; invalidate: () => void }>();
const reads = new Map<string, { promise: Promise<void>; started: boolean }>();

// Collapse a burst into a single read, plus at most one follow-up for events
// arriving after the snapshot was requested. Post-write reads supersede stale polls.
function schedule(key: string, read: () => Promise<void>, force = false) {
  const previous = reads.get(key);
  if (!force && previous && !previous.started) return previous.promise;
  const wait = !force && previous ? previous.promise.catch(() => {}) : Promise.resolve();
  const entry = {
    started: false,
    promise: wait.then(async () => {
      if (reads.get(key) !== entry) return;
      entry.started = true;
      await read();
    }).finally(() => {
      if (reads.get(key) === entry) reads.delete(key);
    }),
  };
  reads.set(key, entry);
  return entry.promise;
}
const nextDetailRequest = (id: string) => {
  const seq = (detailRequests.get(id) ?? 0) + 1;
  detailRequests.set(id, seq);
  return seq;
};

/** The number of the latest detail read. Only a later one is sure to show what Gate did before this call. */
export const lastDetailRead = (id: string) => detailRequests.get(id) ?? 0;
type DetailReader = (id: string, detail: TeamDetail, read: number) => void;
const detailReaders = new Set<DetailReader>();
/** Reports every applied read, also one that changed nothing. */
export const onDetailRead = (reader: DetailReader) => { detailReaders.add(reader); };

// Older pages stay loaded while the newest page refreshes.
// Sync open question flags on older pages against the authoritative open questions list.
function syncOlderQuestions(older: TeamMessage[], newer: TeamMessage[], openQuestions?: TeamMessage[]): TeamMessage[] {
  if (!openQuestions || !older.length) return older;
  const openIds = new Set(openQuestions.map(({ id }) => id));
  const answers = new Map<number, string>();
  for (const entry of [...older, ...newer]) {
    if (entry.kind === 'answer' && typeof entry.payload.replyTo === 'number') answers.set(entry.payload.replyTo, entry.text);
  }
  return older.map((entry) => {
    if (entry.kind !== 'question' || !entry.payload.open || openIds.has(entry.id)) return entry;
    const answer = entry.payload.answer ?? answers.get(entry.id);
    return { ...entry, payload: { ...entry.payload, open: false, ...(answer !== undefined ? { answer } : {}) } };
  });
}

function merge(previous: TeamDetail | undefined, next: TeamDetail): TeamDetail {
  const first = next.messages[0]?.id;
  const older = first === undefined ? [] : previous?.messages.filter(({ id }) => id < first) ?? [];
  return older.length ? { ...next, messages: [...syncOlderQuestions(older, next.messages, next.questions), ...next.messages], hasMore: previous!.hasMore } : next;
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function upsert<T extends { id: string | number }>(rows: T[], changes?: T[]) {
  if (!changes?.length) return rows;
  const updates = new Map(changes.map(row => [row.id, row]));
  let changed = false;
  const result = rows.map(row => {
    const next = updates.get(row.id);
    if (!next) return row;
    updates.delete(row.id);
    if (same(next, row)) return row;
    changed = true;
    return next;
  });
  if (!changed && !updates.size) return rows;
  return result.concat([...updates.values()]);
}

function applyDelta(old: TeamDetail, patch: TeamDelta): TeamDetail {
  const team = patch.team ?? old.team;
  const activity = patch.activity ?? old.activity;
  const backlog = patch.backlog ?? old.backlog;
  const nextWaiting = patch.waitingSessions !== undefined
    ? (patch.waitingSessions.length ? patch.waitingSessions : undefined)
    : old.waitingSessions;
  const waitingSessions = same(old.waitingSessions, nextWaiting) ? old.waitingSessions : nextWaiting;
  const members = upsert(old.members, patch.members);
  const tasks = upsert(old.tasks, patch.tasks);
  const items = upsert(old.items, patch.items);
  if (items.length > old.items.length) {
    const order = new Map(tasks.map(task => [task.id, task.number]));
    items.sort((a, b) => order.get(a.taskId)! - order.get(b.taskId)!);
  }
  // A changed message can predate the loaded range. Update the question dock
  // regardless, but never create a hole in the scrollback by inserting that row.
  const first = old.messages[0]?.id ?? 0;
  const messages = upsert(old.messages, patch.messages.filter(m => m.id >= first));
  let questions = old.questions;
  const edits = patch.messages.filter(m => m.kind === 'question');
  if (questions && edits.length) {
    const updated = upsert(questions, edits).filter(m => m.payload.open).sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
    if (!same(questions, updated)) questions = updated;
  }
  if (old.team === team && old.activity === activity && old.backlog === backlog && old.waitingSessions === waitingSessions &&
      old.members === members && old.tasks === tasks && old.items === items && old.messages === messages && old.questions === questions) return old;
  const next: TeamDetail = { ...old, team, members, tasks, items, messages, questions, backlog, activity };
  if (waitingSessions) next.waitingSessions = waitingSessions;
  else delete next.waitingSessions;
  return next;
}

export const useTeamStore = create<{
  teams: TeamSummary[] | null;
  listFailed: boolean;
  listStale: boolean;
  // Session keys the teams work in.
  sessions: Set<string>;
  supportsImages: boolean;
  /** A conversation can lead a new team. Undefined until the Gate has answered. */
  leadSession?: boolean;
  /** Presets of this Gate. Older servers have none. */
  roles?: TeamRolePreset[];
  /** Members get the duty of their preset from this Gate, so their own duty only adds to it. */
  presetDuty?: boolean;
  details: Record<string, TeamDetail>;
  errors: Record<string, string>;
  drafts: Record<string, TeamDraft>;
  answerDrafts: Record<string, TeamAnswerDraft>;
  sessionSettings: Record<string, Pick<Session, 'model' | 'effort'>>;
  loadSessionSettings: (serverId: string, sessionId: string, signal: AbortSignal) => Promise<void>;
  modelCatalogs: Record<string, TeamModelCatalog>;
  loadModels: (serverId: string, sessionId?: string, retry?: boolean) => Promise<void>;
  setDraft: (id: string, patch: Partial<TeamDraft>) => void;
  setAnswerDraft: (key: string, patch: Partial<TeamAnswerDraft>) => void;
  clearAnswerDraft: (key: string) => void;
  refresh: () => Promise<void>;
  load: (id: string) => Promise<void>;
  reload: (id: string) => Promise<void>;
  loadOlder: (id: string) => Promise<boolean>;
}>((set, get) => ({
  teams: null, listFailed: false, listStale: false, sessions: new Set(), supportsImages: false, details: {}, errors: {}, drafts: {}, answerDrafts: {},
  sessionSettings: {}, modelCatalogs: {},
  loadSessionSettings: async (serverId, sessionId, signal) => {
    const path = `/servers/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(sessionId)}`;
    const { session: { model, effort } } = await api<SessionDetail>(path, { signal, cache: 'no-store' });
    if (signal.aborted) return;
    const key = sessionKey(serverId, sessionId);
    set((state) => ({ sessionSettings: { ...state.sessionSettings, [key]: { model, effort } } }));
  },
  loadModels: async (serverId, sessionId, retry = false) => {
    const current = get().modelCatalogs[serverId];
    if (current?.status === 'loading' || current?.status === 'ready'
      || (current?.status === 'awaiting-session' && !sessionId) || (current?.status === 'error' && !retry)) return;
    let sessionScoped = current?.status === 'awaiting-session' || (current?.status === 'error' && !!current.sessionScoped);
    const path = `/servers/${encodeURIComponent(serverId)}/models`;
    const record = (catalog: TeamModelCatalog) => set((state) => ({ modelCatalogs: { ...state.modelCatalogs, [serverId]: catalog } }));
    record({ status: 'loading' });
    try {
      if (!sessionScoped) {
        const { models } = await api<{ models: ModelOption[] }>(path);
        if (models.length) {
          record({ status: 'ready', models });
          return;
        }
        sessionScoped = true;
      }
      if (!sessionId) {
        record({ status: 'awaiting-session' });
        return;
      }
      const { models } = await api<{ models: ModelOption[] }>(`${path}?session=${encodeURIComponent(sessionId)}`);
      record({ status: 'ready', models, sessionScoped });
    } catch (error) {
      record({ status: 'error', message: (error as Error).message, sessionScoped });
    }
  },
  setDraft: (id, patch) => set((state) => ({ drafts: { ...state.drafts, [id]: { ...(state.drafts[id] ?? emptyDraft), ...patch } } })),
  setAnswerDraft: (key, patch) => set((state) => ({ answerDrafts: { ...state.answerDrafts, [key]: { ...(state.answerDrafts[key] ?? emptyAnswerDraft), ...patch } } })),
  clearAnswerDraft: (key) => set((state) => {
    if (!(key in state.answerDrafts)) return state;
    const answerDrafts = { ...state.answerDrafts };
    delete answerDrafts[key];
    return { answerDrafts };
  }),
  refresh: () => schedule('', async () => {
    try {
      const { teams, sessions, images, roles, leadSession = false, presetDuty = false } = await api<TeamList & { roles?: TeamRolePreset[] }>('/teams');
      const current = get();
      const sameTeams = same(current.teams, teams);
      const sameSessions = current.sessions.size === sessions.length && sessions.every(id => current.sessions.has(id));
      const sameRoles = same(current.roles, roles);
      if (!sameTeams || !sameSessions || !sameRoles || current.supportsImages !== (images === true) || current.leadSession !== leadSession || current.presetDuty !== presetDuty || current.listFailed || current.listStale) {
        set({ listFailed: false, listStale: false, teams: sameTeams ? current.teams : teams, sessions: sameSessions ? current.sessions : new Set(sessions), supportsImages: images === true, leadSession, presetDuty, roles: sameRoles ? current.roles : roles });
      }
    } catch (error) {
      const unsupported = error instanceof ApiError && error.status === 404;
      const current = get();
      // Release the initial sidebar wait, but keep null until the first real notification baseline.
      const listFailed = !current.teams ? true : current.listFailed;
      // Retry transient failures even after an empty list was confirmed; stop polling once 404 confirms teams are unsupported.
      const listStale = !unsupported;
      if (listFailed !== current.listFailed || listStale !== current.listStale) set({ listFailed, listStale });
      if (unsupported && current.leadSession !== false) set({ leadSession: false });
    }
  }),
  load: id => schedule(id, () => readDetail(id, false)),
  reload: id => schedule(id, () => readDetail(id, true), true),
  loadOlder: id => {
    const active = history.get(id);
    if (active) return active.request;
    const current = get().details[id];
    if (!current?.hasMore || !current.messages.length) return Promise.resolve(false);
    const edits = new Map<number, TeamMessage>();
    const path = `/teams/${encodeURIComponent(id)}?before=${current.messages[0].id}`;
    let invalidated = false;
    const read = async () => {
      // A full reset has no edit list for unloaded messages. Re-read the
      // requested range if its response predates the new snapshot.
      let page: TeamDetail;
      do {
        invalidated = false;
        edits.clear();
        page = await api<TeamDetail>(path, { cache: 'no-store', headers: planHeaders() });
      } while (invalidated);
      const latest = get().details[id];
      if (!latest) return false;
      const first = latest.messages[0]?.id ?? Infinity;
      const questions = latest.questions ?? page.questions;
      // Apply only edits to rows actually on this page. Other changes may
      // belong to even older history, which must remain paginated.
      const rows = page.messages.filter(m => m.id < first).map(m => edits.get(m.id) ?? m);
      const older = syncOlderQuestions(rows, latest.messages, questions);
      const detail = { ...latest, hasMore: page.hasMore, questions, messages: [...older, ...latest.messages] };
      set(state => ({ details: { ...state.details, [id]: detail } }));
      return older.length > 0;
    };
    const request = read().finally(() => history.delete(id));
    history.set(id, { request, edits, invalidate: () => { invalidated = true; } });
    return request;
  },
}));

async function readDetail(id: string, afterWrite: boolean) {
  const seq = nextDetailRequest(id);
  if (afterWrite) detailApplied.set(id, seq - 1);
  const path = `/teams/${encodeURIComponent(id)}`;
  const version = useTeamStore.getState().details[id] && versions.get(id);
  try {
    const data = await api<TeamRead>(path, { cache: 'no-store', headers: planHeaders(version) });
    if (seq <= (detailApplied.get(id) ?? 0)) return;
    let previous = useTeamStore.getState().details[id];
    let detail: TeamDetail;
    if ('delta' in data) {
      detail = applyDelta(previous, data);
      // Never hold up live messages behind a history download. Remember the
      // latest edits for unloaded rows only until that request settles.
      const pending = history.get(id);
      if (pending) {
        const first = previous.messages[0]?.id ?? 0;
        for (const row of data.messages) if (row.id < first) pending.edits.set(row.id, row);
      }
    } else {
      const { version: token, ...full } = data;
      // A restart or expired cursor requires refreshing the whole loaded range,
      // not just the newest 200 messages. Legacy servers retain the old merge.
      if (token && previous) {
        while (full.hasMore) {
          const oldest = previous.messages[0]?.id;
          const before = full.messages[0]?.id;
          if (!oldest || !before || before <= oldest) break;
          const page = await api<TeamDetail>(`${path}?before=${before}`, { cache: 'no-store', headers: planHeaders() });
          if (seq <= (detailApplied.get(id) ?? 0)) return;
          if (!page.messages.length || page.messages[0].id >= before) break;
          full.messages = [...page.messages, ...full.messages];
          full.hasMore = page.hasMore;
          // A manual page may have extended the range during this await.
          previous = useTeamStore.getState().details[id];
        }
        history.get(id)?.invalidate();
      }
      detail = merge(previous, full);
      if (previous) {
        const byId = new Map(previous.messages.map(m => [m.id, m]));
        detail.messages = detail.messages.map(row => {
          const existing = byId.get(row.id);
          return existing && same(existing, row) ? existing : row;
        });
        if (same(previous, detail)) detail = previous;
      }
    }
    detailApplied.set(id, seq);
    if (data.version) versions.set(id, data.version);
    else versions.delete(id);
    for (const reader of detailReaders) reader(id, detail, seq);
    if (previous === detail && !useTeamStore.getState().errors[id]) return;
    useTeamStore.setState(state => ({
      details: { ...state.details, [id]: detail }, errors: { ...state.errors, [id]: '' },
    }));
  } catch (error) {
    if (afterWrite) throw error;
    if (detailRequests.get(id) === seq) {
      useTeamStore.setState(state => ({ errors: { ...state.errors, [id]: (error as Error).message } }));
    }
  }
}
