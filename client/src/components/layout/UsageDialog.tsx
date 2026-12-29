import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RotateCw, X } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { ToolTag } from '@/components/monitor/ToolTag';
import { serverLabel, toolName, type ServerGroup } from '@/lib/server-groups';
import { bucketPlan, peekAccountUsage, readAccountUsage } from '@/lib/usage';
import {
  formatUsageClockTime,
  formatUsageDialogRows,
  mergeUsageAccounts,
  readingTimestamp,
  type MergedUsageAccount,
  type UsageConnection,
  type UsageConnectionState,
} from '@/lib/usage-accounts';

const resetTimeFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function rowTone(remaining: number): 'out' | 'low' | '' {
  if (remaining <= 0) return 'out';
  if (remaining <= 20) return 'low';
  return '';
}

export function UsageDialog({ groups, onClose }: { groups: ServerGroup[]; onClose: () => void }) {
  const connections = useMemo<UsageConnection[]>(() => {
    const result: UsageConnection[] = [];
    for (const group of groups) {
      const label = serverLabel(group);
      for (const connection of group.connections) {
        if (connection.state !== 'connected' || connection.supportsUsage === false) continue;
        result.push({
          id: connection.id,
          tool: connection.tool ?? '',
          toolLabel: toolName(connection),
          serverLabel: label,
          supportsUsage: connection.supportsUsage,
        });
      }
    }
    return result;
  }, [groups]);

  const connectionIds = useMemo(() => connections.map((connection) => connection.id), [connections]);

  const [states, setStates] = useState<Record<string, UsageConnectionState>>(() => {
    const initial: Record<string, UsageConnectionState> = {};
    for (const connection of connections) {
      const cached = peekAccountUsage(connection.id);
      initial[connection.id] = {
        loading: true,
        reading: cached,
        accountKey: cached?.account?.key,
        accountLabel: cached?.account?.label,
      };
    }
    return initial;
  });

  // Track which account keys currently have an explicit "Try again" in flight so the button stays mounted and focused.
  const [retryingState, setRetryingState] = useState<Record<string, { stale: boolean; error: string }>>({});
  const refreshBtnRef = useRef<HTMLButtonElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  const alive = useRef(true);
  const seq = useRef(new Map<string, number>());
  const latestAccountKeys = useRef(new Map<string, string | undefined>());

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const fetchConnection = useCallback((id: string, force: boolean, bypassMemory = false): Promise<boolean> => {
    const token = (seq.current.get(id) ?? 0) + 1;
    seq.current.set(id, token);
    return readAccountUsage(id, force, bypassMemory).then(
      (reading) => {
        if (!alive.current || seq.current.get(id) !== token) return true;
        latestAccountKeys.current.set(id, reading.account?.key);
        setStates((previous) => ({
          ...previous,
          [id]: {
            loading: false,
            reading,
            // Replace account identity on success so a tool that stopped reporting identity is not merged under an old key.
            accountKey: reading.account?.key,
            accountLabel: reading.account?.label,
            error: '',
          },
        }));
        return true;
      },
      (error: Error) => {
        if (!alive.current || seq.current.get(id) !== token) return false;
        setStates((previous) => {
          const prior = previous[id];
          const cached = prior?.reading ?? peekAccountUsage(id);
          return {
            ...previous,
            [id]: {
              loading: false,
              reading: cached,
              // Keep the last reported account key on failure so failed peers stay grouped with their account.
              accountKey: prior?.accountKey ?? cached?.account?.key,
              accountLabel: prior?.accountLabel ?? cached?.account?.label,
              error: error.message || 'Could not load usage.',
            },
          };
        });
        return false;
      },
    );
  }, []);

  const connectionKey = connectionIds.join('\0');
  useEffect(() => {
    if (!connectionKey) return;
    for (const id of connectionKey.split('\0')) void fetchConnection(id, false, false);
  }, [connectionKey, fetchConnection]);

  const effectiveStates = useMemo(() => {
    let filled: Record<string, UsageConnectionState> | null = null;
    for (const id of connectionIds) {
      if (!states[id]) {
        const cached = peekAccountUsage(id);
        filled ??= { ...states };
        filled[id] = {
          loading: true,
          reading: cached,
          accountKey: cached?.account?.key,
          accountLabel: cached?.account?.label,
        };
      }
    }
    return filled ?? states;
  }, [connectionIds, states]);

  const accounts = useMemo(() => mergeUsageAccounts(connections, effectiveStates), [connections, effectiveStates]);
  const anyRefreshing = accounts.some((account) => account.refreshing);

  // Rule 5: refresh one account with a single forced read on its most recently successful connection
  // (falling back to the next connection in that account on failure) and normal reads on the remaining connections.
  const refreshAccount = useCallback(async (account: MergedUsageAccount, isRetry = false) => {
    const ids = account.connectionIds;
    if (!ids.length) return;
    const targetAccountKey = account.accountKey;

    if (isRetry) {
      setRetryingState((previous) => ({ ...previous, [account.key]: { stale: account.stale, error: account.error } }));
    }
    setStates((previous) => {
      const next = { ...previous };
      for (const id of ids) {
        const prior = previous[id];
        const cached = prior?.reading ?? peekAccountUsage(id);
        next[id] = {
          loading: true,
          reading: cached,
          accountKey: prior?.accountKey ?? cached?.account?.key,
          accountLabel: prior?.accountLabel ?? cached?.account?.label,
          error: '',
        };
      }
      return next;
    });

    const [primary, ...peers] = ids;
    const peerPromises = peers.map((id) => fetchConnection(id, false, true));

    let succeeded = await fetchConnection(primary, true, true);
    if (!succeeded && alive.current) {
      for (const peerId of peers) {
        if (!alive.current) break;
        const peerKey = latestAccountKeys.current.get(peerId);
        // Skip fallback if a peer already reported a different account key (user switched accounts on that machine).
        if (targetAccountKey && peerKey && peerKey !== targetAccountKey) continue;
        setStates((previous) => {
          const prior = previous[peerId];
          if (!prior) return previous;
          return { ...previous, [peerId]: { ...prior, loading: true } };
        });
        succeeded = await fetchConnection(peerId, true, true);
        if (succeeded) break;
      }
    }

    await Promise.allSettled(peerPromises);
    if (!alive.current) return;
    if (isRetry) {
      const activeWasRetry = document.activeElement instanceof HTMLButtonElement
        && document.activeElement.dataset.retryKey === account.key;
      setRetryingState((previous) => {
        if (!previous[account.key]) return previous;
        const next = { ...previous };
        delete next[account.key];
        return next;
      });
      if (succeeded && activeWasRetry) {
        requestAnimationFrame(() => {
          (refreshBtnRef.current ?? bodyRef.current)?.focus();
        });
      }
    }
  }, [fetchConnection]);

  const refreshAll = useCallback(() => {
    if (!accounts.length || anyRefreshing) return;
    for (const account of accounts) {
      void refreshAccount(account, false);
    }
  }, [accounts, anyRefreshing, refreshAccount]);

  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent showCloseButton={false} className="team-dialog usage-dialog">
      <div className="usage-top">
        <DialogTitle className="team-dialog-title usage-title">Usage</DialogTitle>
        {accounts.length > 0 && (
          <button
            ref={refreshBtnRef}
            type="button"
            aria-label="Refresh usage"
            title="Refresh"
            aria-disabled={anyRefreshing || undefined}
            onClick={refreshAll}
            className={`usage-icon-btn ${anyRefreshing ? 'usage-spin' : ''}`}
          >
            <RotateCw aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          aria-label="Close"
          title="Close"
          onClick={onClose}
          className="usage-icon-btn"
        >
          <X aria-hidden="true" />
        </button>
      </div>
      <DialogDescription className="sr-only">
        Account usage and remaining quota across connected AI tools.
      </DialogDescription>

      <div ref={bodyRef} className="usage-body" tabIndex={-1}>
        {accounts.length === 0 ? (
          <div className="usage-none">
            <h3>No usage to show</h3>
            <p>Connect a tool that reports its limits, such as Codex or Claude Code.</p>
          </div>
        ) : accounts.map((account) => {
          const rows = account.reading ? formatUsageDialogRows(account.reading.buckets) : [];
          const plan = account.reading ? bucketPlan(account.reading.buckets) : undefined;
          const retryMeta = retryingState[account.key];
          const retrying = !!retryMeta;
          const showStale = account.stale || (!!retryMeta?.stale && !!account.reading);
          const errorText = account.error || retryMeta?.error || '';
          const showError = (!account.reading && !!errorText);
          const showFirstLoad = account.loading && !retrying;
          const sectionLabel = account.title
            ? `${account.toolLabel} ${account.title}`
            : account.toolLabel;
          const titleTooltip = account.title
            ? (account.showUnknownSuffix ? `${account.title} · account unknown` : account.title)
            : undefined;

          return <section
            key={account.key}
            className="usage-account"
            data-stale={showStale ? '' : undefined}
            aria-label={sectionLabel}
          >
            <div className="usage-head">
              <ToolTag name={account.toolLabel} />
              <h3 className="usage-who" title={titleTooltip}>
                {account.title}
                {account.showUnknownSuffix && <> <small>· account unknown</small></>}
              </h3>
              {showFirstLoad ? (
                <span className="usage-plan" role="status">Reading usage…</span>
              ) : plan ? (
                <span className="usage-plan">{plan}</span>
              ) : null}
            </div>

            {showFirstLoad ? (
              <ul aria-hidden="true">
                {[52, 72].map((width) => (
                  <li key={width} className="usage-row">
                    <span className="usage-row-main">
                      <span className="usage-ph usage-row-name" style={{ width: `${width}px` }} />
                      <span className="usage-ph usage-ph-end usage-row-pct" />
                    </span>
                    <span className="usage-row-meta">
                      <span className="usage-row-reset" />
                      <span className="usage-bar" />
                    </span>
                  </li>
                ))}
              </ul>
            ) : rows.length > 0 ? (
              <ul>
                {rows.map((row) => {
                  const tone = rowTone(row.remaining);
                  return <li key={row.key} className="usage-row" data-tone={tone || undefined}>
                    <span className="usage-row-main">
                      <span className="usage-row-name">{row.label}</span>
                      <span className="usage-row-pct">
                        {row.remaining <= 0 ? 'Used up' : <><b>{row.remaining}%</b> <i>left</i></>}
                      </span>
                    </span>
                    <span className="usage-row-meta">
                      <span
                        className="usage-row-reset"
                        title={row.resetsAt ? `Resets ${resetTimeFormat.format(row.resetsAt)}` : row.detail}
                      >
                        {row.resetText ? (
                          <><span className="usage-full">resets </span>in {row.resetText}</>
                        ) : row.creditText ?? ''}
                      </span>
                      <span
                        className="usage-bar"
                        role="progressbar"
                        aria-label={`${account.toolLabel} ${row.label} remaining`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={row.remaining}
                      >
                        <i style={{ width: `${row.remaining}%` }} />
                      </span>
                    </span>
                  </li>;
                })}
              </ul>
            ) : !showError ? (
              <div className="usage-note">No limits reported.</div>
            ) : null}

            {showStale && account.reading && (
              <div className="usage-note" role="status">
                <span>Could not refresh. Showing usage from {formatUsageClockTime(readingTimestamp(account.reading))}.</span>
                <button
                  type="button"
                  data-retry-key={account.key}
                  aria-disabled={retrying || undefined}
                  onClick={() => { if (!retrying) void refreshAccount(account, true); }}
                  className="usage-retry"
                >
                  {retrying ? 'Reading…' : 'Try again'}
                </button>
              </div>
            )}

            {showError && (
              <div className="usage-note usage-note-err" role="status">
                <span>{errorText}</span>
                <button
                  type="button"
                  data-retry-key={account.key}
                  aria-disabled={retrying || undefined}
                  onClick={() => { if (!retrying) void refreshAccount(account, true); }}
                  className="usage-retry"
                >
                  {retrying ? 'Reading…' : 'Try again'}
                </button>
              </div>
            )}
          </section>;
        })}
      </div>
    </DialogContent>
  </Dialog>;
}
