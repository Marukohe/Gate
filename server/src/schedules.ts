import type { Database } from './db.js';
import type { AgentService } from './agents/service.js';
import type { ScheduledPrompt } from './types.js';
import { nextScheduledRun } from './schedule-timing.js';

const minute = 60_000;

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
    get busy() { return active.size > 0; },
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
