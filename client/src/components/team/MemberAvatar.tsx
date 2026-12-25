import type { CSSProperties } from 'react';
import type { TeamMember } from '@shared/types';

// Neighbours in the member list get clearly different colours.
const hues = [270, 30, 160, 330, 90, 220, 0, 120, 300, 190];

export function MemberAvatar({ member, index = 0, active, size = 'size-8' }: { member?: Pick<TeamMember, 'handle'>; index?: number; active?: boolean; size?: string }) {
  const hue = hues[index % hues.length];
  const letters = [...(member?.handle ?? '?')].slice(0, 2).join('').toUpperCase();
  return <span aria-hidden="true" className={`team-avatar relative inline-flex shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${size}`}
    style={{ '--team-hue': hue } as CSSProperties} data-active={active || undefined}>{letters}</span>;
}
