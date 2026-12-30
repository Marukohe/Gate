import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useStore } from 'zustand';
import { LoaderCircle, Plus, X } from 'lucide-react';
import { ToolTag } from '@/components/monitor/ToolTag';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { ConfirmDialog } from '@/components/ui/frame';
import { Input } from '@/components/ui/input';
import { SelectMenu } from '@/components/ui/select-menu';
import { Textarea } from '@/components/ui/textarea';
import { useMonitorStore } from '@/stores/monitor-store';
import { api } from '@/lib/api';
import { findSession, updateFirst } from '@/lib/team-sessions';
import { agentServers, leadDraft, suggestionGap, suggestionTools, useNewTeamStore, type LeadConversation, type NewTeamStore } from '@/stores/new-team-store';
import { sessionKey, useSessionViewStore } from '@/stores/session-view-store';
import { useTeamStore } from '@/stores/team-store';
import type { SessionDetail } from '@shared/types';
import { MemberAvatar } from './MemberAvatar';
import { MemberEditor } from './MemberEditor';
import { basicRoles, lacksDuty, machineOf, memberProblem, type MemberDraft } from './roster';

const count = (number: number, one: string, many = `${one}s`) => `${number} ${number === 1 ? one : many}`;

type DraftState = ReturnType<NewTeamStore['getState']>;
const DraftStore = createContext<NewTeamStore>(useNewTeamStore);
function useDraft(): DraftState;
function useDraft<T>(select: (state: DraftState) => T): T;
function useDraft<T>(select?: (state: DraftState) => T) { return useStore(useContext(DraftStore), select ?? ((state) => state as T)); }

/** The conversation works, or waits for an answer. Nothing of that stops when it joins a team. */
const useWorking = (lead?: LeadConversation) => useMonitorStore(({ servers }) => {
  const state = lead && findSession(servers, { serverId: lead.serverId, threadId: lead.sessionId })?.state;
  return state === 'running' || state === 'waiting' ? state : undefined;
});

function LeadCard({ lead }: { lead: LeadConversation }) {
  const server = useMonitorStore(({ servers }) => servers?.find(({ id }) => id === lead.serverId)), working = useWorking(lead);
  return <div role="group" aria-label="Lead" className="team-lead-card"><MemberAvatar member={{ handle: 'Lead', role: 'lead' }} index={0} />
    <span className="min-w-0 flex-1"><span className="block truncate text-sm"><strong className="font-semibold">{lead.name}</strong> <span className="text-xs text-muted-foreground">Lead</span></span>
      <span className="team-roster-tool">{server && <ToolTag name={server.toolName ?? server.tool ?? 'Tool'} />}<span className="truncate">{server && `${server.name} · `}{lead.cwd}</span></span>
      {working && <span role="status" className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground"><span aria-hidden="true" className={`monitor-dot monitor-${working}`} />Still working. It is not interrupted.</span>}</span>
  </div>;
}

function Seconds({ from }: { from: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return <span aria-hidden="true" className="shrink-0 text-xs font-normal text-muted-foreground tabular-nums">{Math.max(0, Math.floor((now - from) / 1000))} s</span>;
}

/** The suggestion under way, or why there is none. */
function Suggestion() {
  const { job, failure, busy, suggest, cancel, byHand } = useDraft();
  const servers = useMonitorStore((state) => state.servers);
  if (job) {
    const who = job.tool?.toolName;
    return <div className="team-note" role="status">
      <p className="flex items-center gap-2.5 text-sm font-medium"><LoaderCircle aria-hidden="true" className="size-4 shrink-0 motion-safe:animate-spin" />
        <span className="min-w-0 flex-1">{who ? job.again ? `${who} is looking at the members again` : `${who} is planning your team` : 'Matching your repositories'}</span><Seconds from={job.startedAt} /></p>
      {who && !job.again && <p className="text-sm text-muted-foreground">It reads your goal and picks from your repositories and connected tools. This takes up to a minute.</p>}
      <div className="flex flex-wrap items-center gap-2"><Button type="button" variant="outline" size="sm" onClick={cancel}>Cancel</Button>
        {!job.again && <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={() => void byHand()}>Set up by hand instead</Button>}</div>
    </div>;
  }
  if (!failure) return null;
  const others = suggestionTools(servers).filter(({ serverId }) => serverId !== failure.tool?.serverId);
  const other = others.find(({ tool }) => tool !== failure.tool?.tool) ?? others[0];
  return <div className="team-note" role="alert">
    <p className="flex items-center gap-2.5 text-sm font-medium break-words"><span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-[var(--status-error)]" />{failure.text}</p>
    <p className="text-sm text-muted-foreground">{failure.again ? 'The members below did not change.' : 'Your goal is kept. Nothing was created.'}</p>
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" disabled={!!busy} onClick={() => void suggest(failure.tool?.serverId)}>Try again</Button>
      {other && <Button type="button" variant="outline" size="sm" disabled={!!busy} onClick={() => void suggest(other.serverId)}>Ask {other.toolName}{other.tool === failure.tool?.tool && ` on ${other.serverName}`} instead</Button>}
      {failure.again ? <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={cancel}>Dismiss</Button>
        : <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" disabled={!!busy} onClick={() => void byHand()}>Set up by hand</Button>}
    </div>
  </div>;
}

/** Says why no AI is asked. It goes away as soon as a connected tool can plan a team. */
function NoAi({ title }: { title: string }) {
  const gap = useMonitorStore((state) => suggestionGap(state.servers));
  return gap ? <div role="note" aria-label="Why no AI is used" className="team-note !gap-1"><p className="text-sm font-medium">{title}</p>
    <p className="text-sm break-words text-muted-foreground">{gap}</p></div> : null;
}

function RepositoryPicker({ onClose }: { onClose: () => void }) {
  const { projects, busy, error, setProjects } = useDraft();
  const [picked, setPicked] = useState(() => new Set(projects.filter(({ suggested }) => suggested).map(({ key }) => key)));
  const [filter, setFilter] = useState('');
  const words = filter.trim().toLowerCase();
  const shown = projects.filter(({ name, path, serverName }) => `${name} ${path} ${serverName}`.toLowerCase().includes(words));
  const save = async () => {
    const keys = projects.filter(({ key }) => picked.has(key)).map(({ key }) => key);
    const same = projects.every(({ key, suggested }) => suggested === picked.has(key));
    if (same || await setProjects(keys)) onClose();
  };
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}><DialogContent className="team-dialog" aria-describedby={undefined}>
    <DialogTitle className="team-dialog-title">Repositories</DialogTitle>
    <div className="px-4 pt-4 sm:px-5"><Input type="search" aria-label="Find a repository" placeholder="Find a repository" value={filter} onChange={(event) => setFilter(event.target.value)} /></div>
    <ul aria-label="Your repositories" className="min-h-24 overflow-y-auto overscroll-contain px-2 py-2 sm:px-3">
      {shown.map((project) => <li key={project.key}><label title={project.path} className="team-pick">
        <Checkbox checked={picked.has(project.key)} disabled={!!busy} onChange={() => setPicked((now) => {
          const next = new Set(now);
          if (!next.delete(project.key)) next.add(project.key);
          return next;
        })} />
        <span className="min-w-0 flex-1"><span className="block truncate text-sm">{project.name}</span><span className="block truncate text-xs text-muted-foreground">{project.path}</span></span>
        <span className="max-w-[40%] shrink-0 truncate text-xs text-muted-foreground">{project.serverName}</span></label></li>)}
      {!shown.length && <li className="px-3 py-4 text-sm text-muted-foreground">{projects.length ? 'No repository matches.' : 'Gate has not seen a repository yet.'} Close this and enter a directory instead.</li>}
    </ul>
    <div className="space-y-2 border-t px-4 py-3 sm:px-5">
      {error && <p role="alert" className="text-sm break-words text-destructive">{error}</p>}
      <div className="flex items-center gap-3"><p className="min-w-0 flex-1 text-xs text-muted-foreground">Gate adds a developer where one is missing. Members you changed stay.</p>
        <Button type="button" disabled={!!busy} onClick={() => void save()}>{busy === 'projects' && <LoaderCircle className="motion-safe:animate-spin" />}Done</Button></div>
    </div>
  </DialogContent></Dialog>;
}

function Repositories({ locked }: { locked: boolean }) {
  const { projects, reason, machine, directory, setProjects, setMachine, edit } = useDraft();
  const servers = useMonitorStore((state) => state.servers);
  const [picking, setPicking] = useState(false);
  const chosen = projects.filter(({ suggested }) => suggested);
  const machines = useMemo(() => {
    const found = new Map<string, { name: string; username: string }>();
    for (const server of agentServers(servers)) {
      const key = machineOf(server);
      if (!found.has(key)) found.set(key, { name: server.gatewayName ? `${server.name} · ${server.gatewayName}` : server.name, username: server.username });
    }
    const all = [...found.values()];
    return [...found].map(([value, { name, username }]) => ({ value, label: all.filter((entry) => entry.name === name).length > 1 ? `${name} · ${username}` : name }));
  }, [servers]);
  return <section aria-label="Repositories" className="space-y-1.5">
    <div className="team-section"><h2>Repositories</h2>
      {!chosen.length && <Button type="button" variant="ghost" size="sm" className="-mr-2.5 text-muted-foreground" disabled={locked} onClick={() => setPicking(true)}><Plus />Choose one of yours</Button>}</div>
    {chosen.length > 0 ? <>
      <div className="team-frame"><ul>{chosen.map((project) => <li key={project.key} className="flex min-h-10 items-center gap-2 py-1 pr-1 pl-3">
        <span className="min-w-0 flex-1" title={project.path}><span className="block truncate text-sm"><strong className="font-medium">{project.name}</strong> <span className="ml-1 text-xs text-muted-foreground">{project.serverName} · {project.path}</span></span>
          {project.reason && <span className="line-clamp-2 text-xs break-words text-muted-foreground">{project.reason}</span>}</span>
        <Button type="button" variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={`Remove ${project.name}`} title="Remove" disabled={locked}
          onClick={() => void setProjects(chosen.filter(({ key }) => key !== project.key).map(({ key }) => key))}><X /></Button></li>)}</ul>
        <button type="button" className="team-frame-add" disabled={locked} onClick={() => setPicking(true)}><Plus aria-hidden="true" className="size-4" />Add repository</button></div>
      {reason && <p className="text-xs break-words text-muted-foreground">{reason}</p>}
      <p className="text-xs text-muted-foreground">Removing a repository also removes its suggested developer. Members you changed stay.</p>
    </> : <div className="team-note">
      <p className="text-sm break-words">{reason && <strong className="font-semibold">{reason} </strong>}Say where the code is, or choose a repository.</p>
      <div className="grid gap-3 sm:grid-cols-[minmax(9rem,14rem)_minmax(0,1fr)]">
        <label className="form-field">Server<SelectMenu aria-label="Server" value={machine} placeholder="Choose a server" options={machines} disabled={locked} onValueChange={setMachine} /></label>
        <label className="form-field">Directory<Input value={directory} disabled={locked} spellCheck={false} autoCapitalize="off" autoCorrect="off" placeholder="/home/you/project" className="bg-background" onChange={(event) => edit({ directory: event.target.value })} /></label>
      </div>
      <p className="text-xs text-muted-foreground">The folder must already exist. Members without their own directory start there.</p>
    </div>}
    {picking && <RepositoryPicker onClose={() => setPicking(false)} />}
  </section>;
}

function GoalStep() {
  const { lead, goal, job, failure, busy, error, edit, suggest, byHand } = useDraft();
  const servers = useMonitorStore((state) => state.servers);
  const tool = suggestionTools(servers)[0], noTools = !!servers && !agentServers(servers).length;
  const title = useId(), about = useId();
  return <form className="team-form mx-auto max-w-[43rem] space-y-4 px-4 pt-8 pb-10 sm:px-6 sm:pt-10" onSubmit={(event) => { event.preventDefault(); void suggest(); }}>
    <div><h1 id={title} className="text-xl font-semibold tracking-tight">What does this team do?</h1>
      <p id={about} className="mt-1.5 text-[0.8125rem] leading-5 text-muted-foreground">{lead ? 'This conversation leads and keeps what it knows.' : tool ? 'An AI tool you have connected suggests a name, repositories and members. You can change them before anything starts.'
        : 'Gate suggests members from your connected servers and repositories. You can change them before anything starts.'}</p></div>
    {lead && <LeadCard lead={lead} />}
    <Textarea autoFocus required aria-labelledby={title} aria-describedby={about} rows={4} className="!min-h-26" maxLength={4000} value={goal} readOnly={!!job || !!busy} placeholder="Build our shop: the web store and the refund API"
      onChange={(event) => edit({ goal: event.target.value })} />
    {job || failure ? <Suggestion /> : <div className="space-y-2">
      <div className="flex flex-wrap gap-2"><Button size="sm" disabled={!!busy || !goal.trim() || noTools}>Suggest a team</Button>
        <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" disabled={!!busy || noTools} onClick={() => void byHand()}>{busy && <LoaderCircle className="motion-safe:animate-spin" />}Set up by hand</Button></div>
      {(noTools || tool) && <p className="text-xs text-muted-foreground">{tool && lead ? 'Reads the goal and folder, not the conversation. Uses a little quota.' : tool ? `Asks ${tool.toolName} on ${tool.serverName} and uses a little of its quota.` : 'Connect a server with an agent tool first.'}</p>}
      {!noTools && <div className="pt-2"><NoAi title="Gate will match repository names only" /></div>}
    </div>}
    {error && <p role="alert" className="text-sm break-words text-destructive">{error}</p>}
  </form>;
}

function ReviewStep({ onCreated }: { onCreated: (id: string) => void }) {
  const draft = useDraft();
  const { lead, goal, askedGoal, name, projects, members, matched, job, failure, busy, notice, error, edit, suggest, directoryOf, toolChange, reset } = draft;
  const working = useWorking(lead);
  const presets = useTeamStore((state) => state.roles) ?? basicRoles, presetDuty = useTeamStore((state) => state.presetDuty);
  const hasTool = useMonitorStore((state) => suggestionTools(state.servers).length > 0);
  const [goalOpen, setGoalOpen] = useState(!goal.trim()), [selected, setSelected] = useState<string>();
  const [confirmReset, setConfirmReset] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null), goalInput = useRef<HTMLTextAreaElement>(null);
  // The button that led here is gone.
  useLayoutEffect(() => { if (!document.activeElement || document.activeElement === document.body) heading.current?.focus({ preventScroll: true }); }, []);
  const locked = !!job || !!busy;
  const repositories = projects.filter(({ suggested }) => suggested).length;
  const needsDirectory = !repositories && !draft.directory.trim();
  const problemOf = (member: MemberDraft) => {
    const problem = memberProblem(member, members, directoryOf(member), presetDuty && lacksDuty(member, presets));
    // One missing directory is asked for once, not in every row.
    return problem === 'Needs a working directory' && needsDirectory && directoryOf({ ...member, cwd: '' }) === '' ? undefined : problem;
  };
  const unfinished = members.find((member) => problemOf(member));
  const missing = !goal.trim() ? 'Add a goal to continue' : !name.trim() ? 'Name the team to continue'
    : needsDirectory && members.some((member) => !member.cwd) ? 'Add a directory to continue'
      : unfinished ? `${unfinished.handle || 'A member'}: ${problemOf(unfinished)}` : members.filter(({ role }) => role === 'lead').length !== 1 ? 'Choose one lead to continue' : '';
  // The conversation is the lead either way, so it does not count as a change.
  const others = lead ? members.filter(({ role }) => role !== 'lead') : members;
  return <form className="team-form flex h-full flex-col" onSubmit={(event) => {
    event.preventDefault();
    if (locked) return;
    if (missing) { if (unfinished) setSelected(unfinished.key); return; }
    void draft.create().then((team) => { if (team && !lead) onCreated(team.id); });
  }}>
    <div className="min-h-0 flex-1 overflow-y-auto"><div className="team-form-column space-y-5 pt-6 pb-10">
      <div className="team-section"><h1 ref={heading} tabIndex={-1} className="text-xl font-semibold tracking-tight outline-none">Review your team</h1>
        <Button type="button" variant="ghost" size="sm" className="-mr-2.5 text-muted-foreground" disabled={busy === 'creating'} onClick={() => setConfirmReset(true)}>Start over</Button></div>
      {matched && !job && !failure && <NoAi title="Gate matched repository names only" />}
      {goalOpen ? <div className="space-y-2"><label className="form-field">Goal<Textarea ref={goalInput} rows={3} maxLength={4000} value={goal} disabled={locked} placeholder="What does this team do?" onChange={(event) => edit({ goal: event.target.value })} /></label>
        {goal.trim() !== askedGoal.trim() && askedGoal && <p className="text-xs text-muted-foreground">The members were suggested for the earlier goal. Suggest again if they no longer fit.</p>}</div>
        : <div className="form-field"><span>Goal</span><div className="team-frame flex items-center gap-3 py-1 pr-1 pl-3"><p className="line-clamp-3 min-w-0 flex-1 text-sm break-words">{goal}</p>
          <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" aria-label="Edit goal" disabled={locked} onClick={() => { setGoalOpen(true); requestAnimationFrame(() => goalInput.current?.focus()); }}>Edit</Button></div></div>}
      <label className="form-field">Team name<Input maxLength={80} value={name} disabled={locked} placeholder="Name this team" onChange={(event) => edit({ name: event.target.value, nameEdited: true })} /></label>
      <Repositories locked={locked} />
      <section aria-label="Members" className="space-y-1.5">
        <div className="team-section"><h2>Members</h2>{!job && <Button type="button" variant="ghost" size="sm" className="-mr-2.5 text-muted-foreground" disabled={locked || !goal.trim()} onClick={() => void suggest()}>Suggest again</Button>}</div>
        {job || failure ? <Suggestion /> : <p className="text-xs text-muted-foreground"><span role="status" className="text-foreground">{notice}</span>{notice && ' '}
          {others.every(({ keep }) => keep) ? 'You changed every member, so a new suggestion only adds to them.' : `${hasTool ? 'Suggest again asks the tool once more. It' : 'Suggest again'} replaces the members you have not changed.`}</p>}
        <MemberEditor members={members} onChange={(next) => edit({ members: next })} disabled={locked} selected={selected} onSelect={setSelected}
          problemOf={problemOf} directoryHint={repositories ? undefined : 'Uses the team’s directory'} onTool={toolChange} conversation={lead} />
      </section>
    </div></div>
    <div className="team-editor-bar"><div>
      {error && <p role="alert" className="text-sm break-words text-destructive">{error}</p>}
      {lead && <p className="text-[0.8125rem] leading-5 text-muted-foreground">{working && <><strong className="font-medium text-foreground">The team starts once it finishes its current work.</strong> </>}This conversation moves into the team and returns to your list if it leaves.</p>}
      <div className="flex items-center gap-3"><p id="team-missing" className="line-clamp-2 min-w-0 flex-1 text-[0.8125rem] break-words text-muted-foreground">
        {job ? 'Waiting for the suggestion' : missing || `${count(members.length, 'member')}${repositories ? ` · ${count(repositories, 'repository', 'repositories')}` : ''}`}</p>
        <Button size="sm" disabled={locked || !!missing} aria-describedby="team-missing">{busy === 'creating' && <LoaderCircle className="motion-safe:animate-spin" />}Create team</Button></div>
    </div></div>
    <ConfirmDialog open={confirmReset} title="Start over?"
      body={lead ? 'The goal and the other members are discarded.' : 'This draft is discarded.'}
      cancelLabel="Keep editing" confirmLabel="Start over"
      staleReason={busy === 'creating' ? 'This team is already being created.' : undefined}
      onClose={() => setConfirmReset(false)}
      onConfirm={() => reset()} />
  </form>;
}

const useRoles = () => useEffect(() => { if (!useTeamStore.getState().roles) void useTeamStore.getState().refresh(); }, []);
function Steps({ onCreated }: { onCreated: (id: string) => void }) {
  const step = useDraft((state) => state.step);
  return <main aria-label="New team" className="h-full overflow-y-auto">{step === 'goal' ? <GoalStep /> : <ReviewStep onCreated={onCreated} />}</main>;
}

export function NewTeam({ onCreated }: { onCreated: (id: string) => void }) {
  useRoles();
  return <Steps onCreated={onCreated} />;
}

function LeadSteps({ conversation, free, onCreated }: { conversation: LeadConversation; free: boolean; onCreated: (id: string, replace: boolean) => void }) {
  const [store] = useState(() => leadDraft(conversation, free));
  const created = useStore(store, (state) => state.created);
  const { name, cwd } = conversation;
  useEffect(() => store.getState().follow({ name, cwd }), [store, name, cwd]);
  // Going back from the team leads to the conversation, not to this page.
  useLayoutEffect(() => { if (created) onCreated(created, true); }, [created, onCreated]);
  return created ? null : <DraftStore.Provider value={store}><Steps onCreated={() => {}} /></DraftStore.Provider>;
}

/** A new team that a conversation leads. */
export function LeadTeam({ serverId, threadId, onCreated }: { serverId: string; threadId: string; onCreated: (id: string, replace: boolean) => void }) {
  const servers = useMonitorStore((state) => state.servers), able = useTeamStore((state) => state.leadSession);
  const listed = findSession(servers, { serverId, threadId });
  const opened = useSessionViewStore((state) => state.views[sessionKey(serverId, threadId)]?.detail?.session);
  // After a reload a hidden conversation is only known to its tool.
  const [read, setRead] = useState<{ session?: SessionDetail['session']; error?: string }>({});
  const unknown = !!servers && !listed && !opened;
  useRoles();
  useEffect(() => {
    if (!unknown) return;
    const controller = new AbortController();
    api<SessionDetail>(`/servers/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(threadId)}`, { signal: controller.signal })
      .then(({ session }) => setRead({ session }), (error: Error) => { if (!controller.signal.aborted) setRead({ error: error.message }); });
    return () => controller.abort();
  }, [unknown, serverId, threadId]);
  const session = opened ?? listed ?? read.session, name = listed?.name ?? session?.name, cwd = session?.cwd || listed?.cwd;
  const conversation = useMemo(() => name !== undefined && cwd ? { serverId, sessionId: threadId, name: name || 'Untitled session', cwd } : undefined, [serverId, threadId, name, cwd]);
  if (!servers || able === undefined || !conversation || !able) return <main aria-label="New team" className="p-6 text-sm break-words text-muted-foreground">
    <p role="status">{able === false ? updateFirst() : read.error ? `Could not open the conversation. ${read.error}` : 'Loading the conversation…'}</p></main>;
  return <LeadSteps conversation={conversation} free={!!listed && !listed.teamId} onCreated={onCreated} />;
}
