import { memo, useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { ArrowRight, ArrowUpRight, Check, ChevronDown, ChevronRight, CircleAlert, CircleCheck, CircleHelp, GitBranch, GitCommitHorizontal, Paperclip, Undo2, X } from 'lucide-react';
import { GateMark } from '@/components/GateMark';
import { ChatImage } from '@/components/chat/ChatImage';
import { Markdown, type TextPlugin } from '@/components/Markdown';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FoldLongCode } from '@/lib/fold-long-code';
import { clipboardImages, readImages, type ImageAttachment } from '@/lib/image-attachments';
import { useTeamStore } from '@/stores/team-store';
import { IMAGE_TYPES } from '@shared/images';
import type { TeamItem, TeamItemStatus, TeamMember, TeamMessage, TeamTask, TeamWorkspace } from '@shared/types';
import { itemStatusNames, roleLabel } from './labels';
import { MemberAvatar } from './MemberAvatar';
import { hueOf, initialOf, splitMentions } from './mentions';
import { openParts } from './open-parts';
import { alertHeading } from './simple';

const emptyImages: ImageAttachment[] = [];

export interface RowContext {
  members: Map<string, TeamMember>; order: Map<string, number>; items: Map<string, TeamItem>; tasks: Map<string, TeamTask>; working: Set<string>;
  // Members who can be addressed now, and the plugin that shows their names as tags.
  active: TeamMember[]; names: TextPlugin; supportsImages: boolean;
  onOpenSession: (serverId: string, sessionId: string) => void; onTask: (id: string) => void;
  onAnswer: (id: number, text: string, images?: string[]) => Promise<void>;
  onSelectQuestion?: (id: number) => void;
  // The dock shows the open questions in full.
  docked: boolean;
}

// A click anywhere on data-mention starts a message to that member. The group view handles it.
function MentionTag({ member, index, text }: { member: TeamMember; index?: number; text: string }) {
  return <button type="button" className="team-mention" data-mention={member.handle} title={`Write to ${member.handle}, ${roleLabel(member)}`}
    style={{ '--team-hue': hueOf(index) } as CSSProperties}><span className="team-at" data-initial={initialOf(member)}>{text.slice(0, 1)}</span>{text.slice(1)}</button>;
}

const statusTone: Record<TeamItemStatus, string> = {
  waiting: 'none', working: 'running',
  review: 'running',
  merging: 'running',
  conflict: 'waiting',
  done: 'passed', dropped: 'none',
};
const time = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });

type Tone = 'good' | 'open' | 'bad';
const toneIcons = { good: 'monitor-passed', open: 'monitor-waiting', bad: 'text-destructive' };

function Entries({ entries, tone }: { entries: string[]; tone: Tone }) {
  const Icon = tone === 'good' ? Check : CircleAlert;
  return <ul className="mt-1.5 space-y-1">{entries.map((entry, index) => <li key={index} className="flex gap-2 text-sm">
    <Icon className={`mt-0.5 size-3.5 shrink-0 ${toneIcons[tone]}`} aria-hidden="true" /><span className="min-w-0 break-words">{entry}</span></li>)}</ul>;
}
function Notes({ title, entries, tone }: { title: string; entries?: string[]; tone: Tone }) {
  if (!entries?.length) return null;
  if (tone === 'open') return <div className="mt-3 text-sm"><h4 className="flex items-center gap-1.5 text-xs font-medium"><CircleAlert aria-hidden="true" className="size-3.5 monitor-waiting" />{title}</h4>
    <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground marker:text-muted-foreground">{entries.map((entry, index) => <li key={index} className="break-words">{entry}</li>)}</ul></div>;
  return <div className="mt-2.5"><h4 className="text-xs font-medium text-muted-foreground">{title}</h4><Entries entries={entries} tone={tone} /></div>;
}
// Details stay one click away so that the group reads like a conversation.
// While closed they hold only plain text, which find in page can still reach and open.
function Folded({ id, label, text, children }: { id: string; label: string; text: string; children: ReactNode }) {
  const [open, setOpen] = useState(() => openParts.has(id));
  return <details open={open} className="team-details mt-1.5" onToggle={(event) => {
    if (event.target !== event.currentTarget) return;
    setOpen(event.currentTarget.open);
    if (event.currentTarget.open) openParts.add(id); else openParts.delete(id);
  }}><summary className="inline-flex cursor-pointer items-center gap-1 rounded text-xs text-muted-foreground hover:text-foreground">
    <ChevronRight className="size-3" aria-hidden="true" />{label}</summary><div className="mt-1 border-l pl-3">{open ? children : text}</div></details>;
}

// The card keeps showing the current state, so the plan and the real progress stay in one place.
function PlanCard({ ids, context }: { ids: string[]; context: RowContext }) {
  const items = ids.map((id) => context.items.get(id)).filter((item): item is TeamItem => !!item);
  return <ol className="mt-2.5 divide-y border-y">{items.map((item) => {
    const assignee = context.members.get(item.assigneeId);
    const reviewer = item.reviewerId ? context.members.get(item.reviewerId) : undefined;
    return <li key={item.id} className="flex min-w-0 items-start gap-2.5 py-2.5">
      <MemberAvatar member={assignee} index={context.order.get(item.assigneeId)} active={context.working.has(item.id)} size="size-6" />
      <div className="min-w-0 flex-1">
        <p className={`text-sm font-medium break-words ${item.status === 'dropped' ? 'text-muted-foreground line-through' : ''}`}>{item.title}</p>
        <p className="mt-0.5 text-xs break-words text-muted-foreground">@{assignee?.handle ?? 'former member'}
          {reviewer && ` · review by @${reviewer.handle}`}{item.after.length > 0 && ` · after ${item.after.join(', ')}`}
          {item.rounds > 0 && ` · returned ${item.rounds}×`}</p>
      </div>
      <span className="flex shrink-0 items-center gap-1.5 pt-0.5 text-xs text-muted-foreground">{item.status === 'done' ? <Check aria-hidden="true" className="size-3.5 monitor-passed" /> : <span aria-hidden="true" className={`monitor-dot monitor-${statusTone[item.status]}`} />}{itemStatusNames[item.status]}</span>
    </li>;
  })}</ol>;
}

export function QuestionCard({ message, supportsImages, onAnswer, inputRef, attachRef, className, compact }: {
  message: TeamMessage; supportsImages: boolean; onAnswer: RowContext['onAnswer'];
  inputRef?: RefObject<HTMLInputElement | null>; attachRef?: RefObject<((files: File[]) => Promise<void>) | null>;
  className?: string; compact?: boolean;
}) {
  const draftKey = `${message.teamId}:${message.id}`;
  const draft = useTeamStore((state) => state.answerDrafts[draftKey]);
  const setAnswerDraft = useTeamStore((state) => state.setAnswerDraft);
  const clearAnswerDraft = useTeamStore((state) => state.clearAnswerDraft);
  const [busy, setBusy] = useState(false);
  const [attaching, setAttaching] = useState(false);
  const [error, setError] = useState('');
  const fileInput = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const open = !!message.payload.open;
  const attach = async (files: File[]) => {
    if (!open || !supportsImages || !files.length || busy || attaching) return;
    const current = useTeamStore.getState().answerDrafts[draftKey]?.images ?? emptyImages;
    setAttaching(true); setError('');
    try {
      const added = await readImages(files, current);
      if (alive.current) setAnswerDraft(draftKey, { images: [...current, ...added] });
    } catch (e) { if (alive.current) setError((e as Error).message); } finally { if (alive.current) setAttaching(false); }
  };
  useEffect(() => {
    if (!attachRef) return;
    attachRef.current = attach;
    return () => { attachRef.current = null; };
  });
  if (!open) {
    if (message.payload.answer === undefined) return null;
    return <p className="mt-2 text-sm text-muted-foreground">{message.payload.answer ? `Answered: ${message.payload.answer}` : 'Answered with images'}</p>;
  }
  const text = draft?.text ?? '';
  const images = draft?.images ?? emptyImages;
  const send = async (answer: string, attachments = images) => {
    if (busy || attaching || (!answer && !attachments.length)) return;
    setBusy(true); setError('');
    try {
      await onAnswer(message.id, answer, attachments.length ? attachments.map((image) => image.url) : undefined);
      clearAnswerDraft(draftKey);
    } catch (error) { if (alive.current) { setError((error as Error).message); setBusy(false); } }
  };
  return <div className={className ?? 'mt-3 space-y-2'}>
    {!!message.payload.options?.length && <div className={compact
      ? 'question-dock-options flex flex-nowrap gap-1.5 overflow-x-auto [scrollbar-width:none] @[560px]:max-h-24 @[560px]:flex-wrap @[560px]:overflow-y-auto'
      : 'flex max-h-24 flex-wrap gap-2 overflow-y-auto'}>{message.payload.options.map((option) =>
      <Button key={option} type="button" size="sm" variant="outline"
        className={compact
          ? 'h-7 shrink-0 px-2.5 py-1 text-xs whitespace-nowrap @[560px]:h-auto @[560px]:min-h-8 @[560px]:px-3 @[560px]:py-1.5 @[560px]:text-sm @[560px]:whitespace-normal'
          : 'h-auto min-h-8 py-1.5 text-left whitespace-normal'}
        disabled={busy || attaching} onClick={() => void send(option)}>{option}</Button>)}</div>}
    <form className={compact ? 'flex flex-col gap-1.5 @[560px]:gap-2' : 'space-y-2'} onSubmit={(event) => { event.preventDefault(); void send(text.trim()); }}
      onDragOver={(event) => { if (supportsImages && event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
      onDrop={(event) => { if (!supportsImages) return; event.preventDefault(); void attach(Array.from(event.dataTransfer.files)); }}>
      {images.length > 0 && <div aria-label="Answer images" className={`flex items-center gap-2 overflow-x-auto ${compact ? 'py-0.5 @[560px]:py-1' : 'py-1'}`}>
        {images.map((image) => <div key={image.id} className={`relative shrink-0 rounded-lg border bg-muted/30 ${compact ? 'p-0.5 @[560px]:p-1' : 'p-1'}`} title={image.name}>
          <img src={image.url} alt={image.name} className={compact ? 'size-10 rounded object-contain @[560px]:size-12' : 'size-14 rounded object-contain'} />
          <button type="button" aria-label={`Remove ${image.name}`} disabled={busy || attaching}
            onClick={() => setAnswerDraft(draftKey, { images: images.filter((entry) => entry.id !== image.id) })}
            className="absolute right-0 top-0 rounded-full border bg-background p-0.5 shadow-sm focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"><X className="size-3" /></button>
        </div>)}
      </div>}
      <div className="flex gap-2">
        {/* Keep the slot even if an older server declines after typing begins. */}
        {!supportsImages && <span aria-hidden="true" className={compact ? 'question-attach-slot h-8 w-8 shrink-0 @[560px]:h-9 @[560px]:w-9' : 'h-9 w-9 shrink-0'} />}
        {supportsImages && <>
          <input ref={fileInput} type="file" accept={IMAGE_TYPES.join(',')} aria-label="Answer attachment images" multiple hidden
            onChange={(event) => { void attach(Array.from(event.target.files ?? [])); event.target.value = ''; }} />
          <Button type="button" size="icon-sm" variant={compact ? 'ghost' : 'outline'} className={compact ? 'h-8 w-8 shrink-0 @[560px]:h-9 @[560px]:w-9' : 'h-9 w-9 shrink-0'} aria-label="Attach images to answer" title="Attach images (or paste / drop)"
            disabled={busy || attaching} onClick={() => fileInput.current?.click()}><Paperclip className="size-4" /></Button>
        </>}
        <Input ref={inputRef} aria-label="Your answer" placeholder="Or write an answer" className={compact ? 'h-8 @[560px]:h-9' : undefined} value={text} disabled={busy}
          onChange={(event) => setAnswerDraft(draftKey, { text: event.target.value })}
          onPaste={(event) => {
            if (!supportsImages || busy || attaching) return;
            const files = clipboardImages(event.clipboardData);
            if (!files.length) return;
            event.preventDefault();
            void attach(files);
          }} />
        <Button size="sm" variant="outline" className={compact ? 'h-8 @[560px]:h-9' : 'h-9'} disabled={busy || attaching || (!text.trim() && !images.length)}>Answer</Button>
      </div>
    </form>
    {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
  </div>;
}

interface RowProps {
  message: TeamMessage; previous?: TeamMessage; context: RowContext; showTask: boolean; highlighted: boolean;
  // Simple mode: one "Details" for everything that is not the message itself, and a heading on what must not be missed.
  simple?: boolean; alert?: boolean; routine?: TeamMessage[];
}

// Everything a row reads from the team. A refresh brings new objects, so rows compare these by content.
function rowFacts({ message, previous, context, showTask, highlighted, simple, alert, routine }: RowProps) {
  const { payload } = message;
  const members = [message.from, message.to, ...payload.asked?.map(({ id }) => id) ?? []];
  const items = [message.itemId, ...payload.items ?? []].map((id) => id ? context.items.get(id) : undefined);
  for (const item of items) if (item) members.push(item.assigneeId, item.reviewerId);
  const task = message.taskId ? context.tasks.get(message.taskId) : undefined;
  return JSON.stringify([message, previous && [previous.from, previous.taskId, previous.createdAt, previous.kind], simple, alert, routine?.map(({ id }) => id), context.docked, showTask, highlighted, context.supportsImages, context.names.id,
    task && [task.number, task.title], members.map((id) => id && [context.members.get(id)?.handle, context.members.get(id)?.role, context.members.get(id)?.title, context.order.get(id)]),
    items.map((item) => item && [item.title, item.status, item.rounds, item.after, context.working.has(item.id)])]);
}
const sameRow = (before: RowProps, after: RowProps) => (before.message === after.message && before.context === after.context
  && before.previous === after.previous && before.showTask === after.showTask && before.simple === after.simple && before.alert === after.alert && before.routine === after.routine && before.highlighted === after.highlighted) || rowFacts(before) === rowFacts(after);

// Everything about a message that Simple mode keeps out of the chat, in one place.
function Details({ message, context, routine = [], fileEndpoint }: { message: TeamMessage; context: RowContext; routine?: TeamMessage[]; fileEndpoint: string }) {
  const { kind, payload } = message, open = payload.unverified?.length ?? 0;
  const steps = kind === 'plan' ? (payload.items ?? []).map((id) => context.items.get(id)).filter((item): item is TeamItem => !!item && item.status !== 'dropped') : [];
  const workspaces = kind === 'report' ? payload.workspaces ?? [] : [];
  const texts = [...payload.reasons ?? [], payload.summary, payload.understanding, ...payload.unverified ?? [], ...payload.evidence ?? [], ...payload.earlier ?? [],
    payload.commit, ...workspaces.map(({ branch, directory }) => `${branch ?? ''} ${directory}`), ...routine.map(({ text }) => text)].filter((entry): entry is string => !!entry);
  if (!texts.length && !steps.length) return null;
  const task = message.taskId ? context.tasks.get(message.taskId) : undefined;
  const label = steps.length ? `${steps.length} step${steps.length === 1 ? '' : 's'}, ${steps.filter(({ status }) => status === 'done').length} done` : 'Details';
  return <Folded id={`${message.id}-details`} label={`${label}${open ? ` · ${open} not checked` : ''}`} text={[...steps.map(({ title }) => title), ...texts].join('\n')}>
    {task && <p className="text-xs text-muted-foreground">#{task.number} {task.title}</p>}
    {kind === 'plan' && <PlanCard ids={payload.items ?? []} context={context} />}
    <Notes title="Must be fixed" entries={payload.reasons} tone="bad" />
    {payload.summary && <div className="mt-2 text-sm break-words"><Markdown text={payload.summary} fileEndpoint={fileEndpoint} words={context.names} /></div>}
    {payload.understanding && <p className="mt-2 text-sm break-words whitespace-pre-wrap">{payload.understanding}</p>}
    <Notes title="Not checked" entries={payload.unverified} tone="open" />
    <Notes title="Checked" entries={payload.evidence} tone="good" />
    <Notes title="Open points from earlier steps" entries={payload.earlier} tone="open" />
    {payload.commit && <Commit id={payload.commit} />}
    {workspaces.map((workspace) => <Branch key={workspace.directory} workspace={workspace} />)}
    {routine.map(({ id, text }) => <p key={id} className="mt-2 text-xs break-words text-muted-foreground">{text}</p>)}
  </Folded>;
}
const Commit = ({ id }: { id: string }) => <p className="mt-2 flex items-center gap-1.5 font-mono text-xs text-muted-foreground"><GitCommitHorizontal className="size-3.5" />{id.slice(0, 10)}</p>;
const Branch = ({ workspace: { branch, directory } }: { workspace: TeamWorkspace }) => <p className="flex min-w-0 items-start gap-1.5 py-0.5 text-xs text-muted-foreground">
  <GitBranch className="mt-px size-3.5 shrink-0" /><span className="min-w-0 break-all">{branch ? <><strong className="font-medium text-foreground">{branch}</strong> in </> : ''}{directory}</span></p>;

/** Inline link to the conversation a team started from; shared by the empty welcome block and the top of the chat. */
export function LeadSessionLink({ message, onOpenSession }: {
  message: TeamMessage;
  onOpenSession: (serverId: string, sessionId: string) => void;
}) {
  const { serverId, sessionId, sessionName } = message.payload;
  const name = sessionName?.trim();
  const content = name
    ? <><span>Continues “</span><span className="team-from-name">{name}</span><span>”</span></>
    : <span>Continues the original conversation</span>;
  if (!serverId || !sessionId) return <p className="team-from">{content}</p>;
  const label = name ? `Open the original conversation: ${name}` : 'Open the original conversation';
  return <button type="button" className="team-from" aria-label={label} title={label}
    onClick={() => onOpenSession(serverId, sessionId)}>
    {content}<ArrowUpRight aria-hidden="true" className="size-3" />
  </button>;
}

export const TeamMessageRow = memo(function TeamMessageRow({ message, previous: rawPrevious, context, showTask, highlighted, simple, alert, routine }: RowProps) {
  const previous = rawPrevious?.payload.leadSession ? undefined : rawPrevious;
  const { kind, payload, from } = message;
  const sender = context.members.get(from);
  const recipient = message.to ? context.members.get(message.to) : undefined;
  const task = message.taskId ? context.tasks.get(message.taskId) : undefined;
  const item = message.itemId ? context.items.get(message.itemId) : undefined;
  const sameTask = previous?.taskId === message.taskId;
  const showTime = !previous || previous.from !== from || message.createdAt - previous.createdAt > 5 * 60_000;
  const taskTag = showTask && !simple && task && !sameTask && <button type="button" onClick={() => context.onTask(task.id)} title={task.title}
    className="shrink-0 text-xs text-muted-foreground tabular-nums hover:text-foreground">#{task.number}</button>;
  // Full mode keeps session links on messages; direct user-facing session alerts keep one in simple mode too.
  const directSessionAlert = kind === 'system' && message.to === 'user' && message.serverId && message.sessionId;
  const link = !simple && message.serverId && message.sessionId && <button type="button" className={directSessionAlert ? 'message-session' : 'message-action message-session'}
    onClick={() => context.onOpenSession(message.serverId!, message.sessionId!)}>Open session<ArrowUpRight aria-hidden="true" className="size-3.5" /></button>;

  // File links resolve on the machine and in the directory of the session that wrote the message.
  const fileEndpoint = message.serverId && message.sessionId
    ? `/api/servers/${encodeURIComponent(message.serverId)}/sessions/${encodeURIComponent(message.sessionId)}/file` : '';

  // The conversation this team started from, which has left the list on the side.
  if (payload.leadSession) {
    return <article className="flex justify-center" data-kind={kind} data-message-id={message.id}>
      <LeadSessionLink message={message} onOpenSession={context.onOpenSession} />
    </article>;
  }

  if (alert) {
    const { title, bad } = alertHeading(message, (id) => context.members.get(id ?? '')?.handle ?? 'Gate');
    return <article className="flex min-w-0 gap-3 pt-[1.125rem]" data-kind={kind} data-alert={bad ? 'bad' : 'calm'} data-message-id={message.id}>
      <CircleAlert aria-hidden="true" strokeWidth={1.5} className={`size-7 shrink-0 ${bad ? 'monitor-error' : 'text-muted-foreground'}`} />
      <div className="min-w-0 flex-1 pt-0.5">
        <header className="flex min-w-0 items-start gap-2"><h3 className={`min-w-0 flex-1 text-sm font-semibold break-words ${bad ? 'monitor-error' : 'text-muted-foreground'}`}>{title}
          <time className="ml-2 text-xs font-normal text-muted-foreground" dateTime={new Date(message.createdAt).toISOString()}>{time.format(message.createdAt)}</time></h3></header>
        <div className="text-sm leading-[1.375rem] break-words"><FoldLongCode value={!!simple}><Markdown text={message.text} fileEndpoint={fileEndpoint} words={context.names} /></FoldLongCode></div>
        {directSessionAlert && <div className="mt-2"><Button type="button" variant="outline" size="sm"
          onClick={() => context.onOpenSession(message.serverId!, message.sessionId!)}>Open session<ArrowUpRight /></Button></div>}
        <Details message={message} context={context} routine={routine} fileEndpoint={fileEndpoint} />
      </div>
    </article>;
  }
  // The dock has the full question and its choices, so the chat only says that it is there.
  if (simple && kind === 'question' && payload.open && context.docked) return <article className="pt-[0.875rem]" data-kind={kind} data-message-id={message.id}>
    <button type="button" className={`team-line w-full ${highlighted ? 'bg-muted/70' : ''}`} onClick={() => context.onSelectQuestion?.(message.id)}>
      <span className="team-line-faces">{sender ? <MemberAvatar member={sender} index={context.order.get(from)} size="size-7" /> : <GateMark variant="avatar" />}</span>
      <span className="min-w-0 flex-1 truncate"><strong className="font-medium text-foreground">{sender?.handle ?? 'Gate'}</strong> <span className="monitor-waiting">asked you a question</span> · answer below</span>
      <ChevronDown aria-hidden="true" className="size-3.5 shrink-0" /></button></article>;

  if (kind === 'handoff') return <article className="flex min-w-0 items-center gap-2 py-1.5 pl-10 text-sm text-muted-foreground" data-kind={kind} data-message-id={message.id}>
    {taskTag}<ArrowRight className="size-4 shrink-0" aria-hidden="true" />
    <p className="min-w-0 break-words">{sender ? `@${sender.handle} ` : ''}hands over to <strong className="font-medium text-foreground">@{recipient?.handle ?? 'former member'}</strong>. {message.text}</p>
  </article>;
  if (kind === 'system') return <article className="flex min-w-0 items-start gap-2 py-1.5 pl-10 text-xs leading-relaxed text-muted-foreground" data-kind={kind} data-message-id={message.id}>
    {taskTag}<p className="min-w-0 flex-1 break-words">{sender ? `@${sender.handle}: ` : ''}{message.text}</p>{link}</article>;

  if (from === 'user') {
    const images = payload.images ?? [];
    const showRecipient = !!(recipient && recipient.role !== 'lead');
    const showHeader = !!(taskTag || showRecipient || showTime);
    return <article className={`flex justify-end ${previous?.from === from && sameTask ? 'pt-2' : 'pt-[1.375rem]'}`} data-kind={kind} data-message-id={message.id}>
      <div className="flex max-w-[85%] min-w-0 flex-col items-end">
        {showHeader && <div className="mb-1 flex max-w-full flex-wrap items-center justify-end gap-x-2 gap-y-0.5 text-xs text-muted-foreground">{taskTag}{showRecipient && <span className="min-w-0 break-all">to @{recipient.handle}</span>}
          {showTime && <time className="whitespace-nowrap" dateTime={new Date(message.createdAt).toISOString()}>{time.format(message.createdAt)}</time>}</div>}
        {message.text && <p className="max-w-full min-w-0 rounded-[1.125rem] bg-muted px-[0.9375rem] py-[0.5625rem] text-[0.9375rem] leading-6 break-words whitespace-pre-wrap">{splitMentions(message.text, context.active).map((part, index) =>
          typeof part === 'string' ? part : part.member ? <MentionTag key={index} member={part.member} index={context.order.get(part.member.id)} text={part.text} />
            : <span key={index} className="team-mention">{part.text}</span>)}</p>}
        {images.length > 0 && <div className={`flex max-w-full flex-wrap justify-end gap-2 ${message.text ? 'mt-2' : ''}`}>
          {images.map((image, index) => <ChatImage key={image.id}
            src={`/api/teams/${encodeURIComponent(message.teamId)}/images/${encodeURIComponent(image.id)}`} index={index} />)}
        </div>}
      </div>
    </article>;
  }

  let badge: ReactNode = null, frame = '';
  if (kind === 'reject') {
    badge = <span className="flex items-center gap-1 text-xs font-medium text-destructive"><Undo2 className="size-3.5" />{payload.acceptance ? 'Final check failed' : `Returned${payload.round ? `, round ${payload.round}` : ''}`}</span>;
  } else if (kind === 'approve') {
    badge = <span className="flex items-center gap-0.5 text-xs font-medium whitespace-nowrap monitor-passed sm:gap-1"><CircleCheck className="size-3.5" />{payload.acceptance ? 'Final check passed' : 'Approved'}</span>;
  } else if (kind === 'doubt') {
    badge = <span className={`flex items-center gap-1 text-xs font-medium ${payload.open ? 'monitor-waiting' : 'text-muted-foreground'}`}><CircleAlert className="size-3.5" />{payload.open ? 'Open doubt' : 'Doubt settled'}</span>;
  } else if (kind === 'question') {
    badge = simple && !payload.open ? null : <span className={`flex items-center gap-1 text-xs font-medium ${payload.open ? 'monitor-waiting' : 'text-muted-foreground'}`}><CircleHelp className="size-3.5" />{payload.open ? 'Needs you' : 'Answered'}</span>;
    if (payload.open) frame = 'mt-1.5 rounded-lg border border-[color-mix(in_srgb,var(--status-waiting)_45%,transparent)] p-3';
  } else if (kind === 'done') badge = <span className="text-xs text-muted-foreground">finished{item ? ` ${item.title}` : ''}</span>;
  else if (kind === 'report') badge = simple ? <span className="flex items-center gap-1 text-xs font-medium monitor-passed"><Check className="size-3.5" />Result</span> : <span className="text-xs font-medium">Result</span>;
  else if (payload.blocked) badge = <span className={`flex items-center gap-1 text-xs font-medium ${payload.open === false ? 'text-muted-foreground' : 'text-destructive'}`}><CircleAlert className="size-3.5" />{payload.open === false ? 'Was stuck' : 'Stuck'}</span>;
  // In full mode keep the route through the lead. In Simple mode the member speaks to the user.
  const directed = (simple && kind === 'answer' && payload.forUser) || !['ask', 'answer', 'notify', 'done', 'approve', 'reject'].includes(kind) ? []
    : (payload.asked ? payload.asked.map(({ id }) => context.members.get(id)) : [recipient]).filter((member): member is TeamMember => !!member);

  // Several remarks in a row read as one.
  const joined = simple && kind === 'message' && previous?.kind === 'message' && previous.from === from && sameTask && !showTime;
  return <article className={joined ? 'pt-2' : 'pt-[1.375rem]'} data-kind={kind} data-message-id={message.id}><div className={`flex min-w-0 gap-3 rounded-sm transition-colors ${highlighted ? 'bg-muted/70 shadow-[0_0_0_0.5rem] shadow-muted/70' : ''}`}>
    {joined ? <span className="w-7 shrink-0" /> : sender ? <button type="button" className="self-start rounded-full" data-mention={sender.handle} aria-label={`Write to ${sender.handle}`} title={`Write to ${sender.handle}, ${roleLabel(sender)}`}>
      <MemberAvatar member={sender} index={context.order.get(from)} size="size-7" /></button> : <GateMark variant="avatar" />}
    <div className="relative min-w-0 flex-1">
      {!joined && <header className={`mb-0.5 flex min-w-0 items-start gap-1 sm:gap-2 ${link ? 'sm:pr-28' : ''}`}>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1 gap-y-0.5 sm:gap-x-2">
          <span className="team-name text-[0.8125rem] font-semibold" style={sender && { '--team-hue': hueOf(context.order.get(from)) } as CSSProperties}>{sender?.handle ?? 'Gate'}</span>
          {directed.length > 0 && <span className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-xs text-muted-foreground"><span>to</span>{directed.map((member) => <button key={member.id} type="button" data-mention={member.handle} title={`Write to ${member.handle}, ${roleLabel(member)}`} className="max-w-full break-all text-left hover:text-foreground">{member.handle}</button>)}</span>}
          {badge}{taskTag}
          {showTime && <time className="text-xs whitespace-nowrap text-muted-foreground" dateTime={new Date(message.createdAt).toISOString()}>{time.format(message.createdAt)}</time>}
        </div>
      </header>}
      <div className={frame}>
        <div className="text-[0.9375rem] leading-6 break-words"><FoldLongCode value={!!simple}><Markdown text={message.text} fileEndpoint={fileEndpoint} words={context.names} /></FoldLongCode></div>
        {!simple && kind === 'plan' && <PlanCard ids={payload.items ?? []} context={context} />}
        {kind === 'question' && (payload.open
          ? <div className="mt-2.5 flex items-center gap-2">
              <Button type="button" size="sm" variant="outline" onClick={() => context.onSelectQuestion?.(message.id)}>Answer</Button>
            </div>
          : <QuestionCard key={String(payload.open)} message={message} supportsImages={context.supportsImages} onAnswer={context.onAnswer} />)}
        {simple ? <Details message={message} context={context} routine={routine} fileEndpoint={fileEndpoint} /> : <>
        <Notes title="Must be fixed" entries={payload.reasons} tone="bad" />
        {payload.summary && <Folded id={`${message.id}-summary`} label="Full result" text={payload.summary}><div className="text-sm break-words"><Markdown text={payload.summary} fileEndpoint={fileEndpoint} words={context.names} /></div></Folded>}
        {payload.understanding && <Folded id={`${message.id}-understanding`} label="Understanding of the request" text={payload.understanding}><p className="text-sm break-words whitespace-pre-wrap">{payload.understanding}</p></Folded>}
        {kind === 'report' ? <>
          <Notes title="Not verified" entries={payload.unverified} tone="open" />
          {!!payload.evidence?.length && <Folded id={`${message.id}-check`} label={`Final check: ${payload.evidence.length} result${payload.evidence.length === 1 ? '' : 's'}`} text={payload.evidence.join('\n')}><Entries entries={payload.evidence} tone="good" /></Folded>}
          {!!payload.earlier?.length && <Folded id={`${message.id}-earlier`} label={`Open points from earlier steps: ${payload.earlier.length}`} text={payload.earlier.join('\n')}><Entries entries={payload.earlier} tone="open" /></Folded>}
        </> : (!!payload.evidence?.length || !!payload.unverified?.length) &&
          <Folded id={`${message.id}-evidence`} label={[payload.evidence?.length && `${payload.evidence.length} checked`, payload.unverified?.length && `${payload.unverified.length} not verified`].filter(Boolean).join(', ')}
            text={[...payload.evidence ?? [], ...payload.unverified ?? []].join('\n')}>
            {!!payload.evidence?.length && <Entries entries={payload.evidence} tone="good" />}{!!payload.unverified?.length && <Entries entries={payload.unverified} tone="open" />}
          </Folded>}
        {kind === 'report' && !payload.unverified?.length && !payload.earlier?.length && <p className="mt-2.5 text-xs text-muted-foreground">No open points were reported.</p>}
        {kind === 'doubt' && !payload.open && <p className="mt-1 text-sm text-muted-foreground">Settled: {payload.answer}</p>}
        {payload.commit && <Commit id={payload.commit} />}
        {kind === 'report' && !!payload.workspaces?.length && <Folded id={`${message.id}-branches`} label={`${payload.workspaces.length} branch${payload.workspaces.length === 1 ? '' : 'es'}`} text={payload.workspaces.map(({ branch, directory }) => `${branch ?? ''} ${directory}`).join('\n')}>
          {payload.workspaces.map((workspace) => <Branch key={workspace.directory} workspace={workspace} />)}</Folded>}
        </>}
      </div>
      {link && <div className="message-foot">{link}</div>}
    </div>
  </div></article>;
}, sameRow);
