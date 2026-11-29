import { useEffect, useId, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { api } from '@/lib/api';
import { connectionLabel, serverLabel, type ServerGroup } from '@/lib/server-groups';
import type { ScheduleSettings, ScheduledPrompt } from '../../../../server/src/types';

export type ScheduleTarget = Pick<ScheduledPrompt, 'serverId' | 'cwd' | 'prompt'> & { sessionId?: string; sessionName?: string };
type Editor = ScheduleSettings & { serverId: string; sessionId?: string | null; sessionName?: string; id?: string; enabled: boolean };
type ScheduleList = { schedules: ScheduledPrompt[]; unavailable: string[] };
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function schedulePath({ serverId, sessionId, id }: { serverId: string; sessionId?: string | null; id?: string }) {
  const base = `/servers/${encodeURIComponent(serverId)}`;
  if (id) return `${base}/schedules/${encodeURIComponent(id)}`;
  return sessionId ? `${base}/sessions/${encodeURIComponent(sessionId)}/schedules` : `${base}/schedules`;
}

function dateTime(instant: number, timeZone: string) {
  return new Intl.DateTimeFormat(undefined, { timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(instant);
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
    const load = () => void api<ScheduleList>('/schedules', { signal: controller.signal }).then((list) => {
      if (!controller.signal.aborted) { setList(list); setLoadError(''); }
    }).catch((error: Error) => { if (!controller.signal.aborted) setLoadError(error.message); });
    load();
    const timer = setInterval(load, 5_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [editing, revision]);

  async function change(path: string, method: string, body?: Editor) {
    if (busy) return;
    setBusy(true); setError('');
    try {
      await api(path, { method, body: body && JSON.stringify(body) });
      setRevision(value => value + 1); setEditor(null);
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(false); }
  }

  return <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto p-4 sm:p-6" showCloseButton={!busy}>
      <DialogHeader className="pr-6">
        <DialogTitle>{editor ? editor.id ? 'Edit schedule' : 'Schedule prompt' : 'Scheduled prompts'}</DialogTitle>
        <DialogDescription>{editor ? owners.get(editor.serverId) ?? 'Tool connection' : 'Use the calendar beside a conversation’s message input to schedule a prompt.'}</DialogDescription>
      </DialogHeader>
      {error && <p role="alert" className="break-words text-sm text-destructive">{error}</p>}
      {editor ? <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault(); void change(schedulePath(editor), editor.id ? 'PUT' : 'POST', editor);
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
        <div className="grid grid-cols-2 gap-3">
          <div className="form-field">
            <label htmlFor={`${fields}-repeat`}>Repeat</label>
            <select id={`${fields}-repeat`} value={editor.weekday ?? ''} disabled={busy} className="h-9 rounded-md border bg-background px-2"
              onChange={(event) => setEditor({ ...editor, weekday: event.target.value === '' ? null : Number(event.target.value) })}>
              <option value="">Every day</option>
              {weekdays.map((day, index) => <option key={day} value={index}>{day}</option>)}
            </select>
          </div>
          <div className="form-field">
            <label htmlFor={`${fields}-time`}>Time</label>
            <Input id={`${fields}-time`} type="time" required value={editor.time} disabled={busy}
              onChange={(event) => setEditor({ ...editor, time: event.target.value })} />
          </div>
        </div>
        <p className="text-xs text-muted-foreground">Times use {editor.timeZone}. {editor.sessionId
          ? 'Runs in this session and skips times when it is busy.' : 'Each run opens a new session.'}</p>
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
            const cadence = schedule.weekday === null ? 'Every day' : `Every ${weekdays[schedule.weekday]}`;
            const targetSession = schedule.sessionId ?? schedule.lastSessionId;
            return <li key={JSON.stringify([schedule.serverId, schedule.id])} className="space-y-2 rounded-lg border p-3">
              <div className="min-w-0 space-y-1">
                <p className="truncate text-sm font-medium" title={schedule.prompt}>{schedule.prompt.split('\n')[0]}</p>
                <p className="truncate text-xs text-muted-foreground" title={schedule.cwd}>{owners.get(schedule.serverId) ?? 'Tool connection'} · {schedule.cwd}</p>
                <p className="truncate text-xs text-muted-foreground">{schedule.sessionId
                  ? sessionName(schedule.serverId, schedule.sessionId) ?? 'Existing session' : 'New session each run'}</p>
                <p className="text-xs">{cadence} at {schedule.time} · {schedule.timeZone}</p>
                <p className="text-xs text-muted-foreground">{schedule.nextRunAt === null ? 'Paused' : `Next run ${dateTime(schedule.nextRunAt, schedule.timeZone)}`}</p>
                {schedule.lastRunAt !== null && <p className="text-xs text-muted-foreground">
                  {dateTime(schedule.lastRunAt, schedule.timeZone)} · {schedule.lastStatus === 'submitted' ? 'Sent to agent'
                    : schedule.lastStatus === 'skipped' ? 'Skipped'
                      : schedule.lastStatus === 'failed' ? 'Submission failed or unconfirmed' : 'Awaiting confirmation'}
                </p>}
                {schedule.lastError && <p className={`break-words text-xs ${schedule.lastStatus === 'skipped' ? 'text-muted-foreground' : 'text-destructive'}`}>{schedule.lastError}</p>}
              </div>
              <div className="flex flex-wrap gap-1">
                {targetSession && <Button size="xs" variant="outline" disabled={busy}
                  onClick={() => onOpenSession(schedule.serverId, targetSession)}>{schedule.sessionId ? 'Open session' : 'Open last session'}</Button>}
                <Button size="xs" variant="ghost" disabled={busy} onClick={() => { setError(''); setEditor({ ...schedule, enabled }); }}>Edit</Button>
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
