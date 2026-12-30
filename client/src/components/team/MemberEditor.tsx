import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Plus } from 'lucide-react';
import { ToolTag } from '@/components/monitor/ToolTag';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/ui/frame';
import { Input } from '@/components/ui/input';
import { SelectMenu } from '@/components/ui/select-menu';
import { Textarea } from '@/components/ui/textarea';
import { useMonitorStore } from '@/stores/monitor-store';
import type { LeadConversation } from '@/stores/new-team-store';
import { sessionKey } from '@/stores/session-view-store';
import { useTeamStore } from '@/stores/team-store';
import type { TeamMember, TeamMemberInput } from '@shared/types';
import { roleLabel } from './labels';
import { MemberAvatar } from './MemberAvatar';
import { MemberModelFields, type MemberTurnState } from './MemberModel';
import { addedDuty, basicRoles, changeRole, draftRow, freeHandle, lacksDuty, MAX_MEMBERS, presetOf, type MemberDraft, type RoleChoice } from './roster';
import { RolePicker } from './RolePicker';

export type RenewSessionTarget = { memberId: string; serverId: string; sessionId: string };

interface EditorProps {
  members: MemberDraft[]; onChange: (members: MemberDraft[]) => void; disabled?: boolean;
  selected?: string; onSelect: (key: string) => void;
  /** What still has to be filled in, shown in the member's row. */
  problemOf: (member: MemberDraft) => string | undefined;
  /** Shown while a member has no directory of its own. */
  directoryHint?: string;
  /** Other values that change with the tool. */
  onTool?: (member: MemberDraft, serverId: string) => Partial<MemberDraft>;
  // An existing team also has saved and running settings.
  originalMembers?: TeamMemberInput[]; liveMembers?: TeamMember[]; memberTurns?: Map<string, MemberTurnState>;
  onRenew?: (member: TeamMember, expected: RenewSessionTarget) => Promise<void>;
  /** A new team can start from a conversation. That is its lead, so the role, tool and directory are fixed. */
  conversation?: LeadConversation;
}

/** The members of a team: a list with the settings of one member beside it, or in a dialog where there is no room. */
export function MemberEditor(props: EditorProps) {
  const { members, onChange, disabled, onSelect, problemOf, liveMembers, conversation } = props;
  const servers = useMonitorStore((state) => state.servers);
  const catalogs = useTeamStore((state) => state.modelCatalogs);
  const loadModels = useTeamStore((state) => state.loadModels);
  const presets = useTeamStore((state) => state.roles) ?? basicRoles, presetDuty = useTeamStore((state) => state.presetDuty);
  const root = useRef<HTMLDivElement>(null);
  const [beside, setBeside] = useState(true), [sheet, setSheet] = useState(false);
  const [picker, setPicker] = useState<'add' | 'role' | null>(null);
  const focusRow = useRef<string | null>(null);
  useLayoutEffect(() => {
    const element = root.current!;
    const measure = () => { if (element.clientWidth) setBeside(element.clientWidth >= 640); };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const liveOf = (member: MemberDraft) => liveMembers?.find(({ id, serverId, cwd }) => id === member.id && serverId === member.serverId && cwd === member.cwd);
  const connections = useMemo(() => {
    const found = new Map<string, string | undefined>();
    for (const member of members) {
      const sessionId = liveMembers?.find(({ id, serverId, cwd }) => id === member.id && serverId === member.serverId && cwd === member.cwd)?.sessionId;
      if (member.serverId && !found.get(member.serverId)) found.set(member.serverId, sessionId);
    }
    if (conversation) found.set(conversation.serverId, conversation.sessionId);
    return found;
  }, [members, liveMembers, conversation]);
  useEffect(() => {
    // A member may acquire a session while the connection lookup is still pending.
    for (const [serverId, sessionId] of connections) void loadModels(serverId, sessionId);
  }, [catalogs, connections, loadModels]);

  const selected = members.find(({ key }) => key === props.selected) ?? members[0];
  const lead = members.find(({ role }) => role === 'lead');
  const colour = (member: MemberDraft) => {
    // The chat colours members by their place in the full roster, which includes former ones.
    const at = liveMembers?.findIndex(({ id }) => id === member.id) ?? -1;
    return at >= 0 ? at : (liveMembers?.length ?? 0) + members.filter(({ id }) => !id || !liveMembers).indexOf(member);
  };
  const nextColour = (liveMembers?.length ?? 0) + members.filter(({ id }) => !id || !liveMembers).length;
  const toRow = (event?: Event) => {
    const key = focusRow.current;
    if (!key) return;
    event?.preventDefault();
    focusRow.current = null;
    const row = [...root.current?.querySelectorAll<HTMLElement>('[data-member]') ?? []].find((entry) => entry.dataset.member === key);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  };
  const pick = (choice: RoleChoice) => {
    if (picker === 'role') onChange(changeRole(members, selected.key, choice, presets, presetDuty));
    else {
      const base = members.at(-1);
      const added = draftRow({ handle: freeHandle(choice.custom ? choice.title!.toLowerCase() : choice.handle ?? choice.role, members), role: choice.role,
        title: choice.title ?? '', duty: presetDuty && !choice.custom ? '' : choice.duty, serverId: base?.serverId ?? '', cwd: base?.cwd ?? '', projectKey: base?.projectKey, keep: true }, { ownDuty: choice.custom });
      onChange([...members, added]);
      onSelect(added.key);
      focusRow.current = added.key;
    }
    setPicker(null);
  };
  const remove = () => {
    const at = members.indexOf(selected), next = members[at + 1] ?? members[at - 1];
    onChange(members.filter((member) => member !== selected));
    onSelect(next.key);
    focusRow.current = next.key;
    if (sheet) setSheet(false);
    else requestAnimationFrame(() => toRow());
  };
  const live = selected && liveOf(selected);
  const fields = selected && <MemberFields key={selected.key} {...props} member={selected} live={live} retrySession={connections.get(selected.serverId)}
    onRole={() => setPicker('role')} onRemove={remove} />;
  return <div ref={root} className="min-w-0">
    <div className="team-roster" data-beside={beside || undefined}>
      <ul aria-label="Team members" className="min-w-0">
        {members.map((member) => {
          const server = servers?.find(({ id }) => id === member.serverId), problem = problemOf(member);
          // A new team is read through before it exists, so each row also says why the member is there.
          const about = conversation && member.role === 'lead' ? `This conversation: ${conversation.name}` : !liveMembers && ((!member.keep && member.reason) || (presetDuty ? addedDuty(member, presets) : member.duty));
          const tool = <span className="team-roster-tool">{problem ? <span className="monitor-error break-words">{problem}</span> : server ? <><ToolTag name={server.toolName ?? server.tool ?? 'Tool'} /><span className="truncate">{server.name}</span></> : 'No tool'}</span>;
          return <li key={member.key}><button type="button" data-member={member.key} className="team-roster-row" aria-current={beside && member === selected ? 'true' : undefined}
            aria-haspopup={beside ? undefined : 'dialog'} onClick={() => { onSelect(member.key); if (!beside) setSheet(true); }}>
            <MemberAvatar member={member} index={colour(member)} />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm"><strong className="font-semibold">{member.handle || 'Unnamed'}</strong> <span className="text-xs text-muted-foreground">{roleLabel(member)}</span></span>
              {about && <span className="line-clamp-2 text-xs break-words text-muted-foreground">{about}</span>}
              {tool}
            </span>
            {!beside && <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />}
          </button></li>;
        })}
        <li><button type="button" className="team-roster-add" disabled={disabled || members.length >= MAX_MEMBERS} onClick={() => setPicker('add')}><Plus aria-hidden="true" className="size-4" />Add member</button></li>
      </ul>
      {beside && <div className="min-w-0 p-4">{fields}</div>}
    </div>
    {!beside && sheet && selected && <Dialog open onOpenChange={setSheet}><DialogContent className="team-dialog" aria-describedby={undefined} onCloseAutoFocus={toRow}>
      <DialogTitle className="team-dialog-title truncate">{selected.handle || 'Unnamed'}</DialogTitle>
      <div className="min-h-0 overflow-y-auto overscroll-contain p-4">{fields}</div>
      <div className="border-t px-4 py-2.5"><Button type="button" className="w-full" onClick={() => setSheet(false)}>Done</Button></div>
    </DialogContent></Dialog>}
    {picker && <RolePicker member={picker === 'role' ? selected : undefined} index={picker === 'role' && selected ? colour(selected) : nextColour} lead={lead} fixedLead={!!conversation} onPick={pick} onClose={() => setPicker(null)} onClosed={toRow} />}
  </div>;
}

export function MemberRenewAction({ live, draftHandle, disabled, running, onRenew, emptyNote, className }: {
  live: TeamMember; draftHandle?: string; disabled?: boolean; running?: boolean;
  onRenew: (member: TeamMember, expected: RenewSessionTarget) => Promise<void>; emptyNote?: string; className?: string;
}) {
  const [confirmTarget, setConfirmTarget] = useState<RenewSessionTarget | null>(null);
  const confirming = !!confirmTarget;
  const [renewing, setRenewing] = useState(false);
  const [renewed, setRenewed] = useState(false);
  const renewButton = useRef<HTMLButtonElement>(null);
  const renewStatus = useRef<HTMLParagraphElement>(null);
  const focusRenewStatus = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const sessionId = live.sessionId;
  useLayoutEffect(() => {
    if (confirming || !focusRenewStatus.current || sessionId || !renewed) return;
    focusRenewStatus.current = false;
    const active = document.activeElement;
    if (!active || active === document.body || active.getAttribute('role') === 'dialog') {
      renewStatus.current?.focus({ preventScroll: true });
    }
  }, [confirming, renewed, sessionId]);
  if (!sessionId && !renewed && !confirming && !renewing) {
    return emptyNote ? <p className={`text-xs text-muted-foreground${className ? ` ${className}` : ''}`}>{emptyNote}</p> : null;
  }
  const hasDraftRename = Boolean(draftHandle && draftHandle !== live.handle);
  const sessionChanged = Boolean(confirmTarget && (
    live.id !== confirmTarget.memberId ||
    live.serverId !== confirmTarget.serverId ||
    live.sessionId !== confirmTarget.sessionId
  ));
  const staleReason = !confirmTarget || renewing || renewed ? undefined
    : !live.sessionId ? 'This member no longer has an active session.'
      : sessionChanged ? `${live.handle}’s session changed while this dialog was open. Cancel and confirm again if you still want a new session.`
        : running ? `${live.handle} is working right now. Wait until it is idle.`
          : disabled ? 'Team settings are locked right now.' : undefined;
  const handleRenew = async () => {
    if (!confirmTarget || !live.sessionId || disabled || running || renewing) return;
    if (live.id !== confirmTarget.memberId || live.serverId !== confirmTarget.serverId || live.sessionId !== confirmTarget.sessionId) {
      throw new Error(`${live.handle}’s session changed while this dialog was open.`);
    }
    focusRenewStatus.current = true;
    setRenewing(true);
    try {
      await onRenew(live, confirmTarget);
      if (alive.current) setRenewed(true);
    } catch (error) {
      focusRenewStatus.current = false;
      throw error;
    } finally {
      if (alive.current) setRenewing(false);
    }
  };
  return <div className={`space-y-1.5${className ? ` ${className}` : ''}`}>
    {sessionId ? <div className="flex flex-wrap items-center gap-2">
      <Button ref={renewButton} type="button" variant="outline" size="sm" className={renewing ? 'opacity-60' : undefined}
        disabled={disabled || running} aria-disabled={renewing || undefined} onClick={() => setConfirmTarget({ memberId: live.id, serverId: live.serverId, sessionId })}>
        {renewing ? 'Starting new session…' : 'New session'}
      </Button>
      <span className="text-xs text-muted-foreground">
        {running ? 'Available when idle.' : 'Starts fresh on the next turn. The old session stays in its tool.'}
      </span>
    </div> : <p ref={renewStatus} role="status" tabIndex={-1} className="text-xs text-muted-foreground outline-none">New session ready. It starts on the next turn.</p>}
    <ConfirmDialog open={confirming} title={`Start a new session for ${live.handle}?`}
      body={hasDraftRename
        ? `Your unsaved draft name is ${draftHandle}. ${live.handle} will no longer remember earlier conversations. The old session stays in its tool.`
        : 'It will no longer remember earlier conversations. The old session stays in its tool.'}
      confirmLabel="Start new session" pendingLabel="Starting new session…" tone="default"
      staleReason={staleReason}
      confirmReturnTo={() => renewStatus.current}
      onClose={() => setConfirmTarget(null)}
      onConfirm={handleRenew} />
  </div>;
}

function MemberFields({ member, members, live, retrySession, disabled, onChange, onRole, onRemove, onTool, directoryHint, originalMembers, liveMembers, memberTurns, onRenew, conversation }: EditorProps & {
  member: MemberDraft; live?: TeamMember; retrySession?: string; onRole: () => void; onRemove: () => void;
}) {
  const servers = useMonitorStore((state) => state.servers);
  const catalog = useTeamStore((state) => state.modelCatalogs[member.serverId]);
  const loadModels = useTeamStore((state) => state.loadModels);
  const presets = useTeamStore((state) => state.roles) ?? basicRoles, presetDuty = useTeamStore((state) => state.presetDuty);
  const preset = presetDuty ? presetOf(member, presets) : undefined, noDuty = (presetDuty && lacksDuty(member, presets, originalMembers)) || undefined;
  const dutyId = useId(), about = useId();
  const tools = useMemo(() => (servers ?? []).filter((server) => server.tool && server.tool !== 'ssh')
    .map((server) => ({ value: server.id, label: `${server.toolName ?? server.tool} · ${server.name}`, disabled: server.state !== 'connected' })), [servers]);
  const patch = (values: Partial<MemberDraft>) => onChange(members.map((row) => row === member ? { ...row, ...values, keep: true } : row));
  const sessionId = live?.sessionId;
  const running = Boolean(live && memberTurns?.get(live.id)?.running);
  const from = member.role === 'lead' ? conversation : undefined, server = servers?.find(({ id }) => id === member.serverId);
  const session = (from ? undefined : server)?.sessions.find(({ id }) => id === sessionId);
  const moved = !live && liveMembers?.some(({ id, sessionId: earlier }) => id === member.id && earlier);
  return <fieldset aria-label={`Member ${member.handle || members.indexOf(member) + 1}`} className="team-member-fields">
    <label className="form-field">Name<Input aria-label="Name" disabled={disabled} value={member.handle} maxLength={40} onChange={(event) => patch({ handle: event.target.value.replace(/\s+/g, '-') })} /></label>
    {from ? <div className="form-field"><span>Role</span><span className="flex h-9 items-center text-sm font-normal">{roleLabel(member)}</span></div>
      : <div className="form-field"><span aria-hidden="true">Role</span>
      <Button type="button" variant="outline" disabled={disabled} aria-haspopup="dialog" aria-label={`Role: ${roleLabel(member)}`} aria-describedby={preset && about} className="w-full min-w-0 justify-between px-3 font-normal" onClick={onRole}>
        <span className="truncate">{roleLabel(member)}</span><ChevronDown className="size-3.5 text-muted-foreground" /></Button></div>}
    {presetDuty ? <div className="form-field col-span-full"><label htmlFor={dutyId}>Duty</label>
      <div className="team-duty" data-invalid={noDuty}>
        {preset && <p id={about}><b>{roleLabel(member)}</b> {preset.duty}</p>}
        <Textarea id={dutyId} aria-label="Duty" aria-describedby={preset && about} aria-invalid={noDuty} rows={2} disabled={disabled} required={!preset}
          placeholder={`What this member does in this team (${preset ? 'optional' : 'required'})`} value={addedDuty(member, presets)} maxLength={500} onChange={(event) => patch({ duty: event.target.value })} />
      </div></div>
    : <div className="form-field col-span-full"><label className="contents">Duty<Textarea aria-label="Duty" rows={2} disabled={disabled} placeholder="What this member is responsible for" value={member.duty} maxLength={500}
      onChange={(event) => patch({ duty: event.target.value, ownDuty: true, offer: undefined })} /></label>
      {member.offer && <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">Your own duty stayed.
        <Button type="button" variant="outline" size="xs" disabled={disabled} onClick={() => patch({ duty: member.offer, ownDuty: false, offer: undefined })}>Use the {roleLabel(member)} preset</Button></p>}
    </div>}
    {from ? <div role="group" aria-label="From the conversation" className="form-field col-span-full"><span aria-hidden="true">From the conversation</span>
      <dl className="team-fixed"><dt>Conversation</dt><dd>{from.name}</dd><dt>Tool</dt><dd>{server ? `${server.toolName ?? server.tool} · ${server.name}` : 'Not connected'}</dd><dt>Directory</dt><dd>{from.cwd}</dd></dl>
      <p className="text-xs font-normal text-muted-foreground">These follow the conversation.</p></div> : <>
    <label className="form-field">Tool and server<SelectMenu aria-label="Tool and server" disabled={disabled} value={member.serverId} placeholder="Choose a tool" options={tools} onValueChange={(serverId) => {
      const original = originalMembers?.find(({ id }) => id === member.id && id !== undefined);
      const restored = original?.serverId === serverId ? original : undefined;
      patch({ serverId, ownTool: true, model: restored?.model, effort: restored?.effort, ...onTool?.(member, serverId) });
    }} /></label>
    <label className="form-field">Working directory<Input aria-label="Working directory" disabled={disabled} value={member.cwd} placeholder={directoryHint ?? '/path/to/repository'} spellCheck={false} autoCapitalize="off" autoCorrect="off"
      onChange={(event) => patch({ cwd: event.target.value })} /></label></>}
    {moved && <p className="col-span-full text-xs text-muted-foreground">This member starts a new conversation. The old one stays in its tool.</p>}
    <MemberModelFields key={sessionKey(member.serverId, sessionId ?? '')} member={member} catalog={catalog} sessionId={sessionId ?? from?.sessionId} automatic={from && 'Same as the conversation'} savedModel={live?.model} savedEffort={live?.effort}
      snapshot={session} lastMessageId={live && memberTurns?.get(live.id)?.lastMessageId} running={live && memberTurns?.get(live.id)?.running} disabled={disabled} onChange={patch} />
    {catalog?.status === 'loading' && <p role="status" className="col-span-full text-xs text-muted-foreground">Loading models…</p>}
    {catalog?.status === 'error' && <div className="col-span-full space-y-1">
      <p role="status" className="text-xs break-words text-destructive">Could not load models. {catalog.message}</p>
      <Button type="button" variant="outline" size="sm" onClick={() => void loadModels(member.serverId, retrySession, true)}>Retry loading models</Button>
    </div>}
    {onRenew && live && <MemberRenewAction live={live} draftHandle={member.handle} disabled={disabled} running={running} onRenew={onRenew} className="col-span-full" />}
    {!from && <div className={`col-span-full flex flex-wrap items-center gap-2${onRenew ? ' border-t pt-3' : ''}`}>
      <Button type="button" variant="ghost" size="sm" className="-ml-2.5 text-destructive" aria-label={`Remove ${member.handle || 'member'} from team`}
        disabled={disabled || member.role === 'lead' || members.length <= 2} onClick={onRemove}>Remove from team</Button>
      {member.role === 'lead' ? <span className="text-xs text-muted-foreground">Every team needs a lead.</span>
        : members.length <= 2 && <span className="text-xs text-muted-foreground">A team needs at least two members.</span>}
    </div>}
  </fieldset>;
}
