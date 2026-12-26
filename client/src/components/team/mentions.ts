import type { TeamMember } from '@shared/types';

export const everyone = ['all', '所有人'];

// Names at the start of a message decide who receives it. Chinese text often follows a name without a space.
export function addressees(text: string, members: TeamMember[]): TeamMember[] {
  const names = [...members.map(({ handle }) => handle), ...everyone].sort((a, b) => b.length - a.length);
  const found = new Set<TeamMember>();
  let rest = text.trimStart();
  while (rest.startsWith('@')) {
    const after = rest.slice(1);
    const name = names.find((entry) => after.toLowerCase().startsWith(entry.toLowerCase()) && !/^[\w-]{2}/.test(entry.slice(-1) + after.slice(entry.length, entry.length + 1)));
    if (!name) break;
    const member = members.find(({ handle }) => handle === name);
    for (const entry of member ? [member] : members.filter(({ paused }) => !paused)) found.add(entry);
    rest = after.slice(name.length).replace(/^[\s,，、:：]+/, '');
  }
  return rest ? [...found] : [];
}
