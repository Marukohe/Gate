import type { ScheduleSettings } from './types.js';

const day = 24 * 60 * 60 * 1000;
const minute = 60_000;
type Timing = Pick<ScheduleSettings, 'time' | 'timeZone' | 'weekday' | 'intervalSeconds'>;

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

function calendarOccurrence({ time, timeZone, weekday }: Timing, reference: number, direction: 1 | -1) {
  const local = wallClock(timeZone);
  const [hour, minuteOfHour] = time.split(':').map(Number);
  const midnight = Math.floor(local(reference) / day) * day;
  for (let offset = 0; offset <= 14; offset++) {
    const start = midnight + offset * day * direction;
    if (weekday !== null && new Date(start).getUTCDay() !== weekday) continue;
    const wall = start + (hour * 60 + minuteOfHour) * minute;
    // A DST gap has no matching instant. For a repeated local time, only the first instant qualifies.
    const matching = [wall - day, wall + day].map((probe) => wall - (local(probe) - probe))
      .sort((a, b) => a - b).find((candidate) => local(candidate) === wall);
    if (matching !== undefined && (matching - reference) * direction > 0) return matching;
  }
  throw new Error('No upcoming occurrence for this schedule.');
}

export function nextScheduledRun(settings: Timing, after: number, anchor = after) {
  if (!settings.intervalSeconds) return calendarOccurrence(settings, after, 1);
  const interval = settings.intervalSeconds * 1000;
  return anchor + (Math.floor((after - anchor) / interval) + 1) * interval;
}

export function previousScheduledRun(settings: Timing, nextRunAt: number) {
  return settings.intervalSeconds ? nextRunAt - settings.intervalSeconds * 1000 : calendarOccurrence(settings, nextRunAt, -1);
}
