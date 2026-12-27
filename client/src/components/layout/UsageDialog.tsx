import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Gauge, RotateCw } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { serverLabel, toolName, type ServerGroup } from '@/lib/server-groups';
import { bucketPlan, formatUsageRows, peekQuota, readQuota } from '@/lib/usage';
import type { MonitorServer, UsageBucket } from '@shared/types';

const resetTimeFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

interface CardState {
  loading: boolean;
  buckets: UsageBucket[] | null;
  error: string;
}

interface UsageCardTarget {
  connection: MonitorServer;
  groupKey: string;
  groupLabel: string;
  name: string;
}

function barTone(remaining: number) {
  if (remaining <= 0) return { fill: 'bg-destructive', text: 'text-destructive' };
  if (remaining <= 20) return { fill: 'bg-amber-500 dark:bg-amber-400', text: 'text-amber-700 dark:text-amber-400' };
  return { fill: 'bg-teal-700 dark:bg-teal-400', text: 'text-foreground' };
}

function ToolBadge({ name }: { name: string }) {
  const initial = (name.trim()[0] ?? '•').toUpperCase();
  return <span aria-hidden="true"
    className="inline-flex size-5 shrink-0 items-center justify-center rounded-md bg-muted text-[11px] font-semibold text-foreground/80">
    {initial}
  </span>;
}

export function UsageDialog({ groups, onClose }: { groups: ServerGroup[]; onClose: () => void }) {
  const sections = useMemo(() => {
    const result: { key: string; label: string; cards: UsageCardTarget[] }[] = [];
    for (const group of groups) {
      const label = serverLabel(group);
      const cards = group.connections
        .filter((connection) => connection.state === 'connected' && connection.supportsUsage !== false)
        .map((connection) => ({
          connection,
          groupKey: group.key,
          groupLabel: label,
          name: toolName(connection),
        }));
      if (cards.length) result.push({ key: group.key, label, cards });
    }
    return result;
  }, [groups]);

  const [selectedGroup, setSelectedGroup] = useState<string>('all');
  const activeGroup = selectedGroup !== 'all' && sections.some((section) => section.key === selectedGroup) ? selectedGroup : 'all';
  const visibleSections = useMemo(
    () => (activeGroup === 'all' ? sections : sections.filter((section) => section.key === activeGroup)),
    [sections, activeGroup],
  );
  const visibleIds = useMemo(
    () => visibleSections.flatMap((section) => section.cards.map((card) => card.connection.id)),
    [visibleSections],
  );

  const [states, setStates] = useState<Record<string, CardState>>(() => {
    const initial: Record<string, CardState> = {};
    for (const section of sections) {
      for (const { connection } of section.cards) {
        const cached = peekQuota(connection.id);
        initial[connection.id] = { loading: !cached, buckets: cached ?? null, error: '' };
      }
    }
    return initial;
  });

  const alive = useRef(true);
  const seq = useRef(new Map<string, number>());
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const fetchOne = useCallback((id: string, force: boolean) => {
    const token = (seq.current.get(id) ?? 0) + 1;
    seq.current.set(id, token);
    void readQuota(id, force).then(
      (buckets) => {
        if (!alive.current || seq.current.get(id) !== token) return;
        setStates((previous) => ({ ...previous, [id]: { loading: false, buckets, error: '' } }));
      },
      (error: Error) => {
        if (!alive.current || seq.current.get(id) !== token) return;
        setStates((previous) => ({
          ...previous,
          [id]: { loading: false, buckets: previous[id]?.buckets ?? null, error: error.message || 'Could not load usage.' },
        }));
      },
    );
  }, []);

  const refreshOne = useCallback((id: string) => {
    setStates((previous) => ({
      ...previous,
      [id]: { loading: true, buckets: previous[id]?.buckets ?? peekQuota(id) ?? null, error: '' },
    }));
    fetchOne(id, true);
  }, [fetchOne]);

  const visibleKey = visibleIds.join('\0');
  useEffect(() => {
    if (!visibleKey) return;
    for (const id of visibleKey.split('\0')) fetchOne(id, false);
  }, [visibleKey, fetchOne]);

  const anyLoading = visibleIds.some((id) => states[id]?.loading ?? !peekQuota(id));
  const refreshAll = () => {
    for (const id of visibleIds) refreshOne(id);
  };

  // Hide connections from older peer Gateways that reported no usage buckets and no explicit supportsUsage flag.
  const renderedSections = visibleSections
    .map((section) => ({
      ...section,
      cards: section.cards.filter(({ connection }) => {
        if (connection.supportsUsage === true) return true;
        const state = states[connection.id];
        if (!state || state.loading || state.error) return true;
        return (state.buckets?.length ?? 0) > 0;
      }),
    }))
    .filter((section) => section.cards.length > 0);

  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent showCloseButton={false}
      className="flex max-h-[88dvh] flex-col gap-3 rounded-3xl bg-muted p-4 shadow-xl sm:max-w-md sm:p-5 dark:bg-background">
      <div className="grid grid-cols-[2.25rem_1fr_auto] items-center gap-2">
        <button type="button" aria-label="Refresh all usage" title="Refresh all usage"
          disabled={!visibleIds.length || anyLoading}
          onClick={refreshAll}
          className="inline-flex size-9 items-center justify-center rounded-full border bg-card text-foreground shadow-xs transition-colors hover:bg-accent disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-ring">
          <RotateCw className={`size-4 ${anyLoading ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
        </button>
        <DialogTitle className="text-center text-base font-semibold tracking-tight">Usage</DialogTitle>
        <button type="button" onClick={onClose}
          className="inline-flex h-9 items-center justify-center rounded-full border bg-card px-4 text-sm font-medium text-foreground shadow-xs transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring">
          Done
        </button>
      </div>
      <DialogDescription className="sr-only">Account usage and remaining quota across connected AI tools.</DialogDescription>

      {sections.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Filter usage by server">
          {[{ key: 'all', label: 'All' }, ...sections.map(({ key, label }) => ({ key, label }))].map((tab) => {
            const active = activeGroup === tab.key;
            return <button key={tab.key} type="button" role="tab" aria-selected={active}
              onClick={() => setSelectedGroup(tab.key)}
              className={`rounded-full px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring ${active
                ? 'bg-foreground text-background'
                : 'border bg-card text-muted-foreground hover:bg-accent hover:text-foreground'}`}>
              {tab.label}
            </button>;
          })}
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-0.5">
        {renderedSections.length === 0 ? (
          <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border bg-card px-6 py-10 text-center">
            <Gauge className="size-6 text-muted-foreground/60" aria-hidden="true" />
            <p className="text-sm font-medium">No usage data available</p>
            <p className="text-xs text-muted-foreground">Connect a tool that reports account quotas to view remaining limits here.</p>
          </div>
        ) : renderedSections.map((section) => (
          <section key={section.key} className="space-y-2.5" aria-label={section.label}>
            {activeGroup === 'all' && renderedSections.length > 1 && (
              <h3 className="px-1 text-xs font-semibold text-foreground/70">{section.label}</h3>
            )}
            {section.cards.map(({ connection, name }) => {
              const state = states[connection.id] ?? { loading: true, buckets: null, error: '' };
              const rows = state.buckets ? formatUsageRows(state.buckets) : [];
              const plan = state.buckets ? bucketPlan(state.buckets) : undefined;
              return <article key={connection.id} className="space-y-3 rounded-2xl border bg-card p-4 shadow-xs">
                <div className="flex items-center gap-2">
                  <ToolBadge name={name} />
                  <h4 className="min-w-0 truncate text-sm font-semibold">{name}</h4>
                  {plan && <span className="truncate text-xs font-medium text-muted-foreground">{plan}</span>}
                  <button type="button" aria-label={`Refresh ${name} usage`} title={`Refresh ${name} usage`}
                    disabled={state.loading}
                    onClick={() => refreshOne(connection.id)}
                    className="ml-auto inline-flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-ring">
                    <RotateCw className={`size-3.5 ${state.loading ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
                  </button>
                </div>

                {state.error ? (
                  <p role="status" className="break-words text-xs text-muted-foreground">{state.error}</p>
                ) : state.loading && !rows.length ? (
                  <div className="space-y-2.5" aria-label={`Loading ${name} usage`}>
                    {[0, 1].map((index) => (
                      <div key={index} className="flex items-center gap-3">
                        <div className="h-3.5 w-16 motion-safe:animate-pulse rounded bg-muted" />
                        <div className="ml-auto h-1.5 w-20 motion-safe:animate-pulse rounded-full bg-muted sm:w-24" />
                        <div className="h-3.5 w-9 motion-safe:animate-pulse rounded bg-muted" />
                      </div>
                    ))}
                  </div>
                ) : !rows.length ? (
                  <p className="text-xs text-muted-foreground">No account limits reported.</p>
                ) : (
                  <div className="space-y-2.5">
                    {rows.map((row) => {
                      const tone = barTone(row.remaining);
                      return <div key={row.key} className="space-y-1">
                        <div className="flex items-center gap-2.5">
                          <span className="min-w-0 flex-1 truncate text-sm text-foreground/90">{row.label}</span>
                          {row.resetText && (
                            <span className="shrink-0 text-xs tabular-nums text-muted-foreground"
                              title={row.resetsAt ? `Resets ${resetTimeFormat.format(row.resetsAt)}` : undefined}>
                              {row.resetText}
                            </span>
                          )}
                          <div className="h-1.5 w-20 shrink-0 overflow-hidden rounded-full bg-muted sm:w-24"
                            role="progressbar" aria-label={`${name} ${row.label} remaining`}
                            aria-valuemin={0} aria-valuemax={100} aria-valuenow={row.remaining}>
                            <div className={`h-full rounded-full transition-[width] duration-300 ${tone.fill}`}
                              style={{ width: `${row.remaining}%` }} />
                          </div>
                          <span className={`w-10 shrink-0 text-right text-sm font-medium tabular-nums ${tone.text}`}>
                            {row.remaining}%
                          </span>
                        </div>
                        {row.detail && (
                          <p className="truncate text-xs text-muted-foreground">{row.detail}</p>
                        )}
                      </div>;
                    })}
                  </div>
                )}
              </article>;
            })}
          </section>
        ))}
      </div>
    </DialogContent>
  </Dialog>;
}
