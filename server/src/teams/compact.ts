import type { SessionUsage } from '../types.js';
import type { Delivery, MemberSession, Told } from './store.js';

export const COMPACT_THRESHOLD_TOKENS = 150_000;
export const COMPACT_RETRY_GROWTH = 50_000;
export const COMPACT_NOTE = 'compacting context';

export function isEligibleForCompaction(delivery: Pick<Delivery, 'purpose' | 'priority' | 'nudged' | 'event'>): boolean {
  if (delivery.priority || delivery.nudged) return false;
  switch (delivery.purpose) {
    case 'work':
      return delivery.event.startsWith('Your assignment [');
    case 'review':
      return delivery.event.startsWith('Review [');
    case 'accept':
      return delivery.event.startsWith('The team says the task is finished.');
    case 'report':
      return delivery.event.startsWith('All items are finished.') || delivery.event.startsWith('The acceptance check passed.');
    default:
      return false;
  }
}

const PRESERVED_AFTER_COMPACT = ['settings', 'message', 'lastDirectStart', 'discussion', 'readAhead', 'lastNotice'] as const;

export function resetToldAfterCompact(told: Partial<Told>): Partial<Told> {
  const source = told as Record<string, unknown>;
  const kept: Record<string, unknown> = {};
  if (told.adopted) kept.adopted = true;
  for (const key of PRESERVED_AFTER_COMPACT) {
    const value = source[key];
    if (value === undefined) continue;
    if (key === 'settings' && !value) continue;
    kept[key] = Array.isArray(value) ? [...value] : value;
  }
  return kept as Partial<Told>;
}

export interface CompactCheckState {
  busy: boolean;
  canCompact?: boolean;
  usage?: SessionUsage;
}

export interface MaybeCompactParams {
  delivery: Delivery;
  memberId: string;
  existing: MemberSession;
  state: CompactCheckState | undefined;
  hasQueuedUserTurn: boolean;
  compact: (signal: AbortSignal) => Promise<void>;
  publish: () => void;
}

interface ActiveCompact {
  deliveryId: string;
  memberId: string;
  startedAt: number;
  sessionId: string;
  controller: AbortController;
  preempted: boolean;
}

export class TeamCompactor {
  private readonly active = new Map<string, ActiveCompact>();
  private readonly attempted = new Map<string, number>();

  constructor(
    private readonly threshold = COMPACT_THRESHOLD_TOKENS,
    private readonly retryGrowth = COMPACT_RETRY_GROWTH,
  ) {}

  get busy() { return this.active.size > 0; }

  activity(deliveryId: string) { return this.active.get(deliveryId); }

  preempt(memberId: string): boolean {
    let preempted = false;
    for (const entry of this.active.values()) {
      if (entry.memberId !== memberId || entry.preempted) continue;
      entry.preempted = true;
      entry.controller.abort();
      preempted = true;
    }
    return preempted;
  }

  shouldCompact(
    existing: MemberSession | undefined,
    state: CompactCheckState | undefined,
    delivery: Pick<Delivery, 'purpose' | 'priority' | 'nudged' | 'event'>,
    hasQueuedUserTurn: boolean,
  ): boolean {
    if (!existing || !state || state.busy || !state.canCompact) return false;
    const tokens = state.usage?.contextTokens;
    const key = `${existing.serverId}\0${existing.sessionId}`;
    if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens < this.threshold) {
      if (typeof tokens === 'number' && Number.isFinite(tokens) && tokens < this.threshold) {
        this.attempted.delete(key);
      }
      return false;
    }
    if (hasQueuedUserTurn || !isEligibleForCompaction(delivery)) return false;
    const last = this.attempted.get(key);
    if (last !== undefined && tokens < last + this.retryGrowth) return false;
    return true;
  }

  async maybeCompact(params: MaybeCompactParams): Promise<{ ran: boolean; compacted: boolean; preempted: boolean; told: Partial<Told> }> {
    const { delivery, memberId, existing, state, hasQueuedUserTurn, compact, publish } = params;
    if (!this.shouldCompact(existing, state, delivery, hasQueuedUserTurn)) {
      return { ran: false, compacted: false, preempted: false, told: existing.told };
    }
    const key = `${existing.serverId}\0${existing.sessionId}`;
    const tokens = state!.usage!.contextTokens!;
    this.attempted.set(key, tokens);
    const active: ActiveCompact = {
      deliveryId: delivery.id,
      memberId,
      startedAt: Date.now(),
      sessionId: existing.sessionId,
      controller: new AbortController(),
      preempted: false,
    };
    this.active.set(delivery.id, active);
    publish();
    try {
      await compact(active.controller.signal);
      return { ran: true, compacted: true, preempted: active.preempted, told: resetToldAfterCompact(existing.told) };
    } catch {
      if (active.preempted) this.attempted.delete(key);
      return { ran: true, compacted: false, preempted: active.preempted, told: existing.told };
    } finally {
      this.active.delete(delivery.id);
      publish();
    }
  }
}
