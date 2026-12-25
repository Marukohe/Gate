import { posix } from 'node:path';
import type { MonitorServer, TeamMemberInput, TeamProject, TeamProposal } from '../types.js';
import { endpointOf } from './transport.js';

// Tools that report structured replies most reliably come first when nothing else decides.
const preference = ['claude', 'codex', 'antigravity', 'qoder', 'opencode', 'pi'];
const rank = (tool: string) => { const index = preference.indexOf(tool); return index < 0 ? preference.length : index; };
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
      if (!path.startsWith('/') || path === '/') continue;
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
  const mentions = (word: string) => new RegExp(`(^|[^a-z0-9])${word.replace(/[^a-z0-9]/g, '\\$&')}([^a-z0-9]|$)`).test(text) || (synonyms[word]?.test(goal) ?? false);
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

export function proposeTeam(servers: MonitorServer[], goal: string, selected?: string[]): TeamProposal {
  const candidates = teamProjects(servers, goal);
  const chosen = selected ? candidates.filter(({ key }) => selected.includes(key)) : candidates.filter(({ suggested }) => suggested).slice(0, 4);
  // One checkout per repository name on each machine is enough for the first proposal.
  const projects = chosen.length || selected ? chosen : candidates.slice(0, 1);
  const members: TeamMemberInput[] = [];
  const add = (handle: string, value: Omit<TeamMemberInput, 'handle'>) => {
    let unique = handle, suffix = 2;
    while (members.some((entry) => entry.handle === unique)) unique = `${handle}-${suffix++}`;
    members.push({ handle: unique, ...value });
  };
  const home = projects[0];
  if (home?.tools.length) {
    const main = home.tools[0];
    // A second tool reads the work without sharing the author's habits.
    const other = home.tools.find(({ tool }) => tool !== main.tool) ?? main;
    add('lead', { role: 'lead', duty: 'Understand requests, plan, assign and report', serverId: main.serverId, cwd: home.path });
    for (const project of projects) {
      if (project.tools.length) add(handleFrom(project.name), { role: 'developer', duty: `Develop ${project.name}`, serverId: project.tools[0].serverId, cwd: project.path });
    }
    add('reviewer', { role: 'reviewer', duty: 'Review changes', serverId: other.serverId, cwd: home.path });
    add('tester', { role: 'tester', duty: 'Test and check results against the request', serverId: main.serverId, cwd: home.path });
  }
  const suggested = new Set(projects.map(({ key }) => key));
  return {
    name: projects.length ? projects[0].name : 'Team', members,
    projects: candidates.map(({ endpoint: _endpoint, updatedAt: _updatedAt, score: _score, ...project }) => ({ ...project, suggested: suggested.has(project.key) })),
  };
}
