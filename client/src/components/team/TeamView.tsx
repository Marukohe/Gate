import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, AtSign, Check, ChevronDown, CircleStop, ExternalLink, LoaderCircle, Paperclip, Pause, Play, RotateCcw, Settings2, X } from 'lucide-react';
import { Popover } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { Menu, MenuContent, MenuItem, MenuLabel, MenuTrigger } from '@/components/ui/menu';
import { useEvents } from '@/hooks/use-events';
import { api, post } from '@/lib/api';
import { clipboardImages, readImages, type ImageAttachment } from '@/lib/image-attachments';
import { useMonitorStore } from '@/stores/monitor-store';
import { sessionKey } from '@/stores/session-view-store';
import { useTeamStore } from '@/stores/team-store';
import { IMAGE_TYPES } from '@shared/images';
import type { TeamActivity, TeamMember } from '@shared/types';
import { MemberSessionSummary, TeamSettings, type MemberTurnState } from './TeamEditor';
import { TeamMessageRow, type RowContext } from './TeamMessageRow';
import { isOpen, itemStatusNames, phaseNames, roleNames } from './labels';
import { MentionInput } from './MentionInput';
import { addressTo, everyone, mentionPlugin, recipients } from './mentions';
import { MemberAvatar } from './MemberAvatar';

const quietMembers: TeamMember[] = [];
const emptyImages: ImageAttachment[] = [];
const elapsed = (from?: number) => {
  if (!from) return '';
  const minutes = Math.floor((Date.now() - from) / 60_000);
  return minutes < 1 ? 'just started' : minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

function MemberChip({ member, index, activity, lastMessageId, onPause, onMention, onRenew, onOpenSession }: {
  member: TeamMember; index: number; activity: TeamActivity[]; lastMessageId?: number; onPause: (paused: boolean) => void; onMention?: () => void; onRenew: () => void; onOpenSession: RowContext['onOpenSession'];
}) {
  const server = useMonitorStore((state) => state.servers?.find(({ id }) => id === member.serverId));
  const session = server?.sessions.find(({ id }) => id === member.sessionId);
  const mentioning = useRef(false);
  const running = activity.find(({ state }) => state === 'running');
  const state = member.paused ? 'Paused' : running ? 'Working' : activity.length ? 'Up next' : server && server.state !== 'connected' ? 'Offline' : 'Idle';
  return <Popover.Root>
    <Popover.Trigger asChild><button type="button" aria-label={`${member.handle}, ${roleNames[member.role]}, ${state}`}
      className="member-button" title={`${member.handle} · ${state}`}>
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
  const setDraft = useTeamStore((state) => state.setDraft);
  const [settings, setSettings] = useState(false);
  const [sending, setSending] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [error, setError] = useState('');
  const [loadingOlder, setLoadingOlder] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const savedScroll = useRef<number | null>(null);
  const anchor = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const input = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const mentioned = useRef(false);
  const focusAfterPaste = useRef(false);
  const alive = useRef(true);
  const path = `/teams/${encodeURIComponent(id)}`;

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  // Before the next key arrives, so that fast typing continues after the inserted name.
  useLayoutEffect(() => {
    if (!mentioned.current) return;
    mentioned.current = false;
    const end = input.current?.value.length ?? 0;
    input.current?.setSelectionRange(end, end);
  }, [draft?.text]);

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

  useLayoutEffect(() => {
    if (visible && !sending && !attaching && focusAfterPaste.current) {
      focusAfterPaste.current = false;
      if (!document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) {
        input.current?.focus({ preventScroll: true });
      }
    }
  }, [visible, sending, attaching]);

  useEffect(() => {
    const paste = (event: ClipboardEvent) => {
      if (!visible || !supportsImages || settings || event.defaultPrevented || !event.clipboardData || sending || attaching) return;
      const target = event.target instanceof Element ? event.target : null;
      // Leave other editors (including answer inputs) and dialogs alone; plain text keeps normal paste behavior.
      if (target?.closest('#session-sidebar, #session-tools, [role="dialog"], [role="alertdialog"]') || document.querySelector('[role="dialog"][data-state="open"]')) return;
      if (target?.closest('input, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]') && target !== input.current) return;
      const files = clipboardImages(event.clipboardData);
      if (!files.length) return;
      event.preventDefault();
      focusAfterPaste.current = true;
      void attach(files);
    };
    document.addEventListener('paste', paste);
    return () => document.removeEventListener('paste', paste);
  }, [attach, attaching, sending, settings, supportsImages, visible]);

  const members = useMemo(() => detail?.members.filter(({ removed }) => !removed) ?? quietMembers, [detail?.members]);
  const taskId = detail?.tasks.some((task) => task.id === draft?.taskId) ? draft?.taskId : undefined;
  const mentionable = useMemo(() => members.filter((member) => !member.taskId || member.taskId === taskId), [members, taskId]);
  const task = detail?.tasks.find((entry) => entry.id === taskId);
  const messages = useMemo(() => detail?.messages.filter((message) => !taskId || message.taskId === taskId) ?? [], [detail?.messages, taskId]);
  const lastId = messages.at(-1)?.id;
  const selectTask = useCallback((next?: string) => { atBottom.current = true; setDraft(id, { taskId: next }); }, [id, setDraft]);
  const answer = useCallback(async (message: number, text: string, images?: string[]) => {
    await post(`${path}/messages/${message}/answer`, images?.length ? { text, images } : { text });
    await load(id);
  }, [id, load, path]);
  const order = useMemo(() => new Map(detail?.members.map((member, index) => [member.id, index])), [detail?.members]);
  const names = useMemo(() => mentionPlugin(members, order), [members, order]);
  const context = useMemo<RowContext>(() => ({
    active: members, names, order, supportsImages,
    members: new Map(detail?.members.map((member) => [member.id, member])), items: new Map(detail?.items.map((item) => [item.id, item])),
    tasks: new Map(detail?.tasks.map((entry) => [entry.id, entry])),
    working: new Set(detail?.activity.flatMap(({ state, itemId }) => state === 'running' && itemId ? [itemId] : [])),
    onOpenSession, onTask: selectTask, onAnswer: answer,
  }), [detail, members, names, order, supportsImages, onOpenSession, selectTask, answer]);

  useLayoutEffect(() => {
    if (settings) return;
    const element = scroller.current;
    if (!element || element.clientHeight === 0) return;
    if (anchor.current !== null) { element.scrollTop = element.scrollHeight - anchor.current; anchor.current = null; }
    else if (atBottom.current) element.scrollTop = element.scrollHeight;
    else if (savedScroll.current !== null) element.scrollTop = savedScroll.current;
    savedScroll.current = null;
  }, [settings, lastId, messages.length, taskId, detail?.activity.length]);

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
    input.current?.focus();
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

  return <>
    {settings && <TeamSettings team={detail.team} members={detail.members} memberTurns={memberTurns} onClose={(refreshed) => { setSettings(false); if (!refreshed) void load(id); }}
      onDeleted={() => { void useTeamStore.getState().refresh(); onClosed(); }} />}
    <main aria-label={`Team ${team.name}`} hidden={settings} className={settings ? 'hidden' : 'flex h-full min-h-0 flex-col'}>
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
    <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto" onScroll={({ currentTarget: element }) => {
      if (settings || element.clientHeight === 0) return;
      atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 60;
    }}>
      <div role="log" aria-label="Group messages" className="mx-auto max-w-3xl px-4 py-4 sm:px-6" onClick={(event) => {
        const name = (event.target as Element).closest<HTMLElement>('[data-mention]')?.dataset.mention;
        if (name) mentionMember(name);
      }}>
        {detail.hasMore && <div className="pb-3 text-center"><Button variant="ghost" size="sm" disabled={loadingOlder} onClick={() => {
          setLoadingOlder(true);
          anchor.current = scroller.current ? scroller.current.scrollHeight - scroller.current.scrollTop : null;
          void useTeamStore.getState().loadOlder(id).catch((error: Error) => { anchor.current = null; setError(error.message); }).finally(() => setLoadingOlder(false));
        }}>Show earlier messages</Button></div>}
        {!messages.length && <div className="py-16 text-center"><h1 className="text-lg font-medium tracking-tight">{team.name}</h1>
          <p className="mx-auto mt-2 max-w-md text-sm text-muted-foreground">{team.goal}</p>
          <p className="mx-auto mt-4 max-w-md text-sm text-muted-foreground">Tell the team what you want in one message. The lead splits the work, and you can follow it here.</p></div>}
        {messages.map((message, index) => <TeamMessageRow key={message.id} message={message} previous={messages[index - 1]} context={context} showTask={!taskId && detail.tasks.length > 1} />)}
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
    <div className="border-t bg-background px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-6">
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
              placeholder={task ? `Add to #${task.number}` : 'Tell the team what you want'} onChange={(next) => setDraft(id, { text: next })} />
            <Button type="submit" size="icon-lg" aria-label={targets.length ? `Send to ${targets.map(({ handle }) => handle).join(', ')}` : 'Send to the team'} disabled={sending || attaching || !canSend}>
              {sending ? <LoaderCircle className="motion-safe:animate-spin" /> : <ArrowUp />}</Button>
          </div>
        </form>
      </div>
    </div>
  </main>
  </>;
}
