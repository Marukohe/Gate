import type { TeamMember, TeamRole, TeamRolePreset } from '@shared/types';

// One robot per role preset, drawn for Gate and shaped like the tool of its work. The browser keeps each file once,
// however many messages show it.
const files = import.meta.glob<string>('../../assets/members/*.svg', { eager: true, query: '?url&no-inline', import: 'default' });
const figures = new Map(Object.entries(files).map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1, -'.svg'.length), url]));

/** Presets that Gate no longer offers. Members who have one keep its robot, and its duty still counts as a preset's, not as their own. */
export const retiredRoles = [{ id: 'mobile-developer', title: 'Mobile developer', role: 'developer', duty: 'Build native mobile interfaces, client networking, and simulator or device checks' }];

export type FigureMember = Pick<TeamMember, 'handle' | 'role' | 'title'>;
/** The preset whose robot stands for a member: the one its title names, otherwise that of its part in the team. */
export function figureOf({ role, title }: { role: TeamRole; title?: string }, presets?: TeamRolePreset[]) {
  const name = title?.trim().toLowerCase();
  const preset = name ? [...presets ?? [], ...retiredRoles].find((entry) => entry.title.toLowerCase() === name) : undefined;
  return preset && figures.has(preset.id) ? preset.id : role;
}
export const figureUrl = (id: string) => figures.get(id);

const warm = new Map<string, HTMLImageElement>();
/** Reads the pictures of these members before a team opens, one at a time, so that opening it only has to paint them. */
export async function warmFigures(members: { role: TeamRole; title?: string }[], presets?: TeamRolePreset[]) {
  const urls = new Set(members.map((member) => figureUrl(figureOf(member, presets))));
  for (const url of urls) {
    if (!url || warm.has(url)) continue;
    const image = new Image();
    // Keeping the image keeps the browser from dropping what it read.
    warm.set(url, image);
    image.src = url;
    // A picture that cannot be read now is asked for again by the avatar that shows it.
    await image.decode().catch(() => warm.delete(url));
  }
}
