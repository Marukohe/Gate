import type { CSSProperties } from 'react';
import type { TeamMember } from '@shared/types';
import { hueOf } from './mentions';

export function MemberAvatar({ member, index = 0, active, size = 'size-8' }: { member?: Pick<TeamMember, 'handle'>; index?: number; active?: boolean; size?: string }) {
  const small = size === 'size-5';
  const handle = member?.handle ?? '?';
  // ServerA and ServerC become SA and SC.
  const letters = (small ? [...handle][0] : /^([A-Z])[a-z]+.*([A-Z\d])/.exec(handle)?.slice(1).join('') ?? [...handle].slice(0, 2).join('')).toUpperCase();
  return <span aria-hidden="true" className={`team-avatar relative inline-flex shrink-0 items-center justify-center rounded-full ${small || size === 'size-7' ? 'text-[10px]' : 'text-[11px]'} font-semibold ${size}`}
    style={{ '--team-hue': hueOf(index) } as CSSProperties} data-active={active || undefined}>{letters}</span>;
}
