import type { Database } from './db.js';
import type { AgentService } from './agents/service.js';
import type { ScheduledPrompt, ScheduleSettings } from './types.js';

const day = 24 * 60 * 60 * 1000;
const minute = 60_000;

function wallClock(timeZone: string) {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone, calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23',
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric',
  });
  return (instant: number) => {
    const p = Object.fromEntries(format.formatToParts(instant).map(({ type, value }) => [type, Number(value)]));
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  };
}

export function nextScheduledRun({ time, timeZone, weekday, intervalSeconds }: Pick<ScheduleSettings, 'time' | 'timeZone' | 'weekday' | 'intervalSeconds'>,
  after: number, anchor = after) {
  if (intervalSeconds) {
    const interval = intervalSeconds * 1000;
    return anchor + (Math.floor((after - anchor) / interval) + 1) * interval;
  }
  const local = wallClock(timeZone);
  const [hour, minuteOfHour] = time.split(':').map(Number);
  const midnight = Math.floor(local(after) / day) * day;
  for (let offset = 0; offset <= 14; offset++) {
    const start = midnight + offset * day;
    if (weekday !== null && new Date(start).getUTCDay() !== weekday) continue;
    const wall = start + (hour * 60 + minuteOfHour) * minute;
    // A DST gap has no matching instant. For a repeated local time, only the first instant qualifies.
    const matching = [wall - day, wall + day].map((probe) => wall - (local(probe) - probe))
      .sort((a, b) => a - b).find((candidate) => local(candidate) === wall);
    if (matching !== undefined && matching > after) return matching;
  }
  throw new Error('No upcoming occurrence for this schedule.');
}

export function createScheduleRunner(db: Database, agents: Pick<AgentService, 'create' | 'input' | 'scheduledInput' | 'scheduleAvailability'>) {
  const active = new Set<string>();
  let closed = false;
  async function run(schedule: ScheduledPrompt & { nextRunAt: number }) {
    let sessionId = schedule.sessionId ?? (schedule.intervalSeconds ? schedule.lastSessionId : null);
    try {
      if (schedule.prompt.trimStart().startsWith('!')) throw new Error('Enter an AI prompt for scheduled execution.');
      if (schedule.sessionId) {
        db.schedules.record(schedule.id, schedule.nextRunAt, sessionId, 'submitting', null);
        const result = await agents.scheduledInput(schedule.serverId, schedule.sessionId, schedule.prompt);
        if (!closed) db.schedules.record(schedule.id, schedule.nextRunAt, sessionId, result === 'submitted' ? 'submitted' : 'skipped',
          result === 'busy' ? 'The session was busy.' : result === 'unavailable' ? 'The session could not accept a new turn.' : null);
        return;
      }
      if (sessionId) {
        const availability = await agents.scheduleAvailability(schedule.serverId, sessionId);
        if (closed) return;
        if (availability !== 'ready') {
          db.schedules.record(schedule.id, schedule.nextRunAt, sessionId, 'skipped', availability === 'busy'
            ? 'The previous run was still active.' : 'The previous run’s status was unavailable.');
          return;
        }
      }
      const session = await agents.create(schedule.serverId, schedule.cwd);
      if (closed) return;
      sessionId = session.id;
      db.schedules.record(schedule.id, schedule.nextRunAt, sessionId, 'submitting', null);
      await agents.input(schedule.serverId, sessionId, schedule.prompt);
      if (!closed) db.schedules.record(schedule.id, schedule.nextRunAt, sessionId, 'submitted', null);
    } catch (error) {
      if (!closed) db.schedules.record(schedule.id, schedule.nextRunAt, sessionId, 'failed', String((error as Error).message || error).slice(0, 1000));
    } finally { active.delete(schedule.id); }
  }
  return {
    async tick(now = Date.now()) {
      if (closed) return;
      const work: Promise<void>[] = [];
      for (const schedule of db.schedules.due(now)) {
        const following = nextScheduledRun(schedule, now, schedule.nextRunAt);
        const grace = schedule.intervalSeconds ? Math.min(minute, schedule.intervalSeconds * 1000) : minute;
        if (now - schedule.nextRunAt >= grace || active.has(schedule.id)) {
          db.schedules.advance(schedule.id, schedule.nextRunAt, following);
          continue;
        }
        // Claim the occurrence and persist its successor before any native write. Uncertain sends are never replayed.
        if (!db.schedules.claim(schedule.id, schedule.nextRunAt, following)) continue;
        active.add(schedule.id);
        work.push(run(schedule));
      }
      await Promise.all(work);
    },
    close() { closed = true; },
  };
}
