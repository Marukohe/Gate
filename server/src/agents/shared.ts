import type { Session } from '../types.js';

export const MAX_LISTED_SESSIONS = 500;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Keep a bounded FIFO cache (e.g. finished turn outcomes) without unbounded memory growth.
export function recordBounded<K, V>(map: Map<K, V>, key: K, value: V, limit = 128) {
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function sameSession(a: Session, b: Session): boolean {
  return a === b || (
    a.id === b.id && a.name === b.name && a.cwd === b.cwd && a.projectPath === b.projectPath &&
    a.preview === b.preview && a.state === b.state && a.updatedAt === b.updatedAt &&
    a.canInput === b.canInput && a.compacting === b.compacting && a.model === b.model && a.effort === b.effort &&
    a.serviceTier === b.serviceTier && a.attentionReason === b.attentionReason
  );
}

export function sameSessionList(a: readonly Session[], b: readonly Session[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!sameSession(a[i], b[i])) return false;
  return true;
}
