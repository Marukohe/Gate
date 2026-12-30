import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { MessageInput } from '@/components/chat/MessageInput';
import { useTeamStore } from '@/stores/team-store';
import type { TeamMember } from '@shared/types';
import { roleLabel } from './labels';
import { MemberAvatar } from './MemberAvatar';
import { everyone, hueOf, recipients } from './mentions';
import { addedDuty } from './roster';

export function MentionInput({ ref, value, onChange, members, order, disabled, placeholder }: {
  ref: RefObject<HTMLTextAreaElement | null>; value: string; onChange: (text: string) => void; members: TeamMember[]; order: Map<string, number>;
  disabled?: boolean; placeholder: string;
}) {
  const listId = useId();
  const presets = useTeamStore((state) => state.presetDuty ? state.roles : undefined);
  const [caret, setCaret] = useState(value.length);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [scroll, setScroll] = useState(0);
  const placeCaret = useRef<number | null>(null);
  const activeOption = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (placeCaret.current === null) return;
    ref.current?.setSelectionRange(placeCaret.current, placeCaret.current);
    placeCaret.current = null;
  }, [value, ref]);
  useLayoutEffect(() => { activeOption.current?.scrollIntoView({ block: 'nearest' }); }, [active]);

  const before = value.slice(0, caret);
  const mention = open ? /(?<![\w@＠./-])[@＠]([\p{L}\p{N}_-]*)$/u.exec(before) : null;
  const typed = mention?.[1].toLowerCase() ?? '';
  const earlier = mention ? before.slice(0, mention.index) : '';
  const { targets, rest } = recipients(earlier, members);
  const leading = !rest;
  const rank = (member: TeamMember) => {
    const name = member.handle.toLowerCase();
    // A finished name inside a sentence needs no completion, so Enter sends.
    if (!leading && name === typed) return -1;
    return name.startsWith(typed) ? 0 : name.includes(typed) ? 1 : roleLabel(member).toLowerCase().startsWith(typed) ? 2 : -1;
  };
  const options = !mention ? [] : [
    ...members.filter((member) => rank(member) >= 0 && !(leading && targets.includes(member))).sort((a, b) => rank(a) - rank(b))
      .map((member) => ({ name: member.handle, member, detail: [roleLabel(member), presets ? addedDuty(member, presets) : member.duty].filter(Boolean).join(' · ') })),
    ...everyone.filter((name) => name.startsWith(typed)).slice(0, 1).filter(() => leading && !targets.length && members.length > 1)
      .map((name) => ({ name, member: undefined, detail: 'All available members' })),
  ];
  const selected = Math.min(active, options.length - 1);

  const pick = (name: string) => {
    const after = value.slice(caret).replace(/^[ \t]/, '');
    placeCaret.current = earlier.length + name.length + 2;
    setCaret(placeCaret.current); setOpen(false);
    onChange(`${earlier}@${name} ${after}`);
    ref.current?.focus();
  };
  const onKey = (event: KeyboardEvent) => {
    if (!options.length) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') setActive((selected + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length);
    else if ((event.key === 'Enter' && !event.shiftKey) || (event.key === 'Tab' && !event.shiftKey)) pick(options[selected].name);
    else if (event.key === 'Escape') { event.stopPropagation(); setOpen(false); }
    else return false;
    return true;
  };

  const { names } = recipients(value, members);
  return <div className="relative min-w-0 flex-1" onBlur={() => setOpen(false)}>
    {options.length > 0 && <div id={listId} role="listbox" aria-label="Mention a member"
      className="absolute bottom-full left-0 z-20 mb-2 max-h-64 w-80 max-w-full overflow-y-auto rounded-lg border border-(--pop-line) bg-popover p-1 text-popover-foreground">
      {options.map(({ name, member, detail }, index) => <div key={name} id={`${listId}-${index}`} ref={index === selected ? activeOption : undefined}
        role="option" aria-selected={index === selected} aria-label={name} className="flex min-w-0 cursor-pointer items-center gap-2.5 rounded-[6px] px-2 py-1.5 aria-selected:bg-accent"
        // Keep the focus, and the keyboard on phones, in the message.
        onMouseDown={(event) => event.preventDefault()} onMouseMove={() => setActive(index)} onClick={() => pick(name)}>
        {member ? <MemberAvatar member={member} index={order.get(member.id)} size="size-7" />
          : <span aria-hidden="true" className="inline-flex size-7 shrink-0 items-center justify-center rounded-full bg-muted text-sm">@</span>}
        <span className="min-w-0"><span className="block truncate text-sm font-medium">{name}</span>
          <span className="block truncate text-xs text-muted-foreground">{detail}</span></span>
      </div>)}
    </div>}
    <div aria-hidden="true" className="team-input-tags">
      <div style={{ transform: `translateY(${-scroll}px)` }}>{names.map(({ start, end, member }, index) => <span key={start}>
        {value.slice(index ? names[index - 1].end : 0, start)}
        <mark style={member && { '--team-hue': hueOf(order.get(member.id)) } as React.CSSProperties}>{value.slice(start, end)}</mark></span>)}</div>
    </div>
    <MessageInput ref={ref} aria-label="Message the team" value={value} disabled={disabled} placeholder={placeholder} className="relative max-h-32 min-h-(--compose-height) w-full resize-none border-transparent bg-transparent px-2 py-(--compose-pad) leading-5 shadow-none [scrollbar-width:none] focus-visible:border-transparent focus-visible:ring-0 dark:bg-transparent"
      aria-controls={options.length ? listId : undefined} aria-activedescendant={options.length ? `${listId}-${selected}` : undefined} aria-autocomplete="list"
      onKey={onKey} onScroll={(event) => setScroll(event.currentTarget.scrollTop)} onSelect={(event) => setCaret(event.currentTarget.selectionStart)}
      onChange={(event) => { setCaret(event.target.selectionStart); setOpen(true); setActive(0); onChange(event.target.value); }} />
  </div>;
}
