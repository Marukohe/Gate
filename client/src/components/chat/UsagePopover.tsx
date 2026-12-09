import { useEffect, useState } from 'react';
import { Gauge } from 'lucide-react';
import { Popover } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import type { SessionUsage, UsageBucket } from '../../../../server/src/types';

const tokens = new Intl.NumberFormat();
const resetTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const quotaCache = new Map<string, { expiresAt: number; request: Promise<UsageBucket[]> }>();
const weeklyMinutes = 7 * 24 * 60;
const remainingPercent = (usedPercent: number) => Math.max(0, 100 - Math.round(usedPercent));

function readQuota(serverId: string) {
  const cached = quotaCache.get(serverId);
  if (cached && cached.expiresAt > Date.now()) return cached.request;
  const request = api<{ buckets: UsageBucket[] }>(`/servers/${encodeURIComponent(serverId)}/usage`)
    .then(({ buckets }) => {
      quotaCache.set(serverId, { expiresAt: Date.now() + 30_000, request });
      return buckets;
    }).catch((error: unknown) => {
      quotaCache.delete(serverId);
      throw error;
    });
  quotaCache.set(serverId, { expiresAt: Infinity, request });
  return request;
}

function windowName(minutes: number | undefined) {
  if (!minutes) return 'Usage window';
  if (minutes % 1440 === 0) return `${minutes / 1440}d window`;
  if (minutes % 60 === 0) return `${minutes / 60}h window`;
  return `${minutes}m window`;
}

function weeklySummary(buckets: UsageBucket[]) {
  const account = buckets.find(({ id }) => id === 'codex' || id === 'claude');
  const remaining = (account ? [account] : buckets).flatMap(({ windows }) =>
    windows.filter(({ durationMinutes }) => durationMinutes === weeklyMinutes).map(({ usedPercent }) => remainingPercent(usedPercent)));
  if (!remaining.length) return '';
  const min = Math.min(...remaining);
  const max = Math.max(...remaining);
  return `${min === max ? min : `${min}–${max}`}% left`;
}

export function UsagePopover({ serverId, usage }: { serverId: string; usage?: SessionUsage }) {
  const [buckets, setBuckets] = useState<UsageBucket[] | null>(null);
  const [error, setError] = useState('');
  const weekly = weeklySummary(buckets ?? []);
  useEffect(() => {
    let active = true;
    const refresh = () => {
      if (document.hidden) return;
      void readQuota(serverId)
        .then((buckets) => { if (active) { setBuckets(buckets); setError(''); } })
        .catch((error: Error) => { if (active) { setBuckets(null); setError(error.message); } });
    };
    refresh();
    const timer = setInterval(refresh, 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [serverId]);

  return <Popover.Root>
    <Popover.Trigger asChild>
      <Button variant="outline" size="xs" className="h-7 shrink-0 font-normal" aria-label="Usage"
        title={weekly ? `Weekly quota: ${weekly}` : 'Usage'}>
        {weekly ? `7d ${weekly}` : <><Gauge />Usage</>}
      </Button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content side="top" align="end" sideOffset={8} collisionPadding={12} aria-label="Usage"
        className="z-50 max-h-[min(26rem,calc(100dvh-2rem))] w-[min(20rem,calc(100vw-1.5rem))] space-y-3 overflow-y-auto rounded-xl border bg-popover p-4 text-popover-foreground shadow-lg outline-none">
        <h2 className="text-sm font-semibold">Usage</h2>
        {usage && (usage.contextTokens !== undefined || usage.totalTokens !== undefined || usage.contextPercent !== undefined) ? <dl className="space-y-2 text-xs">
          {usage.contextTokens !== undefined ? <div className="flex flex-wrap justify-between gap-1"><dt className="text-muted-foreground">Context</dt>
            <dd className="tabular-nums">{tokens.format(usage.contextTokens)}
              {usage.contextWindow ? ` / ${tokens.format(usage.contextWindow)} tokens` : ' tokens'}</dd></div>
            : usage.contextPercent !== undefined && <div className="flex flex-wrap justify-between gap-1"><dt className="text-muted-foreground">Context</dt>
              <dd className="tabular-nums">{Math.round(usage.contextPercent)}% used</dd></div>}
          {usage.totalTokens !== undefined && <div className="flex flex-wrap justify-between gap-1"><dt className="text-muted-foreground">Session total</dt>
            <dd className="tabular-nums">{tokens.format(usage.totalTokens)} tokens</dd></div>}
        </dl> : <p className="text-xs text-muted-foreground">Waiting for session usage.</p>}
        <section className="space-y-2 border-t pt-3">
          <h3 className="text-xs font-semibold">Account limits</h3>
          {error ? <p role="status" className="break-words text-xs text-muted-foreground">{error}</p>
            : buckets === null ? <p role="status" className="text-xs text-muted-foreground">Loading account limits…</p>
              : !buckets.length ? <p className="text-xs text-muted-foreground">No account limits reported.</p>
                : buckets.map((bucket) => <div key={bucket.id} className="space-y-2 text-xs">
                  {(bucket.name || buckets.length > 1) && <p className="break-words font-medium">{bucket.name || bucket.id}</p>}
                  {bucket.windows.map((window, index) => <dl key={index}>
                    <div className="flex justify-between gap-2"><dt>{window.label ?? windowName(window.durationMinutes)}</dt>
                      <dd className="tabular-nums">{remainingPercent(window.usedPercent)}% left</dd></div>
                    {window.detail && <p className="break-words text-muted-foreground">{window.detail}</p>}
                    {window.resetsAt && <div className="flex justify-between gap-2 text-muted-foreground">
                      <dt>Resets</dt><dd>{resetTime.format(window.resetsAt)}</dd></div>}
                  </dl>)}
                </div>)}
        </section>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
