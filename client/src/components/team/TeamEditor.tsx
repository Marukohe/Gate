import { useState } from 'react';
import { BookOpen, LoaderCircle } from 'lucide-react';
import { entryCount, splitHandbook } from './handbook';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { api } from '@/lib/api';
import { useTeamStore } from '@/stores/team-store';
import type { Team, TeamDetail, TeamMember, TeamMemberInput } from '@shared/types';
import { MemberEditor } from './MemberEditor';
import type { MemberTurnState } from './MemberModel';
import { memberProblem, toInput, type MemberDraft } from './roster';

const editableMembers = (members: TeamMember[]) => members.filter(({ taskId, removed }) => !taskId && !removed)
  .map(({ id, handle, role, title, duty, serverId, cwd, model, effort }) => ({ id, handle, role, title, duty, serverId, cwd, model, effort }));
const connectionFields = ['serverId', 'cwd', 'model', 'effort'] as const;
const memberFields = ['handle', 'role', 'title', 'duty', ...connectionFields] as const;

export function TeamSettings({ team, members: current, memberTurns, onClose, onDeleted, onHandbook }: {
  onHandbook: () => void;
  team: Team; members: TeamMember[]; memberTurns?: Map<string, MemberTurnState>; onClose: (refreshed?: boolean) => void; onDeleted: () => void;
}) {
  const [initial] = useState(() => ({ name: team.name, goal: team.goal, members: editableMembers(current) }));
  const [name, setName] = useState(initial.name);
  const [goal, setGoal] = useState(initial.goal);
  const [members, setMembers] = useState<MemberDraft[]>(() => initial.members.map((member) => ({ ...member, key: member.id, ownDuty: true })));
  const [selected, setSelected] = useState<string>();
  const [busy, setBusy] = useState<'saving' | 'refreshing' | 'deleting' | null>(null);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');
  const [refreshError, setRefreshError] = useState('');
  const path = `/teams/${encodeURIComponent(team.id)}`;
  const reloadAfterSave = async () => {
    try {
      await useTeamStore.getState().reload(team.id);
      onClose(true);
    } catch (reloadError) {
      setRefreshError((reloadError as Error).message || 'Request failed.');
      setBusy(null);
    }
  };
  const save = async () => {
    const unfinished = members.find((member) => memberProblem(member, members));
    if (unfinished) {
      setSelected(unfinished.key);
      setError(`${unfinished.handle || 'A member'}: ${memberProblem(unfinished, members)}`);
      return;
    }
    setBusy('saving'); setError(''); setRefreshError('');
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
        onClose(false);
        return;
      }
      await api(path, { method: 'PUT', body: JSON.stringify(update) });
      setSaved(true);
      void useTeamStore.getState().refresh();
    } catch (saveError) {
      setError((saveError as Error).message);
      setBusy(null);
      return;
    }
    await reloadAfterSave();
  };
  const retryRefresh = async () => {
    if (busy) return;
    setBusy('refreshing'); setRefreshError('');
    await reloadAfterSave();
  };
  const remove = async () => {
    setBusy('deleting'); setError('');
    try { await api(path, { method: 'DELETE' }); onDeleted(); } catch (deleteError) { setError((deleteError as Error).message); setBusy(null); }
  };
  const locked = !!busy || saved;
  const showRefreshRecovery = saved && busy !== 'saving';
  return <form aria-label="Team settings" className="flex h-full flex-col" onSubmit={(event) => {
    event.preventDefault();
    if (!busy && !saved) void save();
  }}>
    <div className="min-h-0 flex-1 overflow-y-auto"><div className="mx-auto max-w-[65rem] space-y-6 px-4 py-6 sm:px-6">
      <label className="form-field">Team name<Input required maxLength={80} disabled={locked} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label className="form-field">Goal<Textarea required rows={2} maxLength={4000} disabled={locked} value={goal} onChange={(event) => setGoal(event.target.value)} /></label>
      <div className="form-field">Handbook
        <button type="button" aria-label="Open handbook" disabled={locked} onClick={onHandbook}
          className="flex min-h-11 flex-wrap items-center gap-2 rounded-lg border px-3 py-2 text-left text-[13px] font-normal hover:bg-[var(--row-hover)]">
          <BookOpen className="size-4" />{entryCount(splitHandbook(team.handbook).rows.length)}
          <span className="ml-auto text-muted-foreground">Open beside the chat</span>
        </button>
      </div>
      <section aria-label="Members" className="space-y-2"><h2 className="text-sm font-medium">Members</h2>
        <MemberEditor members={members} originalMembers={initial.members} liveMembers={current} memberTurns={memberTurns} disabled={locked} onChange={setMembers}
          selected={selected} onSelect={setSelected} problemOf={(member) => memberProblem(member, members)} /></section>
    </div></div>
    <div className="team-editor-bar"><div>
      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      {refreshError && <p role="alert" className="break-words text-sm text-muted-foreground">
        Changes were saved, but the latest team details could not be refreshed. {refreshError}
      </p>}
      <div className="flex items-center justify-end gap-2">
        {!showRefreshRecovery && <Button type="button" variant="ghost" className="mr-auto text-destructive" disabled={!!busy} onClick={() => {
          if (window.confirm(`Delete ${team.name} and its group history? Sessions and branches stay.`)) void remove();
        }}>Delete team</Button>}
        {showRefreshRecovery ? <>
          <Button type="button" variant="ghost" disabled={!!busy} onClick={() => onClose(false)}>Close</Button>
          <Button type="button" disabled={!!busy} onClick={() => void retryRefresh()}>
            {busy === 'refreshing' && <LoaderCircle className="motion-safe:animate-spin" />}{busy === 'refreshing' ? 'Refreshing…' : 'Retry refresh'}
          </Button>
        </> : <>
          <Button type="button" variant="ghost" disabled={!!busy} onClick={() => onClose(false)}>Cancel</Button>
          <Button disabled={!!busy}>
            {busy === 'saving' && <LoaderCircle className="motion-safe:animate-spin" />}{busy === 'saving' ? 'Saving…' : 'Save team'}
          </Button>
        </>}
      </div>
    </div></div>
  </form>;
}
