import type { CSSProperties } from 'react';
import type { TeamSummary } from '@shared/types';
import { hueOf, initialOf } from './mentions';

type Faces = NonNullable<TeamSummary['members']>;
// Centre and diameter of each face on a 40px disc, by number of members. They keep clear of each other, the edge and the state dot.
const layouts = [
  [[20, 20, 30]],
  [[15, 15, 21], [28, 28, 13.5]],
  [[15.5, 13, 19], [29.8, 24.4, 14.5], [16, 30.6, 13]],
  [[15, 12, 17], [25.1, 29.8, 13.5], [30.8, 16.3, 13], [10.9, 27.6, 12.4]],
];
const rem = (px: number) => `${px / 16}rem`;
// The lead comes first. Work never reorders the others, so a team keeps its picture.
const facesOf = (members: Faces) => [...members].sort((a, b) => Number(b.role === 'lead') - Number(a.role === 'lead') || a.order - b.order).slice(0, layouts.length);

// A disc of a fixed size that holds up to four members as separate circles in their chat colours, the lead's being the largest.
export function TeamAvatar({ members, tone }: { members: Faces; tone?: 'waiting' | 'running' }) {
  const faces = facesOf(members);
  return <span className="team-picture" aria-hidden="true">
    <span className="team-disc" data-marked={tone && ''}>
      {faces.map((member, index) => {
        const [x, y, size] = layouts[faces.length - 1][index];
        return <span key={member.id} className="team-avatar" style={{ '--team-hue': hueOf(member.order), left: rem(x - size / 2), top: rem(y - size / 2),
          width: rem(size), height: rem(size), fontSize: rem(Math.max(9, size * 0.54)) } as CSSProperties}>{initialOf(member)}</span>;
      })}
    </span>
    {tone && <span className={`monitor-dot monitor-${tone}`} />}
  </span>;
}
