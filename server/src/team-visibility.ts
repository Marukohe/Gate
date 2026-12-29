import type { TeamMessage } from './types.js';

export type TeamMessagePlacement = 'show' | 'alert' | 'fold' | 'routine';

// Prefix fallback for routine system messages recorded before payload.routine existed.
export const ROUTINE_SYSTEM_TEXT = /^(Created branch |Task #\d+: removed |Added to the handbook: |@\S+ joined )/;

export function isRoutineSystemMessage(message: Pick<TeamMessage, 'kind' | 'text' | 'payload'>): boolean {
  return message.kind === 'system' && (message.payload.routine ?? ROUTINE_SYSTEM_TEXT.test(message.text));
}

// Where a team message appears in Simple mode:
// 'show' as a message, 'alert' with a status heading, 'fold' into a summary line, 'routine' into details.
export function placeTeamMessage(message: Pick<TeamMessage, 'from' | 'to' | 'kind' | 'text' | 'payload'>): TeamMessagePlacement {
  const { payload } = message;
  if (message.from === 'user' || message.to === 'user') return message.kind === 'system' ? 'alert' : 'show';
  switch (message.kind) {
    case 'answer':
      return payload.forUser ? 'show' : 'fold';
    case 'question':
    case 'plan':
    case 'report':
      return 'show';
    case 'doubt':
      return payload.open === false ? 'fold' : 'alert';
    case 'notify':
      return payload.blocked ? 'alert' : 'fold';
    case 'reject':
      return payload.acceptance ? 'alert' : 'fold';
    case 'message':
      return message.from === 'gate' ? 'alert' : message.to ? 'fold' : 'show';
    case 'system':
      if (payload.leadSession) return 'show';
      return isRoutineSystemMessage(message) ? 'routine' : 'alert';
    case 'handoff':
    case 'done':
    case 'approve':
    case 'ask':
    case 'resolved':
      return 'fold';
    default:
      return 'show';
  }
}

export function isDirectTeamMessage(message: Pick<TeamMessage, 'from' | 'to' | 'kind' | 'text' | 'payload'>): boolean {
  const placement = placeTeamMessage(message);
  return placement === 'show' || placement === 'alert';
}
