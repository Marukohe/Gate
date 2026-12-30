import { create } from 'zustand';
import { adoptRows, draftRow, freeHandle, machineOf, mergeKept, toInput, toProposed, type MemberDraft } from '@/components/team/roster';
import { api, ApiError, post } from '@/lib/api';
import { findSession, updateFirst } from '@/lib/team-sessions';
import type { MonitorServer, Team, TeamMemberInput, TeamProject, TeamProposal, TeamProposalJob } from '@shared/types';
import { useMonitorStore } from './monitor-store';
import { sessionKey } from './session-view-store';
import { useTeamStore } from './team-store';

export interface SuggestionTool { serverId: string; tool: string; toolName: string; serverName: string }
/** The conversation that starts a team and leads it. */
export interface LeadConversation { serverId: string; sessionId: string; name: string; cwd: string }
interface Draft {
  lead?: LeadConversation;
  /** The team this draft became. Whichever page of the draft is open then goes there. */
  created?: string;
  step: 'goal' | 'review';
  goal: string;
  /** The goal the current members were made for. */
  askedGoal: string;
  name: string; nameEdited: boolean;
  projects: TeamProject[]; projectsEdited: boolean;
  members: MemberDraft[];
  /** The members came from matching repository names, without AI. */
  matched: boolean;
  /** Why no repository fits, or which one lost its owner. */
  reason: string;
  /** Where members without their own directory start. */
  machine: string; directory: string;
  job?: { startedAt: number; again: boolean; tool?: SuggestionTool };
  /** `proposal` is what Gate matched by name for `goal`. It is of no use for another goal. */
  failure?: { text: string; again: boolean; tool?: SuggestionTool; goal: string; proposal?: TeamProposal };
  busy?: 'preparing' | 'projects' | 'creating';
  notice: string; error: string;
}
const empty: Draft = {
  created: undefined,
  step: 'goal', goal: '', askedGoal: '', name: '', nameEdited: false, projects: [], projectsEdited: false, members: [], matched: false, reason: '',
  machine: '', directory: '', job: undefined, failure: undefined, busy: undefined, notice: '', error: '',
};

const preference = ['claude', 'codex'];
const rank = (tool?: string) => { const at = preference.indexOf(tool ?? ''); return at < 0 ? preference.length : at; };
export const agentServers = (servers: MonitorServer[] | null) =>
  (servers ?? []).filter(({ state, tool }) => state === 'connected' && tool && tool !== 'ssh');
/** The connections that can plan a team, in the order Gate tries them. */
export const suggestionTools = (servers: MonitorServer[] | null): SuggestionTool[] => agentServers(servers)
  .filter(({ supportsSuggestions }) => supportsSuggestions).sort((a, b) => rank(a.tool) - rank(b.tool))
  .map(({ id, tool, toolName, name }) => ({ serverId: id, tool: tool!, toolName: toolName ?? tool!, serverName: name }));

const names = (all: string[]) => {
  const unique = [...new Set(all)];
  return unique.length > 3 ? `${unique.slice(0, 2).join(', ')} and ${unique.length - 2} more` : list(unique);
};
/** Why Gate can only match repository names, and what helps. Undefined while a tool can plan a team or nothing is known. */
export function suggestionGap(servers: MonitorServer[] | null): string | undefined {
  if (!servers || suggestionTools(servers).length) return undefined;
  const old = agentServers(servers).filter(({ tool }) => preference.includes(tool!)).sort((a, b) => rank(a.tool) - rank(b.tool));
  if (!old.length) return 'AI suggestions need Claude Code or Codex, and neither is connected. Connect one of them to a server to use AI.';
  const toolsOf = (from: MonitorServer[]) => names(from.map(({ tool, toolName }) => toolName ?? tool!));
  const serversOf = (from: MonitorServer[]) => names(from.map(({ name }) => name));
  const own = old.filter(({ gatewayId }) => !gatewayId), linked = old.filter(({ gatewayId }) => gatewayId);
  // A server's Gate follows the Gate that set it up, which for a linked Gate is that one.
  const gate = names(linked.map(({ gatewayName, name }) => gatewayName ?? name));
  return [
    own.length && `Gate on ${serversOf(own)} is too old to ask ${toolsOf(own)}. It updates by itself once no conversation is running there.`,
    linked.length && `${toolsOf(linked)} ${new Set(linked.map(({ tool }) => tool)).size > 1 ? 'are' : 'is'} connected through ${gate}, where Gate is too old for AI suggestions. Update it there, and Gate on ${serversOf(linked)} follows once no conversation is running.`,
  ].filter(Boolean).join(' ');
}

/** Whether the conversation works in a Git repository. Undefined when nobody knows in time. */
async function worksInGit({ serverId, sessionId }: LeadConversation) {
  try {
    return await api<unknown>(`/servers/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(sessionId)}/git/worktrees`, { signal: AbortSignal.timeout(5000) }) !== null;
  } catch { return undefined; }
}

const chosen = (projects: TeamProject[]) => projects.filter(({ suggested }) => suggested).map(({ key }) => key);
const list = (names: string[]) => names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
const failures = {
  timeout: (tool: string) => `${tool} did not answer within a minute`,
  error: (tool: string) => `${tool} could not plan the team`,
  invalid: (tool: string) => `${tool} gave an answer that Gate cannot use`,
  unavailable: () => 'No connected tool can plan a team right now',
};
const message = (error: unknown) => (error as Error).message || 'Request failed';
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface NewTeamState extends Draft {
  edit: (patch: Partial<Pick<Draft, 'goal' | 'name' | 'nameEdited' | 'members' | 'directory'>>) => void;
  suggest: (serverId?: string) => Promise<void>;
  cancel: () => void;
  byHand: () => Promise<void>;
  setProjects: (keys: string[]) => Promise<boolean>;
  setMachine: (machine: string) => void;
  toolChange: (member: MemberDraft, serverId: string) => Partial<MemberDraft>;
  directoryOf: (member: MemberDraft) => string;
  create: () => Promise<Team | undefined>;
  reset: () => void;
  /** The conversation was renamed or works elsewhere now. */
  follow: (now: Pick<LeadConversation, 'name' | 'cwd'>) => void;
}

/** With `conversation` the team starts from it: it is the lead, whatever is suggested or chosen. */
const createDraft = (conversation?: LeadConversation) => create<NewTeamState>((set, get) => {
  let git: Promise<boolean | undefined> | undefined;
  // Every start, cancel and reset invalidates the answers that are still under way.
  let run = 0, jobId = '';
  const servers = () => useMonitorStore.getState().servers;
  const serverOf = (id: string) => servers()?.find((server) => server.id === id);
  const drop = (id: string) => { if (id) void api(`/teams/proposals/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {}); };
  const machineFor = (members: MemberDraft[]) => {
    const server = serverOf(members.find(({ cwd, serverId }) => !cwd && serverId)?.serverId ?? '') ?? agentServers(servers())[0];
    return server ? machineOf(server) : '';
  };
  const leadRow = () => {
    const { lead, members } = get(), row = members.find(({ role }) => role === 'lead');
    if (!lead || row) return row;
    const { roles, presetDuty } = useTeamStore.getState(), preset = roles?.find(({ role }) => role === 'lead');
    return draftRow({ handle: 'Lead', role: 'lead', title: preset?.title ?? '', duty: (!presetDuty && preset?.duty) || '', serverId: lead.serverId, cwd: lead.cwd, keep: true });
  };
  const others = (members: MemberDraft[]) => get().lead ? members.filter(({ role }) => role !== 'lead') : members;
  const keptOf = (members: MemberDraft[]) => others(members).filter(({ keep }) => keep);
  /** The conversation stays the only lead and the first member, as the user left it. */
  const settle = (members: MemberDraft[]) => {
    const lead = get().lead && leadRow();
    if (!lead) return members;
    const all = [lead];
    for (const member of others(members)) all.push(all.some(({ handle }) => handle.toLowerCase() === member.handle.toLowerCase()) ? { ...member, handle: freeHandle(member.handle, all) } : member);
    return all;
  };
  const input = (member: MemberDraft): TeamMemberInput => {
    const { lead } = get();
    return lead && member.role === 'lead' ? { ...toInput(member), serverId: lead.serverId, cwd: lead.cwd, sessionId: lead.sessionId } : toInput(member);
  };
  const proposed = (member: MemberDraft) => ({ ...toProposed(member), ...input(member) });
  /** The repository the conversation works in, among those Gate knows. */
  const homeOf = (projects: TeamProject[]) => {
    const { lead } = get();
    if (!lead) return undefined;
    const path = findSession(servers(), { serverId: lead.serverId, threadId: lead.sessionId })?.projectPath || lead.cwd;
    return projects.find((project) => project.path === path && project.tools.some(({ serverId }) => serverId === lead.serverId));
  };
  const onMachine = (members: MemberDraft[], machine: string) => {
    const there = agentServers(servers()).filter((server) => machineOf(server) === machine).sort((a, b) => rank(a.tool) - rank(b.tool));
    return members.map((member) => {
      const now = serverOf(member.serverId);
      if (member.cwd || member.ownTool || !there.length || (now && machineOf(now) === machine)) return member;
      return { ...member, serverId: (there.find(({ tool }) => tool === now?.tool) ?? there[0]).id, model: undefined, effort: undefined };
    });
  };
  /** Without a repository the others start where the conversation works. */
  const beside = (members: MemberDraft[]): Partial<Draft> => {
    const { lead, directory } = get(), server = lead && serverOf(lead.serverId);
    if (!lead || !server || directory.trim()) return {};
    const machine = machineOf(server);
    return { machine, directory: lead.cwd, members: onMachine(members, machine) };
  };
  const adjust = (goal: string, projects: string[], previousProjects: string[], members: MemberDraft[]) =>
    post<TeamProposal>('/teams/proposal', { goal, projects, previousProjects, members: members.map(proposed) });

  /** Members without a directory start in a chosen repository. The tool of a member the user edited stays, so only one on its machine will do. */
  const place = (members: MemberDraft[], projects: TeamProject[]) => {
    const homes = projects.filter(({ suggested }) => suggested);
    return members.map((member) => {
      if (member.cwd || !homes.length) return member;
      const now = serverOf(member.serverId);
      const there = homes.find(({ tools }) => tools.some(({ serverId }) => {
        const server = serverOf(serverId);
        return serverId === member.serverId || (!!now && !!server && machineOf(server) === machineOf(now));
      }));
      if (there) return { ...member, cwd: there.path, projectKey: there.key };
      if (member.keep) return member;
      const [home] = homes, tool = home.tools.find(({ tool }) => tool === now?.tool) ?? home.tools[0];
      return { ...member, cwd: home.path, projectKey: home.key, serverId: tool?.serverId ?? member.serverId };
    });
  };

  const show = async (proposal: TeamProposal, again: boolean, notice = '', matched = proposal.source !== 'ai') => {
    const token = run, draft = get(), kept = again ? keptOf(draft.members) : [];
    let { projects } = proposal;
    const found = chosen(projects).length > 0, home = homeOf(projects);
    if (home && !(again && draft.projectsEdited)) {
      // Gate lists any folder that a conversation uses. One outside Git is not a repository, also when the suggestion chose it.
      const suggested = await (git ??= worksInGit(draft.lead!)) !== false;
      if (token !== run) return;
      projects = projects.map((project) => project.key === home.key ? { ...project, suggested } : project);
    }
    const alone = !chosen(projects).length, machine = again && draft.machine ? draft.machine : '';
    let rows = adoptRows(proposal.members, again ? draft.members : []);
    if (home && alone) {
      // Without a repository the directory below applies, unless the user gave a member its own.
      const own = new Map(kept.map(({ key, cwd }) => [key, cwd]));
      rows = rows.map((member) => member.cwd === home.path ? { ...member, cwd: own.get(member.key) ?? '', projectKey: undefined } : member);
      if (machine) rows = onMachine(rows, machine);
      if (found && !again) notice = '';
    }
    const members = settle(place(rows, projects));
    if (again) notice = `Members updated.${kept.length ? ` ${list(kept.map(({ handle }) => handle))} stayed as you left ${kept.length > 1 ? 'them' : 'it'}.` : ''}${notice && ` ${notice}`}`;
    set({
      step: 'review', askedGoal: draft.goal, members, matched, projects, reason: draft.lead && (alone || !found) ? '' : proposal.reason ?? '', notice, error: '',
      job: undefined, failure: undefined, busy: undefined, ...(!draft.nameEdited && { name: proposal.name }),
      machine: machine || machineFor(members),
      ...(alone && beside(members)),
    });
  };

  return {
    ...empty, lead: conversation,
    edit: (patch) => set(patch),
    suggest: async (serverId) => {
      const draft = get(), goal = draft.goal.trim(), again = draft.step === 'review';
      if (!goal || draft.job || draft.busy) return;
      const own = again ? keptOf(draft.members) : [], lead = draft.lead && leadRow();
      const kept = lead ? [lead, ...own] : own;
      if (kept.length > 6) {
        set({ error: `You changed ${own.length} members, and a suggestion has at most ${lead ? 'five besides the lead' : 'six'}. Remove some, or keep editing by hand.` });
        return;
      }
      const token = ++run, current = () => token === run;
      if (draft.lead) git ??= worksInGit(draft.lead);
      const tools = suggestionTools(servers());
      set({ job: { startedAt: Date.now(), again, tool: tools.find((tool) => tool.serverId === serverId) ?? tools[0] }, failure: undefined, error: '', notice: '' });
      const simple = async () => {
        const proposal = await post<TeamProposal>('/teams/proposal', { goal });
        return kept.length ? { ...proposal, members: mergeKept(kept, proposal.members) } : proposal;
      };
      const ask = async (): Promise<TeamProposalJob | undefined> => {
        let job: TeamProposalJob;
        try {
          job = await post<TeamProposalJob>('/teams/proposals', { goal, ...(serverId && { serverId }), ...(kept.length && { keep: kept.map(proposed) }) });
        } catch (error) {
          // This Gate cannot ask a tool, although one of its connections could.
          if (error instanceof ApiError && error.status === 404) return undefined;
          throw error;
        }
        if (!current()) { drop(job.id); return job; }
        jobId = job.id;
        const deadline = Date.now() + 75_000;
        while (job.status === 'running' && current()) {
          if (job.tool) { const { tool } = job; set((state) => state.job ? { job: { ...state.job, tool } } : state); }
          await wait(1000);
          if (!current()) break;
          try {
            job = await api<TeamProposalJob>(`/teams/proposals/${encodeURIComponent(job.id)}`);
          } catch (error) {
            if (error instanceof ApiError && error.status === 404) throw new Error('Gate restarted and lost the suggestion', { cause: error });
            // A short break in the connection does not end the job.
            if (Date.now() > deadline) throw error;
          }
        }
        return job;
      };
      try {
        const job = tools.length ? await ask() : undefined;
        if (!current()) return;
        let proposal = job?.proposal;
        const tool = job?.tool ?? get().job?.tool;
        if (job && (!proposal || proposal.fallback)) {
          const kind = proposal?.fallback ?? 'error';
          set({ job: undefined, failure: { text: failures[kind](tool?.toolName ?? 'The tool'), again, tool, goal, proposal } });
          return;
        }
        proposal ??= await simple();
        let notice = '';
        // The user's own choice of repositories outlives a new suggestion.
        const own = chosen(draft.projects), theirs = chosen(proposal.projects);
        if (again && draft.projectsEdited && own.join() !== theirs.join()) {
          try {
            const reasons = new Map([...proposal.projects, ...draft.projects].map(({ key, reason }) => [key, reason]));
            const adjusted = await adjust(goal, own, theirs, proposal.members.map((member) => draftRow(member)));
            const projects = adjusted.projects.map((project) => project.suggested ? { ...project, reason: reasons.get(project.key) ?? project.reason } : project);
            proposal = { ...adjusted, name: proposal.name, projects, members: adjusted.source ? adjusted.members : mergeKept(kept, adjusted.members) };
            notice = 'Your repositories stayed too.';
          } catch (error) { notice = `Your choice of repositories could not be kept: ${message(error)}`; }
        }
        if (current()) await show(proposal, again, notice, !job);
      } catch (error) {
        if (current()) set({ job: undefined, failure: { text: message(error), again, tool: get().job?.tool, goal } });
      } finally {
        if (current()) jobId = '';
      }
    },
    cancel: () => { run++; drop(jobId); jobId = ''; set({ job: undefined, failure: undefined }); },
    byHand: async () => {
      if (get().busy) return;
      const { failure } = get(), goal = get().goal.trim();
      get().cancel();
      const matched = (proposal: TeamProposal) => show(proposal, false, chosen(proposal.projects).length ? 'Gate filled this in by matching repository names. Change anything you like.' : '');
      const token = ++run;
      set({ busy: 'preparing', error: '' });
      if (failure?.proposal && failure.goal === goal) return matched(failure.proposal);
      try {
        const proposal = await post<TeamProposal>('/teams/proposal', { goal: goal || 'New team', ...(!(failure?.proposal && goal) && { projects: [] }) });
        if (token !== run) return;
        if (failure?.proposal && goal) await matched(proposal);
        else await show({ ...proposal, name: goal ? proposal.name : '', reason: '' }, false, '', false);
      } catch (error) { if (token === run) set({ busy: undefined, error: message(error) }); }
    },
    setProjects: async (keys) => {
      const draft = get();
      if (draft.busy || draft.job) return false;
      const token = ++run;
      set({ busy: 'projects', error: '', notice: '' });
      try {
        const result = await adjust(draft.goal.trim() || 'New team', keys, chosen(draft.projects), draft.members);
        if (token !== run) return false;
        const reasons = new Map(draft.projects.map(({ key, reason, suggested }) => [key, suggested ? reason : undefined]));
        const projects = result.projects.map((project) => project.suggested ? { ...project, reason: reasons.get(project.key) } : project);
        const next = result.source ? result.members : mergeKept(draft.members.filter(({ keep }) => keep), result.members);
        const home = projects.find(({ suggested }) => suggested);
        const members = settle(place(adoptRows(next, draft.members), projects));
        const before = new Set(draft.members.map(({ key }) => key)), after = new Set(members.map(({ key }) => key));
        const added = members.filter(({ key }) => !before.has(key)).map(({ handle }) => handle), gone = draft.members.filter(({ key }) => !after.has(key)).map(({ handle }) => handle);
        const notice = [added.length && `Added ${list(added)}.`, gone.length && `Removed ${list(gone)}.`].filter(Boolean).join(' ');
        set({ busy: undefined, projects, projectsEdited: true, members, reason: '', notice, machine: home ? draft.machine : machineFor(members) || draft.machine, ...(!home && beside(members)) });
        return true;
      } catch (error) {
        if (token === run) set({ busy: undefined, error: message(error) });
        return false;
      }
    },
    setMachine: (machine) => set(({ members }) => ({ machine, members: onMachine(members, machine) })),
    // A directory belongs to one machine, so it cannot follow a member to another.
    toolChange: (member, serverId) => {
      const before = serverOf(member.serverId), after = serverOf(serverId);
      if (!after || (before && machineOf(before) === machineOf(after))) return {};
      const project = get().projects.find(({ suggested, tools }) => suggested && tools.some((tool) => tool.serverId === serverId));
      return { cwd: project?.path ?? '', projectKey: project?.key };
    },
    directoryOf: (member) => {
      if (member.cwd) return member.cwd;
      const { projects, machine, directory } = get(), server = serverOf(member.serverId);
      return !projects.some(({ suggested }) => suggested) && server && machineOf(server) === machine ? directory.trim() : '';
    },
    create: async () => {
      const { name, goal, members, busy, job, lead, directoryOf } = get();
      if (busy || job) return undefined;
      const unchanged = 'Your draft and the conversation are unchanged.';
      // An older Gate would ignore the conversation and create the team without it.
      if (lead && !useTeamStore.getState().leadSession) {
        set({ error: `Not created: ${updateFirst()} ${unchanged}` });
        return undefined;
      }
      set({ busy: 'creating', error: '' });
      try {
        const team = await post<Team>('/teams', { name: name.trim(), goal: goal.trim(), members: members.map((member) => ({ ...input(member), ...(!(lead && member.role === 'lead') && { cwd: directoryOf(member) }) })) });
        // The conversation leaves the lists as the team appears. A read that is already under way may still list it.
        const { refresh } = useMonitorStore.getState();
        await Promise.all([useTeamStore.getState().refresh(), lead && refresh().then(refresh)]);
        if (lead) set({ ...empty, members: [], created: team.id });
        else get().reset();
        return team;
      } catch (error) {
        const reason = message(error).replace(/[.。]$/, '');
        // Without an answer of the Gate nobody knows. Trying again is safe, because a conversation joins only one team.
        const answered = error instanceof ApiError && error.status !== 502 && error.status !== 504;
        set({ busy: undefined, error: !lead ? message(error) : answered ? `Not created: ${reason}. ${unchanged}`
          : `Gate did not confirm the team: ${reason}. Your draft is unchanged. Look under Teams before you try again.` });
        return undefined;
      }
    },
    // The conversation stays the lead, with the name and duty it was given.
    reset: () => { const members = get().lead ? get().members.filter(({ role }) => role === 'lead') : []; get().cancel(); set({ ...empty, members }); },
    follow: ({ name, cwd }) => {
      const { lead, members } = get();
      if (!lead || (lead.name === name && lead.cwd === cwd)) return;
      if (lead.cwd !== cwd) git = undefined;
      set({ lead: { ...lead, name, cwd }, members: members.map((member) => member.role === 'lead' ? { ...member, cwd } : member) });
    },
  };
});

export type NewTeamStore = ReturnType<typeof createDraft>;
/** The draft of a team that starts without a conversation. */
export const useNewTeamStore = createDraft();

const fromConversations = new Map<string, NewTeamStore>();
/** Each conversation has a draft of its own. One that already became a team starts afresh once the conversation is free again. */
export function leadDraft(conversation: LeadConversation, free: boolean) {
  const key = sessionKey(conversation.serverId, conversation.sessionId), known = fromConversations.get(key);
  if (known && !(free && known.getState().created)) return known;
  const store = createDraft(conversation);
  fromConversations.set(key, store);
  return store;
}
