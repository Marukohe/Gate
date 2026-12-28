import { create } from 'zustand';
import { adoptRows, draftRow, machineOf, mergeKept, toInput, toProposed, type MemberDraft } from '@/components/team/roster';
import { api, ApiError, post } from '@/lib/api';
import type { MonitorServer, Team, TeamProject, TeamProposal, TeamProposalJob } from '@shared/types';
import { useMonitorStore } from './monitor-store';
import { useTeamStore } from './team-store';

export interface SuggestionTool { serverId: string; tool: string; toolName: string; serverName: string }
interface Draft {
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

export const useNewTeamStore = create<Draft & {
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
}>((set, get) => {
  // Every start, cancel and reset invalidates the answers that are still under way.
  let run = 0, jobId = '';
  const servers = () => useMonitorStore.getState().servers;
  const serverOf = (id: string) => servers()?.find((server) => server.id === id);
  const drop = (id: string) => { if (id) void api(`/teams/proposals/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {}); };
  const machineFor = (members: MemberDraft[]) => {
    const server = serverOf(members.find(({ cwd, serverId }) => !cwd && serverId)?.serverId ?? '') ?? agentServers(servers())[0];
    return server ? machineOf(server) : '';
  };
  const adjust = (goal: string, projects: string[], previousProjects: string[], members: MemberDraft[]) =>
    post<TeamProposal>('/teams/proposal', { goal, projects, previousProjects, members: members.map(toProposed) });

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

  const show = (proposal: TeamProposal, again: boolean, notice = '', matched = proposal.source !== 'ai') => {
    const draft = get(), kept = again ? draft.members.filter(({ keep }) => keep) : [];
    const members = place(adoptRows(proposal.members, again ? draft.members : []), proposal.projects);
    if (again) notice = `Members updated.${kept.length ? ` ${list(kept.map(({ handle }) => handle))} stayed as you left ${kept.length > 1 ? 'them' : 'it'}.` : ''}${notice && ` ${notice}`}`;
    set({
      step: 'review', askedGoal: draft.goal, members, matched, projects: proposal.projects, reason: proposal.reason ?? '', notice, error: '',
      job: undefined, failure: undefined, busy: undefined, ...(!draft.nameEdited && { name: proposal.name }),
      machine: again && draft.machine ? draft.machine : machineFor(members),
    });
  };

  return {
    ...empty,
    edit: (patch) => set(patch),
    suggest: async (serverId) => {
      const draft = get(), goal = draft.goal.trim(), again = draft.step === 'review';
      if (!goal || draft.job || draft.busy) return;
      const kept = again ? draft.members.filter(({ keep }) => keep) : [];
      if (kept.length > 6) {
        set({ error: `You changed ${kept.length} members, and a suggestion has at most six. Remove some, or keep editing by hand.` });
        return;
      }
      const token = ++run, current = () => token === run;
      const tools = suggestionTools(servers());
      set({ job: { startedAt: Date.now(), again, tool: tools.find((tool) => tool.serverId === serverId) ?? tools[0] }, failure: undefined, error: '', notice: '' });
      const simple = async () => {
        const proposal = await post<TeamProposal>('/teams/proposal', { goal });
        return kept.length ? { ...proposal, members: mergeKept(kept, proposal.members) } : proposal;
      };
      const ask = async (): Promise<TeamProposalJob | undefined> => {
        let job: TeamProposalJob;
        try {
          job = await post<TeamProposalJob>('/teams/proposals', { goal, ...(serverId && { serverId }), ...(kept.length && { keep: kept.map(toProposed) }) });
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
        if (current()) show(proposal, again, notice, !job);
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
      if (failure?.proposal && failure.goal === goal) return matched(failure.proposal);
      const token = ++run;
      set({ busy: 'preparing', error: '' });
      try {
        const proposal = await post<TeamProposal>('/teams/proposal', { goal: goal || 'New team', ...(!(failure?.proposal && goal) && { projects: [] }) });
        if (token !== run) return;
        if (failure?.proposal && goal) matched(proposal);
        else show({ ...proposal, name: goal ? proposal.name : '', reason: '' }, false, '', false);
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
        const members = place(adoptRows(next, draft.members), projects);
        const before = new Set(draft.members.map(({ key }) => key)), after = new Set(members.map(({ key }) => key));
        const added = members.filter(({ key }) => !before.has(key)).map(({ handle }) => handle), gone = draft.members.filter(({ key }) => !after.has(key)).map(({ handle }) => handle);
        const notice = [added.length && `Added ${list(added)}.`, gone.length && `Removed ${list(gone)}.`].filter(Boolean).join(' ');
        set({ busy: undefined, projects, projectsEdited: true, members, reason: '', notice, machine: home ? draft.machine : machineFor(members) || draft.machine });
        return true;
      } catch (error) {
        if (token === run) set({ busy: undefined, error: message(error) });
        return false;
      }
    },
    setMachine: (machine) => set(({ members }) => {
      const there = agentServers(servers()).filter((server) => machineOf(server) === machine).sort((a, b) => rank(a.tool) - rank(b.tool));
      return { machine, members: members.map((member) => {
        const now = serverOf(member.serverId);
        if (member.cwd || member.ownTool || !there.length || (now && machineOf(now) === machine)) return member;
        return { ...member, serverId: (there.find(({ tool }) => tool === now?.tool) ?? there[0]).id, model: undefined, effort: undefined };
      }) };
    }),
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
      const { name, goal, members, busy, job, directoryOf } = get();
      if (busy || job) return undefined;
      set({ busy: 'creating', error: '' });
      try {
        const team = await post<Team>('/teams', { name: name.trim(), goal: goal.trim(), members: members.map((member) => ({ ...toInput(member), cwd: directoryOf(member) })) });
        await useTeamStore.getState().refresh();
        get().reset();
        return team;
      } catch (error) {
        set({ busy: undefined, error: message(error) });
        return undefined;
      }
    },
    reset: () => { get().cancel(); set(empty); },
  };
});
