import { posix } from 'node:path';
import type { MonitorServer, ProposedMember, TeamProject, TeamProposal, TeamRole } from '../types.js';
import { findRolePreset, uniqueHandle } from './roles.js';
import { endpointOf } from './transport.js';

// Tools that report structured replies most reliably come first when nothing else decides.
const preference = ['claude', 'codex', 'antigravity', 'qoder', 'opencode', 'pi'];
export const rank = (tool: string) => { const index = preference.indexOf(tool); return index < 0 ? preference.length : index; };
// Words users write for the parts of a product, next to the words repositories are named with.
const synonyms: Record<string, RegExp> = {
  apple: /ios|iphone|ipad|macos|swift|苹果/i, ios: /ios|iphone|ipad|苹果/i, android: /android|安卓/i, web: /web|网页|前端/i,
  client: /client|frontend|客户端|前端/i, server: /server|backend|服务端|服务器|后端/i, docs: /docs|文档/i,
};

interface Candidate extends TeamProject { endpoint: string; updatedAt: number; score: number }

export function teamProjects(servers: MonitorServer[], goal: string): Candidate[] {
  const projects = new Map<string, Candidate>();
  const connected = servers.filter((server) => server.state === 'connected' && server.tool && server.tool !== 'ssh');
  for (const server of connected) {
    const endpoint = endpointOf(server);
    for (const session of server.sessions) {
      const path = session.projectPath || session.cwd;
      if (!path.startsWith('/') || path === '/' || path.length > 4096 || /[\0\r\n]/.test(path)) continue;
      const key = JSON.stringify([endpoint, path]);
      const project = projects.get(key) ?? { key, endpoint, serverName: server.name, path, name: posix.basename(path), suggested: false, tools: [], updatedAt: 0, score: 0 };
      project.updatedAt = Math.max(project.updatedAt, session.updatedAt);
      projects.set(key, project);
    }
  }
  for (const project of projects.values()) {
    project.tools = connected.filter((server) => endpointOf(server) === project.endpoint)
      .sort((a, b) => rank(a.tool!) - rank(b.tool!))
      .map((server) => ({ serverId: server.id, tool: server.tool!, toolName: server.toolName ?? server.tool! }));
  }
  const text = goal.toLowerCase();
  const mentions = (word: string) => new RegExp(`(^|[^a-z0-9])${word.replace(/[^a-z0-9]/g, '\\$&')}([^a-z0-9]|$)`).test(text) || (Object.hasOwn(synonyms, word) && synonyms[word].test(goal));
  for (const project of projects.values()) {
    const name = project.name.toLowerCase();
    const words = name.split(/[-_. ]+/).filter((word) => word.length > 1);
    const matched = words.filter(mentions).length;
    project.score = mentions(name) || (words.length > 0 && matched === words.length) ? 2 : matched ? 1 : 0;
    project.suggested = project.score === 2;
  }
  return [...projects.values()].sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt).slice(0, 60);
}

const handleFrom = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'member';

export const chinese = (goal: string) => /\p{Script=Han}/u.test(goal);
export const goalName = (goal: string) => goal.replace(/\s+/g, ' ').trim().slice(0, 80).replace(/[\uD800-\uDBFF]$/, '');
export const noProject = (goal: string) => chinese(goal)
  ? '没有匹配的仓库，请填写工作目录。' : 'No matching repository. Enter a working directory.';

export function memberHandle(base: string, members: ProposedMember[]) {
  return uniqueHandle(base, ['user', 'gate', ...members.map(m => m.handle)]);
}

// Edits can leave the original projectKey on a row. Only the connection and cwd survive team creation.
export function covers(project: TeamProject, member: ProposedMember) {
  return member.cwd === project.path && project.tools.some(tool => tool.serverId === member.serverId);
}

function workflowPreset(role: TeamRole) {
  return { role, title: findRolePreset(role)!.title };
}

export function developer(project: TeamProject, zh: boolean, members: ProposedMember[]): ProposedMember {
  return { handle: memberHandle(handleFrom(project.name), members), ...workflowPreset('developer'),
    duty: zh ? `开发 ${project.name}` : `Develop ${project.name}`,
    reason: zh ? '负责所选仓库的开发工作。' : 'Covers the selected repository.',
    serverId: project.tools[0].serverId, cwd: project.path, projectKey: project.key };
}

export function proposeTeam(servers: MonitorServer[], goal: string, selected?: string[]): TeamProposal {
  const candidates = teamProjects(servers, goal);
  const chosen = selected ? candidates.filter(({ key }) => selected.includes(key)) : candidates.filter(p => p.suggested).slice(0, 3);
  const zh = chinese(goal);
  const projects = candidates.map(({ endpoint: _endpoint, updatedAt: _updatedAt, score: _score, ...project }) => {
    const suggested = chosen.some(p => p.key === project.key);
    const reason = selected ? (zh ? '手动选择' : 'Selected manually') : (zh ? '仓库名与目标相符。' : 'The name matches the goal.');
    return { ...project, suggested, ...(suggested && { reason }) };
  });
  const home = chosen.at(0);
  const tools = home?.tools ?? servers.filter(s => s.state === 'connected' && s.tool && s.tool !== 'ssh')
    .sort((a, b) => rank(a.tool!) - rank(b.tool!)).map(s => ({ serverId: s.id, tool: s.tool }));
  const main = tools[0];
  const other = tools.find(t => t.tool !== main?.tool) ?? main;
  const base = { serverId: main?.serverId ?? '', cwd: home?.path ?? '', ...(home && { projectKey: home.key }) };
  const members: ProposedMember[] = [{ ...base, handle: 'lead', ...workflowPreset('lead'),
    duty: zh ? '理解目标、分工并汇报结果' : 'Plan, assign and report', reason: zh ? '协调团队。' : 'Coordinates the team.' }];
  if (!home) members.push({ ...base, handle: 'developer', ...workflowPreset('developer'), duty: zh ? '执行任务' : 'Carry out the work',
    reason: zh ? '负责具体工作。' : 'Handles implementation.' });
  for (const project of chosen) members.push(developer(project, zh, members));
  if (home) {
    members.push({ ...base, handle: memberHandle('reviewer', members), ...workflowPreset('reviewer'), serverId: other.serverId,
      duty: zh ? '独立审查改动' : 'Review changes', reason: zh ? '独立检查结果。' : 'Checks changes independently.' });
    members.push({ ...base, handle: memberHandle('tester', members), ...workflowPreset('tester'),
      duty: zh ? '根据用户要求测试结果' : 'Test against the request', reason: zh ? '核对用户要求。' : 'Verifies requirements.' });
  }
  return { name: goalName(goal), source: 'rules', members, projects, ...(!home && { reason: noProject(goal) }) };
}

// The editor supplies its current rows. Only change assignments affected by this selection delta.
export function adjustProjects(proposal: TeamProposal, goal: string, previous: string[], current: ProposedMember[]) {
  const selected = proposal.projects.filter(p => p.suggested);
  const removed = previous.filter(key => !selected.some(p => p.key === key));
  const added = selected.filter(p => !previous.includes(p.key));
  const members: ProposedMember[] = [];
  for (const member of current) {
    if (member.keep) { members.push(member); continue; }
    const displaced = member.projectKey && removed.includes(member.projectKey);
    if (displaced && member.role === 'developer') continue;
    if (displaced || (!member.cwd && added.length)) {
      const home = selected.at(0);
      const tool = home?.tools.find(t => t.serverId === member.serverId) ?? home?.tools[0];
      members.push({ ...member, projectKey: home?.key, cwd: home?.path ?? '', serverId: tool?.serverId ?? member.serverId });
    } else members.push(member);
  }
  for (const project of selected) {
    const needsDeveloper = added.includes(project);
    if (!members.some(m => (!needsDeveloper || m.role === 'developer') && covers(project, m))) {
      members.push(developer(project, chinese(goal), members));
    }
  }
  if (members.length === 1 && members[0].role === 'lead') {
    const owner = proposal.members.find(m => m.role === 'developer');
    if (owner) members.push({ ...owner, handle: memberHandle(owner.handle, members) });
  }
  return { ...proposal, members };
}
