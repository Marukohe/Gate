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
  browsing: 'checking a web page', thinking: 'thinking', compacting: 'compacting context',
};
export const isOpen = (phase: TeamTaskPhase) => phase !== 'done' && phase !== 'cancelled';

/** "running tests · Team data": what a member does, without the command. */
export function doingText(entry: TeamActivity, item?: TeamItem, short = false) {
  const action = entry.doing === 'compacting'
    ? doingNames.compacting
    : item?.status === 'review'
      ? 'reviewing'
      : entry.doing
        ? (doingNames[entry.doing] ?? 'working')
        : 'working';
  return `${action}${item && !short ? ` · ${item.title}` : ''}`;
}

const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' }), day = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
/** The time today, otherwise the day. */
export function shortDate(at: number) {
  const date = new Date(at).toDateString(), yesterday = new Date();
  if (date === yesterday.toDateString()) return clock.format(at);
  yesterday.setDate(yesterday.getDate() - 1);
  return date === yesterday.toDateString() ? 'Yesterday' : day.format(at);
}
/** "Today", "Yesterday" or "Dec 24", for a list with one heading for each day. */
export function dayLabel(at: number, now = Date.now()) {
  const date = new Date(at).toDateString(), before = new Date(now);
  if (date === before.toDateString()) return 'Today';
  before.setDate(before.getDate() - 1);
  return date === before.toDateString() ? 'Yesterday' : day.format(at);
}
