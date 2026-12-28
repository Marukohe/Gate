import type { TeamActivity, TeamActivityDoing, TeamItem, TeamItemStatus, TeamMember, TeamRole, TeamTaskPhase } from '@shared/types';

export const roleNames: Record<TeamRole, string> = { lead: 'Lead', developer: 'Developer', reviewer: 'Reviewer', tester: 'Tester' };
/** The member's own role title, otherwise the workflow role. */
export const roleLabel = ({ role, title }: Pick<TeamMember, 'role' | 'title'>) => title || roleNames[role];
export const phaseNames: Record<TeamTaskPhase, string> = {
  planning: 'Planning', working: 'Working', accepting: 'Final check', reporting: 'Reporting', done: 'Done', cancelled: 'Stopped',
};
export const itemStatusNames: Record<TeamItemStatus, string> = {
  waiting: 'Waiting', working: 'Working', review: 'In review', merging: 'Integrating', conflict: 'Merge conflict', done: 'Done', dropped: 'Dropped',
};
// What a member does right now, in everyday words.
const doingNames: Record<TeamActivityDoing, string> = {
  reading: 'reading code', editing: 'changing code', searching: 'searching', testing: 'running tests', running: 'running a command',
  browsing: 'checking a web page', thinking: 'thinking',
};
export const isOpen = (phase: TeamTaskPhase) => phase !== 'done' && phase !== 'cancelled';

/** "running tests · Team data": what a member does, without the command. */
export function doingText(entry: TeamActivity, item?: TeamItem) {
  return `${item?.status === 'review' ? 'reviewing' : entry.doing ? doingNames[entry.doing] : 'working'}${item ? ` · ${item.title}` : ''}`;
}
