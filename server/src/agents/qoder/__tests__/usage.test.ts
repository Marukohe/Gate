import { expect, it, vi } from 'vitest';
import { qoderContext, qoderUsage, readQoderUsage } from '../usage.js';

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

it('uses the Qoder usage user ID plus optional organization from the same idle query', async () => {
  const getUsageInfo = async () => ({ userId: 'user', totalUsagePercentage: 30 });
  const read = async (info: object) => (await readQoderUsage({ getUsageInfo, accountInfo: async () => info })).account;
  const a = await read({ userId: 'user', name: 'Demo', email: 'demo@example.com' });
  expect(a).toEqual({ key: expect.stringMatching(/^[a-f0-9]{64}$/), label: 'demo@example.com' });
  expect(await read({ name: 'Name' })).toEqual({ key: a!.key, label: 'Name' });
  expect(await read({ userId: 'user' })).toEqual({ key: a!.key });
  expect((await read({ organization: 'Org' }))?.key).not.toBe(a!.key);
  expect(await read({ userId: 'other' })).toBeUndefined();
});

it('retains credits without a Qoder login on old, failing and unresponsive tools', async () => {
  const getUsageInfo = async () => ({ userId: 'user', totalUsagePercentage: 30 });
  const anonymous = { buckets: qoderUsage(await getUsageInfo()) };
  expect(await readQoderUsage({ getUsageInfo })).toEqual(anonymous);
  expect(await readQoderUsage({ getUsageInfo: async () => ({ totalUsagePercentage: 30 }), accountInfo: async () => ({ userId: 'other' }) })).toEqual(anonymous);
  expect(await readQoderUsage({ getUsageInfo, accountInfo: async () => { throw new Error('hidden@example.com'); } })).toEqual(anonymous);
  vi.useFakeTimers();
  try {
    const pending = readQoderUsage({ getUsageInfo, accountInfo: () => new Promise(() => {}) });
    await vi.advanceTimersByTimeAsync(2001);
    expect(await pending).toEqual(anonymous);
  } finally { vi.useRealTimers(); }
});

it('reads context occupancy from a live Qoder conversation', () => {
  expect(qoderContext({ contextWindow: { usedPercentage: 23.4 } })).toEqual({ contextPercent: 23.4 });
  expect(qoderContext({})).toBeUndefined();
});
