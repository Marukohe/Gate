import type { PendingMessage } from '@/lib/session';
import { create } from 'zustand';
import type { SessionDetail, ShellResult } from '@shared/types';
import type { FileAttachment, ImageAttachment } from '@/lib/image-attachments';

export const sessionKey = (serverId: string, threadId: string) => JSON.stringify([serverId, threadId]);
export interface ConversationDraft {
  serverId?: string; directory?: string; text: string; error?: string; busy?: boolean;
  sending?: PendingMessage;
  previousFolder?: { serverId: string; path: string };
}
export const emptyDraft: ConversationDraft = { text: '' };
export interface ShellRun {
  id: string; command: string; afterItemId?: string; result?: ShellResult; error?: string;
}
export interface SideChatEntry {
  id: string;
  question: string;
  response?: string;
  fallbackNotice?: string;
  error?: string;
  cancelled?: boolean;
}
interface ViewState {
  text: string; model: string; effort: string; serviceTier: string; busy: boolean;
  detail: SessionDetail | null; scrollTop: number; follow: boolean;
  shellRuns: ShellRun[];
  sideChatAvailable: boolean;
  sideChatDisabled: boolean;
  sideChatAsking: boolean;
  sideChatDraft: string;
  sideChat: SideChatEntry[];
  pending: PendingMessage[];
  images: ImageAttachment[];
  attachedFiles: FileAttachment[];
  files?: { directory: string; file: string | null; line?: number };
}
export const emptyView: ViewState = {
  text: '', model: '', effort: '', serviceTier: '', busy: false, detail: null, scrollTop: 0, follow: true,
  shellRuns: [], sideChatAvailable: false, sideChatDisabled: false, sideChatAsking: false, sideChatDraft: '', sideChat: [],
  pending: [], images: [], attachedFiles: [],
};
// In-memory only: preserve a visit without writing conversations or drafts into browser storage.
export const useSessionViewStore = create<{
  views: Record<string, ViewState>; update: (key: string, patch: Partial<ViewState>) => void;
  drafts: Record<string, ConversationDraft>; updateDraft: (key: string, patch: Partial<ConversationDraft>) => void;
  clearDraft: (key: string) => void;
  shellRun: (key: string, run: ShellRun) => void;
  sideChatEntry: (key: string, entry: SideChatEntry) => void;
  clearSideChat: (key: string) => void;
}>((set) => ({ views: {}, drafts: {},
  updateDraft: (key, patch) => set((state) => ({
    drafts: { ...state.drafts, [key]: { ...emptyDraft, ...state.drafts[key], ...patch } },
  })),
  clearDraft: (key) => set((state) => {
    const drafts = { ...state.drafts };
    delete drafts[key];
    return { drafts };
  }),
  update: (key, patch) => set((state) => ({
  views: { ...state.views, [key]: { ...emptyView, ...state.views[key], ...patch } },
})), shellRun: (key, run) => set((state) => {
  const view = state.views[key] ?? emptyView;
  const exists = view.shellRuns.some((item) => item.id === run.id);
  return { views: { ...state.views, [key]: { ...view, shellRuns: exists
    ? view.shellRuns.map((item) => item.id === run.id ? run : item) : [...view.shellRuns, run] } } };
}), sideChatEntry: (key, entry) => set((state) => {
  const view = state.views[key] ?? emptyView;
  const exists = view.sideChat.some((item) => item.id === entry.id);
  return { views: { ...state.views, [key]: { ...view, sideChat: exists
    ? view.sideChat.map((item) => item.id === entry.id ? entry : item) : [...view.sideChat, entry] } } };
}), clearSideChat: (key) => set((state) => {
  const view = state.views[key] ?? emptyView;
  return { views: { ...state.views, [key]: { ...view, sideChat: [] } } };
}) }));
