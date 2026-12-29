import type { CSSProperties } from 'react';
import { useTeamStore } from '@/stores/team-store';
import type { TeamSummary } from '@shared/types';
import { figureOf, figureUrl } from './figures';
import { groundOf, hueOf, initialOf } from './mentions';

type Faces = NonNullable<TeamSummary['members']>;
// Centre and diameter of each face on a 40px disc, by number of members, clockwise from the lead. About as large as they
// can be while they keep clear of each other, the edge and the state dot, because a figure needs 14px to be told apart.
const layouts = [
  [[20, 20, 34]],
  [[11.8, 16.6, 20], [29.8, 24.1, 16.7]],
  [[17.2, 11, 19], [30.2, 24.3, 15.8], [13.9, 29.2, 15.8]],
  [[16.9, 10.1, 17.1], [31.7, 18.2, 14.2], [23.5, 31.3, 14.2], [9.4, 25.2, 14.2]],
];
const rem = (px: number) => `${px / 16}rem`;
// The lead comes first. Work never reorders the others, so a team keeps its picture.
const facesOf = (members: Faces) => [...members].sort((a, b) => Number(b.role === 'lead') - Number(a.role === 'lead') || a.order - b.order).slice(0, layouts.length);

// A disc of a fixed size that holds up to four members as separate circles, the lead's being the largest.
// Each shows the member's robot on its chat colour, or a letter for a role without one.
export function TeamAvatar({ members, tone }: { members: Faces; tone?: 'waiting' | 'running' }) {
  const faces = facesOf(members), roles = useTeamStore((state) => state.roles);
  return <span className="team-picture" aria-hidden="true">
    <span className="team-disc" data-marked={tone && ''}>
      {faces.map((member, index) => {
        const [x, y, size] = layouts[faces.length - 1][index], figure = figureOf(member, roles), url = figureUrl(figure);
        return <span key={member.id} className="team-avatar" data-figure={url && figure} style={{ '--team-hue': hueOf(member.order), left: rem(x - size / 2), top: rem(y - size / 2),
          width: rem(size), height: rem(size), fontSize: rem(Math.max(9, size * 0.54)),
          ...(url && { ...groundOf(member.order), backgroundImage: `url("${url}")` }) } as CSSProperties}>{!url && initialOf(member)}</span>;
      })}
    </span>
    {tone && <span className={`monitor-dot monitor-${tone}`} />}
  </span>;
}
