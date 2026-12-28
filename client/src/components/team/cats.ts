import type { TeamMember, TeamRole, TeamRolePreset } from '@shared/types';

// One picture per role preset, drawn for Gate. The browser keeps each file once, however many messages show it.
// `-head` leaves out what the cat holds, for sizes where that would only be noise.
const files = import.meta.glob<string>('../../assets/cats/*.svg', { eager: true, query: '?url&no-inline', import: 'default' });
const cats = new Map(Object.entries(files).map(([path, url]) => [path.slice(path.lastIndexOf('/') + 1, -'.svg'.length), url]));

export type CatMember = Pick<TeamMember, 'handle' | 'role' | 'title'>;
/** The preset whose cat stands for a member: the one its title names, otherwise that of its part in the team. */
export function catOf({ role, title }: { role: TeamRole; title?: string }, presets?: TeamRolePreset[]) {
  const name = title?.trim().toLowerCase();
  const preset = name ? presets?.find((entry) => entry.title.toLowerCase() === name) : undefined;
  return preset && cats.has(preset.id) ? preset.id : role;
}
export const catUrl = (id: string, head?: boolean) => cats.get(head ? `${id}-head` : id);

const warm = new Map<string, HTMLImageElement>();
/** Reads the cats of these members before a team opens, one at a time, so that opening it only has to paint them. */
export async function warmCats(members: { role: TeamRole; title?: string }[], presets?: TeamRolePreset[]) {
  const urls = new Set(members.flatMap((member) => { const cat = catOf(member, presets); return [catUrl(cat), catUrl(cat, true)]; }));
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
