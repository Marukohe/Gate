import { needsAttention, type AttentionSession } from './attention';
import type { SessionState } from '@shared/types';

export type SessionNoticeKind = 'attention' | 'completed';

export interface SessionSnapshot {
  state: SessionState;
  attention: string;
  compacting?: boolean;
}

export interface SessionNotice extends AttentionSession {
  kind: SessionNoticeKind;
  noticeKey: string;
  message: string;
}

export type NotificationSupport = 'unsupported' | 'insecure' | NotificationPermission;

export const attentionLabel = (item: AttentionSession) =>
  needsAttention(item.session) ? item.session.attentionReason || item.session.state : '';

export function snapshotOf(item: AttentionSession): SessionSnapshot {
  return { state: item.session.state, attention: attentionLabel(item), compacting: item.session.compacting };
}

// Edge-triggered transitions only: first observation and unknown/reconnecting states never alert.
export function detectSessionNotice(
  before: SessionSnapshot | undefined,
  item: AttentionSession,
): SessionNotice | null {
  if (item.session.state === 'unknown' || item.session.compacting || !before) return null;
  const after = snapshotOf(item);
  if (after.attention && before.attention !== after.attention) {
    const message = item.session.attentionReason || (item.session.state === 'error' ? 'Session error' : 'Waiting for you');
    return {
      ...item,
      kind: 'attention',
      noticeKey: `${item.serverId}\0${item.threadId}:attention:${after.attention}`,
      message,
    };
  }
  if (!before.compacting && before.state === 'running' && (after.state === 'idle' || after.state === 'saved') && !after.attention) {
    return {
      ...item,
      kind: 'completed',
      noticeKey: `${item.serverId}\0${item.threadId}:completed:${item.session.updatedAt}`,
      message: 'Task completed',
    };
  }
  return null;
}

export function notificationSupport(): NotificationSupport {
  if (typeof window === 'undefined' || typeof Notification === 'undefined') return 'unsupported';
  if (!window.isSecureContext) return 'insecure';
  return Notification.permission;
}

export async function requestNotificationPermission(): Promise<NotificationSupport> {
  const support = notificationSupport();
  if (support === 'unsupported' || support === 'insecure') return support;
  if (support === 'granted' || support === 'denied') return support;
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

export function sendBrowserNotification(
  notice: Pick<SessionNotice, 'serverId' | 'threadId' | 'serverName' | 'toolName' | 'kind' | 'message'> & { title: string },
  onOpen?: (serverId: string, threadId: string) => void,
  silent = false,
) {
  if (notificationSupport() !== 'granted') return null;
  try {
    const body = `${notice.serverName} · ${notice.toolName} · ${notice.message}`;
    const notification = new Notification(notice.title, {
      body,
      tag: `gate:${notice.serverId}:${notice.threadId}:${notice.kind}`,
      silent,
    });
    notification.onclick = () => {
      window.focus();
      onOpen?.(notice.serverId, notice.threadId);
      notification.close();
    };
    return notification;
  } catch {
    return null;
  }
}

let audioContext: AudioContext | null = null;

export function playNotificationChime(kind: SessionNoticeKind) {
  if (typeof window === 'undefined') return;
  const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return;
  try {
    audioContext ??= new AudioCtx();
    if (audioContext.state === 'suspended') void audioContext.resume().catch(() => {});
    const now = audioContext.currentTime;
    const notes = kind === 'completed' ? [523.25, 659.25] : [587.33, 587.33];
    notes.forEach((frequency, index) => {
      const start = now + index * 0.11;
      const osc = audioContext!.createOscillator();
      const gain = audioContext!.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(frequency, start);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.06, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.16);
      osc.connect(gain);
      gain.connect(audioContext!.destination);
      osc.start(start);
      osc.stop(start + 0.17);
    });
  } catch { /* Audio playback can be blocked before user interaction. */ }
}
