import type { CSSProperties } from 'react';
import { useTeamStore } from '@/stores/team-store';
import { figureOf, figureUrl, type FigureMember } from './figures';
import { groundOf, hueOf } from './mentions';

/** The robot of a member's role on the member's own colour. The name beside it says who it is. */
export function MemberAvatar({ member, index = 0, active, size = 'size-8' }: { member?: FigureMember; index?: number; active?: boolean; size?: `size-${5 | 6 | 7 | 8 | 9 | 10}` }) {
  const figure = useTeamStore(({ roles, teams, listFailed }) =>
    // Until the presets arrive a titled member keeps the plain colour, rather than showing another figure first.
    member && (roles || teams || listFailed || !member.title) ? figureOf(member, roles) : undefined);
  const url = figure && figureUrl(figure);
  return <span aria-hidden="true" className={`team-avatar relative inline-flex shrink-0 items-center justify-center rounded-full text-[10px] font-semibold ${size}`}
    style={{ '--team-hue': hueOf(index), ...(url && { ...groundOf(index), backgroundImage: `url("${url}")` }) } as CSSProperties} data-figure={figure} data-active={active || undefined}>{!member && '?'}</span>;
}
