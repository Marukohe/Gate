import { useEffect, useState } from 'react';
import { Gauge } from 'lucide-react';
import { Popover } from 'radix-ui';
import { Button } from '@/components/ui/button';
import { api } from '@/lib/api';
import type { SessionUsage, UsageBucket } from '../../../../server/src/types';

const tokens = new Intl.NumberFormat();
const resetTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function windowName(minutes: number | undefined) {
  if (!minutes) return 'Usage window';
  if (minutes % 1440 === 0) return `${minutes / 1440}d window`;
  if (minutes % 60 === 0) return `${minutes / 60}h window`;
  return `${minutes}m window`;
}

export function UsagePopover({ serverId, usage }: { serverId: string; usage?: SessionUsage }) {
  const [open, setOpen] = useState(false);
  const [buckets, setBuckets] = useState<UsageBucket[] | null>(null);
  const [error, setError] = useState('');
  const percent = usage?.contextWindow ? Math.min(100, Math.round(100 * usage.contextTokens / usage.contextWindow)) : undefined;
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void api<{ buckets: UsageBucket[] }>(`/servers/${encodeURIComponent(serverId)}/usage`, { signal: controller.signal })
      .then(({ buckets }) => { if (!controller.signal.aborted) setBuckets(buckets); })
      .catch((error: Error) => { if (!controller.signal.aborted) setError(error.message); });
    return () => controller.abort();
  }, [open, serverId]);

  return <Popover.Root open={open} onOpenChange={(next) => {
    if (next) { setBuckets(null); setError(''); }
    setOpen(next);
  }}>
    <Popover.Trigger asChild>
      <Button variant="outline" size="xs" className="h-7 font-normal" aria-label="Usage"
        title={percent === undefined ? 'Usage' : `Context ${percent}% used`}>
        <Gauge />
        {percent === undefined ? 'Usage' : `${percent}%`}
      </Button>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content side="top" align="end" sideOffset={8} collisionPadding={12} aria-label="Usage"
        className="z-50 max-h-[min(26rem,calc(100dvh-2rem))] w-[min(20rem,calc(100vw-1.5rem))] space-y-3 overflow-y-auto rounded-xl border bg-popover p-4 text-popover-foreground shadow-lg outline-none">
        <h2 className="text-sm font-semibold">Usage</h2>
        {usage ? <dl className="space-y-2 text-xs">
          <div className="flex flex-wrap justify-between gap-1"><dt className="text-muted-foreground">Context</dt>
            <dd className="tabular-nums">{tokens.format(usage.contextTokens)}
              {usage.contextWindow ? ` / ${tokens.format(usage.contextWindow)} tokens` : ' tokens'}</dd></div>
          <div className="flex flex-wrap justify-between gap-1"><dt className="text-muted-foreground">Session total</dt>
            <dd className="tabular-nums">{tokens.format(usage.totalTokens)} tokens</dd></div>
        </dl> : <p className="text-xs text-muted-foreground">Waiting for session usage.</p>}
        <section className="space-y-2 border-t pt-3">
          <h3 className="text-xs font-semibold">Account limits</h3>
          {error ? <p role="status" className="break-words text-xs text-muted-foreground">{error}</p>
            : buckets === null ? <p role="status" className="text-xs text-muted-foreground">Loading account limits…</p>
              : !buckets.length ? <p className="text-xs text-muted-foreground">No account limits reported.</p>
                : buckets.map((bucket) => <div key={bucket.id} className="space-y-2 text-xs">
                  {(bucket.name || buckets.length > 1) && <p className="break-words font-medium">{bucket.name || bucket.id}</p>}
                  {bucket.windows.map((window, index) => <dl key={index}>
                    <div className="flex justify-between gap-2"><dt>{windowName(window.durationMinutes)}</dt>
                      <dd className="tabular-nums">{Math.max(0, 100 - Math.round(window.usedPercent))}% left</dd></div>
                    {window.resetsAt && <div className="flex justify-between gap-2 text-muted-foreground">
                      <dt>Resets</dt><dd>{resetTime.format(window.resetsAt)}</dd></div>}
                  </dl>)}
                </div>)}
        </section>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
