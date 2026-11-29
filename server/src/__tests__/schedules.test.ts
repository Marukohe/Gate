import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createDb } from '../db.js';
import { createScheduleRunner, nextScheduledRun } from '../schedules.js';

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
});

it('claims one occurrence before dispatch, persists the original session on failure, and does not replay on restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-schedule-'));
  const file = join(dir, 'gate.db');
  let db = createDb(file);
  try {
    const server = db.createServer(connection);
    const entry = db.schedules.create(server.id, settings, due);
    const session = { id: 'native', name: 'Task', cwd: settings.cwd, state: 'idle' as const, preview: '', updatedAt: due, canInput: true };
    const agents = { create: vi.fn().mockResolvedValue(session), input: vi.fn().mockRejectedValue(new Error('RPC timed out')) };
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
    const agents = { create: vi.fn().mockResolvedValue({ id: 'native' }), input: vi.fn().mockResolvedValue({ turnId: 'turn' }) };
    await createScheduleRunner(db, agents).tick(due + 1_000);
    expect(agents.input).toHaveBeenCalledExactlyOnceWith(server.id, 'native', settings.prompt);
    expect(db.schedules.get(server.id, current.id)).toMatchObject({ lastSessionId: 'native', lastStatus: 'submitted' });
    expect(db.schedules.get(server.id, missed.id)).toMatchObject({ nextRunAt: instant('2026-11-30T01:00:00Z'), lastRunAt: null });
    expect(db.schedules.get(server.id, paused.id)).toMatchObject({ nextRunAt: null, lastRunAt: null });
  } finally { db.close(); }
});
