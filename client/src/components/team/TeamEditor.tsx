import { useEffect, useRef, useState } from 'react';
import { BookOpen, LoaderCircle } from 'lucide-react';
import { Tabs } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/frame';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { api, post } from '@/lib/api';
import { useHandbookStore } from '@/stores/handbook-store';
import { editableMembers, settingsDraft, useSettingsDrafts, type SettingsDraft, type SettingsSave } from '@/stores/team-settings-store';
import { useTeamStore } from '@/stores/team-store';
import type { Team, TeamDetail, TeamMember, TeamMemberInput, TeamTask } from '@shared/types';
import { entryCount, splitHandbook } from './handbook';
import { isOpen, roleLabel } from './labels';
import { MemberAvatar } from './MemberAvatar';
import { MemberEditor, MemberRenewAction, type RenewSessionTarget } from './MemberEditor';
import type { MemberTurnState } from './MemberModel';
import { basicRoles, lacksDuty, memberProblem, toInput, type MemberDraft } from './roster';

const connectionFields = ['serverId', 'cwd', 'model', 'effort'] as const;
const memberFields = ['handle', 'role', 'title', 'duty', ...connectionFields] as const;

export function TeamSettings({ team, members: current, tasks, memberTurns, onClose, onHandbook, onDeleted }: {
  team: Team; members: TeamMember[]; tasks: TeamTask[]; memberTurns?: Map<string, MemberTurnState>; onClose: (refreshed?: boolean) => void; onHandbook: () => void; onDeleted: () => void;
}) {
  const kept = useSettingsDrafts(({ drafts }) => drafts[team.id]);
  // The page can be left and opened again while a request runs, so what became of it is kept with the draft. Until it ends
  // nothing can be edited, and what was sent stays on screen.
  const saving = useSettingsDrafts(({ saves }) => saves[team.id]);
  const { sent, error, refreshError } = saving ?? {}, saved = !!sent;
  const report = (save?: SettingsSave) => useSettingsDrafts.getState().report(team.id, save);
  const [fresh] = useState(() => settingsDraft(team, current));
  const { initial, name, goal, members } = sent ?? kept ?? fresh;
  const presets = useTeamStore((state) => state.roles) ?? basicRoles, presetDuty = useTeamStore((state) => state.presetDuty);
  const problemOf = (member: MemberDraft) => memberProblem(member, members, member.cwd, presetDuty && lacksDuty(member, presets, initial.members));
  const edit = (patch: Partial<Omit<SettingsDraft, 'initial'>>) => {
    const { drafts, keep } = useSettingsDrafts.getState();
    keep(team.id, { ...(drafts[team.id] ?? fresh), ...patch });
  };
  const [tab, setTab] = useState('general');
  const form = useRef<HTMLFormElement>(null), nameInput = useRef<HTMLInputElement>(null), goalInput = useRef<HTMLTextAreaElement>(null);
  // The button that led here is gone.
  useEffect(() => form.current?.focus({ preventScroll: true }), []);
  const [selected, setSelected] = useState<string>();
  const [deleting, setDeleting] = useState(false), busy = deleting ? 'deleting' : saving?.busy;
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Whichever page is open when the save ends goes back to the chat, not the one that started it.
  const before = useRef(saving), close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
    if (before.current?.busy && before.current.sent && !saving) close.current(true);
    before.current = saving;
  });
  // Messages that were read here are gone the next time.
  useEffect(() => () => {
    const { saves, report } = useSettingsDrafts.getState();
    if (saves[team.id] && !saves[team.id]!.busy) report(team.id);
  }, [team.id]);
  const path = `/teams/${encodeURIComponent(team.id)}`;
  const reloadAfterSave = async (sent: SettingsDraft) => {
    try {
      await useTeamStore.getState().reload(team.id);
      report();
    } catch (reloadError) { report({ sent, refreshError: (reloadError as Error).message || 'Request failed.' }); }
  };
  const missing = (what: string, input: typeof nameInput | typeof goalInput) => {
    setTab('general'); report({ error: what });
    requestAnimationFrame(() => input.current?.focus());
  };
  const save = async () => {
    if (!name.trim()) { missing('Give the team a name.', nameInput); return; }
    if (!goal.trim()) { missing('Say what the team is for.', goalInput); return; }
    const unfinished = members.find(problemOf);
    if (unfinished) {
      setTab('members'); setSelected(unfinished.key);
      report({ error: `${unfinished.handle || 'A member'}: ${problemOf(unfinished)}` });
      return;
    }
    const draft = { initial, name, goal, members };
    report({ busy: 'saving' });
    try {
      const update: Partial<Pick<Team, 'name' | 'goal'>> & { members?: TeamMemberInput[] } = {};
      if (name !== initial.name) update.name = name;
      if (goal !== initial.goal) update.goal = goal;

      const rows = members.map(toInput);
      const drafts = new Map(rows.map((member) => [member.id, member]));
      const added = rows.filter(({ id }) => !id);
      const removed = new Set<string>();
      const edited = new Map<string, { originalTool: string; draft: TeamMemberInput; fields: Partial<TeamMemberInput> }>();
      for (const before of initial.members) {
        const draft = drafts.get(before.id);
        if (!draft) { removed.add(before.id); continue; }
        const changed = memberFields.filter((field) => before[field] !== draft[field]);
        if (changed.length) edited.set(before.id, {
          originalTool: before.serverId, draft, fields: Object.fromEntries(changed.map((field) => [field, draft[field]])),
        });
      }
      if (added.length || removed.size || edited.size) {
        // The members field replaces the roster. Apply the draft's edits to a fresh copy before sending it.
        const latest = await api<TeamDetail>(path, { cache: 'no-store' });
        const merged = new Map<string, TeamMemberInput>(editableMembers(latest.members).filter(({ id }) => !removed.has(id))
          .map((member) => [member.id, member]));
        for (const [id, { originalTool, draft, fields }] of edited) {
          const member = merged.get(id);
          const changedTool = draft.serverId !== originalTool;
          const connection = { serverId: draft.serverId, cwd: draft.cwd, model: draft.model, effort: draft.effort };
          if (!member) {
            merged.set(id, { ...draft, ...connection, id: undefined });
            continue;
          }
          // Keep the tool, directory and model settings from the same version of the member.
          const useDraftConnection = changedTool || (member.serverId !== originalTool && connectionFields.some((field) => field in fields));
          merged.set(id, { ...member, ...fields, ...(useDraftConnection && connection) });
        }
        update.members = [...merged.values(), ...added];
      }
      if (!Object.keys(update).length) {
        report();
        onClose(false);
        return;
      }
      await api(path, { method: 'PUT', body: JSON.stringify(update) });
      report({ busy: 'saving', sent: draft });
      useSettingsDrafts.getState().drop(team.id);
      void useTeamStore.getState().refresh();
    } catch (saveError) {
      report({ error: (saveError as Error).message });
      return;
    }
    await reloadAfterSave(draft);
  };
  const retryRefresh = async () => {
    if (busy || !sent) return;
    report({ busy: 'refreshing', sent });
    await reloadAfterSave(sent);
  };
  const remove = async () => {
    setDeleting(true); report();
    try {
      await api(path, { method: 'DELETE' });
      useSettingsDrafts.getState().drop(team.id);
      useHandbookStore.getState().setEditor(team.id);
      onDeleted();
    } catch (deleteError) {
      setDeleting(false);
      throw deleteError;
    }
  };
  const renew = async (member: TeamMember, expected: RenewSessionTarget) => {
    let latest: TeamDetail;
    try {
      latest = await api<TeamDetail>(path, { cache: 'no-store' });
    } catch (readError) {
      throw new Error(`Could not verify ${member.handle}’s current session before starting a new one. ${(readError as Error).message}`);
    }
    const currentMember = latest.members.find((entry) => entry.id === expected.memberId && !entry.removed);
    if (!currentMember || !currentMember.sessionId) {
      void useTeamStore.getState().reload(team.id);
      throw new Error('This member no longer has an active session.');
    }
    if (currentMember.serverId !== expected.serverId || currentMember.sessionId !== expected.sessionId) {
      void useTeamStore.getState().reload(team.id);
      throw new Error(`${currentMember.handle}’s session changed while this dialog was open. Cancel and confirm again if you still want a new session.`);
    }
    if (latest.activity.some((entry) => entry.memberId === expected.memberId && entry.state === 'running')) {
      void useTeamStore.getState().reload(team.id);
      throw new Error(`${currentMember.handle} is working right now. Wait until it is idle.`);
    }
    await post(`${path}/members/${encodeURIComponent(member.id)}/new-session`, {});
    await useTeamStore.getState().reload(team.id);
  };
  // Gate keeps these members after their task has ended, for its history and in case it is reopened. An unknown task counts as open.
  const ended = new Set(tasks.filter(({ phase }) => !isOpen(phase)).map(({ id }) => id));
  const temporaryMembers = current.filter(({ taskId, removed }) => taskId && !removed && !ended.has(taskId));
  const locked = !!busy || saved;
  const showRefreshRecovery = saved && busy !== 'saving';
  const cancel = () => {
    if (kept) { setConfirmDiscard(true); return; }
    useSettingsDrafts.getState().drop(team.id);
    onClose(false);
  };
  return <form ref={form} tabIndex={-1} noValidate aria-label="Team settings" className="team-form flex h-full flex-col outline-none" onSubmit={(event) => {
    event.preventDefault();
    if (!busy && !saved) void save();
  }}>
    <Tabs.Root value={tab} onValueChange={setTab} className="min-h-0 flex-1 overflow-y-auto"><div className="team-form-column pt-4 pb-10">
      <Tabs.List aria-label="Team settings" className="team-tabs">
        <Tabs.Trigger value="general">General</Tabs.Trigger>
        <Tabs.Trigger value="members">Members<small>{members.length}</small></Tabs.Trigger>
      </Tabs.List>
      <Tabs.Content value="general" className="space-y-5 pt-5 outline-none">
        <label className="form-field">Team name<Input ref={nameInput} required maxLength={80} disabled={locked} value={name} onChange={(event) => edit({ name: event.target.value })} /></label>
        <label className="form-field">Goal<Textarea ref={goalInput} required rows={3} maxLength={4000} disabled={locked} value={goal} onChange={(event) => edit({ goal: event.target.value })} /></label>
        <div className="form-field">Handbook
          <button type="button" aria-label="Open handbook" disabled={locked} className="team-frame team-link" onClick={onHandbook}>
            <BookOpen aria-hidden="true" className="size-4 shrink-0" /><span className="min-w-0 flex-1">{entryCount(splitHandbook(team.handbook).rows.length)}</span>
            <span className="text-muted-foreground">Open beside the chat</span></button></div>
        {!saved && <div className="team-delete"><p>Deletes the group chat and its tasks. Sessions and branches stay.</p>
          <Button type="button" variant="outline" size="sm" className="text-destructive" disabled={!!busy} onClick={() => setConfirmDelete(true)}>Delete team</Button></div>}
      </Tabs.Content>
      <Tabs.Content value="members" className="space-y-5 pt-5 outline-none">
        <MemberEditor members={members} originalMembers={initial.members} liveMembers={current} memberTurns={memberTurns} disabled={locked} onChange={(next) => edit({ members: next })}
          selected={selected} onSelect={setSelected} problemOf={problemOf} onRenew={renew} />
        {temporaryMembers.length > 0 && <section aria-label="Temporary members" className="space-y-2">
          <div className="team-section"><h2>For one task</h2><span className="text-xs text-muted-foreground">Not part of the permanent roster</span></div>
          <div className="team-frame"><ul>
            {temporaryMembers.map((member) => {
              const running = Boolean(memberTurns?.get(member.id)?.running);
              return <li key={member.id} className="space-y-2 px-3 py-2.5" data-temp-member={member.id}>
                <div className="flex min-w-0 items-center gap-3">
                  <MemberAvatar member={member} index={current.findIndex(({ id }) => id === member.id)} />
                  <span className="min-w-0 flex-1 truncate text-sm">
                    <strong className="font-semibold">{member.handle}</strong>{' '}
                    <span className="text-xs text-muted-foreground">{roleLabel(member)}</span>
                  </span>
                </div>
                <MemberRenewAction live={member} disabled={locked} running={running} onRenew={renew} emptyNote="No active session yet." />
              </li>;
            })}
          </ul></div>
        </section>}
      </Tabs.Content>
    </div></Tabs.Root>
    <div className="team-editor-bar"><div>
      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      {refreshError && <p role="alert" className="break-words text-sm text-muted-foreground">
        Changes were saved, but the latest team details could not be refreshed. {refreshError}
      </p>}
      <div className="flex items-center justify-end gap-2">
        {kept && !busy && <p className="mr-auto text-[0.8125rem] text-muted-foreground">Unsaved changes</p>}
        {showRefreshRecovery ? <>
          <Button type="button" variant="ghost" size="sm" disabled={!!busy} onClick={() => onClose(false)}>Close</Button>
          <Button type="button" size="sm" disabled={!!busy} onClick={() => void retryRefresh()}>
            {busy === 'refreshing' && <LoaderCircle className="motion-safe:animate-spin" />}{busy === 'refreshing' ? 'Refreshing…' : 'Retry refresh'}
          </Button>
        </> : <>
          <Button type="button" variant="ghost" size="sm" disabled={!!busy} onClick={cancel}>Cancel</Button>
          <Button size="sm" disabled={!!busy}>
            {busy === 'saving' && <LoaderCircle className="motion-safe:animate-spin" />}{busy === 'saving' ? 'Saving…' : 'Save team'}
          </Button>
        </>}
      </div>
    </div></div>
    <ConfirmDialog open={confirmDiscard} title="Discard changes?"
      body={`Your unsaved changes to ${team.name} will be lost.`}
      cancelLabel="Keep editing" confirmLabel="Discard"
      staleReason={busy ? 'A change is already in progress.' : saved ? 'Changes have already been saved.' : undefined}
      onClose={() => setConfirmDiscard(false)}
      onConfirm={() => { useSettingsDrafts.getState().drop(team.id); onClose(false); }} />
    <ConfirmDialog open={confirmDelete} title={`Delete ${team.name}?`}
      body="This deletes the group chat and its tasks. Sessions and branches stay."
      confirmLabel="Delete team" pendingLabel="Deleting…"
      staleReason={!deleting && saving?.busy ? 'Wait for the current save to finish.' : undefined}
      onClose={() => setConfirmDelete(false)}
      onConfirm={remove} />
  </form>;
}
