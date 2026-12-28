import { post } from '@/lib/api';
import { sessionKey, useSessionViewStore } from '@/stores/session-view-store';
import type { SideQuestionResult } from '@shared/types';

const controllers = new Map<string, AbortController>();

export function cancelSideQuestion(serverId: string, threadId: string) {
  const key = sessionKey(serverId, threadId);
  const active = controllers.get(key);
  if (!active) return;
  controllers.delete(key);
  active.abort();
}

export async function askSideQuestion(serverId: string, threadId: string, question: string) {
  const trimmed = question.trim();
  const key = sessionKey(serverId, threadId);
  if (!trimmed || controllers.has(key)) return;
  const store = useSessionViewStore.getState();
  const history = (store.views[key]?.sideChat ?? [])
    .filter((entry): entry is typeof entry & { response: string } => entry.response !== undefined)
    .slice(-20)
    .map(({ question: q, response }) => ({ question: q, response }));
  const entry = { id: `side-${Date.now()}-${Math.random().toString(36).slice(2)}`, question: trimmed };
  const controller = new AbortController();
  controllers.set(key, controller);
  store.update(key, { sideChatAsking: true });
  store.sideChatEntry(key, entry);
  const base = `/servers/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(threadId)}`;
  try {
    const result = await post<SideQuestionResult>(
      `${base}/side-question`,
      { question: trimmed, ...(history.length ? { history } : {}) },
      { signal: controller.signal },
    );
    useSessionViewStore.getState().sideChatEntry(key, {
      ...entry,
      response: result.response,
      fallbackNotice: result.fallbackNotice,
    });
  } catch (error) {
    if (controller.signal.aborted) {
      useSessionViewStore.getState().sideChatEntry(key, { ...entry, cancelled: true });
    } else {
      useSessionViewStore.getState().sideChatEntry(key, { ...entry, error: (error as Error).message });
    }
  } finally {
    if (controllers.get(key) === controller) controllers.delete(key);
    useSessionViewStore.getState().update(key, { sideChatAsking: false });
  }
}
