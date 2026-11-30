import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';
import { createDb } from '../db.js';
import { createScheduleRunner } from '../schedules.js';
import { nextScheduledRun, previousScheduledRun } from '../schedule-timing.js';

const instant = (iso: string) => Date.parse(iso);
const due = instant('2026-11-29T01:00:00Z');
const settings = { cwd: '/repo', prompt: 'Summarize the current changes.', time: '09:00', timeZone: 'Asia/Shanghai', weekday: null };
const connection = { name: 'Test', host: 'localhost', username: 'user', port: 22, authType: 'privateKey' as const };

it('uses the scheduled wall clock, skips nonexistent times and runs a repeated hour once', () => {
  expect(nextScheduledRun(settings, due - 1)).toBe(due);
  expect(nextScheduledRun(settings, due)).toBe(instant('2026-11-30T01:00:00Z'));
  expect(nextScheduledRun({ ...settings, weekday: 0 }, due)).toBe(instant('2026-12-06T01:00:00Z'));
  const eastern = { timeZone: 'America/New_York', weekday: 0 };
  expect(nextScheduledRun({ ...eastern, time: '02:30' }, instant('2026-03-08T05:00:00Z'))).toBe(instant('2026-03-15T06:30:00Z'));
  const repeated = { ...eastern, time: '01:30' };
  expect(nextScheduledRun(repeated, instant('2026-11-01T04:00:00Z'))).toBe(instant('2026-11-01T05:30:00Z'));
  expect(nextScheduledRun(repeated, instant('2026-11-01T05:30:00Z'))).toBe(instant('2026-11-08T06:30:00Z'));
  expect(previousScheduledRun(repeated, instant('2026-11-08T06:30:00Z'))).toBe(instant('2026-11-01T05:30:00Z'));
  expect(previousScheduledRun({ ...eastern, time: '02:30' }, instant('2026-03-15T06:30:00Z'))).toBe(instant('2026-03-01T07:30:00Z'));
  expect(previousScheduledRun({ ...settings, intervalSeconds: 60 }, due)).toBe(due - 60_000);
});

it('claims one occurrence before dispatch, persists the original session on failure, and does not replay on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-schedule-'));
  const file = join(dir, 'gate.db');
  let db = createDb(file);
  try {
    const server = db.createServer(connection);
    const entry = db.schedules.create(server.id, settings, due);
    const session = { id: 'native', name: 'Task', cwd: settings.cwd, state: 'idle' as const, preview: '', updatedAt: due, canInput: true };
    const agents = { create: vi.fn().mockResolvedValue(session), input: vi.fn().mockRejectedValue(new Error('RPC timed out')),
      scheduledInput: vi.fn(), scheduleAvailability: vi.fn() };
    const first = createScheduleRunner(db, agents);
    const second = createScheduleRunner(db, agents);
    await Promise.all([first.tick(due), second.tick(due), first.tick(due)]);
    expect(agents.create).toHaveBeenCalledExactlyOnceWith(server.id, settings.cwd);
    expect(agents.input).toHaveBeenCalledExactlyOnceWith(server.id, session.id, settings.prompt);
    expect(db.schedules.get(server.id, entry.id)).toMatchObject({ nextRunAt: instant('2026-11-30T01:00:00Z'),
      lastRunAt: due, lastSessionId: session.id, lastStatus: 'failed', lastError: 'RPC timed out' });
    first.close(); second.close(); db.close(); db = createDb(file);
    await createScheduleRunner(db, agents).tick(due + 10_000);
    expect(agents.input).toHaveBeenCalledTimes(1);
    expect(db.schedules.get(server.id, entry.id)?.lastSessionId).toBe(session.id);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

it('skips stale and paused runs and submits only the upcoming scheduled prompt', async () => {
  const db = createDb(':memory:');
  try {
    const server = db.createServer({ ...connection, tool: 'agy' });
    const missed = db.schedules.create(server.id, settings, due - 60_000);
    const paused = db.schedules.create(server.id, settings, due);
    db.schedules.update(server.id, paused.id, settings, null);
    const current = db.schedules.create(server.id, settings, due);
    const agents = { create: vi.fn().mockResolvedValue({ id: 'native' }), input: vi.fn().mockResolvedValue({ turnId: 'turn' }),
      scheduledInput: vi.fn(), scheduleAvailability: vi.fn() };
    await createScheduleRunner(db, agents).tick(due + 1_000);
    expect(agents.input).toHaveBeenCalledExactlyOnceWith(server.id, 'native', settings.prompt);
    expect(db.schedules.get(server.id, current.id)).toMatchObject({ lastSessionId: 'native', lastStatus: 'submitted' });
    expect(db.schedules.get(server.id, missed.id)).toMatchObject({ nextRunAt: instant('2026-11-30T01:00:00Z'), lastRunAt: null });
    expect(db.schedules.get(server.id, paused.id)).toMatchObject({ nextRunAt: null, lastRunAt: null });
  } finally { db.close(); }
});

it('submits bound schedules to the existing session and records a busy occurrence as skipped', async () => {
  const db = createDb(':memory:');
  try {
    const server = db.createServer(connection);
    const entry = db.schedules.create(server.id, settings, due, 'existing');
    const agents = { create: vi.fn(), input: vi.fn(), scheduleAvailability: vi.fn(),
      scheduledInput: vi.fn().mockResolvedValueOnce('busy').mockResolvedValueOnce('submitted') };
    const runner = createScheduleRunner(db, agents);
    await runner.tick(due);
    expect(agents.scheduledInput).toHaveBeenCalledExactlyOnceWith(server.id, 'existing', settings.prompt);
    expect(db.schedules.get(server.id, entry.id)).toMatchObject({ sessionId: 'existing', lastSessionId: 'existing', lastStatus: 'skipped', lastError: 'The session was busy.' });
    await runner.tick(due + 5_000);
    expect(agents.scheduledInput).toHaveBeenCalledTimes(1);
    const following = db.schedules.get(server.id, entry.id)!.nextRunAt!;
    await runner.tick(following);
    expect(agents.scheduledInput).toHaveBeenCalledTimes(2);
    expect(db.schedules.get(server.id, entry.id)).toMatchObject({ lastSessionId: 'existing', lastStatus: 'submitted', lastError: null });
    expect(agents.create).not.toHaveBeenCalled();
    expect(agents.input).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it('keeps interval occurrences on their original cadence and skips expired slots', async () => {
  const db = createDb(':memory:');
  try {
    const server = db.createServer(connection);
    const interval = { ...settings, intervalSeconds: 1 };
    expect(nextScheduledRun({ ...settings, intervalSeconds: 600 }, due)).toBe(due + 600_000);
    expect(nextScheduledRun({ ...settings, intervalSeconds: 3600 }, due)).toBe(due + 3_600_000);
    const schedule = db.schedules.create(server.id, interval, nextScheduledRun(interval, due), 'native');
    const agents = { create: vi.fn(), input: vi.fn(), scheduleAvailability: vi.fn(), scheduledInput: vi.fn().mockResolvedValue('submitted') };
    const runner = createScheduleRunner(db, agents);
    await runner.tick(due + 999);
    expect(agents.scheduledInput).not.toHaveBeenCalled();
    await runner.tick(due + 1_750);
    expect(db.schedules.get(server.id, schedule.id)).toMatchObject({ lastRunAt: due + 1_000, nextRunAt: due + 2_000 });
    await runner.tick(due + 5_250);
    expect(agents.scheduledInput).toHaveBeenCalledExactlyOnceWith(server.id, 'native', settings.prompt);
    expect(db.schedules.get(server.id, schedule.id)?.nextRunAt).toBe(due + 6_000);
    await runner.tick(due + 6_000);
    expect(agents.scheduledInput).toHaveBeenCalledTimes(2);
  } finally { db.close(); }
});

it('skips a fresh-session interval while the previous session is busy', async () => {
  const db = createDb(':memory:');
  try {
    const server = db.createServer(connection);
    const schedule = db.schedules.create(server.id, { ...settings, intervalSeconds: 1 }, due);
    const agents = { create: vi.fn().mockResolvedValueOnce({ id: 'first' }).mockResolvedValueOnce({ id: 'second' }),
      input: vi.fn(), scheduledInput: vi.fn(), scheduleAvailability: vi.fn().mockResolvedValueOnce('busy').mockResolvedValueOnce('ready') };
    const runner = createScheduleRunner(db, agents);
    await runner.tick(due);
    await runner.tick(due + 1_000);
    expect(agents.create).toHaveBeenCalledTimes(1);
    expect(db.schedules.get(server.id, schedule.id)).toMatchObject({ lastSessionId: 'first', lastStatus: 'skipped', nextRunAt: due + 2_000 });
    await runner.tick(due + 2_000);
    expect(agents.scheduleAvailability).toHaveBeenNthCalledWith(2, server.id, 'first');
    expect(agents.input).toHaveBeenNthCalledWith(2, server.id, 'second', settings.prompt);
    expect(db.schedules.get(server.id, schedule.id)).toMatchObject({ lastSessionId: 'second', lastStatus: 'submitted' });
  } finally { db.close(); }
});

it('upgrades saved schedules while keeping each existing schedule in new-session mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-schedule-migration-'));
  const file = join(dir, 'gate.db');
  try {
    const original = createDb(file);
    const server = original.createServer(connection);
    const entry = original.schedules.create(server.id, settings, due);
    original.close();
    const old = new BetterSqlite3(file);
    old.exec('ALTER TABLE scheduled_prompts DROP COLUMN sessionId');
    old.exec('ALTER TABLE scheduled_prompts DROP COLUMN intervalSeconds');
    old.close();
    const upgraded = createDb(file);
    try {
      expect(upgraded.schedules.get(server.id, entry.id)).toEqual(entry);
      expect(upgraded.schedules.create(server.id, settings, due, 'bound').sessionId).toBe('bound');
    } finally { upgraded.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
