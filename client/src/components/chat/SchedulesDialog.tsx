import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { ChevronLeft, Ellipsis } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, Frame, Switch } from '@/components/ui/frame';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { SelectMenu } from '@/components/ui/select-menu';
import { api } from '@/lib/api';
import { connectionLabel, serverLabel, type ServerGroup } from '@/lib/server-groups';
import { findSession } from '@/lib/team-sessions';
import type { ScheduleSettings, ScheduledPrompt } from '@shared/types';

export type ScheduleTarget = Pick<ScheduledPrompt, 'serverId' | 'cwd' | 'prompt'> & { sessionId?: string; sessionName?: string };
type Editor = ScheduleSettings & {
  serverId: string; sessionId?: string | null; sessionName?: string; id?: string; enabled: boolean;
  interval?: { amount: string; unit: IntervalUnit };
};
type ScheduleList = { schedules: ScheduledPrompt[]; unavailable: string[] };
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const repeats = [{ value: 'interval', label: 'Interval' }, { value: '', label: 'Every day' },
  ...weekdays.map((label, index) => ({ value: String(index), label }))];
const units = { second: 1, minute: 60, hour: 3600 };
type IntervalUnit = keyof typeof units;
const intervalUnits = [{ value: 'second', label: 'Seconds' }, { value: 'minute', label: 'Minutes' }, { value: 'hour', label: 'Hours' }];

function intervalFields(seconds: number) {
  const unit: IntervalUnit = seconds % units.hour === 0 ? 'hour' : seconds % units.minute === 0 ? 'minute' : 'second';
  return { amount: String(seconds / units[unit]), unit };
}

function schedulePath({ serverId, sessionId, id }: { serverId: string; sessionId?: string | null; id?: string }) {
  const base = `/servers/${encodeURIComponent(serverId)}`;
  if (id) return `${base}/schedules/${encodeURIComponent(id)}`;
  return sessionId ? `${base}/sessions/${encodeURIComponent(sessionId)}/schedules` : `${base}/schedules`;
}

/** The time alone while it is today, otherwise the day. */
function shortTime(instant: number, timeZone: string) {
  const day = (at: number) => new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(at);
  return new Intl.DateTimeFormat(undefined, day(instant) === day(Date.now()) ? { timeZone, hour: 'numeric', minute: '2-digit' } : { timeZone, month: 'short', day: 'numeric' }).format(instant);
}

const fullTime = (instant: number, timeZone: string) => new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: 'medium', timeStyle: 'medium' }).format(instant);

function timeLeft(ms: number) {
  const seconds = Math.ceil(ms / 1000);
  if (seconds <= 0) return 'due now';
  const parts = [[Math.floor(seconds / 86400), 'd'], [Math.floor(seconds / 3600) % 24, 'h'],
    [Math.floor(seconds / 60) % 60, 'm'], [seconds % 60, 's']];
  return `in ${parts.filter(([value]) => value).slice(0, 2).map(([value, unit]) => `${value}${unit}`).join(' ')}`;
}

/** Counts down on its own, so a second passing draws no other part of the list. */
function NextRun({ at }: { at: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  return timeLeft(at - now);
}

const keyOf = ({ serverId, id }: ScheduledPrompt) => JSON.stringify([serverId, id]);
const sameScheduleConfig = (a: ScheduledPrompt, b: ScheduledPrompt) =>
  a.prompt === b.prompt &&
  a.cwd === b.cwd &&
  a.time === b.time &&
  a.timeZone === b.timeZone &&
  a.weekday === b.weekday &&
  a.intervalSeconds === b.intervalSeconds &&
  a.sessionId === b.sessionId &&
  (a.nextRunAt !== null) === (b.nextRunAt !== null);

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
  // What was asked of a row and why it failed. A switch shows its new state at once and goes back when the request fails.
  // Each request carries the whole schedule, so a row takes nothing else until its request has ended.
  const [pending, setPending] = useState<Record<string, 'on' | 'off' | 'delete' | undefined>>({});
  const [problems, setProblems] = useState<Record<string, string | undefined>>({});
  const running = useRef(new Set<string>());
  const [menu, setMenu] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<ScheduledPrompt | null>(null);
  const [deletingNow, setDeletingNow] = useState(false);
  const menuTriggers = useRef(new Map<string, HTMLButtonElement | null>());
  // Counts what was saved here, to tell which reads began before it.
  const writes = useRef(0);
  const [revision, setRevision] = useState(0);
  const fields = useId();
  const editing = !!editor;
  const owners = new Map(groups.flatMap(group => group.connections.map(connection =>
    [connection.id, `${serverLabel(group)} · ${connectionLabel(connection, group.connections)}`] as const)));
  // Schedules of team sessions keep their names, but the way into such a session is its team.
  const connections = groups.flatMap(group => group.connections);
  const sessionOf = (serverId: string, threadId: string) => findSession(connections, { serverId, threadId });
  const unavailableOwner = (schedule: ScheduledPrompt, unavailable: string[]) => {
    if (!unavailable.length) return false;
    const missing = new Set(unavailable);
    const connection = connections.find((entry) => entry.id === schedule.serverId);
    if (!connection) return true;
    return Boolean((connection.gatewayName && missing.has(connection.gatewayName)) || missing.has(connection.name));
  };
  const mergeScheduleList = (prev: ScheduleList | null, next: ScheduleList): ScheduleList => {
    if (!prev || !next.unavailable.length) return next;
    const seen = new Set(next.schedules.map(keyOf));
    const kept = prev.schedules.filter((row) => !seen.has(keyOf(row)) && unavailableOwner(row, next.unavailable));
    return kept.length ? { ...next, schedules: [...next.schedules, ...kept] } : next;
  };
  const mergeLatest = useEffectEvent(mergeScheduleList);

  useEffect(() => {
    if (editing) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      let delay = 5_000;
      const before = writes.current;
      try {
        const data = await api<ScheduleList>('/schedules', { signal: controller.signal });
        if (controller.signal.aborted || before !== writes.current) return;
        setList((prev) => mergeLatest(prev, data)); setLoadError('');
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

  function send(path: string, method: string, body: ScheduleSettings & { enabled: boolean }) {
    // An older peer must reject an interval instead of silently treating it as daily.
    return api<ScheduledPrompt>(path, { method, body: JSON.stringify(body.intervalSeconds ? { ...body, time: undefined } : body) });
  }

  /** Shows what Gate answered at once, or takes a deleted row out. The next read follows. */
  function adopt(serverId: string, id: string, saved: ScheduledPrompt | null) {
    writes.current++;
    // Another Gate answers with its own name for the server.
    const entry = saved && { ...saved, serverId };
    setList(list => list && { ...list, schedules: list.schedules.some(row => row.serverId === serverId && row.id === id)
      ? list.schedules.flatMap(row => row.serverId !== serverId || row.id !== id ? [row] : entry ? [entry] : []) : [...list.schedules, ...entry ? [entry] : []] });
    setRevision(value => value + 1);
  }

  async function save(editor: Editor) {
    if (busy) return;
    const { interval, ...settings } = editor;
    setBusy(true); setError('');
    try {
      const saved = await send(schedulePath(editor), editor.id ? 'PUT' : 'POST', { ...settings, intervalSeconds: interval ? Number(interval.amount) * units[interval.unit] : null });
      adopt(editor.serverId, saved.id, saved); setEditor(null);
    } catch (error) {
      setError((error as Error).message);
      // It may have been saved all the same. Only a new read can tell.
      setList(null);
    }
    finally { setBusy(false); }
  }

  async function change(schedule: ScheduledPrompt, action: 'on' | 'off') {
    const key = keyOf(schedule);
    if (running.current.has(key)) return;
    running.current.add(key);
    setPending(rows => ({ ...rows, [key]: action }));
    setProblems(rows => ({ ...rows, [key]: undefined }));
    try {
      const saved = await send(schedulePath(schedule), 'PUT', { ...schedule, enabled: action === 'on' });
      adopt(schedule.serverId, schedule.id, saved);
    } catch (error) { setProblems(rows => ({ ...rows, [key]: (error as Error).message })); }
    finally {
      running.current.delete(key);
      setPending(rows => ({ ...rows, [key]: undefined }));
    }
  }

  async function removeSchedule(schedule: ScheduledPrompt) {
    const key = keyOf(schedule);
    if (running.current.has(key)) throw new Error('Another action is already running for this schedule.');
    running.current.add(key);
    setDeletingNow(true);
    setPending(rows => ({ ...rows, [key]: 'delete' }));
    setProblems(rows => ({ ...rows, [key]: undefined }));
    try {
      let fresh: ScheduleList;
      try {
        fresh = await api<ScheduleList>('/schedules', { cache: 'no-store' });
      } catch (readError) {
        throw new Error(`Could not verify this schedule, so nothing was deleted. ${(readError as Error).message}`);
      }
      setList((prev) => mergeScheduleList(prev, fresh));
      const latest = fresh.schedules.find((row) => row.serverId === schedule.serverId && row.id === schedule.id);
      if (!latest) {
        if (unavailableOwner(schedule, fresh.unavailable)) {
          throw new Error(`Could not reach ${fresh.unavailable.join(', ')} to verify this schedule, so nothing was deleted.`);
        }
        throw new Error('This schedule was already removed.');
      }
      if (!sameScheduleConfig(schedule, latest)) {
        throw new Error('This schedule changed while this dialog was open. Cancel and review the updated schedule before deleting.');
      }
      await api(schedulePath(schedule), { method: 'DELETE' });
      adopt(schedule.serverId, schedule.id, null);
    } finally {
      running.current.delete(key);
      setDeletingNow(false);
      setPending(rows => ({ ...rows, [key]: undefined }));
    }
  }

  const back = () => { if (editor?.id) { setEditor(null); setError(''); } else onClose(); };
  return <Frame title={editor ? editor.id ? 'Edit schedule' : 'Schedule prompt' : 'Scheduled prompts'}
    note={editor && (owners.get(editor.serverId) ?? 'Tool connection')} view={editor ? 'editor' : 'list'} error={error} busy={busy || Object.values(pending).some(Boolean)} onClose={onClose}
    footer={editor && <>
      <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={back}>{editor.id && <ChevronLeft />}{editor.id ? 'Back' : 'Cancel'}</Button>
      <Button type="submit" size="sm" form={`${fields}-form`} disabled={busy || !editor.prompt.trim()}>{busy ? 'Saving…' : 'Save'}</Button>
    </>}>
      {editor ? <form id={`${fields}-form`} onSubmit={(event) => {
        event.preventDefault();
        void save(editor);
      }}>
        <div className="form-field">
          <label htmlFor={`${fields}-prompt`}>Prompt</label>
          <Textarea id={`${fields}-prompt`} rows={4} maxLength={200_000} className="max-h-44 min-h-24" required value={editor.prompt} disabled={busy}
            onChange={(event) => setEditor({ ...editor, prompt: event.target.value })} />
        </div>
        <div className="field-pair">
          <div className="form-field">
            <label htmlFor={`${fields}-repeat`}>Repeat</label>
            <SelectMenu id={`${fields}-repeat`} value={editor.interval ? 'interval' : String(editor.weekday ?? '')} disabled={busy} options={repeats}
              onValueChange={(value) => {
                if (value === 'interval') setEditor({ ...editor, interval: { amount: '1', unit: 'minute' } });
                else setEditor({ ...editor, interval: undefined, weekday: value === '' ? null : Number(value) });
              }} />
          </div>
          {editor.interval ? <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)] gap-2">
            <div className="form-field">
              <label htmlFor={`${fields}-amount`}>Every</label>
              <Input id={`${fields}-amount`} type="number" min={1} step={1} required value={editor.interval.amount} disabled={busy}
                onChange={(event) => setEditor({ ...editor, interval: { ...editor.interval!, amount: event.target.value } })} />
            </div>
            <div className="form-field">
              <label htmlFor={`${fields}-unit`}>Unit</label>
              <SelectMenu id={`${fields}-unit`} value={editor.interval.unit} disabled={busy} options={intervalUnits}
                onValueChange={(value) => setEditor({ ...editor, interval: { ...editor.interval!, unit: value as IntervalUnit } })} />
            </div>
          </div> : <div className="form-field">
            <label htmlFor={`${fields}-time`}>Time</label>
            <Input id={`${fields}-time`} type="time" className="max-w-full appearance-none sm:appearance-auto" required value={editor.time} disabled={busy}
              onChange={(event) => setEditor({ ...editor, time: event.target.value })} />
          </div>}
        </div>
        <dl className="pop-facts">
          <dt>Runs in</dt><dd>{editor.sessionId ? editor.sessionName ?? sessionOf(editor.serverId, editor.sessionId)?.name ?? 'Current session' : 'A new session each time'}</dd>
          <dt>Folder</dt><dd>{editor.cwd}</dd>
          {!editor.interval && <><dt>Time zone</dt><dd>{editor.timeZone}</dd></>}
        </dl>
        {(editor.sessionId || editor.interval) && <p className="field-help">{editor.sessionId ? 'Times are skipped while this session is busy.' : 'Times are skipped while a run is active.'}</p>}
      </form> : <>
        {loadError && <p role="status" className="field-help py-2">{loadError}</p>}
        {!list && !loadError && <p role="status" className="field-help py-6 text-center">Loading schedules…</p>}
        {!!list?.unavailable.length && <p role="status" className="field-help py-2">
          Could not load schedules from {list.unavailable.join(', ')}.
        </p>}
        {list && !list.schedules.length && !list.unavailable.length && <div className="gate-none"><h3>No scheduled prompts</h3>
          <p>Use the calendar button in a conversation’s message box to send a prompt later or repeat it.</p></div>}
        {!!list?.schedules.length && <ul className="gate-rows">
          {list.schedules.map((schedule) => {
            const key = keyOf(schedule), problem = problems[key];
            const waiting = pending[key];
            const enabled = waiting && waiting !== 'delete' ? waiting === 'on' : schedule.nextRunAt !== null;
            const interval = schedule.intervalSeconds ? intervalFields(schedule.intervalSeconds) : null;
            const cadence = interval ? interval.amount === '1' ? `Every ${interval.unit}` : `Every ${interval.amount} ${interval.unit}s`
              : `${schedule.weekday === null ? 'Every day' : weekdays[schedule.weekday]} at ${schedule.time}`;
            const targetSession = schedule.sessionId ?? schedule.lastSessionId;
            const target = schedule.sessionId ? sessionOf(schedule.serverId, schedule.sessionId)?.name ?? 'Existing session' : 'New session each time';
            const title = schedule.prompt.split('\n')[0];
            const last = schedule.lastRunAt === null ? null : shortTime(schedule.lastRunAt, schedule.timeZone);
            const failed = schedule.lastStatus === 'failed';
            const sent = !last || failed ? '' : ` · ${schedule.lastStatus === 'submitted' ? `last sent ${last}`
              : schedule.lastStatus === 'skipped' ? `skipped ${last}, ${/busy|active/i.test(schedule.lastError ?? '') ? 'busy' : 'unavailable'}` : `sent ${last}, not confirmed`}`;
            const details = [owners.get(schedule.serverId) ?? 'Tool connection', schedule.cwd,
              schedule.lastRunAt !== null && fullTime(schedule.lastRunAt, schedule.timeZone), !failed && schedule.lastError].filter(Boolean).join(' · ');
            const edit = () => { setError(''); setProblems({}); setEditor({ ...schedule, enabled, interval: interval ?? undefined }); };
            return <li key={key} className="gate-row" data-off={enabled ? undefined : ''}>
              <div className="gate-row-main">
                <p className="gate-row-name" title={schedule.prompt}>{title}</p>
                <p className="gate-row-note" title={schedule.timeZone}>{cadence}{!enabled ? ' · paused' : schedule.nextRunAt !== null && <> · <NextRun at={schedule.nextRunAt} /></>}</p>
                <p className="gate-row-note" title={details}>{target}{sent}</p>
                {failed && <p className="gate-row-note" data-bad="">{last} · {schedule.lastError || 'Submission failed or unconfirmed'}</p>}
                {problem && <p role="alert" className="gate-row-note" data-bad="">{problem}</p>}
              </div>
              <div className="gate-row-actions">
                <Switch checked={enabled} aria-label={title} title={enabled ? 'Pause' : 'Resume'} aria-disabled={!!waiting}
                  onClick={() => void change(schedule, enabled ? 'off' : 'on')} />
                <Menu open={menu === key} onOpenChange={(open) => setMenu(open && !running.current.has(key) ? key : null)}>
                  <MenuTrigger asChild><Button ref={(node) => { menuTriggers.current.set(key, node); }} size="icon-sm" variant="ghost" aria-disabled={!!waiting} className="pointer-coarse:size-11" aria-label={`More for ${title}`} title="More"><Ellipsis /></Button></MenuTrigger>
                  <MenuContent align="end">
                    {targetSession && !sessionOf(schedule.serverId, targetSession)?.teamId && <MenuItem onSelect={() => onOpenSession(schedule.serverId, targetSession)}>{schedule.sessionId ? 'Open session' : 'Open last session'}</MenuItem>}
                    <MenuItem onSelect={edit}>Edit</MenuItem>
                    <MenuSeparator />
                    <MenuItem className="danger" onSelect={() => setDeleting(schedule)}>Delete</MenuItem>
                  </MenuContent></Menu>
              </div>
            </li>;
          })}
        </ul>}
      </>}
      <ConfirmDialog open={!!deleting} title="Delete this schedule?"
        body={deleting ? `“${deleting.prompt.split('\n')[0]}” will stop running automatically. Past sessions stay.` : ''}
        confirmLabel="Delete" pendingLabel="Deleting…"
        staleReason={(() => {
          if (!deleting || deletingNow) return undefined;
          const key = keyOf(deleting);
          if (pending[key]) return 'Another action is already running for this schedule.';
          if (!list || loadError) return undefined;
          const latest = list.schedules.find((row) => row.serverId === deleting.serverId && row.id === deleting.id);
          if (!latest) {
            if (unavailableOwner(deleting, list.unavailable)) return undefined;
            return 'This schedule was already removed.';
          }
          if (!sameScheduleConfig(deleting, latest)) return 'This schedule changed while this dialog was open. Cancel and review the updated schedule before deleting.';
          return undefined;
        })()}
        returnTo={() => deleting ? menuTriggers.current.get(keyOf(deleting)) : null}
        onClose={() => setDeleting(null)}
        onConfirm={async () => {
          if (!deleting) return;
          await removeSchedule(deleting);
        }} />
  </Frame>;
}
