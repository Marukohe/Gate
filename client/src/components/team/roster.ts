import type { MonitorServer, ProposedMember, TeamMemberInput, TeamRolePreset } from '@shared/types';
import { retiredRoles } from './figures';
import { roleNames } from './labels';

/** A row of the member editor. `keep` marks what the user changed or added, which new suggestions leave alone. */
export type MemberDraft = ProposedMember & {
  key: string;
  /** The user wrote the duty, so a new role must not replace it. Only for a Gate without `presetDuty`, like `offer`. */
  ownDuty?: boolean;
  /** The preset's duty, offered instead of the user's own. */
  offer?: string;
  /** The user chose the tool, so another server for the team must not replace it. */
  ownTool?: boolean;
};
export interface RoleChoice { role: TeamMemberInput['role']; title?: string; handle?: string; duty: string; custom?: boolean }

export const MAX_MEMBERS = 20;
let lastKey = 0;
export const draftRow = (member: ProposedMember, extra?: Partial<MemberDraft>): MemberDraft => ({ ...member, ...extra, key: extra?.key ?? `draft-${++lastKey}` });
export const toInput = ({ id, handle, role, title, duty, serverId, cwd, model, effort }: MemberDraft): TeamMemberInput =>
  ({ id, handle, role, title, duty, serverId, cwd, model, effort });
export const toProposed = (member: MemberDraft): ProposedMember => ({ ...toInput(member), reason: member.reason, projectKey: member.projectKey, keep: member.keep });

/** Older Gate servers have no presets. The four workflow roles still work there. */
export const basicRoles: TeamRolePreset[] = (['lead', 'developer', 'reviewer', 'tester'] as const)
  .map((role) => ({ id: role, group: 'Roles', title: roleNames[role], role, handle: role, duty: '', description: '' }));

/** One account on one machine, as in the server's repository lookup. */
export const machineOf = (server: Pick<MonitorServer, 'host' | 'port' | 'username' | 'gatewayId'>) =>
  JSON.stringify([server.gatewayId ?? '', server.host, server.port ?? 22, server.username]);

export function freeHandle(base: string, members: { handle: string }[]) {
  const used = new Set(['user', 'gate', ...members.map(({ handle }) => handle.toLowerCase())]);
  const root = base.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^[-_]+|-+$/g, '').slice(0, 36) || 'member';
  let handle = root;
  for (let number = 2; used.has(handle.toLowerCase()); number++) handle = `${root}-${number}`;
  return handle;
}

/** The preset a member's role names, matched as the Gate does it. A role in the user's own words has none. */
export function presetOf({ role, title }: Pick<TeamMemberInput, 'role' | 'title'>, presets: TeamRolePreset[]) {
  const name = title?.trim().toLowerCase();
  return name ? [...presets, ...retiredRoles].find((entry) => entry.role === role && entry.title.toLowerCase() === name) : presets.find(({ id }) => id === role);
}
/** What a member's duty adds to its preset. Older teams have a copy of the preset there, which is hidden but never changed. */
export const addedDuty = (member: Pick<TeamMemberInput, 'role' | 'title' | 'duty'>, presets: TeamRolePreset[]) =>
  member.duty.trim() === presetOf(member, presets)?.duty ? '' : member.duty;
/** Only a preset can do without a duty. A member that was saved without one may stay so until it is changed. */
export function lacksDuty(member: MemberDraft, presets: TeamRolePreset[], saved?: TeamMemberInput[]) {
  if (member.duty.trim() || presetOf(member, presets)) return false;
  const before = member.id && saved?.find(({ id }) => id === member.id);
  return !before || JSON.stringify(toInput(member)) !== JSON.stringify(toInput({ ...before, key: '' }));
}

export function memberProblem(member: TeamMemberInput, members: TeamMemberInput[], cwd = member.cwd, noDuty = false) {
  const handle = member.handle.trim().toLowerCase();
  if (!handle) return 'Needs a name';
  if (!/^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(handle)) return 'Use letters, numbers, dashes and underscores in the name';
  if (['user', 'gate'].includes(handle)) return 'This name is reserved';
  if (members.some((other) => other !== member && other.handle.trim().toLowerCase() === handle)) return 'Another member has this name';
  if (noDuty) return 'Needs a duty';
  if (!member.serverId) return 'Needs a tool';
  if (!cwd.trim()) return 'Needs a working directory';
  if (!cwd.trim().startsWith('/')) return 'Use a full path for the working directory';
}

/** Gives a member another role. A team has one lead, so the previous one becomes a developer. With `presetDuty` the duty stays, except for a copy of a preset. */
export function changeRole(members: MemberDraft[], key: string, choice: RoleChoice, presets: TeamRolePreset[], presetDuty = false) {
  const known = new Set([...presets, ...retiredRoles].map(({ duty }) => duty));
  const take = (member: MemberDraft, next: RoleChoice): MemberDraft => {
    if (presetDuty) return { ...member, keep: true, role: next.role, title: next.title ?? '', duty: next.custom ? next.duty : known.has(member.duty.trim()) ? '' : member.duty };
    const own = !next.custom && member.ownDuty && !!member.duty.trim() && !known.has(member.duty);
    return { ...member, keep: true, role: next.role, title: next.title ?? '', ...(own
      ? { offer: next.duty && next.duty !== member.duty ? next.duty : undefined }
      : { duty: next.duty || (next.custom || known.has(member.duty) ? '' : member.duty), ownDuty: !!next.custom, offer: undefined }) };
  };
  return members.map((member) => {
    if (member.key === key) return take(member, choice);
    if (choice.role !== 'lead' || member.role !== 'lead') return member;
    const developer = presets.find(({ role }) => role === 'developer');
    return take(member, { role: 'developer', title: developer?.title, duty: developer?.duty ?? '' });
  });
}

/** Keeps the identity of rows that a suggestion returned again. */
export function adoptRows(next: ProposedMember[], previous: MemberDraft[]) {
  const left = [...previous];
  return next.map((member) => {
    const at = left.findIndex(({ handle }) => handle.toLowerCase() === member.handle.toLowerCase());
    const [old] = at < 0 ? [] : left.splice(at, 1);
    return draftRow(member, old && { key: old.key, ...(member.keep && { ownDuty: old.ownDuty, offer: old.offer, ownTool: old.ownTool }) });
  });
}

/** Older Gate servers do not know about kept members and return a whole new list. */
export function mergeKept(kept: MemberDraft[], fresh: ProposedMember[]): ProposedMember[] {
  const members: ProposedMember[] = kept.map(toProposed);
  for (const member of fresh) {
    if (member.role === 'lead' && members.some(({ role }) => role === 'lead')) continue;
    if (kept.some(({ handle, role }) => role === member.role && handle.toLowerCase() === member.handle.toLowerCase())) continue;
    members.push({ ...member, handle: freeHandle(member.handle, members) });
  }
  return members.sort((a, b) => Number(b.role === 'lead') - Number(a.role === 'lead'));
}
