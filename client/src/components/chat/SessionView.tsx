import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { flushSync } from 'react-dom';
import { useShallow } from 'zustand/react/shallow';
import { ArrowUp, CalendarClock, FileText, LoaderCircle, MessageCircleQuestion, Paperclip, Square, Terminal, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { SelectMenu } from '@/components/ui/select-menu';
import { api, ApiError, post, readSnapshot, type Snapshot } from '@/lib/api';
import { clipboardFiles, formatFileSize, readFileBase64, readImages, stageFiles } from '@/lib/image-attachments';
import { IMAGE_TYPES } from '@shared/images';
import { useEvents } from '@/hooks/use-events';
import { useScheduleSupport } from '@/hooks/use-schedule-support';
import { ConversationItems } from './ConversationItems';
import { simpleRowCount, simpleTurns } from './simple-turns';
import type { UpdateControls } from './SimpleTurnRows';
import { FolderPicker } from './FolderPicker';
import { ComposerSettings } from './ComposerSettings';
import { SessionMessageInput } from './MessageInput';
import { RenameSessionDialog } from './RenameSessionDialog';
import { SessionHeader } from './SessionHeader';
import { applyDeltas, mergeItems, withShellRuns } from './session-items';
import { UsagePopover } from './UsagePopover';
import type { ScheduleTarget } from './SchedulesDialog';
import { SignInNotice } from './SignInNotice';
import { SignInContext } from './sign-in-context';
import { signedOut, withoutSignInEchoes } from '@/lib/sign-in';
import { useToolLogin } from '@/hooks/use-tool-login';
import { ApprovalRequest } from './ApprovalRequest';
import { needsAttention } from '@/lib/attention';
import { pendingMessage, reconcileMessages, simpleMessages } from '@/lib/session';
import { emptyView, sessionKey, useSessionViewStore, type ScrollAnchor } from '@/stores/session-view-store';
import { useMonitorStore } from '@/stores/monitor-store';
import { useTeamStore } from '@/stores/team-store';
import type { SessionDetail, Item, ModelOption, ShellResult } from '@shared/types';

const TodoDialog = lazy(() => import('./TodoDialog').then((m) => ({ default: m.TodoDialog })));

const simpleHistoryTarget = 12;
const simpleHistoryPageLimit = 4;
const streamFlushIntervalMs = 65;
const anchorRestorePageLimit = 20;

interface PendingAnchorRestore {
  anchor?: ScrollAnchor;
  scrollTop: number;
}

// A disclosure occupies the last tool's place in the history. Use its real
// ID for restoration, including when the cached history has been evicted.
const messageSelector = '[data-message-id]:not([hidden] *), [data-update-for]';
const blockSelector = 'p, h1, h2, h3, h4, h5, h6, li, pre, tr, blockquote, .katex-display';
const anchorId = (el: HTMLElement) => el.dataset.messageId ?? el.dataset.updateFor;

function findVisibleBlock(anchorEl: HTMLElement, edge: number): { index: number; el: HTMLElement } | undefined {
  const blocks = anchorEl.querySelectorAll<HTMLElement>(blockSelector);
  let found: { index: number; el: HTMLElement } | undefined;
  for (let index = 0; index < blocks.length; index++) {
    const el = blocks[index];
    const rect = el.getBoundingClientRect();
    if (!rect.height || rect.bottom <= edge + 1) continue;
    if (!found) found = { index, el };
    else if (found.el.contains(el)) found = { index, el };
    else break;
  }
  return found;
}

function captureScrollAnchor(node: HTMLElement | null, historyVersion?: string): ScrollAnchor | undefined {
  if (!node || !node.clientHeight) return undefined;
  const edge = node.getBoundingClientRect().top;
  const items = node.querySelectorAll<HTMLElement>(messageSelector);
  if (!items.length) return undefined;
  let lo = 0;
  let hi = items.length - 1;
  let match = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (items[mid].getBoundingClientRect().bottom > edge + 1) {
      match = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (match < 0) return undefined;
  const el = items[match];
  const itemId = anchorId(el);
  if (!itemId) return undefined;
  const block = findVisibleBlock(el, edge);
  return {
    itemId,
    offset: el.getBoundingClientRect().top - edge,
    ...(block ? { blockIndex: block.index, blockOffset: block.el.getBoundingClientRect().top - edge } : {}),
    historyVersion,
  };
}

function findMessageElement(node: HTMLElement, itemId: string): HTMLElement | undefined {
  for (const el of node.querySelectorAll<HTMLElement>('[data-message-id], [data-update-for]')) {
    if (anchorId(el) !== itemId) continue;
    if (el.closest('.simple-update[hidden]')) return el.closest('.simple-turn')?.querySelector<HTMLButtonElement>('.simple-toggle') ?? undefined;
    return el;
  }
  return undefined;
}

function restoreModeAnchor(node: HTMLElement, anchor: ScrollAnchor, items: { id: string }[], place: UpdateControls['place']) {
  let target = findMessageElement(node, anchor.itemId);
  let offset = anchor.offset;
  if (!target) {
    // A tool, shell result or context summary disappeared. Prefer the following message on a tie.
    const index = items.findIndex(item => item.id === anchor.itemId);
    if (index < 0) return;
    const rows = new Map(Array.from(node.querySelectorAll<HTMLElement>(messageSelector), el => [anchorId(el), el]));
    for (let distance = 1; !target && distance < items.length; distance++) {
      target = rows.get(items[index + distance]?.id) ?? rows.get(items[index - distance]?.id);
    }
    if (!target) return;
    offset = 0;
  }
  // A shorter bubble may no longer contain the original offset.
  const top = node.getBoundingClientRect().top + (offset <= -target.getBoundingClientRect().height ? 0 : offset);
  if (target.matches('.simple-toggle')) place(target, top);
  else node.scrollTop += target.getBoundingClientRect().top - top;
}

function parseSideCommand(raw: string): { isSide: boolean; question: string } {
  const trimmed = raw.trimStart();
  if (!/^\/btw(?:\s|$)/i.test(trimmed)) return { isSide: false, question: '' };
  return { isSide: true, question: trimmed.slice(4).trim() };
}
export function SessionView({ serverId, threadId, serverName, initialError, headerTarget, visible, onSchedule, onOpenSideChat, onFork, onContinue, onStartTeam }: {
  serverId: string; threadId: string; serverName: string; initialError: string;
  headerTarget: HTMLElement | null; visible: boolean;
  onSchedule: (target: ScheduleTarget) => void;
  onOpenSideChat: (question?: string) => void;
  // Both resolve after navigating away; a rejection keeps this conversation open with the error.
  onFork: () => Promise<void>;
  onContinue: (cwd: string) => Promise<void>;
  onStartTeam?: () => void;
}) {
  const base = `/servers/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(threadId)}`;
  const key = sessionKey(serverId, threadId);
  const { model, effort, serviceTier, busy, shellRuns, sideChatAsking, interrupted, pending, images, attachedFiles, isShell, isBtwCommand, hasInput, signInError, signedIn, returnedTurn } = useSessionViewStore(useShallow(state => {
    const view = state.views[key] ?? emptyView;
    const text = view.text.trim();
    const isShell = text.startsWith('!');
    const isBtwCommand = parseSideCommand(view.text).isSide;
    return { model: view.model, effort: view.effort, serviceTier: view.serviceTier, busy: view.busy, shellRuns: view.shellRuns,
      sideChatAsking: view.sideChatAsking, interrupted: view.interrupted,
      pending: view.pending, images: view.images, attachedFiles: view.attachedFiles,
      signInError: view.signInError, signedIn: !!view.signedIn, returnedTurn: view.returnedTurn,
      isShell, isBtwCommand, hasInput: isShell ? !!text.slice(1).trim() : !!text };
  }));
  const hasAttachments = images.length > 0 || attachedFiles.length > 0;
  const waitForMode = useMonitorStore(state => !state.modeReady && !state.hasRememberedMode);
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
  const displayRename = detail?.renameScope === 'display';
  const canRename = capabilities?.rename !== false || displayRename;
  const runningInputBlocked = !!detail?.session.compacting || (!!detail?.turnId && capabilities?.steer === false);
  const [error, setError] = useState(initialError);
  const [refreshError, setRefreshError] = useState('');
  const bannerError = error || refreshError;
  const [offline, setOffline] = useState(!!saved.detail);
  const [directoryError, setDirectoryError] = useState('');
  const timeline = useMemo(() => reconcileMessages(detail?.items ?? [], pending), [detail?.items, pending]);
  const shownItems = useMemo(() => withoutSignInEchoes(timeline.items), [timeline.items]);
  const lastItem = timeline.items.at(-1);
  const failedTurn = lastItem && signedOut(lastItem) ? lastItem.id : undefined;
  useEffect(() => {
    if (!detail) return;
    const view = useSessionViewStore.getState().views[key] ?? emptyView;
    if (failedTurn) {
      if (returnedTurn === failedTurn) return;
      // The message comes back once, and never over something the user has written since.
      const items = timeline.items;
      const text = view.sent?.text ?? items.filter((item) => item.kind === 'user').at(-1)?.text ?? '';
      const free = !view.text && !view.images.length && !view.attachedFiles.length;
      update(key, { returnedTurn: failedTurn, signedIn: false, signInError: undefined, sent: undefined, ...(free && { text, images: view.sent?.images ?? [], attachedFiles: view.sent?.attachedFiles ?? [] }) });
    } else if (view.sent && lastItem?.kind === 'assistant' && detail.session.state === 'idle') update(key, { sent: undefined });
  }, [detail, failedTurn, returnedTurn, key, lastItem, timeline, update]);
  const login = useToolLogin(serverId, (status) => { if (status?.signedIn) update(key, { signedIn: true }); });
  const { open: openLogin, checking: checkingLogin } = login;
  const signInState = useMemo(() => ({ toolName: detail?.toolName ?? 'The tool', serverName, signedIn, checking: checkingLogin, open: openLogin, current: failedTurn }),
    [detail?.toolName, serverName, signedIn, checkingLogin, openLogin, failedTurn]);
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const turns = useMemo(() => {
    if (!simpleMode || waitForMode) return undefined;
    const state = detail?.turnId || detail?.requests.length || detail?.session.attentionReason
      ? 'waiting' : detail?.session.state ?? 'unknown';
    return simpleTurns(shownItems, detail?.toolName, state, !!detail?.nextCursor, interrupted);
  }, [detail, shownItems, simpleMode, waitForMode, interrupted]);
  // An error is sometimes only reported as session state. Remember it when
  // the next prompt changes that state, just as for a local Stop.
  const errorItem = detail?.session.state === 'error' ? detail.items.at(-1)?.id : undefined;
  useEffect(() => {
    if (errorItem && !interrupted?.has(errorItem)) update(key, { interrupted: new Set(interrupted).add(errorItem) });
  }, [errorItem, interrupted, key, update]);
  const visibleCount = turns ? simpleRowCount(turns, opened) : shownItems.length;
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
  const supportsSchedules = useScheduleSupport(base, !offline);
  const [historyLoad, setHistoryLoad] = useState<'prefill' | 'older' | null>(null);
  const [prefilledHistory, setPrefilledHistory] = useState<{ version?: string } | null>(null);
  const loadingOlder = historyLoad !== null;
  const shouldPrefill = !waitForMode && simpleMode && !!detail?.nextCursor &&
    (!prefilledHistory || prefilledHistory.version !== detail.historyVersion) &&
    visibleCount < simpleHistoryTarget;
  // A short first page cannot scroll to offset a prepend. Align its tail with
  // the bottom from the first frame and keep it there through the history fill.
  const alignTail = shouldPrefill || (simpleMode && prefilledHistory && prefilledHistory.version === detail?.historyVersion);
  const [historyError, setHistoryError] = useState('');
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState('');
  const [savingName, setSavingName] = useState(false);
  const [renameError, setRenameError] = useState('');
  const [showDetails, setShowDetails] = useState(false);
  const [handoff, setHandoff] = useState<{ busy?: 'fork' | 'continue'; error?: string }>({});
  const handoffBusy = useRef(false);
  const startHandoff = useCallback(async (kind: 'fork' | 'continue', run: () => Promise<void>) => {
    if (handoffBusy.current) return;
    handoffBusy.current = true;
    setHandoff({ busy: kind });
    try { await run(); setHandoff({}); setShowDetails(false); }
    catch (error) { setHandoff({ error: (error as Error).message }); }
    finally { handoffBusy.current = false; }
  }, []);
  // The Gate may have been updated or replaced since the last look.
  useEffect(() => { if (showDetails && !useTeamStore.getState().leadSession) void useTeamStore.getState().refresh(); }, [showDetails]);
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
  const lastViewportWidth = useRef(0);
  const renderedMode = useRef(simpleMode);
  const lastScrollAnchor = useRef<ScrollAnchor | undefined>(saved.scrollAnchor);
  const [restoringAnchor, setRestoringAnchor] = useState<PendingAnchorRestore | null>(() => {
    if (saved.follow) return null;
    if (!saved.detail) return saved.scrollAnchor || saved.scrollTop > 0 ? { anchor: saved.scrollAnchor, scrollTop: saved.scrollTop } : null;
    // Resume an interrupted older-page restore when the cached detail still lacks the saved anchor item.
    if (saved.scrollAnchor && !saved.detail.items.some((item) => item.id === saved.scrollAnchor!.itemId)) {
      return { anchor: saved.scrollAnchor, scrollTop: saved.scrollTop };
    }
    return null;
  });
  const pendingRestore = useRef<PendingAnchorRestore | null>(restoringAnchor);
  const cancelAnchorRestore = useCallback(() => {
    if (pendingRestore.current) {
      pendingRestore.current = null;
      setRestoringAnchor(null);
    }
    lastScrollAnchor.current = undefined;
  }, []);
  const anchorRestoreInFlight = useRef(false);
  const olderPending = useRef(false);
  const historyContent = useRef<HTMLDivElement>(null);
  const prefillHeight = useRef<number | null>(null);
  const prepend = useRef<{ anchor?: HTMLElement; offset: number; top: number; height: number } | null>(null);
  const follow = useRef(saved.follow);
  const latestDetail = useRef(detail);
  const clearSpace = useCallback(() => {
    historyContent.current?.style.removeProperty('padding-bottom');
  }, []);
  const controls = useMemo<UpdateControls>(() => {
    // Keep the clicked control or the just-finished answer fixed, even when
    // the shorter transcript can no longer scroll far enough on its own.
    function place(row: HTMLElement, top: number) {
      const node = viewport.current;
      const content = historyContent.current;
      if (!node?.clientHeight || !content || !row.isConnected) return;
      clearSpace();
      const target = node.scrollTop + row.getBoundingClientRect().top - top;
      const extra = Math.ceil(target + node.clientHeight - node.scrollHeight);
      if (extra > 0) content.style.paddingBottom = `calc(1rem + ${extra}px)`;
      node.scrollTop = target;
      // The completion snapshot can also contain the last chunk of text.
      // Do not pull its first line off screen by following the new bottom.
      if (node.scrollHeight - node.clientHeight - node.scrollTop > 1) follow.current = false;
      lastScrollTop.current = node.scrollTop;
      if (!follow.current) lastScrollAnchor.current = captureScrollAnchor(node, latestDetail.current?.historyVersion);
    }
    return {
      following: () => follow.current,
      place,
      toggle(id, button) {
        const top = button?.getBoundingClientRect().top;
        follow.current = false;
        flushSync(() => setOpened(previous => {
          const next = new Set(previous);
          if (button && next.has(id)) next.delete(id); else next.add(id);
          return next;
        }));
        if (button && top !== undefined) place(button, top);
      },
    };
  }, [clearSpace]);
  useEffect(() => {
    if (!simpleMode) return;
    // WebKit can select a find result without first dispatching beforematch.
    const revealSelection = () => {
      const match = document.getSelection()?.anchorNode?.parentElement?.closest<HTMLElement>('.simple-update[hidden]');
      if (!match || !viewport.current?.contains(match)) return;
      const id = match.closest('.simple-turn')?.querySelector<HTMLElement>('.simple-toggle')?.dataset.updateFor;
      if (id) controls.toggle(id);
    };
    document.addEventListener('selectionchange', revealSelection);
    return () => document.removeEventListener('selectionchange', revealSelection);
  }, [simpleMode, controls]);
  const snapshot = useRef<Snapshot<SessionDetail> | undefined>(undefined);
  useEffect(() => { latestDetail.current = detail; }, [detail]);
  const sideChatDisabled = offline || !detail?.session.canInput || !!detail.session.compacting;
  useEffect(() => {
    update(key, { sideChatAvailable: supportsSideQuestion, sideChatDisabled });
  }, [key, sideChatDisabled, supportsSideQuestion, update]);
  const syncViewportWidth = useCallback((node: HTMLElement | null) => {
    if (!node || !node.clientWidth || !node.clientHeight) return;
    const width = node.clientWidth;
    const previous = lastViewportWidth.current;
    lastViewportWidth.current = width;
    if (!previous || width === previous || pendingRestore.current) return;
    if (follow.current) {
      node.scrollTop = node.scrollHeight;
      lastScrollTop.current = node.scrollTop;
      return;
    }
    const anchor = lastScrollAnchor.current;
    if (!anchor) return;
    const anchorEl = findMessageElement(node, anchor.itemId);
    if (!anchorEl) return;
    const blockEl = anchor.blockIndex !== undefined ? anchorEl.querySelectorAll<HTMLElement>(blockSelector)[anchor.blockIndex] : undefined;
    const targetEl = blockEl ?? anchorEl;
    const rawOffset = blockEl && anchor.blockOffset !== undefined ? anchor.blockOffset : anchor.offset;
    const edge = node.getBoundingClientRect().top;
    const offset = rawOffset <= -targetEl.getBoundingClientRect().height ? 0 : rawOffset;
    const delta = targetEl.getBoundingClientRect().top - (edge + offset);
    if (Math.abs(delta) >= 0.5) node.scrollTop += delta;
    lastScrollTop.current = node.scrollTop;
  }, []);
  useLayoutEffect(() => {
    const node = viewport.current;
    const cached = useSessionViewStore.getState().views[key];
    if (node && cached && !pendingRestore.current) {
      node.scrollTop = cached.scrollTop;
      lastScrollTop.current = node.scrollTop;
      if (!follow.current && !lastScrollAnchor.current) {
        lastScrollAnchor.current = captureScrollAnchor(node, latestDetail.current?.historyVersion);
      }
    }
    if (node?.clientWidth) lastViewportWidth.current = node.clientWidth;
    return () => update(key, {
      detail: latestDetail.current,
      scrollTop: pendingRestore.current?.scrollTop ?? lastScrollTop.current,
      scrollAnchor: follow.current
        ? undefined
        : (pendingRestore.current?.anchor ?? captureScrollAnchor(node, latestDetail.current?.historyVersion) ?? lastScrollAnchor.current),
      follow: follow.current,
    });
  }, [key, update]);
  useLayoutEffect(() => {
    // A mobile sidebar hides the pane without unmounting it. Hidden elements report scrollTop = 0.
    if (visible && viewport.current) {
      viewport.current.scrollTop = lastScrollTop.current;
      syncViewportWidth(viewport.current);
    }
  }, [visible, syncViewportWidth]);
  useEffect(() => {
    const node = viewport.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { syncViewportWidth(node); });
    observer.observe(node);
    return () => observer.disconnect();
  }, [syncViewportWidth]);
  const alive = useRef(true);
  const revision = useRef(0);
  const refreshing = useRef(false);
  const staleWhileHidden = useRef(false);
  const liveUpdateSeq = useRef(0);
  const itemLiveSeq = useRef(new Map<string, number>());
  const initialRead = useRef<Promise<void> | undefined>(undefined);
  const eventTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pendingDeltas = useRef(new Map<string, string>());
  const deltaFrame = useRef(0);
  const deltaTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastDeltaFlush = useRef(0);
  const flushDeltas = useCallback(() => {
    if (deltaTimer.current) {
      clearTimeout(deltaTimer.current);
      deltaTimer.current = undefined;
    }
    if (deltaFrame.current) {
      cancelAnimationFrame(deltaFrame.current);
      deltaFrame.current = 0;
    }
    if (!pendingDeltas.current.size) return;
    lastDeltaFlush.current = performance.now();
    const batch = pendingDeltas.current;
    pendingDeltas.current = new Map();
    setDetail((previous) => {
      if (!previous) return previous;
      const items = applyDeltas(previous.items, batch);
      return items === previous.items ? previous : { ...previous, items };
    });
  }, []);
  const scheduleDeltaFlush = useCallback(() => {
    if (document.hidden || deltaFrame.current || deltaTimer.current) return;
    const elapsed = performance.now() - lastDeltaFlush.current;
    if (elapsed >= streamFlushIntervalMs) {
      deltaFrame.current = requestAnimationFrame(flushDeltas);
    } else {
      deltaTimer.current = setTimeout(() => {
        deltaTimer.current = undefined;
        if (!document.hidden && !deltaFrame.current) deltaFrame.current = requestAnimationFrame(flushDeltas);
      }, streamFlushIntervalMs - elapsed);
    }
  }, [flushDeltas]);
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
  // The catalog determines both the model label and the reasoning control.
  // Keep the row's height while the first lookup is pending, without blocking input.
  const waitForModels = loadingModels && !models.length && !modelRevision && !modelError && !refreshError;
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
    staleWhileHidden.current = false;
    const startSeq = liveUpdateSeq.current;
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
        // HTTP can arrive after newer live output. Reconcile only items updated via live WS events after this read began.
        let items = data.items;
        if (sameHistory && previous && liveUpdateSeq.current > startSeq) {
          const currentItems = new Map(previous.items.map(item => [item.id, item]));
          items = items.map(item => {
            if ((itemLiveSeq.current.get(item.id) ?? 0) <= startSeq) return item;
            return currentItems.get(item.id) ?? item;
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
    finally {
      if (current === revision.current) {
        refreshing.current = false;
        if (alive.current && !document.hidden && staleWhileHidden.current) {
          staleWhileHidden.current = false;
          void refresh();
        }
      }
    }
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
    const onVisibility = () => {
      if (document.hidden) return;
      flushDeltas();
      if (refreshing.current) staleWhileHidden.current = true;
      else void refresh();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive.current = false;
      refreshing.current = false;
      initialRead.current = undefined;
      if (deltaTimer.current) { clearTimeout(deltaTimer.current); deltaTimer.current = undefined; }
      if (deltaFrame.current) { cancelAnimationFrame(deltaFrame.current); deltaFrame.current = 0; }
      pendingDeltas.current.clear();
      clearInterval(timer); clearTimeout(eventTimer.current);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [refresh, flushDeltas]);
  useEvents((event) => {
    if (event.type === 'connected') {
      const first = initialRead.current;
      initialRead.current = undefined;
      if (document.hidden) { staleWhileHidden.current = true; return; }
      if (!first) { void refresh(); return; }
      // Revalidate the gap before subscription using the first response’s ETag.
      // Waiting for that response avoids downloading two full copies on slow links.
      const revisionAtOpen = revision.current;
      void first.then(() => { if (alive.current && !document.hidden && revision.current === revisionAtOpen) void refresh(); });
      return;
    }
    if (event.serverId && event.serverId !== serverId) return;
    if (event.threadId && event.threadId !== threadId) return;
    if (event.type === 'disconnected') { flushDeltas(); initialRead.current = undefined; setOffline(true); return; }
    if (event.type === 'delta' && event.itemId) {
      const chunk = event.delta ?? '';
      if (!chunk) return;
      itemLiveSeq.current.set(event.itemId, ++liveUpdateSeq.current);
      const map = pendingDeltas.current;
      map.set(event.itemId, (map.get(event.itemId) ?? '') + chunk);
      scheduleDeltaFlush();
      return;
    }
    flushDeltas();
    if (event.type === 'item' && event.item) {
      itemLiveSeq.current.set(event.item.id, ++liveUpdateSeq.current);
      setDetail((previous) => previous ? { ...previous, items: mergeItems(previous.items, [event.item!]) } : previous);
    } else if (document.hidden) {
      staleWhileHidden.current = true;
    } else {
      clearTimeout(eventTimer.current);
      eventTimer.current = setTimeout(() => { if (!document.hidden) void refresh(); }, 150);
    }
  });
  useLayoutEffect(() => {
    const node = viewport.current;
    if (!node || !visible || !node.clientHeight) return;
    const modeChanged = renderedMode.current !== simpleMode;
    renderedMode.current = simpleMode;
    if (modeChanged) clearSpace();
    if (prefillHeight.current !== null && historyContent.current) {
      // scrollTop rounds to pixels. Keep the height added above the viewport integral
      // so a background history fill cannot nudge the last message by a fraction.
      const content = historyContent.current;
      const added = Math.max(node.clientHeight, content.getBoundingClientRect().height) - prefillHeight.current;
      content.style.marginTop = `${Math.round(added) - added}px`;
      prefillHeight.current = null;
    }
    if (prepend.current) {
      const { anchor, offset, top, height } = prepend.current;
      // Keep the visible message fixed even if streaming also changed content below it.
      const id = anchor && anchorId(anchor);
      const target = id ? findMessageElement(node, id) : undefined;
      if (target) node.scrollTop += target.getBoundingClientRect().top - offset;
      else node.scrollTop = top + node.scrollHeight - height;
      prepend.current = null; olderPending.current = false;
      if (!follow.current) lastScrollAnchor.current = captureScrollAnchor(node, detail?.historyVersion) ?? lastScrollAnchor.current;
    } else if (pendingRestore.current && detail) {
      const target = pendingRestore.current;
      if (target.anchor) {
        const anchorEl = findMessageElement(node, target.anchor.itemId);
        if (anchorEl) {
          const edge = node.getBoundingClientRect().top;
          node.scrollTop += anchorEl.getBoundingClientRect().top - (edge + target.anchor.offset);
          lastScrollTop.current = node.scrollTop;
          lastScrollAnchor.current = captureScrollAnchor(node, detail.historyVersion) ?? target.anchor;
          pendingRestore.current = null;
          setRestoringAnchor(null);
          return;
        }
        const versionMatches = !target.anchor.historyVersion || !detail.historyVersion || target.anchor.historyVersion === detail.historyVersion;
        const alreadyLoaded = detail.items.some((item) => item.id === target.anchor!.itemId);
        if (!alreadyLoaded && versionMatches && detail.nextCursor && !refreshError) {
          // Wait for earlier history pages containing the saved anchor item before restoring scroll.
          return;
        }
      }
      node.scrollTop = target.scrollTop;
      lastScrollTop.current = node.scrollTop;
      lastScrollAnchor.current = captureScrollAnchor(node, detail.historyVersion) ?? lastScrollAnchor.current;
      pendingRestore.current = null;
      setRestoringAnchor(null);
      return;
    } else if (follow.current) node.scrollTop = node.scrollHeight;
    else if (modeChanged && lastScrollAnchor.current) {
      // Keep the original anchor until the user scrolls, even if this mode hides it.
      const anchor = lastScrollAnchor.current;
      restoreModeAnchor(node, anchor, withShellRuns(shownItems, shellRuns), controls.place);
      lastScrollAnchor.current = anchor;
    } else return;
    lastScrollTop.current = node.scrollTop;
  }, [detail, pending, shellRuns, visible, simpleMode, offline, refreshError, restoringAnchor, waitForMode, shownItems, clearSpace, controls]);
  useEffect(() => {
    const target = restoringAnchor?.anchor;
    if (!target || !detail || !visible || offline || anchorRestoreInFlight.current) return;
    if (detail.items.some((item) => item.id === target.itemId)) return;
    if (target.historyVersion && detail.historyVersion && target.historyVersion !== detail.historyVersion) return;
    if (!detail.nextCursor) return;
    anchorRestoreInFlight.current = true;
    const historyVersion = detail.historyVersion;
    const targetId = target.itemId;
    const seen = new Set<string>();
    void (async () => {
      let cursor: string | null = detail.nextCursor;
      let items: Item[] = [];
      let found = false;
      try {
        for (let count = 0; cursor && !found && count < anchorRestorePageLimit; count++) {
          if (!alive.current || pendingRestore.current?.anchor?.itemId !== targetId) return;
          if (seen.has(cursor)) break;
          seen.add(cursor);
          const page = await api<SessionDetail>(`${base}?cursor=${encodeURIComponent(cursor)}`);
          if (!alive.current || pendingRestore.current?.anchor?.itemId !== targetId) return;
          if (latestDetail.current?.historyVersion !== historyVersion) return;
          if (page.historyVersion !== historyVersion) {
            pendingRestore.current = null;
            setRestoringAnchor(null);
            await refresh();
            return;
          }
          items = mergeItems(page.items, items);
          cursor = page.nextCursor ?? null;
          if (page.items.some((item) => item.id === targetId)) found = true;
        }
        if (!alive.current || pendingRestore.current?.anchor?.itemId !== targetId) return;
        if (items.length || cursor !== detail.nextCursor) {
          setDetail((previous) => previous && previous.historyVersion === historyVersion
            ? { ...previous, items: mergeItems(items, previous.items), nextCursor: cursor }
            : previous);
        }
        if (!found) {
          const fallback: PendingAnchorRestore = { scrollTop: pendingRestore.current.scrollTop };
          pendingRestore.current = fallback;
          setRestoringAnchor(fallback);
        }
      } catch {
        if (alive.current && pendingRestore.current?.anchor?.itemId === targetId) {
          const fallback: PendingAnchorRestore = { scrollTop: pendingRestore.current.scrollTop };
          pendingRestore.current = fallback;
          setRestoringAnchor(fallback);
        }
      } finally {
        anchorRestoreInFlight.current = false;
      }
    })();
  }, [restoringAnchor, detail, visible, offline, base, refresh]);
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
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const text = draftText();
    const isShell = text.trimStart().startsWith('!');
    const command = isShell ? text.trimStart().slice(1).trim() : '';
    const side = supportsSideQuestion ? parseSideCommand(text) : { isSide: false, question: '' };
    if (side.isSide) {
      if (hasAttachments || sideChatDisabled || sideChatAsking) return;
      update(key, { text: '' });
      onOpenSideChat(side.question || undefined);
      return;
    }
    if ((!text.trim() && !hasAttachments) || (isShell && (!command || hasAttachments)) ||
      (!isShell && runningInputBlocked) || useSessionViewStore.getState().views[key]?.busy || offline || !detail?.session.canInput) return;
    setBusy(true); setError('');
    if (isShell) {
      const run = { id: `shell-${Date.now()}-${Math.random().toString(36).slice(2)}`, command, afterItemId: detail?.items.at(-1)?.id };
      const record = useSessionViewStore.getState().shellRun;
      cancelAnchorRestore(); follow.current = true; record(key, run); update(key, { text: '' });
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
    cancelAnchorRestore();
    follow.current = true;
    clearSpace();
    update(key, { text: '', images: [], attachedFiles: [], pending: [...pending, message], signInError: undefined, signedIn: false, sent: { text, images, attachedFiles } });
    try {
      await post(`${base}/input`, { text: promptText, images: urls,
        turnId: detail?.turnId, ...(!detail?.turnId && model ? { model } : {}),
        ...(!detail?.turnId && effortOverride ? { effort: effortOverride } : {}),
        ...(!detail?.turnId && speedOverride ? { serviceTier: speedOverride } : {}) });
      update(key, { model: '', effort: '', serviceTier: '' });
    } catch (e) {
      update(key, { sent: undefined });
      const current = useSessionViewStore.getState().views[key].pending;
      const remaining = current.filter(entry => entry.item !== message.item);
      if (remaining.length < current.length) update(key, { text, images, attachedFiles, pending: remaining });
      if (e instanceof ApiError && signedOut(e.body)) update(key, { signInError: e.message });
      else setError((e as Error).message);
    } finally {
      await refresh();
      setBusy(false);
    }
  }
  async function stop() {
    if (!detail?.turnId) return;
    setBusy(true); setError('');
    // Some tools return to idle without an interruption notice.
    const last = detail.items.at(-1);
    if (last) update(key, { interrupted: new Set(interrupted).add(last.id) });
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
    if (!history?.nextCursor || olderPending.current || anchorRestoreInFlight.current || offline) return;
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
        if (prefill) {
          const turns = simpleTurns(mergeItems(items, history.items), history.toolName, history.session.state, !!cursor, interrupted);
          if (simpleRowCount(turns, opened) >= target) break;
        } else {
          for (const item of simpleMessages(page)) visibleIds.add(item.id);
          if (visibleIds.size >= target) break;
        }
      }
    } catch (e) {
      if (sameHistory()) setHistoryError((e as Error).message);
    } finally {
      if (sameHistory() && (items.length || cursor !== history.nextCursor)) {
        const node = viewport.current;
        if (prefill && follow.current && node?.clientHeight && historyContent.current) {
          prefillHeight.current = Math.max(node.clientHeight, historyContent.current.getBoundingClientRect().height);
        }
        if (node?.clientHeight && !follow.current) {
          const edge = node.getBoundingClientRect().top;
          const anchor = [...node.querySelectorAll<HTMLElement>(messageSelector)].find(item => item.getBoundingClientRect().bottom > edge);
          prepend.current = { anchor, offset: anchor?.getBoundingClientRect().top ?? 0, top: node.scrollTop, height: node.scrollHeight };
        }
        setDetail(previous => previous && previous.historyVersion === history.historyVersion
          ? { ...previous, items: mergeItems(items, previous.items), nextCursor: cursor } : previous);
      }
      if (!prepend.current) olderPending.current = false;
      if (alive.current) setHistoryLoad(null);
    }
  }, [base, offline, refresh, simpleMode, opened, interrupted]);
  useEffect(() => {
    if (!shouldPrefill || !visible || offline || loadingOlder || historyError || restoringAnchor) return;
    const frame = requestAnimationFrame(() => void older(true));
    return () => cancelAnimationFrame(frame);
  }, [shouldPrefill, visible, offline, loadingOlder, historyError, restoringAnchor, older]);
  const effortPicker = capabilities?.effort !== false && <SelectMenu aria-label="Reasoning effort" value={detail?.turnId ? '' : selectedEffort} side="top"
    onValueChange={setEffort}
    disabled={busy || offline || !detail?.session.canInput || !!detail?.turnId || loadingModels || !!modelError || !efforts.length}
    title={detail?.turnId ? 'Change reasoning effort after this turn finishes' : 'Reasoning effort for your next message'}
    options={[{ value: '', label: defaultEffort ? `${draftModel ? 'Default' : 'Current'}: ${defaultEffort}` : 'Model default' },
      ...efforts.map(({ id, description }) => ({ value: id, title: description,
        label: id === 'xhigh' ? 'Extra high' : id.charAt(0).toUpperCase() + id.slice(1) }))]} />;
  const currentModel = models.find((option) => option.id === detail?.session.model)?.name || detail?.session.model || 'Current model';
  const modelPicker = capabilities?.models !== false && <SelectMenu aria-label="Model" value={draftModel} side="top" onValueChange={setModel}
    disabled={busy || offline || !detail?.session.canInput || !!detail?.turnId || loadingModels || !!modelError || !models.length}
    title={detail?.turnId ? 'Change model after this turn finishes' : switchesModel ? 'Switch the session model' : 'Model for your next message'}
    options={[{ value: '', label: currentModel }, ...models
      .filter((option) => option.id !== detail?.session.model)
      .map((option) => ({ value: option.id, label: option.name }))]} />;
  const speedPicker = speedOptions.length > 0 && <SelectMenu aria-label="Inference speed" value={displayedTier} side="top"
    onValueChange={(serviceTier) => update(key, { serviceTier })}
    disabled={busy || offline || !detail?.session.canInput || !!detail?.turnId || loadingModels || !!modelError}
    title={detail?.turnId ? 'Change inference speed after this turn finishes' : 'Inference speed for your next message'}
    placeholder={displayedTier} options={speedOptions} />;
  // Only what keeps a message from being sent, or the models from being chosen, takes a line of its own.
  const composerNote = isShell || isSide || directoryError ? null
    : modelsReady && modelError ? <span role="status">Models unavailable. {modelError} <button type="button" className="underline" onClick={() => setModelRevision((value) => value + 1)}>Retry models</button></span>
    : detail?.session.compacting ? 'Wait for context compaction to finish.'
    : runningInputBlocked ? supportsSideQuestion ? 'Wait for this turn to finish, stop it, or type /btw for a side question.' : 'Wait for this turn to finish, or stop it to send another message.'
    : null;
  const handleFork = useCallback(() => void startHandoff('fork', onFork), [startHandoff, onFork]);
  const handleContinue = useCallback(() => void startHandoff('continue', () => onContinue(latestDetail.current!.session.cwd)), [startHandoff, onContinue]);
  const handleOpenTodos = useCallback(() => { setShowDetails(false); setShowTodos(true); }, []);
  const handleOpenRename = useCallback(() => {
    setName(latestDetail.current!.session.name);
    setRenameError('');
    setShowDetails(false);
    setRenaming(true);
  }, []);
  return <main className="flex h-full min-h-0 flex-col">
    <SessionHeader
      target={headerTarget} open={showDetails} onOpenChange={setShowDetails}
      detail={detail} offline={offline} serverName={serverName} sessionKeyValue={key}
      canRename={canRename} savingName={savingName} handoff={handoff}
      onFork={handleFork}
      onContinue={handleContinue}
      onStartTeam={onStartTeam}
      onOpenTodos={handleOpenTodos}
      onOpenRename={handleOpenRename}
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
      // Width changes (e.g. opening a right panel) reflow messages; restore the anchor instead of treating reflow as user scroll.
      if (lastViewportWidth.current && node.clientWidth !== lastViewportWidth.current) {
        syncViewportWidth(node);
        return;
      }
      // Ignore scroll events from our own positioning; they must not turn follow back on.
      if (Math.abs(node.scrollTop - lastScrollTop.current) < 1) return;
      if (pendingRestore.current) {
        pendingRestore.current = null;
        setRestoringAnchor(null);
      }
      const scrollingUp = node.scrollTop < lastScrollTop.current;
      if (scrollingUp && historyContent.current?.style.paddingBottom &&
        node.scrollHeight - node.scrollTop - node.clientHeight > parseFloat(getComputedStyle(historyContent.current).paddingBottom)) clearSpace();
      const enteredTop = lastScrollTop.current > 48 && node.scrollTop <= 48;
      lastScrollTop.current = node.scrollTop;
      follow.current = !scrollingUp && node.scrollHeight - node.scrollTop - node.clientHeight < 100;
      lastScrollAnchor.current = follow.current ? undefined : captureScrollAnchor(node, latestDetail.current?.historyVersion) ?? lastScrollAnchor.current;
      // One request per entry, not per scroll tick. Failed pages require explicit retry.
      if (scrollingUp && enteredTop && !historyError && !shouldPrefill) void older();
    }}>
    {(!detail || waitForMode) && !pending.length && !bannerError && <p className="py-12 text-center text-sm text-muted-foreground">Loading conversation…</p>}
    <div className={alignTail ? 'flex min-h-full flex-col justify-end' : undefined}>
    <div ref={historyContent} hidden={waitForMode} data-simple-mode={simpleMode} className="mx-auto w-full max-w-3xl shrink-0 px-4 py-4 sm:px-6">
      {detail?.nextCursor && (!simpleMode || historyError || ((!shouldPrefill || offline) && historyLoad !== 'prefill')) &&
        <div className="text-center"><Button variant="ghost" size="sm" className="transition-none disabled:opacity-100"
        aria-busy={loadingOlder} disabled={loadingOlder || offline} onClick={() => void older()}>
        <span className="history-loading-indicator" data-loading={loadingOlder} aria-hidden="true">
          <LoaderCircle className={`size-3.5 ${loadingOlder ? 'motion-safe:animate-spin' : ''}`} />
        </span>Earlier messages</Button>
        {historyError && <p role="alert" className="mt-1 break-words text-xs text-destructive">{historyError}</p>}</div>}
      <SignInContext value={signInState}><ConversationItems items={waitForMode ? undefined : shownItems} toolName={detail?.toolName} shellRuns={shellRuns}
        turns={turns} opened={opened} controls={controls}
        streaming={!offline && (detail?.session.state === 'running' || !!detail?.turnId)} fileEndpoint={`/api${base}/file`} />
      {signInError && !failedTurn && <SignInNotice text={signInError} />}</SignInContext>
      {showWorking &&
        <div role="status" aria-label="AI is working" className="my-3 flex items-center gap-2 px-4 text-xs text-muted-foreground">
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin motion-safe:[animation-timing-function:steps(8)]" />
          <span>Working…</span>
        </div>}
      {detail && !visibleCount && !detail.nextCursor && !showWorking && (simpleMode || !shellRuns.length) && <p className="py-12 text-center text-sm text-muted-foreground">Start with a message below.</p>}
    </div></div></div>
    <div className={`bg-background px-4 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6 ${detail?.requests.length ? 'chat-asking' : ''}`}><div className="mx-auto max-w-3xl space-y-2">
      {!!detail?.requests.length && <div className="chat-questions">{detail.requests.map((request) => <ApprovalRequest key={request.id} request={request} onAnswer={async (value) => {
        try { await post(`${base}/requests/${encodeURIComponent(request.id)}`, value); } finally { await refresh(); }
      }} />)}</div>}
      {bannerError && <div role="alert" className="flex items-start gap-2 text-sm text-destructive"><p className="min-w-0 flex-1 break-words">{bannerError}</p>
        <button className="shrink-0 text-xs underline" onClick={() => { setError(''); setRefreshError(''); }}>Dismiss</button></div>}
      {directoryError && <div className="space-y-2">
        <p role="alert" className="text-sm text-destructive">{directoryError}</p>
        <FolderPicker serverId={serverId} path={detail?.session.cwd ?? ''} recent={[]} disabled={busy}
          onSelect={cwd => void recoverSession(cwd)} />
      </div>}
      {detail && !detail.session.canInput && <p className="text-sm text-muted-foreground">Continue this child session through its parent conversation.</p>}
      <form onSubmit={send} className={`space-y-2 ${!detail && !bannerError ? 'invisible' : ''}`}
        onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
        onDrop={(event) => { event.preventDefault(); void attach(Array.from(event.dataTransfer.files)); }}>
        {hasAttachments && <div aria-label="Attachments" className="flex items-center gap-2 overflow-x-auto py-1">
          {images.map((image) => <div key={image.id} className="relative shrink-0 rounded-lg border bg-background p-1" title={image.name}>
            <img src={image.url} alt={image.name} className="size-16 rounded object-contain" />
            <button type="button" aria-label={`Remove ${image.name}`} disabled={busy}
              onClick={() => update(key, { images: images.filter((entry) => entry.id !== image.id) })}
              className="absolute right-0 top-0 rounded-full border bg-background p-0.5 after:absolute after:-inset-1 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 pointer-coarse:after:-inset-3.5"><X className="size-3.5" /></button>
          </div>)}
          {attachedFiles.map((entry) => <div key={entry.id} className="flex max-w-52 shrink-0 items-center gap-2 rounded-lg border bg-background px-2.5 py-2 text-xs" title={entry.name}>
            <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{entry.name}</p>
              <p className="text-[11px] text-muted-foreground tabular-nums">{formatFileSize(entry.size)}</p>
            </div>
            <button type="button" aria-label={`Remove ${entry.name}`} disabled={busy}
              onClick={() => update(key, { attachedFiles: attachedFiles.filter((item) => item.id !== entry.id) })}
              className="relative shrink-0 rounded-full p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground after:absolute after:-inset-1 focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 pointer-coarse:after:-inset-3.5"><X className="size-3.5" /></button>
          </div>)}
        </div>}
        {isShell && hasAttachments && <p role="status" className="text-xs text-muted-foreground">Remove attachments before running a shell command.</p>}
        {isSide && hasAttachments && <p role="status" className="text-xs text-muted-foreground">Remove attachments before asking a side question.</p>}
        {/* Revalidating a cached session briefly disables input. Don't animate that change on every switch. */}
        <div className="chat-compose">
          <SessionMessageInput viewKey={key} ref={messageInput} className="chat-text" disabled={busy || !detail?.session.canInput || offline} />
          <div className="compose-bar">
            <input ref={fileInput} type="file" aria-label="Attachment files" multiple hidden
              onChange={(event) => { void attach(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
            <Button type="button" size="icon-sm" variant="ghost" className="compose-attach" aria-label="Attach files" title="Attach files or images (or paste / drop)"
              disabled={busy || offline || !detail?.session.canInput || isShell || isSide} onClick={() => fileInput.current?.click()}><Paperclip /></Button>
            {isShell ? <p className="compose-mode"><Terminal aria-hidden="true" /><span title={detail?.session.cwd}>Shell · {detail?.session.cwd}</span></p>
              : isSide ? <p className="compose-mode"><MessageCircleQuestion aria-hidden="true" /><span title="Uses session context without interrupting or changing history">Side question · does not interrupt or change this conversation</span></p>
              : <ComposerSettings ready={!!detail && !waitForModels} model={modelPicker} effort={effortPicker} speed={speedPicker}
                name={capabilities?.models === false ? 'Settings' : draftModel && selectedModel?.name || currentModel}
                usage={capabilities?.usage && <UsagePopover serverId={serverId} usage={detail?.usage} />} />}
            <span className="compose-end">
              {/* Nothing stands before this button, so an older server without schedules moves nothing. */}
              {supportsSchedules && <Button type="button" variant="ghost" size="icon-sm" className="compose-schedule" aria-label="Schedule prompt" title="Schedule prompt"
                disabled={busy || offline || !detail?.session.canInput || isShell || isSide || hasAttachments} onClick={() => {
                  if (detail) onSchedule({ serverId, sessionId: threadId, cwd: detail.session.cwd, prompt: draftText(), sessionName: detail.session.name });
                }}><CalendarClock /></Button>}
              {!isShell && !isSide && detail?.turnId && capabilities?.interrupt !== false && <Button type="button" size="icon-sm" variant="ghost" aria-label="Stop current turn" title="Stop" disabled={busy || offline} onClick={() => void stop()}><Square /></Button>}
              <Button type="submit" size="icon-sm" aria-label={isShell ? 'Run shell command' : isSide ? 'Ask side question' : detail?.turnId ? 'Send update' : 'Send message'}
                disabled={offline || !detail?.session.canInput || (isSide ? hasAttachments || sideChatDisabled || sideChatAsking : busy || (isShell ? !hasInput || hasAttachments : runningInputBlocked || !hasInput && !hasAttachments))}>{isShell ? <Terminal /> : isSide ? <MessageCircleQuestion /> : <ArrowUp />}</Button>
            </span>
          </div>
        </div>
        {composerNote && <p className="compose-note">{composerNote}</p>}
      </form>
    </div></div>
    {login.dialog}
    {showTodos && <Suspense fallback={null}><TodoDialog path={`${base}/todos`} uploadPath={`${base}/files/upload`} supportsImages={capabilities?.images !== false} waiting={detail?.session.state === 'waiting'} onClose={() => setShowTodos(false)} /></Suspense>}
    <RenameSessionDialog
      open={renaming} onOpenChange={setRenaming} name={name} onNameChange={setName}
      displayRename={displayRename} toolName={detail?.toolName} nativeName={detail?.nativeName}
      saving={savingName} offline={offline} error={renameError} onSave={(value) => void saveName(value)}
    />
  </main>;
}
