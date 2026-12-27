import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { ArrowUp, AtSign, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleHelp, CircleStop, CornerLeftUp, ExternalLink, LoaderCircle, Paperclip, Pause, Play, RotateCcw, Settings2, X } from 'lucide-react';
import { Popover } from 'radix-ui';
import { GateMark } from '@/components/GateMark';
import { Markdown } from '@/components/Markdown';
import { Button } from '@/components/ui/button';
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger } from '@/components/ui/menu';
import { useEvents } from '@/hooks/use-events';
import { api, post } from '@/lib/api';
import { clipboardImages, readImages, type ImageAttachment } from '@/lib/image-attachments';
import { useMonitorStore } from '@/stores/monitor-store';
import { sessionKey } from '@/stores/session-view-store';
import { useTeamStore } from '@/stores/team-store';
import { IMAGE_TYPES } from '@shared/images';
import type { TeamActivity, TeamMember, TeamMessage } from '@shared/types';
import { MemberSessionSummary, TeamSettings, type MemberTurnState } from './TeamEditor';
import { QuestionCard, type RowContext } from './TeamMessageRow';
import { NewMessageNotice, TeamMessageList } from './TeamMessageList';
import { isOpen, itemStatusNames, phaseNames, roleNames } from './labels';
import { MentionInput } from './MentionInput';
import { addressTo, everyone, mentionPlugin, recipients } from './mentions';
import { MemberAvatar } from './MemberAvatar';

const quietMembers: TeamMember[] = [];
const quietQuestions: TeamMessage[] = [];
const emptyImages: ImageAttachment[] = [];
const elapsed = (from?: number) => {
  if (!from) return '';
  const minutes = Math.floor((Date.now() - from) / 60_000);
  return minutes < 1 ? 'just started' : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};
const waitElapsed = (from: number, now: number) => {
  const minutes = Math.floor(Math.max(0, now - from) / 60_000);
  return minutes < 1 ? 'just now' : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};
const questionPreview = (text: string) => text.replace(/\s+/g, ' ').trim();

function MemberChip({ member, index, activity, lastMessageId, onPause, onMention, onRenew, onOpenSession }: {
  member: TeamMember; index: number; activity: TeamActivity[]; lastMessageId?: number; onPause: (paused: boolean) => void; onMention?: () => void; onRenew: () => void; onOpenSession: RowContext['onOpenSession'];
}) {
  const server = useMonitorStore((state) => state.servers?.find(({ id }) => id === member.serverId));
  const session = server?.sessions.find(({ id }) => id === member.sessionId);
  const mentioning = useRef(false);
  const running = activity.find(({ state }) => state === 'running');
  // Returning to a team should not replay the pulse for work already underway.
  const [initialStart] = useState(running?.startedAt);
  const state = member.paused ? 'Paused' : running ? 'Working' : activity.length ? 'Up next' : server && server.state !== 'connected' ? 'Offline' : 'Idle';
  return <Popover.Root>
    <Popover.Trigger asChild><button type="button" aria-label={`${member.handle}, ${roleNames[member.role]}, ${state}`}
      className="member-button" data-new-turn={running?.startedAt !== initialStart && running ? '' : undefined} title={`${member.handle} · ${state}`}>
      <MemberAvatar member={member} index={index} active={!!running} size="size-6" />
      {(running || member.paused || state === 'Offline') && <span className="hidden max-w-28 truncate @[780px]:block">{member.handle}{!running && <span className="text-muted-foreground"> {state}</span>}</span>}
    </button></Popover.Trigger>
    <Popover.Portal><Popover.Content align="start" sideOffset={6} collisionPadding={12} aria-label={member.handle}
      // The message takes the focus, not the button that opened this.
      onCloseAutoFocus={(event) => { if (mentioning.current) { mentioning.current = false; event.preventDefault(); onMention?.(); } }}
      className="z-50 w-80 max-w-[calc(100vw-1.5rem)] space-y-3 rounded-xl border bg-popover p-4 text-sm text-popover-foreground shadow-lg">
      <div><p className="font-semibold">{member.handle} <span className="font-normal text-muted-foreground">{roleNames[member.role]}{member.taskId ? ', for one task' : ''}</span></p>
        <p className="mt-0.5 break-words text-muted-foreground">{member.duty}</p></div>
      <p className="text-xs break-all text-muted-foreground">{server ? `${server.toolName ?? server.tool} on ${server.name}` : 'Tool not connected'}<br />{member.cwd}</p>
      <MemberSessionSummary key={sessionKey(member.serverId, member.sessionId ?? '')}
        serverId={member.serverId} sessionId={member.sessionId} snapshot={session}
        lastMessageId={lastMessageId} running={!!running} savedModel={member.model} savedEffort={member.effort} />
      {activity.map((entry, index) => <div key={index} className="rounded-lg bg-muted px-3 py-2 text-xs">
        <p className="font-medium">{entry.state === 'running' ? `Working, ${elapsed(entry.startedAt)}` : 'Up next'}</p>
        {entry.note && <p className="mt-0.5 break-words text-muted-foreground">{entry.note}</p>}
      </div>)}
      <div className="flex flex-wrap gap-2">
        {onMention && <Popover.Close asChild><Button type="button" variant="outline" size="sm" onClick={() => { mentioning.current = true; }}><AtSign />Mention</Button></Popover.Close>}
        {member.sessionId && <Button type="button" variant="outline" size="sm" onClick={() => onOpenSession(member.serverId, member.sessionId!)}><ExternalLink />Open session</Button>}
        <Button type="button" variant="outline" size="sm" onClick={() => onPause(!member.paused)}>{member.paused ? <><Play />Resume member</> : <><Pause />Pause member</>}</Button>
        {member.sessionId && !running && <Button type="button" variant="ghost" size="sm" onClick={() => {
          if (window.confirm(`Start a new session for ${member.handle}? It no longer remembers earlier conversations. The old session stays in its tool.`)) onRenew();
        }}><RotateCcw />New session</Button>}
      </div>
    </Popover.Content></Popover.Portal>
  </Popover.Root>;
}

export function TeamView({ id, visible = true, onOpenSession, onClosed }: { id: string; visible?: boolean; onOpenSession: RowContext['onOpenSession']; onClosed: () => void }) {
  const detail = useTeamStore((state) => state.details[id]);
  const loadError = useTeamStore((state) => state.errors[id]);
  const draft = useTeamStore((state) => state.drafts[id]);
  const supportsImages = useTeamStore((state) => state.supportsImages);
  const load = useTeamStore((state) => state.load);
  const reload = useTeamStore((state) => state.reload);
  const setDraft = useTeamStore((state) => state.setDraft);
  const [settings, setSettings] = useState(false);
  const [sending, setSending] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [error, setError] = useState('');
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [activeQuestionId, setActiveQuestionId] = useState<number | null>(null);
  const [dockCollapsed, setDockCollapsed] = useState(false);
  const [jumping, setJumping] = useState(false);
  const [jumpError, setJumpError] = useState('');
  const [settledNotice, setSettledNotice] = useState('');
  const [pendingJumpId, setPendingJumpId] = useState<number | null>(null);
  const [jumpLayoutTick, setJumpLayoutTick] = useState(0);
  const [highlightedMessageId, setHighlightedMessageId] = useState<number | null>(null);
  const [longQuestionBody, setLongQuestionBody] = useState(false);
  const [shortViewport, setShortViewport] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-height: 500px)').matches);
  const [clock, setClock] = useState(() => Date.now());
  const scroller = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLElement>(null);
  const dockBodyContent = useRef<HTMLDivElement>(null);
  const prevQuestionButton = useRef<HTMLButtonElement>(null);
  const nextQuestionButton = useRef<HTMLButtonElement>(null);
  const pagerFocus = useRef<'prev' | 'next' | null>(null);
  const dockAttach = useRef<((files: File[]) => Promise<void>) | null>(null);
  const lastClientHeight = useRef(0);
  const atBottom = useRef(true);
  const savedScroll = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const dockInput = useRef<HTMLInputElement>(null);
  const dockToggle = useRef<HTMLButtonElement>(null);
  const lastQuestionIndex = useRef(0);
  const seenQuestionIds = useRef<Set<number> | null>(null);
  const previousActiveQuestion = useRef<TeamMessage | undefined>(undefined);
  const submittedQuestionIds = useRef(new Set<number>());
  const pendingJumpRef = useRef<number | null>(null);
  const focusDockAfterSelect = useRef(false);
  const focusToggleAfterChange = useRef(false);
  const focusComposerAfterMention = useRef(false);
  const composingComposer = useRef(false);
  const mentioned = useRef(false);
  const focusAfterPaste = useRef(false);
  const alive = useRef(true);
  const path = `/teams/${encodeURIComponent(id)}`;

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; clearTimeout(highlightTimer.current); };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const media = window.matchMedia('(max-height: 500px)');
    const update = () => {
      const short = media.matches;
      // Check active typing/composition in the same render update so the composer is never hidden for a single frame.
      if (short && (document.activeElement === input.current || composingComposer.current)) {
        setDockCollapsed(true);
      }
      setShortViewport(short);
    };
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    seenQuestionIds.current = null;
    previousActiveQuestion.current = undefined;
    submittedQuestionIds.current.clear();
    pendingJumpRef.current = null;
    focusDockAfterSelect.current = false;
    focusToggleAfterChange.current = false;
    focusComposerAfterMention.current = false;
    composingComposer.current = false;
    focusAfterPaste.current = false;
    lastQuestionIndex.current = 0;
    setActiveQuestionId(null);
    setDockCollapsed(false);
    setJumpError('');
    setSettledNotice('');
    setPendingJumpId(null);
    setHighlightedMessageId(null);
  }, [id]);

  const members = useMemo(() => detail?.members.filter(({ removed }) => !removed) ?? quietMembers, [detail?.members]);
  const taskId = detail?.tasks.some((task) => task.id === draft?.taskId) ? draft?.taskId : undefined;
  const mentionable = useMemo(() => members.filter((member) => !member.taskId || member.taskId === taskId), [members, taskId]);
  const task = detail?.tasks.find((entry) => entry.id === taskId);
  const messages = useMemo(() => detail?.messages.filter((message) => !taskId || message.taskId === taskId) ?? [], [detail?.messages, taskId]);
  const openQuestions = useMemo(() => {
    if (!detail) return quietQuestions;
    // Older Gate servers omit detail.questions; fall back to open questions present in loaded messages.
    const list = detail.questions ?? detail.messages.filter((message) => message.kind === 'question' && message.payload.open);
    return [...list].sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  }, [detail]);
  const foundQuestionIndex = activeQuestionId === null ? -1 : openQuestions.findIndex((entry) => entry.id === activeQuestionId);
  const activeQuestionIndex = !openQuestions.length ? -1 : foundQuestionIndex >= 0 ? foundQuestionIndex : Math.min(lastQuestionIndex.current, openQuestions.length - 1);
  const activeQuestion = activeQuestionIndex >= 0 ? openQuestions[activeQuestionIndex] : undefined;
  const hasDetail = !!detail;
  // Single source of truth controlling whether the lower team composer is hidden.
  const composerHidden = !!activeQuestion && !dockCollapsed && shortViewport;

  // Before the next key arrives, so that fast typing continues after the inserted name.
  useLayoutEffect(() => {
    if (composerHidden) return;
    if (focusComposerAfterMention.current) {
      focusComposerAfterMention.current = false;
      input.current?.focus({ preventScroll: true });
    }
    if (!mentioned.current) return;
    mentioned.current = false;
    const end = input.current?.value.length ?? 0;
    input.current?.setSelectionRange(end, end);
  }, [composerHidden, draft?.text]);

  useEffect(() => {
    if (useTeamStore.getState().teams === null) void useTeamStore.getState().refresh();
    void load(id);
    const poll = setInterval(() => { if (!document.hidden) void load(id); }, 15_000);
    return () => { clearInterval(poll); clearTimeout(timer.current); };
  }, [id, load]);
  useEvents((event) => {
    if (event.type !== 'connected' && !(event.type === 'team' && event.teamId === id)) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => void load(id), 150);
  });

  const attach = useCallback(async (files: File[]) => {
    if (!supportsImages || !files.length || sending || attaching) return;
    const current = useTeamStore.getState().drafts[id]?.images ?? emptyImages;
    setAttaching(true); setError('');
    try {
      const added = await readImages(files, current);
      if (alive.current) setDraft(id, { images: [...current, ...added] });
    } catch (e) {
      if (alive.current) setError((e as Error).message);
    } finally {
      if (alive.current) setAttaching(false);
    }
  }, [attaching, id, sending, setDraft, supportsImages]);

  const attachToDock = useCallback((files: File[]) => {
    if (!files.length || !dockAttach.current) return;
    dockInput.current?.focus({ preventScroll: true });
    void dockAttach.current(files);
  }, []);

  useLayoutEffect(() => {
    if (visible && !sending && !attaching && focusAfterPaste.current) {
      focusAfterPaste.current = false;
      if (!composerHidden && !document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) {
        input.current?.focus({ preventScroll: true });
      }
    }
  }, [visible, sending, attaching, composerHidden]);

  useEffect(() => {
    const paste = (event: ClipboardEvent) => {
      if (!visible || !supportsImages || settings || event.defaultPrevented || !event.clipboardData) return;
      const target = event.target instanceof Element ? event.target : null;
      // Leave other editors (including answer inputs) and dialogs alone; plain text keeps normal paste behavior.
      if (target?.closest('#session-sidebar, #session-tools, [role="dialog"], [role="alertdialog"]') || document.querySelector('[role="dialog"][data-state="open"]')) return;
      if (target?.closest('input, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]') && target !== input.current) return;
      const files = clipboardImages(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      if (composerHidden) {
        attachToDock(files);
        return;
      }
      if (sending || attaching) return;
      focusAfterPaste.current = true;
      void attach(files);
    };
    document.addEventListener('paste', paste);
    return () => document.removeEventListener('paste', paste);
  }, [attach, attachToDock, attaching, composerHidden, sending, settings, supportsImages, visible]);

  useEffect(() => {
    if (!openQuestions.length) return;
    setClock(Date.now());
    const tick = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(tick);
  }, [openQuestions.length]);

  useEffect(() => {
    if (!hasDetail) return;
    const prev = previousActiveQuestion.current;
    if (prev && !openQuestions.some(({ id: qid }) => qid === prev.id)) {
      if (submittedQuestionIds.current.has(prev.id)) {
        submittedQuestionIds.current.delete(prev.id);
      } else {
        const stopped = detail?.tasks.find((entry) => entry.id === prev.taskId)?.phase === 'cancelled';
        setSettledNotice(stopped ? 'That task was stopped.' : 'That question was already answered elsewhere.');
      }
    }
    previousActiveQuestion.current = activeQuestion;

    if (!openQuestions.length) {
      lastQuestionIndex.current = 0;
      setDockCollapsed(false);
      setJumpError('');
      if (seenQuestionIds.current === null) seenQuestionIds.current = new Set();
      return;
    }
    lastQuestionIndex.current = Math.max(0, activeQuestionIndex);
    if (activeQuestion && activeQuestion.id !== activeQuestionId) setActiveQuestionId(activeQuestion.id);
    if (seenQuestionIds.current === null) {
      seenQuestionIds.current = new Set(openQuestions.map(({ id: qid }) => qid));
      return;
    }
    const hasNew = openQuestions.some(({ id: qid }) => !seenQuestionIds.current!.has(qid));
    for (const { id: qid } of openQuestions) seenQuestionIds.current.add(qid);
    if (hasNew) {
      const typingInComposer = document.activeElement === input.current || composingComposer.current;
      const keepCollapsed = typingInComposer && (shortViewport || window.matchMedia('(max-width: 639px)').matches);
      setDockCollapsed(keepCollapsed);
    }
  }, [hasDetail, detail?.tasks, openQuestions, activeQuestion, activeQuestionId, activeQuestionIndex, shortViewport]);

  const activeQuestionIdVal = activeQuestion?.id ?? null;
  const activeQuestionText = activeQuestion?.text ?? '';

  useLayoutEffect(() => {
    if (dockRef.current) dockRef.current.scrollTop = 0;
  }, [activeQuestionIdVal, dockCollapsed]);

  useLayoutEffect(() => {
    if (focusDockAfterSelect.current && !dockCollapsed && activeQuestionIdVal !== null) {
      focusDockAfterSelect.current = false;
      dockInput.current?.focus({ preventScroll: true });
    }
    if (pagerFocus.current && !dockCollapsed && openQuestions.length > 1) {
      const dir = pagerFocus.current;
      pagerFocus.current = null;
      const primary = dir === 'prev' ? prevQuestionButton.current : nextQuestionButton.current;
      const fallback = dir === 'prev' ? nextQuestionButton.current : prevQuestionButton.current;
      (primary && !primary.disabled ? primary : fallback)?.focus({ preventScroll: true });
    }
  }, [activeQuestionIdVal, dockCollapsed, openQuestions.length]);

  useLayoutEffect(() => {
    const content = dockBodyContent.current;
    if (!content || dockCollapsed || activeQuestionIdVal === null) {
      setLongQuestionBody(false);
      return;
    }
    const measure = () => {
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      const body = content.parentElement;
      const pad = body ? (parseFloat(getComputedStyle(body).paddingTop) || 0) + (parseFloat(getComputedStyle(body).paddingBottom) || 0) : 0;
      setLongQuestionBody(content.scrollHeight + pad > 4.5 * rem);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(content);
    return () => observer.disconnect();
  }, [activeQuestionIdVal, activeQuestionText, dockCollapsed]);

  useLayoutEffect(() => {
    if (focusToggleAfterChange.current && openQuestions.length > 0) {
      focusToggleAfterChange.current = false;
      dockToggle.current?.focus({ preventScroll: true });
    }
  }, [dockCollapsed, openQuestions.length]);

  const leaveEnd = useCallback(() => { atBottom.current = false; }, []);
  const lastId = messages.at(-1)?.id;
  const selectTask = useCallback((next?: string) => { atBottom.current = true; setDraft(id, { taskId: next }); }, [id, setDraft]);
  const selectQuestion = useCallback((messageId: number) => {
    setJumpError('');
    if (!dockCollapsed && activeQuestion?.id === messageId && dockInput.current) {
      focusDockAfterSelect.current = false;
      dockInput.current.focus({ preventScroll: true });
      return;
    }
    focusDockAfterSelect.current = true;
    setActiveQuestionId(messageId);
    setDockCollapsed(false);
  }, [activeQuestion?.id, dockCollapsed]);
  const answer = useCallback(async (message: number, text: string, images?: string[]) => {
    try {
      await post(`${path}/messages/${message}/answer`, images?.length ? { text, images } : { text });
      submittedQuestionIds.current.add(message);
      setSettledNotice('');
      await reload(id);
    } catch (err) {
      if (/already settled/i.test((err as Error).message)) {
        submittedQuestionIds.current.add(message);
        setSettledNotice('That question was already answered elsewhere.');
        void reload(id);
      }
      throw err;
    }
  }, [id, path, reload]);
  const jumpToQuestion = useCallback(async (question: TeamMessage) => {
    setJumpError('');
    if (taskId && question.taskId !== taskId) {
      atBottom.current = false;
      setDraft(id, { taskId: undefined });
    }
    const hasMessage = () => !!useTeamStore.getState().details[id]?.messages.some((entry) => entry.id === question.id);
    if (!hasMessage()) {
      setJumping(true);
      try {
        for (let page = 0; page < 25 && !hasMessage(); page++) {
          const loaded = await useTeamStore.getState().loadOlder(id);
          if (!loaded) break;
        }
      } catch (err) {
        if (alive.current) setJumpError(`Could not load earlier messages: ${(err as Error).message}`);
        return;
      } finally {
        if (alive.current) setJumping(false);
      }
    }
    if (!alive.current) return;
    if (!hasMessage()) {
      setJumpError('The original message could not be found in loaded history.');
      return;
    }
    const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const scrollerHeight = scroller.current?.getBoundingClientRect().height ?? 0;
    if (!dockCollapsed && (composerHidden || scrollerHeight < 8 * rem)) {
      focusDockAfterSelect.current = false;
      focusToggleAfterChange.current = true;
      setDockCollapsed(true);
    }
    pendingJumpRef.current = question.id;
    setPendingJumpId(question.id);
  }, [composerHidden, dockCollapsed, id, setDraft, taskId]);

  const order = useMemo(() => new Map(detail?.members.map((member, index) => [member.id, index])), [detail?.members]);
  const names = useMemo(() => mentionPlugin(members, order), [members, order]);
  // Rows keep these handlers while the handlers themselves change with every question or draft.
  const handlers = useRef({ onOpenSession, onTask: selectTask, onAnswer: answer, onSelectQuestion: selectQuestion });
  useLayoutEffect(() => { handlers.current = { onOpenSession, onTask: selectTask, onAnswer: answer, onSelectQuestion: selectQuestion }; });
  const [rowHandlers] = useState<Pick<RowContext, 'onOpenSession' | 'onTask' | 'onAnswer' | 'onSelectQuestion'>>(() => ({
    onOpenSession: (...args) => handlers.current.onOpenSession(...args), onTask: (task) => handlers.current.onTask(task),
    onAnswer: (...args) => handlers.current.onAnswer(...args), onSelectQuestion: (question) => handlers.current.onSelectQuestion(question),
  }));
  const context = useMemo<RowContext>(() => ({
    active: members, names, order, supportsImages, ...rowHandlers,
    members: new Map(detail?.members.map((member) => [member.id, member])), items: new Map(detail?.items.map((item) => [item.id, item])),
    tasks: new Map(detail?.tasks.map((entry) => [entry.id, entry])),
    working: new Set(detail?.activity.flatMap(({ state, itemId }) => state === 'running' && itemId ? [itemId] : [])),
  }), [detail?.members, detail?.items, detail?.tasks, detail?.activity, members, names, order, supportsImages, rowHandlers]);

  const dockLayoutKey = `${openQuestions.length > 0 ? (dockCollapsed ? 'collapsed' : 'open') : 'none'}:${activeQuestion?.id ?? ''}:${settledNotice ? 1 : 0}`;

  useLayoutEffect(() => {
    if (settings || pendingJumpId !== null) return;
    const element = scroller.current;
    if (!element || element.clientHeight === 0) return;
    lastClientHeight.current = element.clientHeight;
    if (atBottom.current) element.scrollTop = element.scrollHeight;
    else if (savedScroll.current !== null) element.scrollTop = savedScroll.current;
    savedScroll.current = null;
  }, [settings, pendingJumpId, lastId, messages.length, taskId, detail?.activity.length, dockLayoutKey]);

  useLayoutEffect(() => {
    pendingJumpRef.current = pendingJumpId;
    if (pendingJumpId === null || settings) return;
    const element = scroller.current;
    if (!element || element.clientHeight === 0) return;
    const target = element.querySelector<HTMLElement>(`[data-message-id="${pendingJumpId}"]`);
    if (!target) return;
    atBottom.current = false;
    const scrollerRect = element.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const offsetTop = targetRect.top - scrollerRect.top + element.scrollTop;
    element.scrollTop = Math.max(0, offsetTop - Math.max(16, (element.clientHeight - targetRect.height) / 2));
    pendingJumpRef.current = null;
    setPendingJumpId(null);
    setHighlightedMessageId(pendingJumpId);
    clearTimeout(highlightTimer.current);
    highlightTimer.current = setTimeout(() => setHighlightedMessageId((current) => current === pendingJumpId ? null : current), 2200);
  }, [pendingJumpId, messages.length, taskId, settings, dockCollapsed, shortViewport, jumpLayoutTick]);

  useEffect(() => {
    const element = scroller.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (settings || element.clientHeight === 0) return;
      lastClientHeight.current = element.clientHeight;
      if (pendingJumpRef.current !== null) {
        setJumpLayoutTick((n) => n + 1);
        return;
      }
      if (atBottom.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [settings]);

  const openSettings = () => {
    const element = scroller.current;
    if (element) {
      atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60;
      savedScroll.current = atBottom.current ? null : element.scrollTop;
    }
    setSettings(true);
  };

  const memberTurns = useMemo(() => {
    const map = new Map<string, MemberTurnState>();
    for (const message of detail?.messages ?? []) {
      const entry = map.get(message.from);
      if (!entry || (entry.lastMessageId ?? 0) < message.id) map.set(message.from, { lastMessageId: message.id, running: entry?.running ?? false });
    }
    for (const entry of detail?.activity ?? []) {
      if (entry.state !== 'running') continue;
      const prev = map.get(entry.memberId);
      map.set(entry.memberId, { lastMessageId: prev?.lastMessageId, running: true });
    }
    return map;
  }, [detail?.messages, detail?.activity]);

  if (!detail) return <p role="status" className="p-6 text-sm text-muted-foreground">{loadError || 'Loading team…'}</p>;

  const { team, activity } = detail;
  const act = async (work: () => Promise<unknown>) => {
    setError('');
    try { await work(); await load(id); } catch (error) { setError((error as Error).message); }
  };
  const text = draft?.text ?? '';
  const images = draft?.images ?? emptyImages;
  // Names at the start pick the recipients; anything else goes to the lead.
  const { targets, rest } = recipients(text, mentionable);
  const canSend = !!rest.trim() || images.length > 0;
  const mentionMember = (name: string) => {
    if (!everyone.includes(name) && !mentionable.some(({ handle }) => handle === name)) return;
    const next = addressTo(text, name, mentionable);
    if (composerHidden) {
      focusDockAfterSelect.current = false;
      focusToggleAfterChange.current = false;
      focusComposerAfterMention.current = true;
      mentioned.current = true;
      setDockCollapsed(true);
    } else {
      input.current?.focus();
    }
    if (next === text) return;
    mentioned.current = true;
    setDraft(id, { text: next });
  };
  const send = async () => {
    if (!canSend || sending || attaching) return;
    setSending(true); setError('');
    atBottom.current = true;
    try {
      await post(`${path}/messages`, {
        text: text.trim(),
        taskId,
        memberIds: targets.map((member) => member.id),
        ...(images.length ? { images: images.map((image) => image.url) } : {}),
      });
      setDraft(id, { text: '', images: [] });
      await load(id);
    } catch (error) { setError((error as Error).message); } finally { setSending(false); }
  };
  const live = activity.filter((entry) => entry.state === 'running' && (!taskId || entry.taskId === taskId));
  const waiting = activity.filter((entry) => entry.state === 'queued' && entry.note && (!taskId || entry.taskId === taskId));
  const openTasks = detail.tasks.filter(({ phase }) => isOpen(phase));
  const finished = detail.tasks.filter(({ id: task, phase }) => phase === 'done' || (phase === 'cancelled' && detail.items.some((item) => item.taskId === task)));
  const collapseForMobileInput = () => {
    if (openQuestions.length > 0 && !dockCollapsed && window.matchMedia('(max-width: 639px)').matches) setDockCollapsed(true);
  };
  const handleMentionClick = (event: MouseEvent) => {
    const name = (event.target as Element).closest<HTMLElement>('[data-mention]')?.dataset.mention;
    if (name) mentionMember(name);
  };

  return <>
    {settings && <TeamSettings team={detail.team} members={detail.members} memberTurns={memberTurns} onClose={(refreshed) => { setSettings(false); if (!refreshed) void load(id); }}
      onDeleted={() => { void useTeamStore.getState().refresh(); onClosed(); }} />}
    <main aria-label={`Team ${team.name}`} hidden={settings}
      onDragOver={(event) => { if (composerHidden && supportsImages && event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
      onDrop={(event) => {
        if (!composerHidden || !supportsImages || event.defaultPrevented) return;
        const files = Array.from(event.dataTransfer.files);
        if (!files.length) return;
        event.preventDefault();
        attachToDock(files);
      }}
      className={settings ? 'hidden' : 'flex h-full min-h-0 flex-col'}>
    <div className="@container team-toolbar flex h-11 shrink-0 items-center gap-2 border-b px-4 @[640px]:gap-3 @[640px]:px-6">
      {detail.tasks.length > 0 && <Menu>
        <MenuTrigger asChild><button type="button" className="task-trigger" aria-label="Filter by task" title={task?.request}>
          <span className="min-w-0 flex-1 truncate">{task ? `#${task.number} ${task.title}` : 'All tasks'}</span>
          <span className="hidden shrink-0 whitespace-nowrap font-normal text-muted-foreground @[560px]:block">{task ? phaseNames[task.phase] : openTasks.length ? `${openTasks.length} open` : ''}</span>
          <ChevronDown aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" /></button></MenuTrigger>
        <MenuContent align="start" className="w-96">
          <MenuItem onSelect={() => selectTask()}><Check className={taskId ? 'opacity-0' : ''} />All tasks</MenuItem>
          {([['Open', openTasks], ['Finished', [...finished].reverse()]] as const).map(([label, entries]) => entries.length > 0 && <div key={label}>
            <MenuLabel>{label}</MenuLabel>
            {entries.map((entry) => <MenuItem key={entry.id} title={entry.request} onSelect={() => selectTask(entry.id)}>
              <Check className={entry.id === taskId ? '' : 'opacity-0'} /><span className="min-w-0 flex-1 truncate">#{entry.number} {entry.title}</span><small>{phaseNames[entry.phase]}</small></MenuItem>)}
          </div>)}
        </MenuContent></Menu>}
      <div className="ml-auto flex min-w-0 flex-1 items-center justify-end gap-0.5 @[640px]:gap-1">
        <div className="flex min-w-0 gap-1 overflow-x-auto px-0.5 [scrollbar-width:none] @[640px]:gap-0.5 @[640px]:px-1">
          {members.map((member) => <MemberChip key={member.id} member={member} index={context.order.get(member.id) ?? 0} activity={activity.filter(({ memberId }) => memberId === member.id)} lastMessageId={memberTurns.get(member.id)?.lastMessageId} onOpenSession={onOpenSession}
            onPause={(paused) => void act(() => api(`${path}/members/${member.id}`, { method: 'PUT', body: JSON.stringify({ paused }) }))}
            onMention={mentionable.includes(member) ? () => mentionMember(member.handle) : undefined} onRenew={() => void act(() => post(`${path}/members/${member.id}/new-session`, {}))} />)}
        </div>
        <div className="flex shrink-0 items-center gap-0.5 @[640px]:gap-1">
          <Button variant={team.paused ? 'default' : 'ghost'} size={team.paused ? 'sm' : 'icon-sm'} aria-label={team.paused ? 'Resume team' : 'Pause team'} title={team.paused ? 'Resume team' : 'Pause team'}
            className={team.paused ? '' : 'text-muted-foreground'} onClick={() => void act(() => api(path, { method: 'PUT', body: JSON.stringify({ paused: !team.paused }) }))}>{team.paused ? <><Play />Resume</> : <Pause />}</Button>
          <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label="Team settings" title="Team settings" onClick={openSettings}><Settings2 /></Button>
        </div>
      </div>
    </div>
    <NewMessageNotice key={taskId ?? ''} messages={messages} members={context.members} />
    <div ref={scroller} className="team-scroller min-h-0 flex-1 overflow-y-auto" onScroll={({ currentTarget: element }) => {
      if (settings || element.clientHeight === 0) return;
      if (lastClientHeight.current && Math.abs(element.clientHeight - lastClientHeight.current) > 1) {
        lastClientHeight.current = element.clientHeight;
        return;
      }
      atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60;
    }}>
      <div role="log" aria-live="off" aria-label="Group messages" className="mx-auto max-w-3xl px-4 py-4 sm:px-6" onClick={handleMentionClick}>
        {detail.hasMore && <div className="pb-3 text-center"><Button variant="ghost" size="sm" disabled={loadingOlder} onClick={() => {
          setLoadingOlder(true);
          // The list keeps the first visible message in place, so the older ones must not pull the view to the end.
          atBottom.current = false;
          void useTeamStore.getState().loadOlder(id).catch((error: Error) => setError(error.message)).finally(() => setLoadingOlder(false));
        }}>Show earlier messages</Button></div>}
        {!messages.length && <div className="py-16 text-center"><h1 className="text-lg font-medium tracking-tight">{team.name}</h1>
          <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">{team.goal}</p>
          <p className="mx-auto mt-4 max-w-md text-sm text-muted-foreground">Tell the team what you want in one message. The lead splits the work, and you can follow it here.</p></div>}
        {messages.length > 0 && <TeamMessageList filter={taskId} messages={messages} context={context} showTask={!taskId && detail.tasks.length > 1}
          atBottom={atBottom} onLeaveEnd={leaveEnd} focusId={pendingJumpId} highlightedId={highlightedMessageId} />}
        {(live.length > 0 || waiting.length > 0) && <ul aria-label="Working now" className="mt-3 space-y-3">
          {[...live, ...waiting].map((entry, index) => {
            const member = context.members.get(entry.memberId);
            const item = entry.itemId ? context.items.get(entry.itemId) : undefined;
            return <li key={`${entry.state}:${entry.memberId}:${entry.taskId}:${entry.itemId}:${index}`} className="flex min-w-0 items-center gap-3 text-sm text-muted-foreground">
              <MemberAvatar member={member} index={context.order.get(entry.memberId)} active={entry.state === 'running'} />
              <span className="min-w-0 truncate"><strong className="font-medium text-foreground">{member?.handle}</strong>{' '}
                {entry.state === 'queued' ? entry.note : <>is {item?.status === 'review' ? 'reviewing' : 'working'}{item ? `${item.status === 'review' ? ' ' : ' on '}${item.title}` : ''}{entry.note ? <span className="text-muted-foreground/80">: {entry.note}</span> : '…'}</>}</span>
              {entry.sessionId && <button type="button" className="shrink-0 text-xs underline underline-offset-2 hover:text-foreground" onClick={() => onOpenSession(entry.serverId, entry.sessionId!)}>Open</button>}
            </li>;
          })}
        </ul>}
        {team.paused && <p role="status" className="mt-3 text-center text-sm text-muted-foreground">The team is paused. Turns that already started will finish.</p>}
      </div>
    </div>
    {settledNotice && <div role="status" className="shrink-0 border-t bg-muted/40 px-4 py-2 sm:px-6">
      <div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{settledNotice}</span>
        <button type="button" aria-label="Dismiss notice" className="rounded p-0.5 hover:text-foreground" onClick={() => setSettledNotice('')}><X className="size-3.5" /></button>
      </div>
    </div>}
    {activeQuestion && (() => {
      const questionSender = context.members.get(activeQuestion.from);
      const questionTask = activeQuestion.taskId ? context.tasks.get(activeQuestion.taskId) : undefined;
      const questionFileEndpoint = activeQuestion.serverId && activeQuestion.sessionId
        ? `/api/servers/${encodeURIComponent(activeQuestion.serverId)}/sessions/${encodeURIComponent(activeQuestion.sessionId)}/file` : '';
      if (dockCollapsed) {
        return <section aria-label="Questions needing your answer" className="shrink-0 border-t bg-background px-4 py-2 sm:px-6">
          <div className="mx-auto flex w-full max-w-3xl min-w-0 items-center gap-2">
            <button ref={dockToggle} type="button" aria-expanded={false} aria-label="Expand questions"
              onClick={() => { composingComposer.current = false; focusToggleAfterChange.current = true; setDockCollapsed(false); }}
              className="flex min-w-0 flex-1 items-center gap-2 rounded-md py-0.5 text-left text-xs text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring">
              <CircleHelp aria-hidden="true" className="size-3.5 shrink-0 monitor-waiting" />
              <span className="shrink-0 font-medium monitor-waiting tabular-nums">
                {openQuestions.length === 1 ? '1 question' : `${openQuestions.length} questions`}
              </span>
              {questionTask && <span className="shrink-0 tabular-nums">#{questionTask.number}</span>}
              <span className="min-w-0 flex-1 truncate text-foreground">{questionPreview(activeQuestion.text)}</span>
              <ChevronUp aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
            </button>
          </div>
        </section>;
      }
      return <section ref={dockRef} aria-label="Questions needing your answer"
        className="question-dock @container flex flex-col border-t bg-muted/25 px-4 py-1.5 sm:px-6 @[560px]:py-2.5">
        <div className="mx-auto flex w-full max-w-3xl shrink-0 items-center gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 text-xs">
            <CircleHelp aria-hidden="true" className="size-3.5 shrink-0 monitor-waiting" />
            <span className="hidden shrink-0 font-medium monitor-waiting @[480px]:inline">Needs you</span>
            {questionSender
              ? <span className="hidden shrink-0 @[360px]:inline-flex"><MemberAvatar member={questionSender} index={context.order.get(activeQuestion.from)} size="size-5" /></span>
              : <span className="hidden shrink-0 @[360px]:inline-flex [&>.gate-mark]:size-5!"><GateMark variant="avatar" /></span>}
            <span className="min-w-0 truncate font-semibold text-foreground">{questionSender?.handle ?? 'Gate'}</span>
            {questionTask && <button type="button" onClick={() => selectTask(questionTask.id)} title={questionTask.title}
              className="shrink-0 text-muted-foreground tabular-nums hover:text-foreground">#{questionTask.number}</button>}
            <span className="shrink-0 whitespace-nowrap text-muted-foreground">{waitElapsed(activeQuestion.createdAt, clock)}</span>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {openQuestions.length > 1 && <>
              <span className="px-1 text-xs text-muted-foreground tabular-nums">{activeQuestionIndex + 1} of {openQuestions.length}</span>
              <Button ref={prevQuestionButton} type="button" variant="ghost" size="icon-xs" aria-label="Previous question" title="Previous question"
                disabled={activeQuestionIndex <= 0}
                onClick={(event) => { if (event.detail === 0) pagerFocus.current = 'prev'; setJumpError(''); setActiveQuestionId(openQuestions[activeQuestionIndex - 1].id); }}>
                <ChevronLeft /></Button>
              <Button ref={nextQuestionButton} type="button" variant="ghost" size="icon-xs" aria-label="Next question" title="Next question"
                disabled={activeQuestionIndex >= openQuestions.length - 1}
                onClick={(event) => { if (event.detail === 0) pagerFocus.current = 'next'; setJumpError(''); setActiveQuestionId(openQuestions[activeQuestionIndex + 1].id); }}>
                <ChevronRight /></Button>
            </>}
            <Button type="button" variant="ghost" size="xs" className="h-7 px-1.5 text-muted-foreground hover:text-foreground"
              aria-label="View question in chat" title="View in chat" disabled={jumping}
              onClick={() => void jumpToQuestion(activeQuestion)}>
              {jumping ? <LoaderCircle className="size-3.5 motion-safe:animate-spin" /> : <CornerLeftUp className="size-3.5" />}
              <span className="hidden @[560px]:inline">View in chat</span>
            </Button>
            <Button ref={dockToggle} type="button" variant="ghost" size="icon-xs" className="size-7 text-muted-foreground hover:text-foreground"
              aria-label="Collapse questions" aria-expanded={true} title="Collapse"
              onClick={() => { focusDockAfterSelect.current = false; focusToggleAfterChange.current = true; setDockCollapsed(true); }}>
              <ChevronDown className="size-4" /></Button>
          </div>
        </div>
        <div key={activeQuestion.id} tabIndex={0} role="region" aria-label="Question text" data-long={longQuestionBody ? '' : undefined}
          onClick={handleMentionClick}
          className="question-dock-body mx-auto mb-1 w-full max-w-3xl rounded-sm pt-1 pb-0.5 text-sm break-words focus-visible:outline-2 focus-visible:outline-ring @[560px]:mb-1.5 @[560px]:pt-1.5">
          <div ref={dockBodyContent}><Markdown text={activeQuestion.text} fileEndpoint={questionFileEndpoint} words={context.names} /></div>
        </div>
        <div className="mx-auto w-full max-w-3xl shrink-0">
          {jumpError && <p role="alert" className="mb-1 text-xs text-destructive">{jumpError}</p>}
          <QuestionCard key={activeQuestion.id} message={activeQuestion} supportsImages={supportsImages}
            onAnswer={answer} inputRef={dockInput} attachRef={dockAttach} className="space-y-1.5 @[560px]:space-y-2" compact />
        </div>
      </section>;
    })()}
    <div hidden={composerHidden} className={composerHidden ? 'hidden' : 'team-composer border-t bg-background px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6'}>
      <div className="mx-auto max-w-3xl space-y-2">
        {task && <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
          <span className="min-w-0 truncate">Writing in #{task.number} {task.title}{detail.items.some((item) => item.taskId === task.id) &&
            ` · ${detail.items.filter((item) => item.taskId === task.id && item.status === 'done').length} of ${detail.items.filter((item) => item.taskId === task.id && item.status !== 'dropped').length} ${itemStatusNames.done.toLowerCase()}`}</span>
          <button type="button" aria-label="Write a new request instead" title="Write a new request instead" className="rounded p-0.5 hover:text-foreground" onClick={() => selectTask()}><X className="size-3.5" /></button>
          {isOpen(task.phase) && <Button type="button" variant="ghost" size="sm" className="ml-auto h-7 text-destructive" onClick={() => {
            if (window.confirm(`Stop #${task.number}? Running turns are interrupted. Finished work stays on its branch.`)) void act(() => post(`${path}/tasks/${task.id}/stop`, {}));
          }}><CircleStop />Stop task</Button>}
        </div>}
        {(error || loadError) && <p role="alert" className="break-words text-sm text-destructive">{error || loadError}</p>}
        <form className="space-y-2" onSubmit={(event) => { event.preventDefault(); void send(); }}
          onFocusCapture={collapseForMobileInput} onPointerDownCapture={collapseForMobileInput}
          onCompositionStartCapture={() => { composingComposer.current = true; }}
          onCompositionEndCapture={() => { composingComposer.current = false; }}
          onDragOver={(event) => { if (supportsImages && event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
          onDrop={(event) => { if (!supportsImages) return; event.preventDefault(); void attach(Array.from(event.dataTransfer.files)); }}>
          {images.length > 0 && <div aria-label="Attached images" className="flex items-center gap-2 overflow-x-auto py-1">
            {images.map((image) => <div key={image.id} className="relative shrink-0 rounded-lg border bg-muted/30 p-1" title={image.name}>
              <img src={image.url} alt={image.name} className="size-16 rounded object-contain" />
              <button type="button" aria-label={`Remove ${image.name}`} disabled={sending || attaching}
                onClick={() => setDraft(id, { images: images.filter((entry) => entry.id !== image.id) })}
                className="absolute right-0 top-0 rounded-full border bg-background p-0.5 shadow-sm focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"><X className="size-3.5" /></button>
            </div>)}
          </div>}
          <div className="flex items-end gap-2">
            {supportsImages && <>
              <input ref={fileInput} type="file" accept={IMAGE_TYPES.join(',')} aria-label="Attachment images" multiple hidden
                onChange={(event) => { void attach(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
              <Button type="button" size="icon-lg" variant="outline" aria-label="Attach images" title="Attach images (or paste / drop)"
                disabled={sending || attaching} onClick={() => fileInput.current?.click()}><Paperclip className="size-4" /></Button>
            </>}
            <MentionInput ref={input} value={text} disabled={sending} members={mentionable} order={context.order}
              placeholder={task ? `Add to #${task.number}` : 'Tell the team what you want'} onChange={(next) => { collapseForMobileInput(); setDraft(id, { text: next }); }} />
            <Button type="submit" size="icon-lg" aria-label={targets.length ? `Send to ${targets.map(({ handle }) => handle).join(', ')}` : 'Send to the team'} disabled={sending || attaching || !canSend}>
              {sending ? <LoaderCircle className="motion-safe:animate-spin" /> : <ArrowUp />}</Button>
          </div>
        </form>
      </div>
    </div>
  </main>
  </>;
}
