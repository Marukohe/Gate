import type { CSSProperties } from 'react';
import type { TeamMember } from '@shared/types';
import { hueOf } from './mentions';

export function MemberAvatar({ member, index = 0, active, size = 'size-8' }: { member?: Pick<TeamMember, 'handle'>; index?: number; active?: boolean; size?: string }) {
  const letters = [...(member?.handle ?? '?')].slice(0, 2).join('').toUpperCase();
  return <span aria-hidden="true" className={`team-avatar relative inline-flex shrink-0 items-center justify-center rounded-full text-[11px] font-semibold ${size}`}
    style={{ '--team-hue': hueOf(index) } as CSSProperties} data-active={active || undefined}>{letters}</span>;
}
