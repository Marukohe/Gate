import { create } from 'zustand';
import { api } from '@/lib/api';
import type { ImageAttachment } from '@/lib/image-attachments';
import type { ModelOption, Session, SessionDetail, TeamDetail, TeamMessage, TeamSummary } from '@shared/types';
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
const nextDetailRequest = (id: string) => {
  const seq = (detailRequests.get(id) ?? 0) + 1;
  detailRequests.set(id, seq);
  return seq;
};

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

export const useTeamStore = create<{
  teams: TeamSummary[] | null;
  // Session keys the teams work in.
  sessions: Set<string>;
  supportsImages: boolean;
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
  teams: null, sessions: new Set(), supportsImages: false, details: {}, errors: {}, drafts: {}, answerDrafts: {},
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
  refresh: async () => {
    try {
      const { teams, sessions, images } = await api<{ teams: TeamSummary[]; sessions: string[]; images?: boolean }>('/teams');
      set({ teams, sessions: new Set(sessions), supportsImages: images === true });
    } catch { /* Keep the last list; the monitor reports connection errors. */ }
  },
  load: async (id) => {
    const seq = nextDetailRequest(id);
    try {
      const detail = await api<TeamDetail>(`/teams/${encodeURIComponent(id)}`, { cache: 'no-store' });
      if (seq <= (detailApplied.get(id) ?? 0)) return;
      detailApplied.set(id, seq);
      set((state) => ({ details: { ...state.details, [id]: merge(state.details[id], detail) }, errors: { ...state.errors, [id]: '' } }));
    } catch (error) {
      if (detailRequests.get(id) === seq) set((state) => ({ errors: { ...state.errors, [id]: (error as Error).message } }));
    }
  },
  reload: async (id) => {
    const seq = nextDetailRequest(id);
    // Any detail request started before this post-write reload cannot overwrite newer state.
    detailApplied.set(id, Math.max(detailApplied.get(id) ?? 0, seq - 1));
    const detail = await api<TeamDetail>(`/teams/${encodeURIComponent(id)}`, { cache: 'no-store' });
    if (seq <= (detailApplied.get(id) ?? 0)) return;
    detailApplied.set(id, seq);
    set((state) => ({ details: { ...state.details, [id]: merge(state.details[id], detail) }, errors: { ...state.errors, [id]: '' } }));
  },
  loadOlder: async (id) => {
    const current = get().details[id];
    if (!current?.hasMore || !current.messages.length) return false;
    const page = await api<TeamDetail>(`/teams/${encodeURIComponent(id)}?before=${current.messages[0].id}`, { cache: 'no-store' });
    let added = 0;
    set((state) => {
      const latest = state.details[id];
      if (!latest) return state;
      const first = latest.messages[0]?.id ?? Infinity;
      const openQuestions = latest.questions ?? page.questions;
      const older = syncOlderQuestions(page.messages.filter((message) => message.id < first), latest.messages, openQuestions);
      added = older.length;
      return { details: { ...state.details, [id]: { ...latest, hasMore: page.hasMore,
        ...(latest.questions === undefined && page.questions !== undefined ? { questions: page.questions } : {}),
        messages: [...older, ...latest.messages] } } };
    });
    return added > 0;
  },
}));
