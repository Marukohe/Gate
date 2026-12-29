import type { AccountUsage, SessionUsage, UsageBucket, UsageWindow } from '../../types.js';
import { accountField, usageAccount } from '../usage-account.js';
import type { CodexRpc } from './connection.js';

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
  accountId?: string | null;
  rateLimits?: NativeBucket | null;
  rateLimitsByLimitId?: Record<string, NativeBucket | undefined> | null;
}

interface NativeAccount {
  userId?: string | null;
  account?: { email?: string; workspaceName?: string } | null;
}

export async function readCodexUsage(rpc: Pick<CodexRpc, 'request'>): Promise<AccountUsage> {
  // userId lives on the response, not inside account. The shared daemon can switch
  // logins during a quota read, even between users in the same workspace.
  const identify = () => rpc.request<NativeAccount>('account/read', { refreshToken: false }, 2000).catch(() => undefined);
  const user = accountField((await identify())?.userId);
  const limits = await rpc.request<NativeRateLimits>('account/rateLimits/read', { excludeResetCreditDetails: true });
  const buckets = accountUsage(limits);
  const workspace = accountField(limits.accountId);
  if (!user || !workspace) return { buckets };
  const current = await identify();
  if (user !== accountField(current?.userId)) return { buckets };
  const label = accountField(current?.account?.email) ?? accountField(current?.account?.workspaceName);
  return { buckets, account: usageAccount('codex', [user, workspace], label) };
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
