import type { CSSProperties } from 'react';
import type { TeamSummary } from '@shared/types';
import { hueOf, initialOf } from './mentions';

type Faces = NonNullable<TeamSummary['members']>;
// The lead comes first. Work never reorders the others, so a team keeps its picture.
const facesOf = (members: Faces) => [...members].sort((a, b) => Number(b.role === 'lead') - Number(a.role === 'lead') || a.order - b.order).slice(0, 4);

// One circle of a fixed size, shared by up to four members in their chat colours.
export function TeamAvatar({ members, tone }: { members: Faces; tone?: 'waiting' | 'running' }) {
  const faces = facesOf(members);
  return <span className="team-picture" aria-hidden="true">
    <span className="team-tiles" data-count={faces.length} data-marked={tone && ''}>
      {faces.map((member) => <span key={member.id} className="team-avatar" style={{ '--team-hue': hueOf(member.order) } as CSSProperties}>{initialOf(member)}</span>)}
    </span>
    {tone && <span className={`monitor-dot monitor-${tone}`} />}
  </span>;
}
