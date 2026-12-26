import { useEffect, useMemo, useState } from 'react';
import { LoaderCircle, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { SelectMenu } from '@/components/ui/select-menu';
import { Textarea } from '@/components/ui/textarea';
import { api, post } from '@/lib/api';
import { useMonitorStore } from '@/stores/monitor-store';
import { sessionKey } from '@/stores/session-view-store';
import { useTeamStore, type TeamModelCatalog } from '@/stores/team-store';
import type { ModelOption, Session, Team, TeamDetail, TeamMember, TeamMemberInput, TeamProposal, TeamRole } from '@shared/types';
import { roleNames } from './labels';
import { MemberAvatar } from './MemberAvatar';

const roleOptions = (Object.keys(roleNames) as TeamRole[]).map((value) => ({ value, label: roleNames[value] }));

export interface MemberTurnState {
  lastMessageId?: number;
  running?: boolean;
}

interface SessionSettingsTarget extends MemberTurnState {
  serverId: string;
  sessionId?: string;
  snapshot?: Session;
}

function useCurrentSessionSettings({ serverId, sessionId, snapshot, lastMessageId, running }: SessionSettingsTarget) {
  const key = sessionId ? sessionKey(serverId, sessionId) : undefined;
  const cached = useTeamStore((state) => key ? state.sessionSettings[key] : undefined);
  const load = useTeamStore((state) => state.loadSessionSettings);
  const [result, setResult] = useState<{ error?: string }>();
  const isRunning = !!running;
  const [seen, setSeen] = useState({ lastMessageId, running: isRunning, tick: 0 });
  let refreshTick = seen.tick;
  if (seen.lastMessageId !== lastMessageId || seen.running !== isRunning) {
    const changed = (lastMessageId !== undefined && lastMessageId !== seen.lastMessageId) || (seen.running && !isRunning);
    refreshTick = changed ? seen.tick + 1 : seen.tick;
    setSeen({ lastMessageId, running: isRunning, tick: refreshTick });
  }
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void load(serverId, sessionId, signal).then(
      () => { if (!signal.aborted) setResult({}); },
      (error: Error) => { if (!signal.aborted) setResult({ error: error.message || 'Request failed.' }); },
    );
    return () => controller.abort();
  }, [load, serverId, sessionId, refreshTick]);
  return { model: cached ? cached.model : snapshot?.model, effort: cached ? cached.effort : snapshot?.effort,
    loading: !!sessionId && !result, error: result?.error };
}

function SessionSettingsSummary({ hasSession, hasOverrides, savedModel, savedEffort, settings, models }: {
  hasSession: boolean; hasOverrides: boolean; savedModel?: string; savedEffort?: string;
  settings: ReturnType<typeof useCurrentSessionSettings>; models?: ModelOption[];
}) {
  const { model, effort, loading, error } = settings;
  const displayModel = (id?: string) => id ? (models?.find((option) => option.id === id)?.name ?? id) : undefined;
  const modelName = displayModel(model);
  const loaded = !loading && !error;
  const missing = 'not reported by the tool';
  const modelPending = Boolean(savedModel && (model ? savedModel !== model : loaded));
  const effortPending = Boolean(savedEffort && (effort ? savedEffort !== effort : loaded));
  const nextTurn = [
    modelPending && displayModel(savedModel),
    effortPending && (modelPending ? savedEffort : `${savedEffort} effort`),
  ].filter(Boolean).join(' · ');
  return <div className="min-w-0 space-y-0.5 break-words text-xs text-muted-foreground">
    {!hasSession ? <p>{hasOverrides ? 'Uses the configured settings on the first turn' : "Starts with the tool's own settings"}</p> : <>
      {(modelName || loaded) && <p>Current model: <span className={modelName ? 'text-foreground' : undefined}>{modelName ?? missing}</span></p>}
      {(effort || loaded) && <p>Reasoning effort: <span className={effort ? 'text-foreground' : undefined}>{effort ?? missing}</span></p>}
      {nextTurn && <p>Next turn: <span className="text-foreground">{nextTurn}</span></p>}
      {loading && <p role="status">Loading session settings…</p>}
      {error && <p role="status" className="text-destructive">Could not load session settings. {error}</p>}
    </>}
  </div>;
}

export function MemberSessionSummary({ serverId, sessionId, snapshot, lastMessageId, running, savedModel, savedEffort }: SessionSettingsTarget & { savedModel?: string; savedEffort?: string }) {
  const catalog = useTeamStore((state) => state.modelCatalogs[serverId]);
  const loadModels = useTeamStore((state) => state.loadModels);
  useEffect(() => {
    if (sessionId) void loadModels(serverId, sessionId);
  }, [catalog, loadModels, serverId, sessionId]);
  const settings = useCurrentSessionSettings({ serverId, sessionId, snapshot, lastMessageId, running });
  return <SessionSettingsSummary hasSession={!!sessionId} hasOverrides={!!(savedModel || savedEffort)}
    savedModel={savedModel} savedEffort={savedEffort}
    settings={settings} models={catalog?.status === 'ready' ? catalog.models : undefined} />;
}

function MemberModelFields({ member, sessionId, savedModel, savedEffort, snapshot, lastMessageId, running, catalog, disabled, onChange }: {
  member: TeamMemberInput; sessionId?: string; savedModel?: string; savedEffort?: string; snapshot?: Session; lastMessageId?: number; running?: boolean; catalog?: TeamModelCatalog; disabled?: boolean; onChange: (patch: Partial<TeamMemberInput>) => void;
}) {
  const hasSession = !!sessionId;
  const settings = useCurrentSessionSettings({ serverId: member.serverId, sessionId, snapshot, lastMessageId, running });
  const models = catalog?.status === 'ready' && (!catalog.sessionScoped || hasSession) ? catalog.models : [];
  const modelOptions = models.map(({ id, name }) => ({ value: id, label: name }));
  if (member.model && !models.some(({ id }) => id === member.model)) modelOptions.push({ value: member.model, label: member.model });
  const current = models.find(({ id }) => id === settings.model);
  // With no selection, use the reported model when available, then the first catalog entry as on iOS.
  const choicesFor = (id?: string) => id ? models.find((model) => model.id === id) : current ?? models[0];
  const efforts = choicesFor(member.model)?.efforts ?? [];
  const effortOptions = efforts.map(({ id, description }) => ({ value: id, label: id, title: description }));
  if (member.effort && !efforts.some(({ id }) => id === member.effort)) {
    effortOptions.push({ value: member.effort, label: member.effort, title: '' });
  }
  const automatic = hasSession ? 'Keep current' : 'Use tool settings';
  return <>
    {modelOptions.length > 0 && <label className="form-field min-w-0">Model
      <SelectMenu aria-label="Model" disabled={disabled} value={member.model ?? ''} options={[{ value: '', label: automatic }, ...modelOptions]}
        onValueChange={(value) => {
          const model = value || undefined;
          const choice = choicesFor(model);
          onChange({ model, ...(choice && !choice.efforts.some(({ id }) => id === member.effort) && { effort: undefined }) });
        }} />
    </label>}
    {effortOptions.length > 0 && <label className="form-field min-w-0">Reasoning effort
      <SelectMenu aria-label="Reasoning effort" disabled={disabled} value={member.effort ?? ''} options={[{ value: '', label: automatic }, ...effortOptions]}
        onValueChange={(effort) => onChange({ effort: effort || undefined })} />
    </label>}
    <div className="min-w-0 sm:col-span-2">
      <SessionSettingsSummary hasSession={hasSession} hasOverrides={!!(member.model || member.effort)}
        savedModel={savedModel} savedEffort={savedEffort} settings={settings} models={models} />
    </div>
  </>;
}

function MemberFields({ members, originalMembers, liveMembers, memberTurns, disabled, onChange }: {
  members: TeamMemberInput[]; originalMembers?: TeamMemberInput[]; liveMembers?: TeamMember[]; memberTurns?: Map<string, MemberTurnState>; disabled?: boolean; onChange: (members: TeamMemberInput[]) => void;
}) {
  const servers = useMonitorStore((state) => state.servers);
  const catalogs = useTeamStore((state) => state.modelCatalogs);
  const loadModels = useTeamStore((state) => state.loadModels);
  const tools = useMemo(() => (servers ?? []).filter((server) => server.tool && server.tool !== 'ssh')
    .map((server) => ({ value: server.id, label: `${server.toolName ?? server.tool} · ${server.name}`, disabled: server.state !== 'connected' })), [servers]);
  const { rows, connections } = useMemo(() => {
    const connections = new Map<string, string | undefined>();
    const rows = members.map((member) => {
      const live = liveMembers?.find(({ id, serverId, cwd }) => id === member.id && serverId === member.serverId && cwd === member.cwd);
      const sessionId = live?.sessionId;
      if (member.serverId && !connections.get(member.serverId)) connections.set(member.serverId, sessionId);
      return { member, live, sessionId };
    });
    return { rows, connections };
  }, [members, liveMembers]);
  useEffect(() => {
    // A member may acquire a session while the connection lookup is still pending.
    for (const [serverId, sessionId] of connections) void loadModels(serverId, sessionId);
  }, [catalogs, connections, loadModels]);
  const patch = (index: number, value: Partial<TeamMemberInput>) => onChange(members.map((member, at) => at === index ? { ...member, ...value } : member));
  return <div className="space-y-3">
    {rows.map(({ member, live, sessionId }, index) => {
      const session = servers?.find(({ id }) => id === member.serverId)?.sessions.find(({ id }) => id === sessionId);
      const catalog = catalogs[member.serverId];
      const firstForTool = members.findIndex(({ serverId }) => serverId === member.serverId) === index;
      return <fieldset key={member.id ?? index} aria-label={`Member ${member.handle || index + 1}`}
        className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] gap-x-3 gap-y-2 rounded-xl border bg-card p-3">
        <MemberAvatar member={member} index={index} />
        <div className="grid min-w-0 gap-2 sm:grid-cols-2">
          <Input aria-label="Name" disabled={disabled} value={member.handle} maxLength={40} required onChange={(event) => patch(index, { handle: event.target.value.replace(/\s+/g, '-') })} />
          <SelectMenu aria-label="Role" disabled={disabled} value={member.role} options={roleOptions} onValueChange={(role) => patch(index, { role: role as TeamRole })} />
          <Input aria-label="Duty" disabled={disabled} className="sm:col-span-2" placeholder="What this member is responsible for" value={member.duty} maxLength={500}
            onChange={(event) => patch(index, { duty: event.target.value })} />
          <SelectMenu aria-label="Tool and server" disabled={disabled} value={member.serverId} placeholder="Choose a tool" options={tools} onValueChange={(serverId) => {
            const original = originalMembers?.find(({ id }) => id === member.id && id !== undefined);
            const restored = original?.serverId === serverId ? original : undefined;
            patch(index, { serverId, model: restored?.model, effort: restored?.effort });
          }} />
          <Input aria-label="Working directory" disabled={disabled} value={member.cwd} placeholder="/path/to/repository" required spellCheck={false}
            onChange={(event) => patch(index, { cwd: event.target.value })} />
          <MemberModelFields key={sessionKey(member.serverId, sessionId ?? '')}
            member={member} catalog={catalog} sessionId={sessionId} savedModel={live?.model} savedEffort={live?.effort}
            snapshot={session} lastMessageId={live && memberTurns?.get(live.id)?.lastMessageId} running={live && memberTurns?.get(live.id)?.running}
            disabled={disabled} onChange={(values) => patch(index, values)} />
          {firstForTool && catalog?.status === 'loading' && <p role="status" className="text-xs text-muted-foreground sm:col-span-2">Loading models…</p>}
          {firstForTool && catalog?.status === 'error' && <div className="space-y-1 sm:col-span-2">
            <p role="status" className="break-words text-xs text-destructive">Could not load models. {catalog.message}</p>
            <Button type="button" variant="outline" size="sm" onClick={() => void loadModels(member.serverId, connections.get(member.serverId), true)}>Retry loading models</Button>
          </div>}
        </div>
        <Button type="button" variant="ghost" size="icon-sm" aria-label={`Remove ${member.handle || 'member'}`} title="Remove"
          disabled={disabled || members.length <= 2} onClick={() => onChange(members.filter((_, at) => at !== index))}><Trash2 /></Button>
      </fieldset>;
    })}
    <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => {
      const base = members.at(-1);
      onChange([...members, { handle: `member-${members.length + 1}`, role: 'developer', duty: '', serverId: base?.serverId ?? '', cwd: base?.cwd ?? '' }]);
    }}><Plus />Add member</Button>
  </div>;
}

export function NewTeam({ onCreated }: { onCreated: (id: string) => void }) {
  const [goal, setGoal] = useState('');
  const [name, setName] = useState('');
  const [proposal, setProposal] = useState<TeamProposal | null>(null);
  const [members, setMembers] = useState<TeamMemberInput[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (work: () => Promise<void>) => {
    setBusy(true); setError('');
    try { await work(); } catch (error) { setError((error as Error).message); } finally { setBusy(false); }
  };
  const propose = (projects?: string[]) => run(async () => {
    const result = await post<TeamProposal>('/teams/proposal', { goal, ...(projects && { projects }) });
    setProposal(result); setMembers(result.members);
    if (!name || name === proposal?.name) setName(result.name);
  });
  const selected = proposal?.projects.filter(({ suggested }) => suggested).map(({ key }) => key) ?? [];
  const toggle = (key: string) => void propose(selected.includes(key) ? selected.filter((entry) => entry !== key) : [...selected, key]);
  return <main aria-label="New team" className="h-full overflow-y-auto">
    <form className="mx-auto max-w-3xl space-y-6 px-4 py-8 sm:px-6" onSubmit={(event) => {
      event.preventDefault();
      if (!proposal) { void propose(); return; }
      void run(async () => {
        const team = await post<Team>('/teams', { name, goal, members });
        await useTeamStore.getState().refresh();
        onCreated(team.id);
      });
    }}>
      <div>
        <h1 className="text-xl font-semibold tracking-tight">New team</h1>
        <p className="mt-1 text-sm text-muted-foreground">Say what the team is for. Gate suggests members from your connected servers and repositories.</p>
      </div>
      <label className="form-field">What does this team do?
        <Textarea autoFocus required rows={3} maxLength={4000} value={goal} placeholder="Build Gate: the server and the iOS app"
          onChange={(event) => setGoal(event.target.value)} /></label>
      {!proposal ? <Button disabled={busy || !goal.trim()}>{busy && <LoaderCircle className="motion-safe:animate-spin" />}Suggest members</Button> : <>
        <label className="form-field">Team name<Input required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} /></label>
        {proposal.projects.length > 0 && <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Repositories</legend>
          <div className="grid max-h-56 gap-1 overflow-y-auto rounded-xl border p-2 sm:grid-cols-2">
            {proposal.projects.map((project) => <label key={project.key} title={project.path}
              className="flex min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-accent">
              <Checkbox checked={project.suggested} disabled={busy} onChange={() => toggle(project.key)} />
              <span className="min-w-0 flex-1 truncate">{project.name}</span>
              <span className="shrink-0 text-xs text-muted-foreground">{project.serverName}</span>
            </label>)}
          </div>
          <p className="text-xs text-muted-foreground">Changing repositories suggests the members again.</p>
        </fieldset>}
        <section aria-label="Members" className="space-y-2"><h2 className="text-sm font-medium">Members</h2>
          <MemberFields members={members} onChange={setMembers} /></section>
        <Button disabled={busy || members.length < 2}>{busy && <LoaderCircle className="motion-safe:animate-spin" />}Create team</Button>
      </>}
      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
    </form>
  </main>;
}

const editableMembers = (members: TeamMember[]) => members.filter(({ taskId, removed }) => !taskId && !removed)
  .map(({ id, handle, role, duty, serverId, cwd, model, effort }) => ({ id, handle, role, duty, serverId, cwd, model, effort }));
const connectionFields = ['serverId', 'cwd', 'model', 'effort'] as const;
const memberFields = ['handle', 'role', 'duty', ...connectionFields] as const;

export function TeamSettings({ team, members: current, memberTurns, onClose, onDeleted }: {
  team: Team; members: TeamMember[]; memberTurns?: Map<string, MemberTurnState>; onClose: (refreshed?: boolean) => void; onDeleted: () => void;
}) {
  const [initial] = useState(() => ({ name: team.name, goal: team.goal, handbook: team.handbook, members: editableMembers(current) }));
  const [name, setName] = useState(initial.name);
  const [goal, setGoal] = useState(initial.goal);
  const [handbook, setHandbook] = useState(initial.handbook);
  const [members, setMembers] = useState<TeamMemberInput[]>(initial.members);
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
    setBusy('saving'); setError(''); setRefreshError('');
    try {
      const update: Partial<Pick<Team, 'name' | 'goal' | 'handbook'>> & { members?: TeamMemberInput[] } = {};
      if (name !== initial.name) update.name = name;
      if (goal !== initial.goal) update.goal = goal;
      if (handbook !== initial.handbook) update.handbook = handbook;

      const drafts = new Map(members.map((member) => [member.id, member]));
      const added = members.filter(({ id }) => !id);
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
  return <form aria-label="Team settings" className="h-full overflow-y-auto" onSubmit={(event) => {
    event.preventDefault();
    if (!busy && !saved) void save();
  }}>
    <div className="mx-auto max-w-3xl space-y-5 px-4 py-6 sm:px-6">
      <label className="form-field">Team name<Input required maxLength={80} disabled={locked} value={name} onChange={(event) => setName(event.target.value)} /></label>
      <label className="form-field">Goal<Textarea required rows={2} maxLength={4000} disabled={locked} value={goal} onChange={(event) => setGoal(event.target.value)} /></label>
      <label className="form-field">Handbook<Textarea rows={5} maxLength={20_000} disabled={locked} value={handbook} placeholder="Agreements and lessons every member reads"
        onChange={(event) => setHandbook(event.target.value)} /></label>
      <section aria-label="Members" className="space-y-2"><h2 className="text-sm font-medium">Members</h2>
        <MemberFields members={members} originalMembers={initial.members} liveMembers={current} memberTurns={memberTurns} disabled={locked} onChange={setMembers} /></section>
      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      {refreshError && <p role="alert" className="break-words text-sm text-muted-foreground">
        Changes were saved, but the latest team details could not be refreshed. {refreshError}
      </p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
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
    </div>
  </form>;
}
