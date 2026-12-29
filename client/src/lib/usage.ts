import { api } from './api';
import type { AccountUsage, UsageAccount, UsageBucket } from '@shared/types';
import type { UsageReading } from './usage-accounts';

export const WEEKLY_MINUTES = 7 * 24 * 60;
const MEMORY_TTL = 2 * 60_000;
const STORAGE_KEY = 'gate-usage-cache';
const STORAGE_MAX_AGE = 30 * 60_000;

interface QuotaEntry {
  expiresAt: number;
  request: Promise<UsageReading>;
  data?: UsageReading;
}

interface StoredQuota {
  buckets: UsageBucket[];
  accountKey?: string;
  savedAt: number;
  capturedAt?: number;
}

const quotaCache = new Map<string, QuotaEntry>();
const requestSeq = new Map<string, number>();

function readStoredMap(): Record<string, StoredQuota> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, StoredQuota> : {};
  } catch {
    return {};
  }
}

function writeStoredQuota(serverId: string, buckets: UsageBucket[], accountKey?: string, ageMs?: number) {
  try {
    const now = Date.now();
    const map = readStoredMap();
    const next: Record<string, StoredQuota> = {};
    for (const [id, entry] of Object.entries(map)) {
      if (entry && Array.isArray(entry.buckets) && typeof entry.savedAt === 'number' && now - entry.savedAt < STORAGE_MAX_AGE) {
        const key = typeof entry.accountKey === 'string' && entry.accountKey.trim() ? entry.accountKey.trim() : undefined;
        const capturedAt = typeof entry.capturedAt === 'number' && Number.isFinite(entry.capturedAt) ? entry.capturedAt : undefined;
        next[id] = {
          buckets: entry.buckets,
          ...(key ? { accountKey: key } : {}),
          savedAt: entry.savedAt,
          ...(capturedAt !== undefined ? { capturedAt } : {}),
        };
      }
    }
    const cleanKey = accountKey?.trim() || undefined;
    const capturedAt = typeof ageMs === 'number' && Number.isFinite(ageMs) && ageMs > 0 ? Math.max(0, now - ageMs) : now;
    // Never persist account.label (email/name/org) in browser storage; keep labels in memory only.
    next[serverId] = {
      buckets,
      ...(cleanKey ? { accountKey: cleanKey } : {}),
      savedAt: now,
      capturedAt,
    };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch { /* Ignore quota/storage errors. */ }
}

function normalizeAccount(account: UsageAccount | undefined): UsageAccount | undefined {
  const key = account?.key?.trim();
  if (!key) return undefined;
  const label = account?.label?.trim() || undefined;
  return label ? { key, label } : { key };
}

export const remainingPercent = (usedPercent: number) =>
  Math.max(0, Math.min(100, 100 - Math.round(usedPercent)));

export function peekAccountUsage(serverId: string): UsageReading | undefined {
  const mem = quotaCache.get(serverId)?.data;
  if (mem) return mem;
  const stored = readStoredMap()[serverId];
  if (stored && Array.isArray(stored.buckets) && Date.now() - stored.savedAt < STORAGE_MAX_AGE) {
    const key = typeof stored.accountKey === 'string' && stored.accountKey.trim() ? stored.accountKey.trim() : undefined;
    return {
      buckets: stored.buckets,
      account: key ? { key } : undefined,
      fetchedAt: typeof stored.capturedAt === 'number' && Number.isFinite(stored.capturedAt) ? stored.capturedAt : stored.savedAt,
      fromStorage: true,
    };
  }
  return undefined;
}

export function readAccountUsage(serverId: string, force = false, bypassMemory = false): Promise<UsageReading> {
  const cached = quotaCache.get(serverId);
  if (!force && !bypassMemory && cached && cached.expiresAt > Date.now()) return cached.request;
  const token = (requestSeq.get(serverId) ?? 0) + 1;
  requestSeq.set(serverId, token);
  const path = `/servers/${encodeURIComponent(serverId)}/usage${force ? '?refresh=1' : ''}`;
  const entry: QuotaEntry = {
    expiresAt: Infinity,
    data: cached?.data ?? peekAccountUsage(serverId),
    request: api<AccountUsage>(path)
      .then((response) => {
        const buckets = Array.isArray(response.buckets) ? response.buckets : [];
        const account = normalizeAccount(response.account);
        const ageMs = typeof response.ageMs === 'number' && Number.isFinite(response.ageMs) && response.ageMs >= 0
          ? response.ageMs
          : undefined;
        const reading: UsageReading = {
          buckets,
          account,
          ageMs,
          fetchedAt: Date.now(),
        };
        // Ignore superseded responses so a slow earlier read never overwrites newer memory or browser cache.
        if (requestSeq.get(serverId) === token && quotaCache.get(serverId) === entry) {
          entry.data = reading;
          entry.expiresAt = Date.now() + MEMORY_TTL;
          writeStoredQuota(serverId, buckets, account?.key, ageMs);
        }
        return reading;
      })
      .catch((error: unknown) => {
        if (quotaCache.get(serverId) === entry) quotaCache.delete(serverId);
        throw error;
      }),
  };
  quotaCache.set(serverId, entry);
  return entry.request;
}

export function peekQuota(serverId: string): UsageBucket[] | undefined {
  return peekAccountUsage(serverId)?.buckets;
}

export function readQuota(serverId: string, force = false): Promise<UsageBucket[]> {
  return readAccountUsage(serverId, force).then(({ buckets }) => buckets);
}

export function shortWindowLabel(minutes: number | undefined): string {
  if (!minutes) return 'Usage';
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

export function windowName(minutes: number | undefined): string {
  if (!minutes) return 'Usage window';
  return `${shortWindowLabel(minutes)} window`;
}

export function formatResetCountdown(resetsAt: number | undefined, now = Date.now()): string {
  if (!resetsAt || !Number.isFinite(resetsAt)) return '';
  const diffMs = resetsAt - now;
  if (diffMs <= 0) return '';
  const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000));
  if (totalMinutes >= 1440) {
    const days = Math.floor(totalMinutes / 1440);
    const hours = Math.floor((totalMinutes % 1440) / 60);
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (totalMinutes >= 60) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
  }
  return `${totalMinutes}m`;
}

export function weeklySummary(buckets: UsageBucket[]): string {
  const account = buckets.find(({ id }) => id === 'codex' || id === 'claude');
  const remaining = (account ? [account] : buckets).flatMap(({ windows }) =>
    windows.filter(({ durationMinutes }) => durationMinutes === WEEKLY_MINUTES)
      .map(({ usedPercent }) => remainingPercent(usedPercent)));
  if (!remaining.length) return '';
  const min = Math.min(...remaining);
  const max = Math.max(...remaining);
  return `${min === max ? min : `${min}–${max}`}% left`;
}

export function bucketPlan(buckets: UsageBucket[]): string | undefined {
  return buckets.find((bucket) => bucket.plan)?.plan;
}

/** @internal Clear in-memory cache (for tests). */
export function resetUsageMemoryCache() {
  quotaCache.clear();
  requestSeq.clear();
}
