import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bucketPlan,
  formatResetCountdown,
  peekAccountUsage,
  readAccountUsage,
  remainingPercent,
  resetUsageMemoryCache,
  shortWindowLabel,
  weeklySummary,
} from '../usage';
import {
  formatCreditDetail,
  formatUsageClockTime,
  formatUsageDialogRows,
  longWindowLabel,
  mergeUsageAccounts,
  readingTimestamp,
  type UsageConnection,
  type UsageConnectionState,
  type UsageReading,
} from '../usage-accounts';
import type { UsageBucket } from '@shared/types';

function makeReading(
  usedPercent: number,
  options: {
    key?: string;
    label?: string;
    ageMs?: number;
    fetchedAt?: number;
    fromStorage?: boolean;
    buckets?: UsageBucket[];
  } = {},
): UsageReading {
  return {
    buckets: options.buckets ?? [{ id: 'codex', plan: 'Pro Lite', windows: [{ durationMinutes: 10080, usedPercent }] }],
    account: options.key ? { key: options.key, ...(options.label ? { label: options.label } : {}) } : undefined,
    ageMs: options.ageMs,
    fetchedAt: options.fetchedAt ?? 1_700_000_000_000,
    fromStorage: options.fromStorage,
  };
}

describe('usage formatting helpers', () => {
  it('formats remaining percent, short/long window labels, credit details, and countdowns', () => {
    const now = Date.parse('2026-12-16T12:00:00Z');
    expect(remainingPercent(0)).toBe(100);
    expect(remainingPercent(42.4)).toBe(58);
    expect(remainingPercent(105)).toBe(0);
    expect(shortWindowLabel(300)).toBe('5h');
    expect(shortWindowLabel(10080)).toBe('7d');
    expect(longWindowLabel(60)).toBe('1 hour');
    expect(longWindowLabel(300)).toBe('5 hours');
    expect(longWindowLabel(1440)).toBe('1 day');
    expect(longWindowLabel(10080)).toBe('7 days');
    expect(longWindowLabel(45)).toBe('45 min');
    expect(longWindowLabel(undefined)).toBe('Usage');
    expect(formatResetCountdown(now + (4 * 60 + 24) * 60_000, now)).toBe('4h 24m');
    expect(formatResetCountdown(now + (4 * 24 + 18) * 3600_000, now)).toBe('4d 18h');
    expect(formatResetCountdown(now + 15 * 60_000, now)).toBe('15m');
    expect(formatResetCountdown(now - 1000, now)).toBe('');
    expect(formatCreditDetail('320 of 500 credits left')).toBe('320 of 500');
    expect(formatCreditDetail('1,500 of 2,000 credits left')).toBe('1,500 of 2,000');
    expect(formatCreditDetail('0 of 500 credits left')).toBe('0 of 500');
    expect(formatCreditDetail('0 of 0 credits left · quota used up')).toBe('');
    const receivedAt = new Date(2026, 11, 29, 14, 10).getTime();
    expect(formatUsageClockTime(receivedAt)).toBe('14:10');
    expect(formatUsageClockTime(readingTimestamp({ fetchedAt: receivedAt, ageMs: 8 * 60_000 }))).toBe('14:02');
    expect(formatUsageClockTime(readingTimestamp({ fetchedAt: receivedAt }))).toBe('14:10');
  });

  it('formats Claude, Antigravity, Codex, and Qoder buckets into full-word dialog rows ordered short-first', () => {
    const now = Date.parse('2026-12-16T12:00:00Z');
    const claudeRows = formatUsageDialogRows([
      { id: 'claude', name: 'All models', windows: [{ durationMinutes: 10080, usedPercent: 25 }, { durationMinutes: 300, usedPercent: 0 }] },
      { id: 'model-Fable', name: 'Fable', windows: [{ durationMinutes: 10080, usedPercent: 0 }] },
    ], now);
    expect(claudeRows.map((r) => [r.label, r.remaining])).toEqual([
      ['5 hours', 100],
      ['7 days', 75],
      ['Fable · 7 days', 100],
    ]);

    const agyRows = formatUsageDialogRows([
      { id: 'Gemini Models', name: 'Gemini Models', windows: [
        { durationMinutes: 10080, usedPercent: 42, resetsAt: now + (4 * 24 + 18) * 3600_000 },
        { durationMinutes: 300, usedPercent: 1, resetsAt: now + (4 * 60 + 24) * 60_000 },
      ] },
      { id: 'Claude Models', name: 'Claude Models', windows: [{ durationMinutes: 10080, usedPercent: 50 }] },
    ], now);
    expect(agyRows.map((r) => [r.label, r.resetText, r.remaining])).toEqual([
      ['Gemini · 5 hours', '4h 24m', 99],
      ['Gemini · 7 days', '4d 18h', 58],
      ['Claude · 7 days', '', 50],
    ]);

    const codexBuckets = [{ id: 'codex', plan: 'Pro', windows: [{ durationMinutes: 10080, usedPercent: 74 }] }];
    expect(bucketPlan(codexBuckets)).toBe('Pro');
    expect(weeklySummary(codexBuckets)).toBe('26% left');
    expect(formatUsageDialogRows(codexBuckets, now).map((r) => [r.label, r.remaining])).toEqual([['7 days', 26]]);

    const qoderRows = formatUsageDialogRows([
      { id: 'qoder', name: 'Plan', windows: [{ label: 'Credits', usedPercent: 36, detail: '320 of 500 credits left' }] },
      { id: 'qoder-add-on', name: 'Add-on credits', windows: [{ label: 'Credits', usedPercent: 100, detail: '0 of 0 credits left · quota used up' }] },
    ], now);
    expect(qoderRows.map((r) => [r.label, r.creditText, r.remaining])).toEqual([
      ['Credits', '320 of 500', 64],
      ['Add-on credits', undefined, 0],
    ]);
  });
});

describe('mergeUsageAccounts', () => {
  const studioCodex: UsageConnection = { id: 's-codex', tool: 'codex', toolLabel: 'Codex', serverLabel: 'Studio', supportsUsage: true };
  const laptopCodex: UsageConnection = { id: 'l-codex', tool: 'codex', toolLabel: 'Codex', serverLabel: 'Laptop', supportsUsage: true };
  const studioAgy: UsageConnection = { id: 's-agy', tool: 'antigravity', toolLabel: 'Antigravity', serverLabel: 'Studio', supportsUsage: true };
  const laptopAgy: UsageConnection = { id: 'l-agy', tool: 'antigravity', toolLabel: 'Antigravity', serverLabel: 'Laptop', supportsUsage: true };
  const studioClaude: UsageConnection = { id: 's-claude', tool: 'claude', toolLabel: 'Claude Code', serverLabel: 'Studio', supportsUsage: true };

  it('merges same tool + same account.key and chooses the single whole reading with lowest ageMs', () => {
    const olderBuckets: UsageBucket[] = [
      { id: 'codex', plan: 'Pro Lite', windows: [{ durationMinutes: 300, usedPercent: 50 }, { durationMinutes: 10080, usedPercent: 40 }] },
    ];
    const newerBuckets: UsageBucket[] = [
      { id: 'codex', plan: 'Pro Lite', windows: [{ durationMinutes: 10080, usedPercent: 24 }] },
    ];
    const states: Record<string, UsageConnectionState> = {
      's-codex': { loading: false, reading: makeReading(40, { key: 'k-mei', label: 'mei@example.com', ageMs: 8500, fetchedAt: 2000, buckets: olderBuckets }), accountKey: 'k-mei', accountLabel: 'mei@example.com' },
      'l-codex': { loading: false, reading: makeReading(24, { key: 'k-mei', label: 'mei@example.com', ageMs: 1200, fetchedAt: 1000, buckets: newerBuckets }), accountKey: 'k-mei', accountLabel: 'mei@example.com' },
    };

    const merged = mergeUsageAccounts([studioCodex, laptopCodex], states);
    expect(merged).toHaveLength(1);
    expect(merged[0].title).toBe('mei@example.com');
    expect(merged[0].accountUnknown).toBe(false);
    // Uses the whole snapshot from laptop (lowest ageMs), not combined with studio's 5h window.
    expect(merged[0].reading?.buckets).toEqual(newerBuckets);
    // Preferred connection (most recently successful) is first for Rule 5 refresh.
    expect(merged[0].connectionIds).toEqual(['l-codex', 's-codex']);
  });

  it('keeps different accounts of the same tool adjacent and never merges across different tools', () => {
    const states: Record<string, UsageConnectionState> = {
      's-codex': { loading: false, reading: makeReading(24, { key: 'shared-hash', label: 'mei@example.com', ageMs: 1000 }), accountKey: 'shared-hash', accountLabel: 'mei@example.com' },
      's-claude': { loading: false, reading: makeReading(39, { key: 'shared-hash', label: 'mei@example.com', ageMs: 1000 }), accountKey: 'shared-hash', accountLabel: 'mei@example.com' },
      'l-codex': { loading: false, reading: makeReading(6, { key: 'work-hash', label: 'mei@studio.example', ageMs: 500 }), accountKey: 'work-hash', accountLabel: 'mei@studio.example' },
    };

    const merged = mergeUsageAccounts([studioCodex, studioClaude, laptopCodex], states);
    expect(merged.map((account) => [account.tool, account.title])).toEqual([
      ['codex', 'mei@example.com'],
      ['codex', 'mei@studio.example'],
      ['claude', 'mei@example.com'],
    ]);
  });

  it('keeps unknown accounts separate per connection even on the same machine', () => {
    const studioAgy2: UsageConnection = { id: 's-agy-2', tool: 'antigravity', toolLabel: 'Antigravity', serverLabel: 'Studio', supportsUsage: true };
    const states: Record<string, UsageConnectionState> = {
      's-agy': { loading: false, reading: makeReading(15, { ageMs: 1000 }) },
      's-agy-2': { loading: false, reading: makeReading(15, { ageMs: 1000 }) },
      'l-agy': { loading: false, reading: makeReading(15) }, // older Gate without account or ageMs
    };

    const merged = mergeUsageAccounts([studioAgy, studioAgy2, laptopAgy], states);
    expect(merged).toHaveLength(3);
    expect(merged.map((account) => [account.title, account.accountUnknown, account.showUnknownSuffix])).toEqual([
      ['Studio', true, true],
      ['Studio', true, true],
      ['Laptop', true, true],
    ]);
  });

  it('suppresses errors when a peer succeeds and keeps failed connections with a prior key grouped', () => {
    const states: Record<string, UsageConnectionState> = {
      's-codex': { loading: false, reading: makeReading(30, { key: 'k-mei', label: 'mei@example.com', ageMs: 2000 }), accountKey: 'k-mei', accountLabel: 'mei@example.com', error: 'Connection timed out' },
      'l-codex': { loading: false, reading: makeReading(24, { key: 'k-mei', label: 'mei@example.com', ageMs: 1500 }), accountKey: 'k-mei', accountLabel: 'mei@example.com' },
    };

    const merged = mergeUsageAccounts([studioCodex, laptopCodex], states);
    expect(merged).toHaveLength(1);
    expect(merged[0].error).toBe('');
    expect(merged[0].stale).toBe(false);
    expect(merged[0].reading?.buckets[0].windows[0].usedPercent).toBe(24);
    expect(merged[0].connectionIds).toEqual(['l-codex', 's-codex']);
  });

  it('marks stale when all connections fail with previous data, and omits unknown suffix on first-load error', () => {
    const states: Record<string, UsageConnectionState> = {
      's-codex': { loading: false, reading: makeReading(24, { key: 'k-mei', label: 'mei@example.com', ageMs: 1000 }), accountKey: 'k-mei', accountLabel: 'mei@example.com', error: 'Offline' },
      'l-codex': { loading: false, accountKey: 'k-mei', error: 'SSH failed' },
      's-agy': { loading: false, error: 'Could not read Antigravity usage.' },
    };

    const merged = mergeUsageAccounts([studioCodex, laptopCodex, studioAgy], states);
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({
      title: 'mei@example.com',
      stale: true,
      error: 'Offline',
    });
    expect(merged[1]).toMatchObject({
      title: 'Studio',
      accountUnknown: true,
      showUnknownSuffix: false,
      stale: false,
      error: 'Could not read Antigravity usage.',
    });
  });

  it('numbers unlabeled keyed accounts per tool after load, and reserves blank space while loading', () => {
    const states: Record<string, UsageConnectionState> = {
      's-codex': { loading: false, reading: makeReading(10, { key: 'k-1', ageMs: 500 }), accountKey: 'k-1' },
      'l-codex': { loading: false, reading: makeReading(20, { key: 'k-2', ageMs: 500 }), accountKey: 'k-2' },
      's-claude': { loading: true, reading: makeReading(30, { key: 'k-3', fromStorage: true }), accountKey: 'k-3' },
    };

    const merged = mergeUsageAccounts([studioCodex, laptopCodex, studioClaude], states);
    expect(merged.map((account) => account.title)).toEqual(['Account 1', 'Account 2', '']);
  });
});

describe('usage storage privacy', () => {
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    resetUsageMemoryCache();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
      removeItem: (key: string) => { storage.delete(key); },
      clear: () => { storage.clear(); },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetUsageMemoryCache();
  });

  it('keeps account.label in memory only and never writes email/label to localStorage', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      buckets: [{ id: 'codex', plan: 'Pro Lite', windows: [{ durationMinutes: 10080, usedPercent: 24 }] }],
      account: { key: 'hash-codex-1', label: 'mei@example.com' },
      ageMs: 900,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })));

    const live = await readAccountUsage('srv-privacy', true);
    expect(live.account).toEqual({ key: 'hash-codex-1', label: 'mei@example.com' });
    expect(live.ageMs).toBe(900);

    const raw = storage.get('gate-usage-cache') ?? '';
    expect(raw).toContain('hash-codex-1');
    expect(raw).not.toContain('mei@example.com');
    expect(raw).not.toContain('label');

    // Simulating a page reload: memory cache is empty, storage restores buckets + accountKey + capturedAt without label.
    resetUsageMemoryCache();
    const hydrated = peekAccountUsage('srv-privacy');
    expect(hydrated?.account).toEqual({ key: 'hash-codex-1' });
    expect(hydrated?.account?.label).toBeUndefined();
    expect(hydrated?.fromStorage).toBe(true);
    expect(Math.abs((hydrated?.fetchedAt ?? 0) - (live.fetchedAt - 900))).toBeLessThan(50);
  });

  it('prevents a late superseded read from overwriting newer memory and localStorage cache', async () => {
    let resolveSlow!: (value: Response) => void;
    const slowPromise = new Promise<Response>((resolve) => { resolveSlow = resolve; });

    vi.stubGlobal('fetch', vi.fn((input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('refresh=1')) {
        return Promise.resolve(new Response(JSON.stringify({
          buckets: [{ id: 'codex', plan: 'Pro Lite', windows: [{ durationMinutes: 10080, usedPercent: 57 }] }],
          account: { key: 'k-mei', label: 'mei@example.com' },
          ageMs: 0,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      }
      return slowPromise;
    }));

    const slowRead = readAccountUsage('studio-codex', false, true);
    const forcedRead = readAccountUsage('studio-codex', true, true);

    const fresh = await forcedRead;
    expect(fresh.buckets[0].windows[0].usedPercent).toBe(57);

    // Slow normal read finishes AFTER the forced read with stale 80% remaining (20% used) and old ageMs.
    resolveSlow(new Response(JSON.stringify({
      buckets: [{ id: 'codex', plan: 'Pro Lite', windows: [{ durationMinutes: 10080, usedPercent: 20 }] }],
      account: { key: 'k-mei', label: 'mei@example.com' },
      ageMs: 9000,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
    await slowRead;

    // Memory cache still holds the newer 43% remaining (57% used).
    expect(peekAccountUsage('studio-codex')?.buckets[0].windows[0].usedPercent).toBe(57);

    // Reload simulation: localStorage also kept the newer 43% remaining (57% used), not the late 80%.
    resetUsageMemoryCache();
    expect(peekAccountUsage('studio-codex')?.buckets[0].windows[0].usedPercent).toBe(57);
  });
});
