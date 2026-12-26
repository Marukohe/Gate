import type { TeamItemStatus, TeamRole, TeamTaskPhase } from '@shared/types';

export const roleNames: Record<TeamRole, string> = { lead: 'Lead', developer: 'Developer', reviewer: 'Reviewer', tester: 'Tester' };
export const phaseNames: Record<TeamTaskPhase, string> = {
  planning: 'Planning', working: 'Working', accepting: 'Final check', reporting: 'Reporting', done: 'Done', cancelled: 'Stopped',
};
export const itemStatusNames: Record<TeamItemStatus, string> = {
  waiting: 'Waiting', working: 'Working', review: 'In review', merging: 'Integrating', conflict: 'Merge conflict', done: 'Done', dropped: 'Dropped',
};
export const isOpen = (phase: TeamTaskPhase) => phase !== 'done' && phase !== 'cancelled';
