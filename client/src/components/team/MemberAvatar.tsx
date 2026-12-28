import type { CSSProperties } from 'react';
import { useTeamStore } from '@/stores/team-store';
import { catOf, catUrl, type CatMember } from './cats';
import { hueOf } from './mentions';

/** The cat of a member's role on the member's own colour. The name beside it says who it is. */
export function MemberAvatar({ member, index = 0, active, size = 'size-8' }: { member?: CatMember; index?: number; active?: boolean; size?: `size-${5 | 6 | 7 | 8 | 9 | 10}` }) {
  const cat = useTeamStore(({ roles, teams, listFailed }) =>
    // Until the presets arrive a titled member keeps the plain colour, rather than showing another cat first.
    member && (roles || teams || listFailed || !member.title) ? catOf(member, roles) : undefined);
  const url = cat && catUrl(cat, size === 'size-5' || size === 'size-6');
  return <span aria-hidden="true" className={`team-avatar relative inline-flex shrink-0 items-center justify-center rounded-full text-[10px] font-semibold ${size}`}
    style={{ '--team-hue': hueOf(index), ...(url && { backgroundImage: `url("${url}")` }) } as CSSProperties} data-cat={cat} data-active={active || undefined}>{!member && '?'}</span>;
}
