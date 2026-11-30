import { useEffect, useId, useMemo, useState, type ComponentProps } from 'react';
import { ChevronDown } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { api } from '@/lib/api';
import { connectionLabel, serverLabel, type ServerGroup } from '@/lib/server-groups';
import { previousScheduledRun } from '../../../../server/src/schedule-timing';
import type { ScheduleSettings, ScheduledPrompt } from '../../../../server/src/types';

export type ScheduleTarget = Pick<ScheduledPrompt, 'serverId' | 'cwd' | 'prompt'> & { sessionId?: string; sessionName?: string };
type Editor = ScheduleSettings & {
  serverId: string; sessionId?: string | null; sessionName?: string; id?: string; enabled: boolean;
  interval?: { amount: string; unit: IntervalUnit };
};
type ScheduleList = { schedules: ScheduledPrompt[]; unavailable: string[] };
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const units = { second: 1, minute: 60, hour: 3600 };
type IntervalUnit = keyof typeof units;

function intervalFields(seconds: number) {
  const unit: IntervalUnit = seconds % units.hour === 0 ? 'hour' : seconds % units.minute === 0 ? 'minute' : 'second';
  return { amount: String(seconds / units[unit]), unit };
}

function ScheduleSelect(props: ComponentProps<'select'>) {
  return <span className="relative min-w-0">
    <select {...props} className="h-9 w-full min-w-0 appearance-none truncate rounded-md border bg-background pl-2.5 pr-9 outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60" />
    <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
  </span>;
}

function schedulePath({ serverId, sessionId, id }: { serverId: string; sessionId?: string | null; id?: string }) {
  const base = `/servers/${encodeURIComponent(serverId)}`;
  if (id) return `${base}/schedules/${encodeURIComponent(id)}`;
  return sessionId ? `${base}/sessions/${encodeURIComponent(sessionId)}/schedules` : `${base}/schedules`;
}

function dateTime(instant: number, timeZone: string, seconds: boolean) {
  return new Intl.DateTimeFormat(undefined, { timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
    second: seconds ? '2-digit' : undefined }).format(instant);
}

function timeLeft(ms: number) {
  const seconds = Math.ceil(ms / 1000);
  if (seconds <= 0) return 'Due';
  const parts = [[Math.floor(seconds / 86400), 'd'], [Math.floor(seconds / 3600) % 24, 'h'],
    [Math.floor(seconds / 60) % 60, 'm'], [seconds % 60, 's']];
  return `${parts.filter(([value]) => value).slice(0, 2).map(([value, unit]) => `${value}${unit}`).join(' ')} left`;
}

function ScheduleProgress({ nextRunAt, time, timeZone, weekday, intervalSeconds }: ScheduleSettings & { nextRunAt: number }) {
  const [now, setNow] = useState(Date.now);
  const start = useMemo(() => previousScheduledRun({ time, timeZone, weekday, intervalSeconds }, nextRunAt),
    [time, timeZone, weekday, intervalSeconds, nextRunAt]);
  const tickRate = intervalSeconds && intervalSeconds < 5 ? 125 : 250;
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), tickRate);
    return () => clearInterval(timer);
  }, [tickRate]);

  const remaining = timeLeft(nextRunAt - now);
  const percent = 100 * Math.min(1, Math.max(0, (now - start) / (nextRunAt - start)));
  return <div className="flex items-center gap-2">
    <div role="progressbar" aria-label="Time until next run" aria-valuemin={0} aria-valuemax={100}
      aria-valuenow={Math.floor(percent)} aria-valuetext={remaining}
      className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
      <div className="h-full rounded-full bg-primary/70" style={{ width: `${percent}%` }} />
    </div>
    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{remaining}</span>
  </div>;
}

export function SchedulesDialog({ initial, groups, onClose, onOpenSession }: {
  initial: ScheduleTarget | null; groups: ServerGroup[]; onClose: () => void;
  onOpenSession: (serverId: string, sessionId: string) => void;
}) {
  const [editor, setEditor] = useState<Editor | null>(() => initial ? {
    ...initial, time: '09:00', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', weekday: null, enabled: true,
  } : null);
  const [list, setList] = useState<ScheduleList | null>(null);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const fields = useId();
  const editing = !!editor;
  const owners = new Map(groups.flatMap(group => group.connections.map(connection =>
    [connection.id, `${serverLabel(group)} · ${connectionLabel(connection, group.connections)}`] as const)));
  const sessions = groups.flatMap(group => group.sessions);
  const sessionName = (serverId: string, sessionId: string) => sessions.find(session => session.connectionId === serverId && session.id === sessionId)?.name;

  useEffect(() => {
    if (editing) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      let delay = 5_000;
      try {
        const data = await api<ScheduleList>('/schedules', { signal: controller.signal });
        if (controller.signal.aborted) return;
        setList(data); setLoadError('');
        const now = Date.now();
        for (const { nextRunAt } of data.schedules) {
          if (nextRunAt !== null) delay = Math.min(delay, Math.max(1_000, nextRunAt - now + 500));
        }
      } catch (error) { if (!controller.signal.aborted) setLoadError((error as Error).message); }
      if (!controller.signal.aborted) timer = setTimeout(() => void load(), delay);
    };
    void load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [editing, revision]);

  async function change(path: string, method: string, body?: ScheduleSettings & { enabled: boolean }) {
    if (busy) return;
    setBusy(true); setError('');
    try {
      // An older peer must reject an interval instead of silently treating it as daily.
      const payload = body?.intervalSeconds ? { ...body, time: undefined } : body;
      await api(path, { method, body: payload && JSON.stringify(payload) });
      setRevision(value => value + 1); setEditor(null);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] grid-cols-1 overflow-y-auto p-4 sm:p-6" showCloseButton={!busy}>
      <DialogHeader className="pr-6">
        <DialogTitle>{editor ? editor.id ? 'Edit schedule' : 'Schedule prompt' : 'Scheduled prompts'}</DialogTitle>
        <DialogDescription>{editor ? owners.get(editor.serverId) ?? 'Tool connection' : 'Use the calendar beside a conversation’s message input to schedule a prompt.'}</DialogDescription>
      </DialogHeader>
      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      {editor ? <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault();
        const { interval, ...settings } = editor;
        const intervalSeconds = interval ? Number(interval.amount) * units[interval.unit] : null;
        void change(schedulePath(editor), editor.id ? 'PUT' : 'POST', { ...settings, intervalSeconds });
      }}>
        <p className="break-all text-xs text-muted-foreground">{editor.cwd}</p>
        {editor.sessionId && <p className="break-words text-sm font-medium">
          {editor.sessionName ?? sessionName(editor.serverId, editor.sessionId) ?? 'Current session'}
        </p>}
        <div className="form-field">
          <label htmlFor={`${fields}-prompt`}>Prompt</label>
          <Textarea id={`${fields}-prompt`} rows={4} maxLength={200_000} className="max-h-44 min-h-24" required value={editor.prompt} disabled={busy}
            onChange={(event) => setEditor({ ...editor, prompt: event.target.value })} />
        </div>
        <div className={`grid grid-cols-1 gap-3 ${editor.interval ? '' : 'sm:grid-cols-2'}`}>
          <div className="form-field">
            <label htmlFor={`${fields}-repeat`}>Repeat</label>
            <ScheduleSelect id={`${fields}-repeat`} value={editor.interval ? 'interval' : editor.weekday ?? ''} disabled={busy}
              onChange={(event) => {
                const value = event.target.value;
                if (value === 'interval') setEditor({ ...editor, interval: { amount: '1', unit: 'minute' } });
                else setEditor({ ...editor, interval: undefined, weekday: value === '' ? null : Number(value) });
              }}>
              <option value="interval">Interval</option>
              <option value="">Every day</option>
              {weekdays.map((day, index) => <option key={day} value={index}>{day}</option>)}
            </ScheduleSelect>
          </div>
          {editor.interval ? <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] gap-3">
            <div className="form-field">
              <label htmlFor={`${fields}-amount`}>Every</label>
              <Input id={`${fields}-amount`} type="number" min={1} step={1} required value={editor.interval.amount} disabled={busy}
                onChange={(event) => setEditor({ ...editor, interval: { ...editor.interval!, amount: event.target.value } })} />
            </div>
            <div className="form-field">
              <label htmlFor={`${fields}-unit`}>Unit</label>
              <ScheduleSelect id={`${fields}-unit`} value={editor.interval.unit} disabled={busy}
                onChange={(event) => setEditor({ ...editor, interval: { ...editor.interval!, unit: event.target.value as IntervalUnit } })}>
                <option value="second">Seconds</option>
                <option value="minute">Minutes</option>
                <option value="hour">Hours</option>
              </ScheduleSelect>
            </div>
          </div> : <div className="form-field">
            <label htmlFor={`${fields}-time`}>Time</label>
            <Input id={`${fields}-time`} type="time" className="max-w-full appearance-none sm:appearance-auto" required value={editor.time} disabled={busy}
              onChange={(event) => setEditor({ ...editor, time: event.target.value })} />
          </div>}
        </div>
        <p className="text-xs text-muted-foreground">{!editor.interval && `Times use ${editor.timeZone}. `}{editor.sessionId
          ? 'Runs in this session and skips times when it is busy.' : editor.interval
            ? 'Each run opens a new session. While a run is active, scheduled times are skipped.' : 'Each run opens a new session.'}</p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" disabled={busy} onClick={() => {
            if (editor.id) { setEditor(null); setError(''); } else onClose();
          }}>Cancel</Button>
          <Button type="submit" disabled={busy || !editor.prompt.trim()}>{busy ? 'Saving…' : 'Save schedule'}</Button>
        </div>
      </form> : <>
        {loadError && <p role="status" className="break-words text-xs text-muted-foreground">{loadError}</p>}
        {!list && !loadError && <p role="status" className="text-sm text-muted-foreground">Loading schedules…</p>}
        {!!list?.unavailable.length && <p role="status" className="break-words text-xs text-muted-foreground">
          Could not load schedules from {list.unavailable.join(', ')}.
        </p>}
        {list && !list.schedules.length && <p className="text-sm text-muted-foreground">No scheduled prompts.</p>}
        {!!list?.schedules.length && <ul className="space-y-2">
          {list.schedules.map((schedule) => {
            const enabled = schedule.nextRunAt !== null;
            const interval = schedule.intervalSeconds ? intervalFields(schedule.intervalSeconds) : null;
            const cadence = interval ? `Every ${interval.amount} ${interval.unit}${interval.amount === '1' ? '' : 's'}`
              : `${schedule.weekday === null ? 'Every day' : `Every ${weekdays[schedule.weekday]}`} at ${schedule.time} · ${schedule.timeZone}`;
            const targetSession = schedule.sessionId ?? schedule.lastSessionId;
            return <li key={JSON.stringify([schedule.serverId, schedule.id])} className="space-y-2 rounded-lg border p-3">
              <div className="min-w-0 space-y-1">
                <p className="truncate text-sm font-medium" title={schedule.prompt}>{schedule.prompt.split('\n')[0]}</p>
                <p className="truncate text-xs text-muted-foreground" title={schedule.cwd}>{owners.get(schedule.serverId) ?? 'Tool connection'} · {schedule.cwd}</p>
                <p className="truncate text-xs text-muted-foreground">{schedule.sessionId
                  ? sessionName(schedule.serverId, schedule.sessionId) ?? 'Existing session' : 'New session each run'}</p>
                <p className="text-xs">{cadence}</p>
                <p className="text-xs text-muted-foreground">{schedule.nextRunAt === null ? 'Paused' : `Next run ${dateTime(schedule.nextRunAt, schedule.timeZone, !!interval)}`}</p>
                {schedule.nextRunAt !== null && <ScheduleProgress {...schedule} nextRunAt={schedule.nextRunAt} />}
                {schedule.lastRunAt !== null && <p className="text-xs text-muted-foreground">
                  {dateTime(schedule.lastRunAt, schedule.timeZone, !!interval)} · {schedule.lastStatus === 'submitted' ? 'Sent to agent'
                    : schedule.lastStatus === 'skipped' ? 'Skipped'
                      : schedule.lastStatus === 'failed' ? 'Submission failed or unconfirmed' : 'Awaiting confirmation'}
                </p>}
                {schedule.lastError && <p className={`break-words text-xs ${schedule.lastStatus === 'skipped' ? 'text-muted-foreground' : 'text-destructive'}`}>{schedule.lastError}</p>}
              </div>
              <div className="flex flex-wrap gap-1">
                {targetSession && <Button size="xs" variant="outline" disabled={busy}
                  onClick={() => onOpenSession(schedule.serverId, targetSession)}>{schedule.sessionId ? 'Open session' : 'Open last session'}</Button>}
                <Button size="xs" variant="ghost" disabled={busy} onClick={() => {
                  setError(''); setEditor({ ...schedule, enabled, interval: interval ?? undefined });
                }}>Edit</Button>
                <Button size="xs" variant="ghost" disabled={busy}
                  onClick={() => void change(schedulePath(schedule), 'PUT', { ...schedule, enabled: !enabled })}>{enabled ? 'Pause' : 'Resume'}</Button>
                <Button size="xs" variant="ghost" disabled={busy} onClick={() => {
                  if (window.confirm('Delete this schedule?')) void change(schedulePath(schedule), 'DELETE');
                }}>Delete</Button>
              </div>
            </li>;
          })}
        </ul>}
      </>}
    </DialogContent>
  </Dialog>;
}
