import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Popover } from 'radix-ui';
import { ArrowUp, CalendarClock, FileText, LoaderCircle, MessageCircleQuestion, Paperclip, SlidersHorizontal, Square, Terminal, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SelectMenu } from '@/components/ui/select-menu';
import { api, ApiError, post, readSnapshot, type Snapshot } from '@/lib/api';
import { clipboardFiles, formatFileSize, readFileBase64, readImages, stageFiles } from '@/lib/image-attachments';
import { IMAGE_TYPES } from '@shared/images';
import { useEvents } from '@/hooks/use-events';
import { useScheduleSupport } from '@/hooks/use-schedule-support';
import { ConversationItems } from './ConversationItems';
import { FolderPicker } from './FolderPicker';
import { SessionMessageInput } from './MessageInput';
import { RenameSessionDialog } from './RenameSessionDialog';
import { SessionHeader } from './SessionHeader';
import { SideChatPanel } from './SideChatPanel';
import { applyDeltas, mergeItems } from './session-items';
import { UsagePopover } from './UsagePopover';
import type { ScheduleTarget } from './SchedulesDialog';
import { ApprovalRequest } from './ApprovalRequest';
import { needsAttention } from '@/lib/attention';
import { pendingMessage, reconcileMessages, simpleMessages } from '@/lib/session';
import { emptyView, sessionKey, useSessionViewStore } from '@/stores/session-view-store';
import { useMonitorStore } from '@/stores/monitor-store';
import type { SessionDetail, Item, ModelOption, ShellResult, SideQuestionResult } from '@shared/types';

const TodoDialog = lazy(() => import('./TodoDialog').then((m) => ({ default: m.TodoDialog })));

const simpleHistoryTarget = 12;
const simpleHistoryPageLimit = 4;

function parseSideCommand(raw: string): { isSide: boolean; question: string } {
  const trimmed = raw.trimStart();
  if (!/^\/btw(?:\s|$)/i.test(trimmed)) return { isSide: false, question: '' };
  return { isSide: true, question: trimmed.slice(4).trim() };
}
export function SessionView({ serverId, threadId, serverName, initialError, headerTarget, visible, onSchedule, onFork, onContinue }: {
  serverId: string; threadId: string; serverName: string; initialError: string;
  headerTarget: HTMLElement | null; visible: boolean;
  onSchedule: (target: ScheduleTarget) => void;
  // Both resolve after navigating away; a rejection keeps this conversation open with the error.
  onFork: () => Promise<void>;
  onContinue: (cwd: string) => Promise<void>;
}) {
  const base = `/servers/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(threadId)}`;
  const key = sessionKey(serverId, threadId);
  const { model, effort, serviceTier, busy, shellRuns, sideChatOpen, sideChatDraft, sideChat, pending, images, attachedFiles, isShell, isBtwCommand, hasInput } = useSessionViewStore(useShallow(state => {
    const view = state.views[key] ?? emptyView;
    const text = view.text.trim();
    const isShell = text.startsWith('!');
    const isBtwCommand = parseSideCommand(view.text).isSide;
    return { model: view.model, effort: view.effort, serviceTier: view.serviceTier, busy: view.busy, shellRuns: view.shellRuns,
      sideChatOpen: view.sideChatOpen, sideChatDraft: view.sideChatDraft, sideChat: view.sideChat,
      pending: view.pending, images: view.images, attachedFiles: view.attachedFiles,
      isShell, isBtwCommand, hasInput: isShell ? !!text.slice(1).trim() : !!text };
  }));
  const hasAttachments = images.length > 0 || attachedFiles.length > 0;
  const simpleMode = useMonitorStore(state => state.simpleMode);
  const saved = useSessionViewStore.getState().views[key] ?? emptyView;
  const update = useSessionViewStore((state) => state.update);
  const draftText = () => useSessionViewStore.getState().views[key]?.text ?? '';
  const setEffort = (effort: string) => update(key, { effort });
  const setBusy = (busy: boolean) => update(key, { busy });
  const [detail, setDetail] = useState<SessionDetail | null>(() => saved.detail ? { ...saved.detail, requests: [] } : null);
  const capabilities = detail?.capabilities;
  const supportsSideQuestion = !!capabilities?.sideQuestion;
  const isSide = supportsSideQuestion && isBtwCommand;
  const [sideAsking, setSideAsking] = useState(false);
  const sideAbort = useRef<AbortController | null>(null);
  const sideInput = useRef<HTMLTextAreaElement>(null);
  const displayRename = detail?.renameScope === 'display';
  const canRename = capabilities?.rename !== false || displayRename;
  const runningInputBlocked = !!detail?.turnId && capabilities?.steer === false;
  const [error, setError] = useState(initialError);
  const [refreshError, setRefreshError] = useState('');
  const bannerError = error || refreshError;
  const [offline, setOffline] = useState(!!saved.detail);
  const [directoryError, setDirectoryError] = useState('');
  const timeline = useMemo(() => reconcileMessages(detail?.items ?? [], pending), [detail?.items, pending]);
  const visibleItems = useMemo(() => simpleMode && detail ? simpleMessages({ ...detail, items: timeline.items }) : timeline.items,
    [detail, timeline, simpleMode]);
  useLayoutEffect(() => {
    if (!detail || timeline.pending.length === pending.length || useSessionViewStore.getState().views[key]?.pending !== pending) return;
    // Keep the native ID at the original send position even if a reply arrived first.
    const local = new Set(timeline.pending.map(message => message.item));
    const items = timeline.items.filter(item => !local.has(item));
    if (items.some((item, i) => item !== detail.items[i])) {
      setDetail(previous => previous?.items === detail.items ? { ...previous, items } : previous);
    }
    update(key, { pending: timeline.pending });
  }, [detail, key, pending, timeline, update]);
  const showWorking = simpleMode && !offline && detail?.session.state === 'running' &&
    !needsAttention(detail.session) && detail.requests.length === 0;
  const supportsSchedules = useScheduleSupport(base, !!detail && !offline);
  const [historyLoad, setHistoryLoad] = useState<'prefill' | 'older' | null>(null);
  const [prefilledHistory, setPrefilledHistory] = useState<{ version?: string } | null>(null);
  const loadingOlder = historyLoad !== null;
  const shouldPrefill = simpleMode && !!detail?.nextCursor &&
    (!prefilledHistory || prefilledHistory.version !== detail.historyVersion) &&
    (visibleItems?.length ?? 0) < simpleHistoryTarget;
  const [historyError, setHistoryError] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [renameError, setRenameError] = useState('');
  const [showDetails, setShowDetails] = useState(false);
  const [handoff, setHandoff] = useState<{ busy?: 'fork' | 'continue'; error?: string }>({});
  const startHandoff = async (kind: 'fork' | 'continue', run: () => Promise<void>) => {
    if (handoff.busy) return;
    setHandoff({ busy: kind });
    try { await run(); setHandoff({}); setShowDetails(false); }
    catch (error) { setHandoff({ error: (error as Error).message }); }
  };
  const [showTodos, setShowTodos] = useState(false);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelError, setModelError] = useState('');
  const [modelRevision, setModelRevision] = useState(0);
  const [loadingModels, setLoadingModels] = useState(true);
  const viewport = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const messageInput = useRef<HTMLTextAreaElement>(null);
  const focusAfterPaste = useRef(false);
  const lastScrollTop = useRef(0);
  const olderPending = useRef(false);
  const prepend = useRef<{ anchor?: HTMLElement; offset: number; top: number; height: number } | null>(null);
  const follow = useRef(saved.follow);
  const latestDetail = useRef(detail);
  const snapshot = useRef<Snapshot<SessionDetail> | undefined>(undefined);
  useEffect(() => { latestDetail.current = detail; }, [detail]);
  useLayoutEffect(() => {
    const node = viewport.current;
    const cached = useSessionViewStore.getState().views[key];
    if (node && cached) { node.scrollTop = cached.scrollTop; lastScrollTop.current = node.scrollTop; }
    return () => update(key, { detail: latestDetail.current, scrollTop: lastScrollTop.current, follow: follow.current });
  }, [key, update]);
  useLayoutEffect(() => {
    // A mobile sidebar hides the pane without unmounting it. Hidden elements report scrollTop = 0.
    if (visible && viewport.current) viewport.current.scrollTop = lastScrollTop.current;
  }, [visible]);
  const alive = useRef(true);
  const revision = useRef(0);
  const refreshing = useRef(false);
  const initialRead = useRef<Promise<void> | undefined>(undefined);
  const eventTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingDeltas = useRef(new Map<string, string>());
  const deltaFrame = useRef(0);
  const flushDeltas = useCallback(() => {
    if (deltaFrame.current) {
      cancelAnimationFrame(deltaFrame.current);
      deltaFrame.current = 0;
    }
    if (!pendingDeltas.current.size) return;
    const batch = pendingDeltas.current;
    pendingDeltas.current = new Map();
    setDetail((previous) => {
      if (!previous) return previous;
      const items = applyDeltas(previous.items, batch);
      return items === previous.items ? previous : { ...previous, items };
    });
  }, []);
  const draftModel = detail?.turnId ? '' : model;
  const selectedModel = models.find((option) => option.id === (draftModel || detail?.session.model));
  const tiers = selectedModel?.serviceTiers ?? [];
  const speedOptions = tiers.length ? [
    ...(!tiers.some(tier => tier.id === 'default') ? [{ value: 'default', label: 'Standard' }] : []),
    ...tiers.map(tier => ({ value: tier.id, label: tier.name, description: tier.description })),
  ] : [];
  const currentTier = detail?.session.serviceTier ?? selectedModel?.defaultServiceTier ?? 'default';
  const modelDefault = selectedModel?.defaultServiceTier ?? 'default';
  const compatibleTier = speedOptions.some(option => option.value === currentTier);
  const speedOverride = speedOptions.some(option => option.value === serviceTier) ? serviceTier
    : draftModel && selectedModel?.serviceTiers && currentTier !== 'default' && !compatibleTier ? modelDefault : undefined;
  const displayedTier = (!detail?.turnId && speedOverride) || currentTier;
  const efforts = selectedModel?.efforts ?? [];
  const selectedEffort = efforts.some((option) => option.id === effort) ? effort : '';
  const defaultEffort = draftModel ? selectedModel?.defaultEffort : detail?.session.effort;
  const effortOverride = selectedEffort || (model && efforts.some((option) => option.id === defaultEffort) ? defaultEffort : undefined);
  const modelsReady = !!detail && !offline;
  useEffect(() => {
    if (!modelsReady) return;
    const controller = new AbortController();
    setLoadingModels(true); setModelError('');
    void api<{ models: ModelOption[] }>(`/servers/${encodeURIComponent(serverId)}/models?session=${encodeURIComponent(threadId)}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setModels(result.models); })
      .catch((e: Error) => { if (!controller.signal.aborted) setModelError(e.message); })
      .finally(() => { if (!controller.signal.aborted) setLoadingModels(false); });
    return () => controller.abort();
  }, [serverId, threadId, modelRevision, modelsReady]);
  // ACP effort choices belong to the active native model, so those tools switch immediately instead of on send.
  const switchesModel = !!capabilities?.selectModel;
  const setModel = (next: string) => {
    if (!switchesModel || !next) { update(key, { model: next, effort: '', serviceTier: '' }); return; }
    setLoadingModels(true); setError('');
    void post<{ models: ModelOption[] }>(`${base}/model`, { model: next })
      .then(async (result) => {
        if (!alive.current) return;
        setModels(result.models); update(key, { model: '', effort: '', serviceTier: '' }); await refresh();
      })
      .catch((e: Error) => { if (alive.current) setError(`Model not changed. ${e.message}`); })
      .finally(() => { if (alive.current) setLoadingModels(false); });
  };
  const refresh = useCallback(async () => {
    const current = ++revision.current;
    refreshing.current = true;
    const startingItems = latestDetail.current?.items;
    try {
      const next = await readSnapshot(base, snapshot.current);
      if (!alive.current || current !== revision.current) return;
      setOffline(false);
      setDirectoryError('');
      setRefreshError('');
      // An unchanged HTTP page has nothing to merge, even if newer WebSocket items are already visible.
      if (next === snapshot.current) return;
      snapshot.current = next;
      const data = next.data;
      flushDeltas();
      setDetail((previous) => {
        const sameHistory = previous?.historyVersion === data.historyVersion;
        // HTTP can arrive after newer live output. Reconcile only items unchanged since this read began.
        let items = data.items;
        if (sameHistory && previous && previous.items !== startingItems) {
          const before = new Map(startingItems?.map(item => [item.id, item]));
          const current = new Map(previous.items.map(item => [item.id, item]));
          items = items.map(item => {
            const latest = current.get(item.id);
            return latest && latest !== before.get(item.id) ? latest : item;
          });
        }
        return { ...data, items: mergeItems(sameHistory ? previous?.items ?? [] : [], items),
          nextCursor: previous && sameHistory ? previous.nextCursor : data.nextCursor };
      });
    } catch (e) {
      if (alive.current && current === revision.current) {
        if (e instanceof ApiError && e.status === 409) setDirectoryError(previous => previous || e.message);
        else setRefreshError((e as Error).message);
        setOffline(true);
      }
    }
    finally { if (current === revision.current) refreshing.current = false; }
  }, [base, flushDeltas]);
  async function recoverSession(cwd: string) {
    setBusy(true);
    try {
      await post(`${base}/recover`, { cwd });
      if (alive.current) { setError(''); await refresh(); }
    } catch (e) {
      if (alive.current) {
        if (e instanceof ApiError && e.status === 409) setDirectoryError(e.message);
        else setError((e as Error).message);
      }
    } finally { setBusy(false); }
  }
  useEffect(() => {
    alive.current = true;
    initialRead.current = refresh();
    const timer = setInterval(() => { if (!refreshing.current && !document.hidden) void refresh(); }, 5000);
    const onVisibility = () => { if (!document.hidden && !refreshing.current) void refresh(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive.current = false;
      sideAbort.current?.abort();
      sideAbort.current = null;
      refreshing.current = false;
      initialRead.current = undefined;
      if (deltaFrame.current) { cancelAnimationFrame(deltaFrame.current); deltaFrame.current = 0; }
      pendingDeltas.current.clear();
      clearInterval(timer); clearTimeout(eventTimer.current);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refresh]);
  useEvents((event) => {
    if (event.type === 'connected') {
      const first = initialRead.current;
      initialRead.current = undefined;
      if (!first) { void refresh(); return; }
      // Revalidate the gap before subscription using the first response’s ETag.
      // Waiting for that response avoids downloading two full copies on slow links.
      const revisionAtOpen = revision.current;
      void first.then(() => { if (alive.current && revision.current === revisionAtOpen) void refresh(); });
      return;
    }
    if (event.serverId && event.serverId !== serverId) return;
    if (event.threadId && event.threadId !== threadId) return;
    if (event.type === 'disconnected') { flushDeltas(); initialRead.current = undefined; setOffline(true); return; }
    if (event.type === 'delta' && event.itemId) {
      const chunk = event.delta ?? '';
      if (!chunk) return;
      const map = pendingDeltas.current;
      map.set(event.itemId, (map.get(event.itemId) ?? '') + chunk);
      if (!deltaFrame.current) deltaFrame.current = requestAnimationFrame(flushDeltas);
      return;
    }
    flushDeltas();
    if (event.type === 'item' && event.item) setDetail((previous) => previous ? { ...previous, items: mergeItems(previous.items, [event.item!]) } : previous);
    else {
      clearTimeout(eventTimer.current);
      eventTimer.current = setTimeout(() => void refresh(), 150);
    }
  });
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !visible || !node.clientHeight) return;
    if (prepend.current) {
      const { anchor, offset, top, height } = prepend.current;
      // Keep the visible message fixed even if streaming also changed content below it.
      if (anchor?.isConnected) node.scrollTop += anchor.getBoundingClientRect().top - offset;
      else node.scrollTop = top + node.scrollHeight - height;
      prepend.current = null; olderPending.current = false;
    } else if (follow.current) node.scrollTop = node.scrollHeight;
    else return;
    lastScrollTop.current = node.scrollTop;
  }, [detail, pending, shellRuns, visible, simpleMode]);
  const supportsImages = capabilities?.images !== false;
  const canAttach = !!detail?.session.canInput && !offline;
  const attach = useCallback(async (files: File[]) => {
    const draft = useSessionViewStore.getState().views[key] ?? emptyView;
    if (!files.length || draft.busy || !canAttach) return;
    const imageFiles = supportsImages ? files.filter((file) => IMAGE_TYPES.includes(file.type)) : [];
    const otherFiles = supportsImages ? files.filter((file) => !IMAGE_TYPES.includes(file.type)) : files;
    update(key, { busy: true }); setError('');
    try {
      const nextImages = imageFiles.length ? [...draft.images, ...await readImages(imageFiles, draft.images)] : draft.images;
      const nextFiles = otherFiles.length ? [...draft.attachedFiles, ...stageFiles(otherFiles, draft.attachedFiles)] : draft.attachedFiles;
      update(key, { images: nextImages, attachedFiles: nextFiles });
    }
    catch (e) { if (alive.current) setError((e as Error).message); }
    finally { update(key, { busy: false }); }
  }, [key, canAttach, supportsImages, update]);
  useLayoutEffect(() => {
    if (visible && !busy && focusAfterPaste.current) {
      focusAfterPaste.current = false;
      if (!document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) {
        messageInput.current?.focus({ preventScroll: true });
      }
    }
  }, [visible, busy]);
  useEffect(() => {
    const paste = (event: ClipboardEvent) => {
      if (!visible || event.defaultPrevented || !event.clipboardData || !canAttach || useSessionViewStore.getState().views[key]?.busy) return;
      const target = event.target instanceof Element ? event.target : null;
      // Leave other editors and dialogs alone; ordinary text keeps the browser's normal paste behavior.
      if (target?.closest('#session-sidebar, #session-tools, [role="dialog"], [role="alertdialog"]') || document.querySelector('[role="dialog"][data-state="open"]')) return;
      if (target?.closest('input, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]') && target !== messageInput.current) return;
      const files = clipboardFiles(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      focusAfterPaste.current = true;
      void attach(files);
    };
    document.addEventListener('paste', paste);
    return () => document.removeEventListener('paste', paste);
  }, [attach, canAttach, key, visible]);
  const cancelSideQuestion = useCallback(() => {
    sideAbort.current?.abort();
    sideAbort.current = null;
  }, []);
  const askSideQuestion = useCallback(async (question: string) => {
    const trimmed = question.trim();
    if (!trimmed || sideAbort.current || offline || !detail?.session.canInput) return;
    const history = (useSessionViewStore.getState().views[key]?.sideChat ?? [])
      .filter((entry): entry is typeof entry & { response: string } => entry.response !== undefined)
      .slice(-20)
      .map(({ question: q, response }) => ({ question: q, response }));
    const entry = { id: `side-${Date.now()}-${Math.random().toString(36).slice(2)}`, question: trimmed };
    const record = useSessionViewStore.getState().sideChatEntry;
    const controller = new AbortController();
    sideAbort.current = controller;
    setSideAsking(true);
    update(key, { sideChatOpen: true });
    record(key, entry);
    try {
      const result = await post<SideQuestionResult>(
        `${base}/side-question`,
        { question: trimmed, ...(history.length ? { history } : {}) },
        { signal: controller.signal },
      );
      record(key, { ...entry, response: result.response, fallbackNotice: result.fallbackNotice });
    } catch (e) {
      if (controller.signal.aborted) record(key, { ...entry, cancelled: true });
      else record(key, { ...entry, error: (e as Error).message });
    } finally {
      if (sideAbort.current === controller) sideAbort.current = null;
      if (alive.current) setSideAsking(false);
    }
  }, [base, detail?.session.canInput, key, offline, update]);
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draftText();
    const isShell = text.trimStart().startsWith('!');
    const command = isShell ? text.trimStart().slice(1).trim() : '';
    const side = supportsSideQuestion ? parseSideCommand(text) : { isSide: false, question: '' };
    if (side.isSide) {
      if (hasAttachments || offline || !detail?.session.canInput || sideAsking) return;
      update(key, { text: '', sideChatOpen: true });
      if (side.question) void askSideQuestion(side.question);
      else requestAnimationFrame(() => sideInput.current?.focus());
      return;
    }
    if ((!text.trim() && !hasAttachments) || (isShell && (!command || hasAttachments)) ||
      (!isShell && runningInputBlocked) || useSessionViewStore.getState().views[key]?.busy || offline || !detail?.session.canInput) return;
    setBusy(true); setError('');
    if (isShell) {
      const run = { id: `shell-${Date.now()}-${Math.random().toString(36).slice(2)}`, command, afterItemId: detail?.items.at(-1)?.id };
      const record = useSessionViewStore.getState().shellRun;
      follow.current = true; record(key, run); update(key, { text: '' });
      try { record(key, { ...run, result: await post<ShellResult>(`${base}/shell`, { command }) }); }
      catch (e) { record(key, { ...run, error: `${(e as Error).message}. Check the command before running it again.` }); }
      finally { setBusy(false); }
      return;
    }
    let promptText = text;
    if (attachedFiles.length) {
      const uploaded: { path: string; name: string }[] = [];
      try {
        for (const entry of attachedFiles) {
          const data = await readFileBase64(entry.file);
          const result = await post<{ path: string; name: string }>(`${base}/files/upload`, { name: entry.name, data });
          uploaded.push(result);
        }
      } catch (e) {
        if (alive.current) setError((e as Error).message);
        setBusy(false);
        return;
      }
      const list = uploaded.map((item) => `- ${item.path} (${item.name})`).join('\n');
      promptText = text.trim() ? `${text}\n\nAttached files:\n${list}` : `Attached files:\n${list}`;
    }
    const urls = images.length ? images.map(image => image.url) : undefined;
    const message = pendingMessage(promptText, urls, detail.items.at(-1)?.id);
    follow.current = true;
    update(key, { text: '', images: [], attachedFiles: [], pending: [...pending, message] });
    try {
      await post(`${base}/input`, { text: promptText, images: urls,
        turnId: detail?.turnId, ...(!detail?.turnId && model ? { model } : {}),
        ...(!detail?.turnId && effortOverride ? { effort: effortOverride } : {}),
        ...(!detail?.turnId && speedOverride ? { serviceTier: speedOverride } : {}) });
      update(key, { model: '', effort: '', serviceTier: '' });
    } catch (e) {
      const current = useSessionViewStore.getState().views[key].pending;
      const remaining = current.filter(entry => entry.item !== message.item);
      if (remaining.length < current.length) update(key, { text, images, attachedFiles, pending: remaining });
      setError((e as Error).message);
    } finally {
      await refresh();
      setBusy(false);
    }
  }
  async function stop() {
    if (!detail?.turnId) return;
    setBusy(true); setError('');
    try { await post(`${base}/interrupt`, { turnId: detail.turnId }); await refresh(); }
    catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  async function saveName(value: string | null) {
    if (value === '' || savingName || offline) return;
    setSavingName(true); setRenameError('');
    try {
      await post(`${base}/rename`, { name: value });
      if (value !== null) setDetail((previous) => previous ? { ...previous, session: { ...previous.session, name: value } } : previous);
      setRenaming(false);
      void useMonitorStore.getState().refresh();
      await refresh();
    } catch (e) { setRenameError((e as Error).message); }
    finally { setSavingName(false); }
  }
  const older = useCallback(async (prefill = false) => {
    const history = latestDetail.current;
    if (!history?.nextCursor || olderPending.current || offline) return;
    olderPending.current = true;
    if (prefill) setPrefilledHistory({ version: history.historyVersion });
    else follow.current = false;
    setHistoryLoad(prefill ? 'prefill' : 'older'); setHistoryError('');

    const seen = new Set<string>();
    const visibleIds = new Set(simpleMode ? simpleMessages(history).map(item => item.id) : []);
    const target = prefill ? simpleHistoryTarget : visibleIds.size + 1;
    const limit = simpleMode ? simpleHistoryPageLimit : 1;
    let cursor: string | null = history.nextCursor;
    let items: Item[] = [];
    const sameHistory = () => alive.current && latestDetail.current?.historyVersion === history.historyVersion;
    try {
      for (let count = 0; cursor && count < limit; count++) {
        seen.add(cursor);
        const page: SessionDetail = await api<SessionDetail>(`${base}?cursor=${encodeURIComponent(cursor)}`);
        if (!sameHistory()) return;
        if (page.historyVersion !== history.historyVersion) {
          items = [];
          cursor = history.nextCursor;
          await refresh();
          return;
        }
        items = mergeItems(page.items, items);
        cursor = page.nextCursor ?? null;
        if (cursor && seen.has(cursor)) throw new Error('History did not advance. Try loading earlier messages again.');
        if (!simpleMode) break;
        for (const item of simpleMessages(page)) visibleIds.add(item.id);
        if (visibleIds.size >= target) break;
      }
    } catch (e) {
      if (sameHistory()) setHistoryError((e as Error).message);
    } finally {
      if (sameHistory() && (items.length || cursor !== history.nextCursor)) {
        const node = viewport.current;
        if (node?.clientHeight && !follow.current) {
          const edge = node.getBoundingClientRect().top;
          const anchor = [...node.querySelectorAll<HTMLElement>('[data-message-id]')].find(item => item.getBoundingClientRect().bottom > edge);
          prepend.current = { anchor, offset: anchor?.getBoundingClientRect().top ?? 0, top: node.scrollTop, height: node.scrollHeight };
        }
        setDetail(previous => previous && previous.historyVersion === history.historyVersion
          ? { ...previous, items: mergeItems(items, previous.items), nextCursor: cursor } : previous);
      }
      if (!prepend.current) olderPending.current = false;
      if (alive.current) setHistoryLoad(null);
    }
  }, [base, offline, refresh, simpleMode]);
  useEffect(() => {
    if (!shouldPrefill || !visible || offline || loadingOlder || historyError) return;
    const frame = requestAnimationFrame(() => void older(true));
    return () => cancelAnimationFrame(frame);
  }, [shouldPrefill, visible, offline, loadingOlder, historyError, older]);
  const effortPicker = capabilities?.effort !== false && <SelectMenu aria-label="Reasoning effort" value={detail?.turnId ? '' : selectedEffort} side="top"
    className="h-7 w-auto max-w-full px-2 text-xs" onValueChange={setEffort}
    disabled={busy || offline || !detail?.session.canInput || !!detail?.turnId || loadingModels || !!modelError || !efforts.length}
    title={detail?.turnId ? 'Change reasoning effort after this turn finishes' : 'Reasoning effort for your next message'}
    options={[{ value: '', label: defaultEffort ? `${draftModel ? 'Default' : 'Current'}: ${defaultEffort}` : 'Model default' },
      ...efforts.map(({ id, description }) => ({ value: id, title: description,
        label: id === 'xhigh' ? 'Extra high' : id.charAt(0).toUpperCase() + id.slice(1) }))]} />;
  return <main className="flex h-full min-h-0 flex-col">
    <SessionHeader
      target={headerTarget} open={showDetails} onOpenChange={setShowDetails}
      detail={detail} offline={offline} serverName={serverName} sessionKeyValue={key}
      canRename={canRename} savingName={savingName} handoff={handoff}
      onFork={() => void startHandoff('fork', onFork)}
      onContinue={() => void startHandoff('continue', () => onContinue(detail!.session.cwd))}
      onOpenTodos={() => { setShowDetails(false); setShowTodos(true); }}
      onOpenRename={() => { setName(detail!.session.name); setRenameError(''); setShowDetails(false); setRenaming(true); }}
    />
    <div role="region" aria-label="Conversation" className="min-h-0 flex-1 overflow-y-auto [contain:layout_style]" ref={viewport} onLoadCapture={event => {
      // Diagrams and images can finish sizing after the message was committed.
      const node = event.currentTarget;
      if (event.target instanceof HTMLImageElement && follow.current && visible && node.clientHeight) {
        node.scrollTop = node.scrollHeight;
        lastScrollTop.current = node.scrollTop;
      }
    }} onScroll={() => {
      const node = viewport.current;
      if (!node || !visible || !node.clientHeight) return;
      // Ignore scroll events from our own positioning; they must not turn follow back on.
      if (Math.abs(node.scrollTop - lastScrollTop.current) < 1) return;
      const scrollingUp = node.scrollTop < lastScrollTop.current;
      const enteredTop = lastScrollTop.current > 48 && node.scrollTop <= 48;
      lastScrollTop.current = node.scrollTop;
      follow.current = !scrollingUp && node.scrollHeight - node.scrollTop - node.clientHeight < 100;
      // One request per entry, not per scroll tick. Failed pages require explicit retry.
      if (scrollingUp && enteredTop && !historyError && !shouldPrefill) void older();
    }}><div data-simple-mode={simpleMode} className="mx-auto max-w-3xl px-4 py-4 sm:px-6">
      {detail?.nextCursor && (!simpleMode || historyError || ((!shouldPrefill || offline) && historyLoad !== 'prefill')) &&
        <div className="text-center"><Button variant="ghost" size="sm" className="transition-none disabled:opacity-100"
        aria-busy={loadingOlder} disabled={loadingOlder || offline} onClick={() => void older()}>
        <span className="history-loading-indicator" data-loading={loadingOlder} aria-hidden="true">
          <LoaderCircle className={`size-3.5 ${loadingOlder ? 'motion-safe:animate-spin' : ''}`} />
        </span>Earlier messages</Button>
        {historyError && <p role="alert" className="mt-1 break-words text-xs text-destructive">{historyError}</p>}</div>}
      <ConversationItems items={visibleItems} toolName={detail?.toolName} shellRuns={shellRuns} simpleMode={simpleMode}
        streaming={!offline && (detail?.session.state === 'running' || !!detail?.turnId)} fileEndpoint={`/api${base}/file`} />
      {showWorking &&
        <div role="status" aria-label="AI is working" className="my-3 flex items-center gap-2 px-4 text-xs text-muted-foreground">
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
          <span>Working…</span>
        </div>}
      {!detail && !pending.length && !bannerError && <p className="py-12 text-center text-sm text-muted-foreground">Loading conversation…</p>}
      {detail && !visibleItems?.length && !detail.nextCursor && !showWorking && (simpleMode || !shellRuns.length) && <p className="py-12 text-center text-sm text-muted-foreground">Start with a message below.</p>}
    </div></div>
    <div className="border-t bg-background px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6"><div className="mx-auto max-w-3xl space-y-3">
      {detail?.requests.map((request) => <ApprovalRequest key={request.id} request={request} onAnswer={async (value) => {
        try { await post(`${base}/requests/${encodeURIComponent(request.id)}`, value); } finally { await refresh(); }
      }} />)}
      {bannerError && <div role="alert" className="flex items-start gap-2 text-sm text-destructive"><p className="min-w-0 flex-1 break-words">{bannerError}</p>
        <button className="shrink-0 text-xs underline" onClick={() => { setError(''); setRefreshError(''); }}>Dismiss</button></div>}
      {directoryError && <div className="space-y-2">
        <p role="alert" className="text-sm text-destructive">{directoryError}</p>
        <FolderPicker serverId={serverId} path={detail?.session.cwd ?? ''} recent={[]} disabled={busy}
          onSelect={cwd => void recoverSession(cwd)} />
      </div>}
      {detail && !detail.session.canInput && <p className="text-sm text-muted-foreground">Continue this child session through its parent conversation.</p>}
      {directoryError ? null : isShell ? <p className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground"><Terminal className="size-3.5 shrink-0" />
        <span className="truncate" title={detail?.session.cwd}>Shell · {detail?.session.cwd}</span></p>
        : isSide ? <p className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground"><MessageCircleQuestion className="size-3.5 shrink-0" />
          <span className="truncate">Side question (/btw) · Uses session context without interrupting or changing history</span></p>
        : <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <div className="flex min-w-0 max-w-full items-center gap-2">
          {capabilities?.models !== false && <SelectMenu aria-label="Model" value={draftModel} side="top"
            className="h-7 w-auto max-w-full px-2 text-xs" onValueChange={setModel}
            disabled={busy || offline || !detail?.session.canInput || !!detail?.turnId || loadingModels || !!modelError || !models.length}
            title={detail?.turnId ? 'Change model after this turn finishes' : switchesModel ? 'Switch the session model' : 'Model for your next message'}
            options={[{ value: '', label: models.find((option) => option.id === detail?.session.model)?.name || detail?.session.model || 'Current model' }, ...models
              .filter((option) => option.id !== detail?.session.model)
              .map((option) => ({ value: option.id, label: option.name }))]} />}
          {speedOptions.length ? <Popover.Root>
            <Popover.Trigger asChild>
              <Button variant="outline" size="xs" aria-label="Reasoning settings" className="h-7 shrink-0 font-normal">
                <SlidersHorizontal aria-hidden="true" /><span className="hidden sm:inline">Reasoning</span>
              </Button>
            </Popover.Trigger>
            <Popover.Portal>
              <Popover.Content aria-label="Reasoning settings" side="top" align="center" sideOffset={8} collisionPadding={12}
                className="z-50 w-52 space-y-3 rounded-xl border bg-popover p-3 text-popover-foreground shadow-lg">
                <label className="block space-y-1 text-xs"><span>Reasoning effort</span>{effortPicker}</label>
                <label className="block space-y-1 text-xs"><span>Inference speed</span>
                  <SelectMenu aria-label="Inference speed" value={displayedTier} side="top"
                    className="h-7 w-auto max-w-full px-2 text-xs" onValueChange={(serviceTier) => update(key, { serviceTier })}
                    disabled={busy || offline || !detail?.session.canInput || !!detail?.turnId || loadingModels || !!modelError}
                    title={detail?.turnId ? 'Change inference speed after this turn finishes' : 'Inference speed for your next message'}
                    placeholder={displayedTier} options={speedOptions} />
                </label>
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root> : effortPicker}
          {capabilities?.usage && <UsagePopover serverId={serverId} usage={detail?.usage} />}
          {supportsSideQuestion && <Button type="button" variant={sideChatOpen ? 'secondary' : 'outline'} size="xs"
            aria-label="Side chat" aria-expanded={sideChatOpen} title="Ask an ephemeral side question (/btw) without interrupting this session"
            disabled={offline || !detail?.session.canInput}
            className="h-7 shrink-0 gap-1.5 font-normal"
            onClick={() => {
              const next = !sideChatOpen;
              update(key, { sideChatOpen: next });
              if (next) requestAnimationFrame(() => sideInput.current?.focus());
            }}>
            {sideAsking ? <LoaderCircle aria-hidden="true" className="size-3.5 motion-safe:animate-spin" /> : <MessageCircleQuestion aria-hidden="true" className="size-3.5" />}
            <span className="hidden sm:inline">Side chat</span>
            {sideChat.length > 0 && <span className="tabular-nums text-[11px] text-muted-foreground">{sideChat.length}</span>}
          </Button>}
        </div>
        {modelsReady && modelError ? <span role="status" className="min-w-0 break-words">Models unavailable. {modelError} <button type="button" className="underline" onClick={() => setModelRevision((value) => value + 1)}>Retry models</button></span>
          : runningInputBlocked ? <span>{supportsSideQuestion ? 'Wait for this turn to finish, stop it, or type /btw for a side question.' : 'Wait for this turn to finish, or stop it to send another message.'}</span>
            : detail?.turnId ? <span>Change settings between turns</span> : model || selectedEffort || speedOverride ? <span>Applies to your next message</span> : null}
      </div>}
      {supportsSideQuestion && sideChatOpen && !directoryError && (
        <SideChatPanel
          entries={sideChat}
          draft={sideChatDraft}
          asking={sideAsking}
          disabled={offline || !detail?.session.canInput}
          fileEndpoint={`/api${base}/file`}
          inputRef={sideInput}
          onDraftChange={(value) => update(key, { sideChatDraft: value })}
          onAsk={(question) => void askSideQuestion(question)}
          onCancel={cancelSideQuestion}
          onClear={() => useSessionViewStore.getState().clearSideChat(key)}
          onClose={() => update(key, { sideChatOpen: false })}
        />
      )}
      <form onSubmit={send} className="space-y-2"
        onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
        onDrop={(event) => { event.preventDefault(); void attach(Array.from(event.dataTransfer.files)); }}>
        {hasAttachments && <div aria-label="Attachments" className="flex items-center gap-2 overflow-x-auto py-1">
          {images.map((image) => <div key={image.id} className="relative shrink-0 rounded-lg border bg-muted/30 p-1" title={image.name}>
            <img src={image.url} alt={image.name} className="size-16 rounded object-contain" />
            <button type="button" aria-label={`Remove ${image.name}`} disabled={busy}
              onClick={() => update(key, { images: images.filter((entry) => entry.id !== image.id) })}
              className="absolute right-0 top-0 rounded-full border bg-background p-0.5 shadow-sm focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"><X className="size-3.5" /></button>
          </div>)}
          {attachedFiles.map((entry) => <div key={entry.id} className="flex max-w-52 shrink-0 items-center gap-2 rounded-lg border bg-muted/30 px-2.5 py-2 text-xs" title={entry.name}>
            <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{entry.name}</p>
              <p className="text-[11px] text-muted-foreground tabular-nums">{formatFileSize(entry.size)}</p>
            </div>
            <button type="button" aria-label={`Remove ${entry.name}`} disabled={busy}
              onClick={() => update(key, { attachedFiles: attachedFiles.filter((item) => item.id !== entry.id) })}
              className="shrink-0 rounded-full p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"><X className="size-3.5" /></button>
          </div>)}
        </div>}
        {isShell && hasAttachments && <p role="status" className="text-xs text-muted-foreground">Remove attachments before running a shell command.</p>}
        {isSide && hasAttachments && <p role="status" className="text-xs text-muted-foreground">Remove attachments before asking a side question.</p>}
        <div className="flex items-end gap-2 max-[359px]:gap-1.5">
        <input ref={fileInput} type="file" aria-label="Attachment files" multiple hidden
          onChange={(event) => { void attach(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
        <Button type="button" size="icon-lg" variant="outline" aria-label="Attach files" title="Attach files or images (or paste / drop)"
          disabled={busy || offline || !detail?.session.canInput || isShell || isSide} onClick={() => fileInput.current?.click()}><Paperclip className="size-4" /></Button>
        <SessionMessageInput viewKey={key} ref={messageInput} disabled={busy || !detail?.session.canInput || offline} />
        {supportsSchedules && <Button type="button" variant="outline" size="icon-lg" aria-label="Schedule prompt" title="Schedule prompt"
          disabled={busy || offline || !detail?.session.canInput || isShell || isSide || hasAttachments} onClick={() => {
            if (detail) onSchedule({ serverId, sessionId: threadId, cwd: detail.session.cwd, prompt: draftText(), sessionName: detail.session.name });
          }}><CalendarClock /></Button>}
        {!isShell && !isSide && detail?.turnId && capabilities?.interrupt !== false && <Button type="button" size="icon-lg" variant="outline" aria-label="Stop current turn" disabled={busy || offline} onClick={() => void stop()}><Square className="size-4" /></Button>}
        <Button type="submit" size="icon-lg" aria-label={isShell ? 'Run shell command' : isSide ? 'Ask side question' : detail?.turnId ? 'Send update' : 'Send message'}
          disabled={offline || !detail?.session.canInput || (isSide ? hasAttachments || sideAsking : busy || (isShell ? !hasInput || hasAttachments : runningInputBlocked || !hasInput && !hasAttachments))}>{isShell ? <Terminal /> : isSide ? <MessageCircleQuestion /> : <ArrowUp />}</Button>
        </div>
      </form>
    </div></div>
    {showTodos && <Suspense fallback={null}><TodoDialog path={`${base}/todos`} uploadPath={`${base}/files/upload`} supportsImages={capabilities?.images !== false} waiting={detail?.session.state === 'waiting'} onClose={() => setShowTodos(false)} /></Suspense>}
    <RenameSessionDialog
      open={renaming} onOpenChange={setRenaming} name={name} onNameChange={setName}
      displayRename={displayRename} toolName={detail?.toolName} nativeName={detail?.nativeName}
      saving={savingName} offline={offline} error={renameError} onSave={(value) => void saveName(value)}
    />
  </main>;
}
