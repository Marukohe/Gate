import { api } from './api';
import type { UsageBucket } from '@shared/types';

export const WEEKLY_MINUTES = 7 * 24 * 60;
const MEMORY_TTL = 2 * 60_000;
const STORAGE_KEY = 'gate-usage-cache';
const STORAGE_MAX_AGE = 30 * 60_000;

interface QuotaEntry {
  expiresAt: number;
  request: Promise<UsageBucket[]>;
  data?: UsageBucket[];
}

interface StoredQuota {
  buckets: UsageBucket[];
  savedAt: number;
}

const quotaCache = new Map<string, QuotaEntry>();

function readStoredMap(): Record<string, StoredQuota> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, StoredQuota> : {};
  } catch {
    return {};
  }
}

function writeStoredQuota(serverId: string, buckets: UsageBucket[]) {
  if (typeof localStorage === 'undefined') return;
  try {
    const now = Date.now();
    const map = readStoredMap();
    const next: Record<string, StoredQuota> = {};
    for (const [id, entry] of Object.entries(map)) {
      if (entry && Array.isArray(entry.buckets) && typeof entry.savedAt === 'number' && now - entry.savedAt < STORAGE_MAX_AGE) {
        next[id] = entry;
      }
    }
    next[serverId] = { buckets, savedAt: now };
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch { /* Ignore quota/storage errors. */ }
}

export const remainingPercent = (usedPercent: number) =>
  Math.max(0, Math.min(100, 100 - Math.round(usedPercent)));

export function peekQuota(serverId: string): UsageBucket[] | undefined {
  const mem = quotaCache.get(serverId)?.data;
  if (mem) return mem;
  const stored = readStoredMap()[serverId];
  if (stored && Array.isArray(stored.buckets) && Date.now() - stored.savedAt < STORAGE_MAX_AGE) {
    return stored.buckets;
  }
  return undefined;
}

export function readQuota(serverId: string, force = false): Promise<UsageBucket[]> {
  const cached = quotaCache.get(serverId);
  if (!force && cached && cached.expiresAt > Date.now()) return cached.request;
  const path = `/servers/${encodeURIComponent(serverId)}/usage${force ? '?refresh=1' : ''}`;
  const entry: QuotaEntry = {
    expiresAt: Infinity,
    data: cached?.data ?? peekQuota(serverId),
    request: api<{ buckets: UsageBucket[] }>(path)
      .then(({ buckets }) => {
        entry.data = buckets;
        entry.expiresAt = Date.now() + MEMORY_TTL;
        writeStoredQuota(serverId, buckets);
        return buckets;
      })
      .catch((error: unknown) => {
        if (quotaCache.get(serverId) === entry) quotaCache.delete(serverId);
        throw error;
      }),
  };
  quotaCache.set(serverId, entry);
  return entry.request;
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

export interface UsageRow {
  key: string;
  label: string;
  remaining: number;
  resetText: string;
  resetsAt?: number;
  detail?: string;
}

const GENERIC_BUCKET_NAMES = new Set(['all models', 'plan', 'codex', 'claude']);

function cleanBucketName(name: string | undefined): string {
  if (!name) return '';
  const trimmed = name.trim();
  if (!trimmed || GENERIC_BUCKET_NAMES.has(trimmed.toLowerCase())) return '';
  return trimmed.replace(/\s+models$/i, '');
}

export function bucketPlan(buckets: UsageBucket[]): string | undefined {
  return buckets.find((bucket) => bucket.plan)?.plan;
}

export function formatUsageRows(buckets: UsageBucket[], now = Date.now()): UsageRow[] {
  const rows: UsageRow[] = [];
  for (const bucket of buckets) {
    const group = cleanBucketName(bucket.name);
    bucket.windows.forEach((window, index) => {
      const base = window.label ?? shortWindowLabel(window.durationMinutes);
      let label: string;
      if (!group) {
        label = base;
      } else if (bucket.id.startsWith('model-') && !window.label) {
        label = `${base} · ${group}`;
      } else if (window.label && group.toLowerCase().includes(window.label.toLowerCase())) {
        label = group;
      } else {
        label = `${group} · ${base}`;
      }
      rows.push({
        key: `${bucket.id}:${index}`,
        label,
        remaining: remainingPercent(window.usedPercent),
        resetText: formatResetCountdown(window.resetsAt, now),
        resetsAt: window.resetsAt,
        detail: window.detail,
      });
    });
  }
  return rows;
}
