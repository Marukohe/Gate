import type { SdkQuery } from '../sdk/backend.js';
import { accountField, usageAccount, UsageError } from '../usage-account.js';
import type { AccountUsage, SessionUsage, UsageBucket, UsageWindow } from '../../types.js';
import { isRecord } from '../shared.js';

type Quota = { total?: number; used?: number; remaining?: number; percentage?: number; unit?: string; available?: boolean; cap?: number };
const amount = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

function asQuota(value: unknown): Quota | undefined {
  return isRecord(value) ? value as Quota : undefined;
}

function creditWindow(quota: Quota | undefined, exhausted: boolean): UsageWindow[] {
  if (!quota) return [];
  const total = amount(quota.total ?? quota.cap);
  const used = amount(quota.used);
  const remaining = amount(quota.remaining) ?? (total !== undefined && used !== undefined ? Math.max(0, total - used) : undefined);
  const percentage = amount(quota.percentage);
  if (total === undefined && percentage === undefined) return [];
  // A zero-credit plan reports 0% used; show an exhausted quota as fully used instead of fully available.
  const usedPercent = exhausted && !remaining ? 100
    : percentage !== undefined ? Math.min(100, percentage) : total ? Math.min(100, (used ?? total - (remaining ?? total)) / total * 100) : 0;
  const unit = quota.unit || 'credits';
  const left = remaining !== undefined && total !== undefined ? `${format.format(remaining)} of ${format.format(total)} ${unit} left` : '';
  return [{ label: 'Credits', usedPercent, detail: [left, exhausted && !remaining ? 'quota used up' : ''].filter(Boolean).join(' · ') || undefined }];
}

export async function readQoderUsage(query: Pick<SdkQuery, 'getUsageInfo' | 'accountInfo'>): Promise<AccountUsage> {
  const raw = await query.getUsageInfo?.();
  const buckets = qoderUsage(raw);
  const user = isRecord(raw) && accountField(raw.userId);
  if (!user || !query.accountInfo) return { buckets };

  let timer: NodeJS.Timeout | undefined;
  try {
    const info = await Promise.race([
      query.accountInfo(),
      new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 2000); }),
    ]);
    if (!isRecord(info) || (info.userId != null && accountField(info.userId) !== user)) return { buckets };
    const org = accountField(info.organization);
    const label = accountField(info.email) ?? accountField(info.name) ?? accountField(info.organizationName) ?? org;
    return { buckets, account: usageAccount('qoder', org ? [user, org] : [user], label) };
  } catch {
    return { buckets };
  } finally { clearTimeout(timer); }
}

// Qoder bills plans in credits rather than rolling time windows.
export function qoderUsage(raw: unknown): UsageBucket[] {
  if (!isRecord(raw)) throw new UsageError('Qoder did not report account usage. Sign in with qodercli login on this server.');
  const exhausted = raw.isQuotaExceeded === true;
  const buckets: UsageBucket[] = [];
  const userQuota = asQuota(raw.userQuota);
  const plan = creditWindow(userQuota, exhausted);
  if (plan.length) buckets.push({ id: 'qoder', name: 'Plan', windows: plan });
  const addOnQuota = asQuota(raw.addOnQuota);
  const addOn = creditWindow(addOnQuota, exhausted);
  if (addOn.length && amount(addOnQuota?.total)) buckets.push({ id: 'qoder-add-on', name: 'Add-on credits', windows: addOn });
  const orgQuota = asQuota(raw.orgResourcePackage);
  const organization = orgQuota?.available !== false ? creditWindow(orgQuota, false) : [];
  if (organization.length && amount(orgQuota?.cap)) buckets.push({ id: 'qoder-organization', name: 'Organization', windows: organization });
  const totalUsagePercentage = amount(raw.totalUsagePercentage);
  if (!buckets.length && totalUsagePercentage !== undefined) {
    buckets.push({ id: 'qoder', name: 'Plan', windows: [{ label: 'Credits', usedPercent: exhausted ? 100 : Math.min(100, totalUsagePercentage) }] });
  }
  if (!buckets.length) throw new UsageError('Qoder reported no credit quota for this login.');
  return buckets;
}

export function qoderContext(response: unknown): Partial<SessionUsage> | undefined {
  const window = isRecord(response) && isRecord(response.contextWindow) ? response.contextWindow : undefined;
  const percent = amount(window?.usedPercentage);
  return percent === undefined ? undefined : { contextPercent: Math.min(100, percent) };
}
