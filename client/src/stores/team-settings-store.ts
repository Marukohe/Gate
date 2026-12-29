import { create } from 'zustand';
import { toInput, type MemberDraft } from '@/components/team/roster';
import type { TeamMember } from '@shared/types';
import { warnForTeamDrafts } from './team-draft-warning';

const editableMembers = (members: TeamMember[]) => members.filter(({ taskId, removed }) => !taskId && !removed)
  .map(({ id, handle, role, title, duty, serverId, cwd, model, effort }) => ({ id, handle, role, title, duty, serverId, cwd, model, effort }));

export interface SettingsDraft {
  /** What the settings were when the first of these changes was made. */
  initial: { name: string; goal: string; members: ReturnType<typeof editableMembers> };
  name: string; goal: string; members: MemberDraft[];
}
/** A save under way, or how it ended while something is left to say about it. */
export interface SettingsSave { busy?: 'saving' | 'refreshing'; sent?: SettingsDraft; error?: string; refreshError?: string }
export { editableMembers };
export function settingsDraft(team: { name: string; goal: string }, current: TeamMember[]): SettingsDraft {
  const initial = { name: team.name, goal: team.goal, members: editableMembers(current) };
  return { ...initial, initial, members: initial.members.map((member) => ({ ...member, key: member.id, ownDuty: true })) };
}
const changed = ({ initial, name, goal, members }: SettingsDraft) => name !== initial.name || goal !== initial.goal
  || JSON.stringify(members.map(toInput)) !== JSON.stringify(initial.members.map((member) => toInput({ ...member, key: '' })));

/** Changes to the settings of a team that are not saved yet. They outlive the page, so leaving it by accident loses nothing. */
export const useSettingsDrafts = create<{
  drafts: Record<string, SettingsDraft>;
  /** Keeps the draft while it differs from what was there before. */
  keep: (team: string, draft: SettingsDraft) => void;
  drop: (team: string) => void;
  saves: Record<string, SettingsSave | undefined>;
  report: (team: string, save?: SettingsSave) => void;
}>((set, get) => {
  const store = (drafts: Record<string, SettingsDraft>) => {
    warnForTeamDrafts('settings', Object.keys(drafts).length > 0);
    set({ drafts });
  };
  const drop = (team: string) => {
    if (!get().drafts[team]) return;
    const drafts = { ...get().drafts };
    delete drafts[team];
    store(drafts);
  };
  return { drafts: {}, saves: {}, report: (team, save) => set({ saves: { ...get().saves, [team]: save } }), drop, keep: (team, draft) => changed(draft) ? store({ ...get().drafts, [team]: draft }) : drop(team) };
});
