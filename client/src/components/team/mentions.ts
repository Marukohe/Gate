import type { TextPlugin } from '@/components/Markdown';
import type { TeamMember } from '@shared/types';

export const everyone = ['all', '所有人'];
export interface Mention { text: string; name: string; member?: TeamMember }

// Chinese text often follows a name without a space, so take the longest known name instead of splitting at spaces.
function nameAt(text: string, members: TeamMember[]): Mention | undefined {
  if (!/^[@＠]/.test(text)) return undefined;
  const after = text.slice(1), lower = after.toLowerCase();
  const name = [...members.map(({ handle }) => handle), ...everyone].sort((a, b) => b.length - a.length)
    .find((entry) => lower.startsWith(entry.toLowerCase()) && !/^[\w-]{2}/.test(entry.slice(-1) + after.charAt(entry.length)));
  return name === undefined ? undefined : { text: text.slice(0, name.length + 1), name, member: members.find(({ handle }) => handle === name) };
}

// Names in running text. Addresses and package names such as a@b or @scope/name stay as they are.
export function splitMentions(text: string, members: TeamMember[]): (string | Mention)[] {
  const parts: (string | Mention)[] = [];
  let start = 0;
  for (const { index } of text.matchAll(/(?<![\w@＠./-])[@＠]/g)) {
    const found = index >= start ? nameAt(text.slice(index), members) : undefined;
    if (!found || text[index + found.text.length] === '/') continue;
    if (index > start) parts.push(text.slice(start, index));
    parts.push(found);
    start = index + found.text.length;
  }
  if (start < text.length) parts.push(text.slice(start));
  return parts;
}

// Names at the start of a message decide who receives it.
export function recipients(text: string, members: TeamMember[]) {
  const targets = new Set<TeamMember>(), names: { start: number; end: number; member?: TeamMember }[] = [];
  let at = text.length - text.trimStart().length;
  for (let found = nameAt(text.slice(at), members); found; found = nameAt(text.slice(at), members)) {
    for (const entry of found.member ? [found.member] : members.filter(({ paused }) => !paused)) targets.add(entry);
    names.push({ start: at, end: at + found.text.length, member: found.member });
    at += found.text.length;
    at += /^[\s,，、:：]*/.exec(text.slice(at))![0].length;
  }
  return { targets: [...targets], names, rest: text.slice(at) };
}

// Adds one more recipient and keeps what is already written.
export function addressTo(text: string, name: string, members: TeamMember[]) {
  const { names, rest } = recipients(text, members);
  const handles = names.map(({ start, end }) => text.slice(start + 1, end));
  return handles.some((handle) => handle.toLowerCase() === name.toLowerCase()) ? text : `${[...handles, name].map((handle) => `@${handle} `).join('')}${rest}`;
}

const hues = [270, 30, 160, 330, 90, 220, 0, 120, 300, 190];
// Neighbours in the member list get clearly different colours.
export const hueOf = (index = 0) => hues[index % hues.length];
// The ground of a member's robot in the light and the dark theme: the same hues, but every other one around the colour circle
// is lighter, because members with the same role differ only by it, down to 14px. The iOS app uses the same values.
const grounds = [
  ['#8da7f7', '#5469b4'], ['#ed8d7d', '#a95043'], ['#83e2b1', '#47a87a'], ['#d58ecf', '#955290'], ['#e8c76e', '#ae8e32'],
  ['#67dcfe', '#1ca2c3'], ['#ffb1c8', '#cb738f'], ['#a1b65a', '#667815'], ['#d4bdff', '#9d81ce'], ['#2ac3bb', '#01807b'],
];
export function groundOf(index = 0) {
  const [light, dark] = grounds[index % grounds.length];
  return { '--team-ground': light, '--team-ground-dark': dark };
}

export const initialOf = ({ handle }: Pick<TeamMember, 'handle'>) => ([...handle][0] ?? '?').toUpperCase();

interface Node { type: string; value?: string; children?: Node[]; data?: object }
// Shows names in rendered Markdown as tags. Code and links stay untouched.
export function mentionPlugin(members: TeamMember[], order: Map<string, number>): TextPlugin {
  const visit = (node: Node) => {
    if (!node.children || node.type === 'link' || node.type === 'linkReference') return;
    node.children = node.children.flatMap((child) => {
      if (child.type !== 'text' || !child.value) { visit(child); return [child]; }
      return splitMentions(child.value, members).map((part): Node => typeof part === 'string' ? { type: 'text', value: part } : {
        type: 'mention', children: part.member ? [{ type: 'mention-at', data: { hName: 'span', hProperties: { className: ['team-at'], dataInitial: initialOf(part.member) } }, children: [{ type: 'text', value: part.text.slice(0, 1) }] },
          { type: 'text', value: part.text.slice(1) }] : [{ type: 'text', value: part.text }], data: { hName: 'button', hProperties: { type: 'button', className: ['team-mention'],
          dataMention: part.name, ...(part.member && { style: `--team-hue: ${hueOf(order.get(part.member.id))}` }) } },
      });
    });
  };
  return { id: JSON.stringify(members.map(({ id, handle }) => [handle, order.get(id)])), applies: (text) => /[@＠]/.test(text), plugin: () => (tree: Node) => { visit(tree); } };
}
