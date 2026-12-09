import { expect, it } from 'vitest';
import { qoderContext, qoderUsage } from '../usage.js';

it('shows Qoder credits, including an exhausted zero-credit plan', () => {
  expect(qoderUsage({ isQuotaExceeded: true, userQuota: { total: 0, used: 0, remaining: 0, percentage: 0, unit: 'credits' } }))
    .toEqual([{ id: 'qoder', name: 'Plan', windows: [{ label: 'Credits', usedPercent: 100, detail: '0 of 0 credits left · quota used up' }] }]);
  expect(qoderUsage({ userQuota: { total: 2000, used: 500, remaining: 1500, unit: 'credits' },
    addOnQuota: { total: 100, used: 0, remaining: 100 }, orgResourcePackage: { available: false, cap: 10 } })).toEqual([
    { id: 'qoder', name: 'Plan', windows: [{ label: 'Credits', usedPercent: 25, detail: '1,500 of 2,000 credits left' }] },
    { id: 'qoder-add-on', name: 'Add-on credits', windows: [{ label: 'Credits', usedPercent: 0, detail: '100 of 100 credits left' }] },
  ]);
  expect(() => qoderUsage(null)).toThrow('qodercli login');
  expect(() => qoderUsage({})).toThrow('no credit quota');
});

it('reads context occupancy from a live Qoder conversation', () => {
  expect(qoderContext({ contextWindow: { usedPercentage: 23.4 } })).toEqual({ contextPercent: 23.4 });
  expect(qoderContext({})).toBeUndefined();
});
