import { describe, expect, it } from 'vitest';
import { bucketPlan, formatResetCountdown, formatUsageRows, remainingPercent, shortWindowLabel, weeklySummary } from '../usage';

describe('usage formatting helpers', () => {
  it('formats remaining percent and compact reset countdowns', () => {
    const now = Date.parse('2026-12-16T12:00:00Z');
    expect(remainingPercent(0)).toBe(100);
    expect(remainingPercent(42.4)).toBe(58);
    expect(remainingPercent(105)).toBe(0);
    expect(shortWindowLabel(300)).toBe('5h');
    expect(shortWindowLabel(10080)).toBe('7d');
    expect(formatResetCountdown(now + (4 * 60 + 24) * 60_000, now)).toBe('4h 24m');
    expect(formatResetCountdown(now + (4 * 24 + 18) * 3600_000, now)).toBe('4d 18h');
    expect(formatResetCountdown(now + 15 * 60_000, now)).toBe('15m');
    expect(formatResetCountdown(now - 1000, now)).toBe('');
  });

  it('formats Claude, Antigravity, Codex, and Qoder buckets into compact card rows', () => {
    const now = Date.parse('2026-12-16T12:00:00Z');
    const claudeRows = formatUsageRows([
      { id: 'claude', name: 'All models', windows: [{ durationMinutes: 300, usedPercent: 0 }, { durationMinutes: 10080, usedPercent: 25 }] },
      { id: 'model-Fable', name: 'Fable', windows: [{ durationMinutes: 10080, usedPercent: 0 }] },
    ], now);
    expect(claudeRows.map(r => [r.label, r.remaining])).toEqual([
      ['5h', 100],
      ['7d', 75],
      ['7d · Fable', 100],
    ]);

    const agyRows = formatUsageRows([
      { id: 'Gemini Models', name: 'Gemini Models', windows: [
        { durationMinutes: 300, usedPercent: 1, resetsAt: now + (4 * 60 + 24) * 60_000 },
        { durationMinutes: 10080, usedPercent: 42, resetsAt: now + (4 * 24 + 18) * 3600_000 },
      ] },
      { id: 'Claude Models', name: 'Claude Models', windows: [{ durationMinutes: 10080, usedPercent: 50 }] },
    ], now);
    expect(agyRows.map(r => [r.label, r.resetText, r.remaining])).toEqual([
      ['Gemini · 5h', '4h 24m', 99],
      ['Gemini · 7d', '4d 18h', 58],
      ['Claude · 7d', '', 50],
    ]);

    const codexBuckets = [{ id: 'codex', plan: 'Pro', windows: [{ durationMinutes: 10080, usedPercent: 74 }] }];
    expect(bucketPlan(codexBuckets)).toBe('Pro');
    expect(weeklySummary(codexBuckets)).toBe('26% left');
    expect(formatUsageRows(codexBuckets, now).map(r => [r.label, r.remaining])).toEqual([['7d', 26]]);

    const qoderRows = formatUsageRows([
      { id: 'qoder', name: 'Plan', windows: [{ label: 'Credits', usedPercent: 25, detail: '1,500 of 2,000 credits left' }] },
      { id: 'qoder-add-on', name: 'Add-on credits', windows: [{ label: 'Credits', usedPercent: 0, detail: '100 of 100 credits left' }] },
    ], now);
    expect(qoderRows.map(r => [r.label, r.detail, r.remaining])).toEqual([
      ['Credits', '1,500 of 2,000 credits left', 75],
      ['Add-on credits', '100 of 100 credits left', 100],
    ]);
  });
});
