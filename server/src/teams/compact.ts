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

export function resetToldAfterCompact(told: Partial<Told>): Partial<Told> {
  return {
    ...(told.adopted && { adopted: true }),
    ...(told.settings && { settings: told.settings }),
    ...(told.message && { message: told.message }),
    ...(told.lastDirectStart && { lastDirectStart: told.lastDirectStart }),
  };
}

export interface CompactCheckState {
  busy: boolean;
  canCompact?: boolean;
  usage?: SessionUsage;
}

export interface MaybeCompactParams {
  delivery: Delivery;
  existing: MemberSession;
  state: CompactCheckState | undefined;
  hasQueuedUserTurn: boolean;
  compact: () => Promise<void>;
  publish: () => void;
}

export class TeamCompactor {
  private readonly active = new Map<string, { startedAt: number; sessionId: string }>();
  private readonly attempted = new Map<string, number>();

  constructor(
    private readonly threshold = COMPACT_THRESHOLD_TOKENS,
    private readonly retryGrowth = COMPACT_RETRY_GROWTH,
  ) {}

  get busy() { return this.active.size > 0; }

  activity(deliveryId: string) { return this.active.get(deliveryId); }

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

  async maybeCompact(params: MaybeCompactParams): Promise<{ compacted: boolean; told: Partial<Told> }> {
    const { delivery, existing, state, hasQueuedUserTurn, compact, publish } = params;
    if (!this.shouldCompact(existing, state, delivery, hasQueuedUserTurn)) {
      return { compacted: false, told: existing.told };
    }
    const key = `${existing.serverId}\0${existing.sessionId}`;
    const tokens = state!.usage!.contextTokens!;
    this.attempted.set(key, tokens);
    this.active.set(delivery.id, { startedAt: Date.now(), sessionId: existing.sessionId });
    publish();
    try {
      await compact();
      return { compacted: true, told: resetToldAfterCompact(existing.told) };
    } catch {
      return { compacted: false, told: existing.told };
    } finally {
      this.active.delete(delivery.id);
      publish();
    }
  }
}
