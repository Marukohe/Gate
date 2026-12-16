import type { SessionUsage, UsageBucket, UsageWindow } from '../../types.js';

const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

interface NativeTokenUsage {
  last?: { totalTokens?: unknown } | null;
  total?: { totalTokens?: unknown } | null;
  modelContextWindow?: unknown;
}

export function sessionUsage(value?: NativeTokenUsage | null): SessionUsage | undefined {
  const contextTokens = value?.last?.totalTokens;
  const totalTokens = value?.total?.totalTokens;
  const contextWindow = value?.modelContextWindow;
  if (!count(contextTokens) || !count(totalTokens)) return;
  return { contextTokens, totalTokens, ...(count(contextWindow) && contextWindow > 0 ? { contextWindow } : {}) };
}

interface NativeWindow { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown }
interface NativeBucket {
  limitId?: string | null; limitName?: string | null; planType?: string | null;
  primary?: NativeWindow | null; secondary?: NativeWindow | null;
}
export interface NativeRateLimits {
  rateLimits?: NativeBucket | null;
  rateLimitsByLimitId?: Record<string, NativeBucket | undefined> | null;
}

const PLAN_LABELS: Record<string, string> = {
  free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', prolite: 'Pro Lite', promax: 'Pro Max',
  team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu', edu_plus: 'Edu Plus', edu_pro: 'Edu Pro',
};

function formatPlan(planType?: string | null): string | undefined {
  if (typeof planType !== 'string' || !planType || planType === 'unknown') return undefined;
  return PLAN_LABELS[planType] ?? planType.replace(/_/g, ' ').replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function usageWindow(value?: NativeWindow | null): UsageWindow | undefined {
  const usedPercent = value?.usedPercent;
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0) return;
  const durationMinutes = value?.windowDurationMins;
  const resetSeconds = value?.resetsAt;
  return { usedPercent, ...(count(durationMinutes) && durationMinutes > 0 ? { durationMinutes } : {}),
    ...(count(resetSeconds) && resetSeconds > 0 && resetSeconds <= 8.64e12 ? { resetsAt: resetSeconds * 1000 } : {}) };
}

export function accountUsage(value: NativeRateLimits): UsageBucket[] {
  const parse = (id: string, bucket?: NativeBucket | null): UsageBucket[] => {
    const windows = [usageWindow(bucket?.primary), usageWindow(bucket?.secondary)]
      .filter((window): window is UsageWindow => window !== undefined);
    const plan = formatPlan(bucket?.planType);
    return windows.length ? [{ id, name: bucket?.limitName || undefined, ...(plan ? { plan } : {}), windows }] : [];
  };
  const buckets = Object.entries(value.rateLimitsByLimitId ?? {}).flatMap(([id, bucket]) => parse(id, bucket));
  return buckets.length ? buckets : parse(value.rateLimits?.limitId || 'codex', value.rateLimits);
}
