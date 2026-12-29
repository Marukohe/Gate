import { UsageError } from '../usage-account.js';
import type { UsageBucket, UsageWindow } from '../../types.js';

interface NativeQuotaWindow {
  window?: string;
  remaining_fraction?: number;
  reset_time?: string;
}

interface QuotaResult {
  status?: string;
  num_turns?: number;
  command?: { name?: string; data?: { groups?: { name?: string; buckets?: NativeQuotaWindow[] }[] } };
}

const unsupported = 'Antigravity did not return structured quota data.';

export function accountUsage(output: string): UsageBucket[] {
  let result: QuotaResult | null;
  try { result = JSON.parse(output); } catch { throw new UsageError(unsupported); }
  const groups = result?.command?.data?.groups;
  if (result?.status !== 'SUCCESS' || result.num_turns !== 0 || result.command?.name !== 'usage' || !Array.isArray(groups)) {
    throw new UsageError(unsupported);
  }
  return groups.flatMap((group) => {
    if (typeof group?.name !== 'string' || !group.name || !Array.isArray(group.buckets)) return [];
    const windows = group.buckets.flatMap((bucket): UsageWindow[] => {
      const fraction = bucket?.remaining_fraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return [];
      const durationMinutes = bucket.window === 'weekly' ? 7 * 24 * 60 : bucket.window === '5h' ? 5 * 60 : undefined;
      const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : 0;
      // The native command uses the Unix epoch when this bucket has no scheduled reset.
      return [{ usedPercent: (1 - fraction) * 100, durationMinutes, resetsAt: reset > 0 ? reset : undefined }];
    });
    return windows.length ? [{ id: group.name, name: group.name, windows }] : [];
  });
}
