import type { UsageAccount, UsageBucket, UsageWindow } from '@shared/types';
import { formatResetCountdown, remainingPercent } from './usage';

export interface UsageReading {
  buckets: UsageBucket[];
  account?: UsageAccount;
  ageMs?: number;
  fetchedAt: number;
  fromStorage?: boolean;
}

export interface UsageConnection {
  id: string;
  tool: string;
  toolLabel: string;
  serverLabel: string;
  supportsUsage?: boolean;
}

export interface UsageConnectionState {
  loading: boolean;
  reading?: UsageReading;
  accountKey?: string;
  accountLabel?: string;
  error?: string;
}

export interface MergedUsageAccount {
  key: string;
  tool: string;
  toolLabel: string;
  accountKey?: string;
  title: string;
  accountUnknown: boolean;
  showUnknownSuffix: boolean;
  /** Ordered with the preferred (most recently successful) connection first for refresh fallback. */
  connectionIds: string[];
  reading?: UsageReading;
  /** True only during first load when no reading is available yet. */
  loading: boolean;
  /** True while any underlying connection is currently fetching. */
  refreshing: boolean;
  /** Non-empty only when all connections in this account failed. */
  error: string;
  /** True when all connections failed and a previous reading is still shown dimmed. */
  stale: boolean;
}

export interface UsageDialogRow {
  key: string;
  label: string;
  remaining: number;
  resetText: string;
  resetsAt?: number;
  creditText?: string;
  detail?: string;
}

const GENERIC_BUCKET_NAMES = new Set(['all models', 'plan', 'codex', 'claude']);

function cleanBucketName(name: string | undefined): string {
  if (!name) return '';
  const trimmed = name.trim();
  if (!trimmed || GENERIC_BUCKET_NAMES.has(trimmed.toLowerCase())) return '';
  return trimmed.replace(/\s+models$/i, '');
}

export function longWindowLabel(minutes: number | undefined): string {
  if (!minutes || !Number.isFinite(minutes) || minutes <= 0) return 'Usage';
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return days === 1 ? '1 day' : `${days} days`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? '1 hour' : `${hours} hours`;
  }
  return minutes === 1 ? '1 min' : `${minutes} min`;
}

/**
 * Formats credit details like "320 of 500 credits left" into "320 of 500".
 * Returns empty string when total credits is 0 (e.g. "0 of 0 credits left · quota used up").
 */
export function formatCreditDetail(detail: string | undefined): string {
  if (!detail) return '';
  const trimmed = detail.trim();
  if (!trimmed) return '';
  const match = trimmed.match(/^([\d,.\s]+?)\s+of\s+([\d,.\s]+)/i);
  if (match) {
    const left = match[1].trim();
    const total = match[2].trim();
    const numericTotal = Number(total.replace(/,/g, ''));
    if (Number.isFinite(numericTotal) && numericTotal <= 0) return '';
    return `${left} of ${total}`;
  }
  return trimmed;
}

function sortWindowsShortFirst(windows: UsageWindow[]): { window: UsageWindow; index: number }[] {
  return windows
    .map((window, index) => ({ window, index }))
    .sort((a, b) => {
      const aDur = typeof a.window.durationMinutes === 'number' && Number.isFinite(a.window.durationMinutes)
        ? a.window.durationMinutes
        : Infinity;
      const bDur = typeof b.window.durationMinutes === 'number' && Number.isFinite(b.window.durationMinutes)
        ? b.window.durationMinutes
        : Infinity;
      if (aDur !== bDur) return aDur - bDur;
      return a.index - b.index;
    });
}

export function formatUsageDialogRows(buckets: UsageBucket[], now = Date.now()): UsageDialogRow[] {
  const rows: UsageDialogRow[] = [];
  for (const bucket of buckets) {
    const group = cleanBucketName(bucket.name);
    for (const { window, index } of sortWindowsShortFirst(bucket.windows)) {
      const base = window.label ?? longWindowLabel(window.durationMinutes);
      let label: string;
      if (!group) {
        label = base;
      } else if (window.label && group.toLowerCase().includes(window.label.toLowerCase())) {
        label = group;
      } else {
        label = `${group} · ${base}`;
      }
      const resetText = formatResetCountdown(window.resetsAt, now);
      const creditText = resetText ? undefined : (formatCreditDetail(window.detail) || undefined);
      rows.push({
        key: `${bucket.id}:${index}`,
        label,
        remaining: remainingPercent(window.usedPercent),
        resetText,
        resetsAt: window.resetsAt,
        creditText,
        detail: window.detail,
      });
    }
  }
  return rows;
}

export function readingTimestamp(reading: Pick<UsageReading, 'fetchedAt' | 'ageMs'>): number {
  const age = typeof reading.ageMs === 'number' && Number.isFinite(reading.ageMs) && reading.ageMs > 0
    ? reading.ageMs
    : 0;
  return reading.fetchedAt - age;
}

export function formatUsageClockTime(timestamp: number): string {
  const date = new Date(timestamp);
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${hours}:${minutes}`;
}

interface Candidate {
  connectionId: string;
  reading: UsageReading;
  order: number;
}

function finiteAge(reading: UsageReading): number {
  return typeof reading.ageMs === 'number' && Number.isFinite(reading.ageMs) && reading.ageMs >= 0
    ? reading.ageMs
    : Infinity;
}

function pickFreshestCandidate(candidates: Candidate[]): Candidate | undefined {
  if (!candidates.length) return undefined;
  return candidates.reduce((best, current) => {
    const bestLive = !best.reading.fromStorage;
    const currentLive = !current.reading.fromStorage;
    if (currentLive !== bestLive) return currentLive ? current : best;

    const bestAge = finiteAge(best.reading);
    const currentAge = finiteAge(current.reading);
    if (currentAge !== bestAge) return currentAge < bestAge ? current : best;

    if (current.reading.fetchedAt !== best.reading.fetchedAt) {
      return current.reading.fetchedAt > best.reading.fetchedAt ? current : best;
    }
    return current.order < best.order ? current : best;
  });
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

interface GroupEntry {
  connection: UsageConnection;
  state: UsageConnectionState;
  order: number;
}

interface AccountGroup {
  key: string;
  tool: string;
  toolLabel: string;
  accountKey?: string;
  entries: GroupEntry[];
}

/**
 * Merges connected tool usage states into per-(tool, account) sections:
 * 1. Merge only when both connections share the same normalized tool and non-empty account.key.
 * 2. Keep connections without account.key separate (never merged, even on the same machine).
 * 3. Pick the single freshest whole reading by lowest server ageMs (never mix buckets or compare clocks).
 * 4. If any connection in an account succeeded, suppress errors from failed peers; connections that
 *    previously reported an account.key stay grouped under that key when they fail.
 * 5. Order tools by first appearance and keep accounts of the same tool adjacent without reordering by remaining %.
 */
export function mergeUsageAccounts(
  connections: readonly UsageConnection[],
  states: Record<string, UsageConnectionState>,
): MergedUsageAccount[] {
  const toolOrder: string[] = [];
  const groupsByTool = new Map<string, AccountGroup[]>();
  const groupIndex = new Map<string, AccountGroup>();

  connections.forEach((connection, order) => {
    const state = states[connection.id] ?? { loading: true };
    // Hide connections from older peer Gateways that reported no usage buckets and no explicit supportsUsage flag.
    if (connection.supportsUsage !== true && !state.loading && !state.error && state.reading && state.reading.buckets.length === 0) {
      return;
    }

    const normTool = connection.tool.trim().toLowerCase() || connection.toolLabel.trim().toLowerCase();
    const effectiveKey = nonEmpty(state.reading?.account?.key) ?? nonEmpty(state.accountKey);
    const groupKey = effectiveKey ? `account:${normTool}\0${effectiveKey}` : `unknown:${connection.id}`;

    let group = groupIndex.get(groupKey);
    if (!group) {
      group = {
        key: groupKey,
        tool: normTool,
        toolLabel: connection.toolLabel,
        accountKey: effectiveKey,
        entries: [],
      };
      groupIndex.set(groupKey, group);
      if (!groupsByTool.has(normTool)) {
        toolOrder.push(normTool);
        groupsByTool.set(normTool, []);
      }
      groupsByTool.get(normTool)!.push(group);
    }
    group.entries.push({ connection, state, order });
  });

  const result: MergedUsageAccount[] = [];
  for (const tool of toolOrder) {
    let unnamedCount = 0;
    for (const group of groupsByTool.get(tool) ?? []) {
      const anyLoading = group.entries.some(({ state }) => state.loading);
      const liveSuccesses: Candidate[] = [];
      const nonErroredReadings: Candidate[] = [];
      const allReadings: Candidate[] = [];

      for (const { connection, state, order } of group.entries) {
        if (state.reading) {
          const candidate: Candidate = { connectionId: connection.id, reading: state.reading, order };
          allReadings.push(candidate);
          if (!state.error) {
            nonErroredReadings.push(candidate);
            if (!state.reading.fromStorage) {
              liveSuccesses.push(candidate);
            }
          }
        }
      }

      const settledLiveSuccesses = group.entries
        .filter(({ state }) => !state.loading && !state.error && state.reading && !state.reading.fromStorage)
        .map(({ connection, state, order }) => ({ connectionId: connection.id, reading: state.reading!, order }));

      const allFailed = !anyLoading && group.entries.every(({ state }) => !!state.error);

      let chosen: Candidate | undefined;
      let error = '';
      let stale = false;
      let loading = false;

      if (settledLiveSuccesses.length > 0) {
        chosen = pickFreshestCandidate(settledLiveSuccesses);
      } else if (anyLoading) {
        chosen = pickFreshestCandidate(liveSuccesses.length ? liveSuccesses : nonErroredReadings.length ? nonErroredReadings : allReadings);
        loading = !chosen;
      } else if (allFailed) {
        chosen = pickFreshestCandidate(allReadings);
        const preferredError = chosen
          ? group.entries.find((entry) => entry.connection.id === chosen!.connectionId)?.state.error
          : undefined;
        error = preferredError || group.entries.find(({ state }) => state.error)?.state.error || 'Could not load usage.';
        stale = !!chosen;
      } else {
        chosen = pickFreshestCandidate(nonErroredReadings.length ? nonErroredReadings : allReadings);
      }

      const preferredId = chosen?.connectionId ?? group.entries.find(({ state }) => !state.error)?.connection.id;
      const connectionIds = preferredId
        ? [preferredId, ...group.entries.map(({ connection }) => connection.id).filter((id) => id !== preferredId)]
        : group.entries.map(({ connection }) => connection.id);

      let title = '';
      let accountUnknown = false;
      let showUnknownSuffix = false;

      if (group.accountKey) {
        const chosenEntry = chosen ? group.entries.find((entry) => entry.connection.id === chosen!.connectionId) : undefined;
        const label = nonEmpty(chosenEntry?.state.reading?.account?.label)
          ?? nonEmpty(chosenEntry?.state.accountLabel)
          ?? group.entries.map(({ state }) => nonEmpty(state.reading?.account?.label) ?? nonEmpty(state.accountLabel)).find(Boolean);
        if (label) {
          title = label;
        } else if (anyLoading) {
          // Reserve space while label is fetched; labels are never stored in localStorage.
          title = '';
        } else {
          unnamedCount += 1;
          title = `Account ${unnamedCount}`;
        }
      } else if (loading && !chosen) {
        // First load with no cached reading: leave title blank until account identity is known.
        title = '';
      } else if (!chosen && error) {
        title = group.entries[0].connection.serverLabel;
        accountUnknown = true;
        showUnknownSuffix = false;
      } else {
        title = group.entries[0].connection.serverLabel;
        accountUnknown = true;
        showUnknownSuffix = true;
      }

      result.push({
        key: group.key,
        tool: group.tool,
        toolLabel: group.toolLabel,
        accountKey: group.accountKey,
        title,
        accountUnknown,
        showUnknownSuffix,
        connectionIds,
        reading: chosen?.reading,
        loading,
        refreshing: anyLoading,
        error,
        stale,
      });
    }
  }

  return result;
}
