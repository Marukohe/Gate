import { useEffect, useState } from 'react';
import { SelectMenu } from '@/components/ui/select-menu';
import { sessionKey } from '@/stores/session-view-store';
import { useTeamStore, type TeamModelCatalog } from '@/stores/team-store';
import type { ModelOption, Session, TeamMemberInput } from '@shared/types';

export interface MemberTurnState {
  lastMessageId?: number; lastMessageAt?: number;
  running?: boolean;
}

interface SessionSettingsTarget extends MemberTurnState {
  serverId: string;
  sessionId?: string;
  snapshot?: Session;
}

function useCurrentSessionSettings({ serverId, sessionId, snapshot, lastMessageId, running }: SessionSettingsTarget) {
  const key = sessionId ? sessionKey(serverId, sessionId) : undefined;
  const cached = useTeamStore((state) => key ? state.sessionSettings[key] : undefined);
  const load = useTeamStore((state) => state.loadSessionSettings);
  const [result, setResult] = useState<{ error?: string }>();
  const isRunning = !!running;
  const [seen, setSeen] = useState({ lastMessageId, running: isRunning, tick: 0 });
  let refreshTick = seen.tick;
  if (seen.lastMessageId !== lastMessageId || seen.running !== isRunning) {
    const changed = (lastMessageId !== undefined && lastMessageId !== seen.lastMessageId) || (seen.running && !isRunning);
    refreshTick = changed ? seen.tick + 1 : seen.tick;
    setSeen({ lastMessageId, running: isRunning, tick: refreshTick });
  }
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void load(serverId, sessionId, signal).then(
      () => { if (!signal.aborted) setResult({}); },
      (error: Error) => { if (!signal.aborted) setResult({ error: error.message || 'Request failed.' }); },
    );
    return () => controller.abort();
  }, [load, serverId, sessionId, refreshTick]);
  return { model: cached ? cached.model : snapshot?.model, effort: cached ? cached.effort : snapshot?.effort,
    loading: !!sessionId && !result, error: result?.error };
}

function SessionSettingsSummary({ hasSession, hasOverrides, savedModel, savedEffort, settings, models }: {
  hasSession: boolean; hasOverrides: boolean; savedModel?: string; savedEffort?: string;
  settings: ReturnType<typeof useCurrentSessionSettings>; models?: ModelOption[];
}) {
  const { model, effort, loading, error } = settings;
  const displayModel = (id?: string) => id ? (models?.find((option) => option.id === id)?.name ?? id) : undefined;
  const modelName = displayModel(model);
  const loaded = !loading && !error;
  const missing = 'not reported by the tool';
  const modelPending = Boolean(savedModel && (model ? savedModel !== model : loaded));
  const effortPending = Boolean(savedEffort && (effort ? savedEffort !== effort : loaded));
  const nextTurn = [
    modelPending && displayModel(savedModel),
    effortPending && (modelPending ? savedEffort : `${savedEffort} effort`),
  ].filter(Boolean).join(' · ');
  return <div className="min-w-0 space-y-0.5 break-words text-xs text-muted-foreground">
    {!hasSession ? <p>{hasOverrides ? 'Uses the configured settings on the first turn' : "Starts with the tool's own settings"}</p> : <>
      {(modelName || loaded) && <p>Current model: <span className={modelName ? 'text-foreground' : undefined}>{modelName ?? missing}</span></p>}
      {(effort || loaded) && <p>Reasoning effort: <span className={effort ? 'text-foreground' : undefined}>{effort ?? missing}</span></p>}
      {nextTurn && <p>Next turn: <span className="text-foreground">{nextTurn}</span></p>}
      {loading && <p role="status">Loading session settings…</p>}
      {error && <p role="status" className="text-destructive">Could not load session settings. {error}</p>}
    </>}
  </div>;
}

export function MemberSessionSummary({ serverId, sessionId, snapshot, lastMessageId, running, savedModel, savedEffort }: SessionSettingsTarget & { savedModel?: string; savedEffort?: string }) {
  const catalog = useTeamStore((state) => state.modelCatalogs[serverId]);
  const loadModels = useTeamStore((state) => state.loadModels);
  useEffect(() => {
    if (sessionId) void loadModels(serverId, sessionId);
  }, [catalog, loadModels, serverId, sessionId]);
  const settings = useCurrentSessionSettings({ serverId, sessionId, snapshot, lastMessageId, running });
  return <SessionSettingsSummary hasSession={!!sessionId} hasOverrides={!!(savedModel || savedEffort)}
    savedModel={savedModel} savedEffort={savedEffort}
    settings={settings} models={catalog?.status === 'ready' ? catalog.models : undefined} />;
}

export function MemberModelFields({ member, sessionId, savedModel, savedEffort, snapshot, lastMessageId, running, catalog, disabled, onChange }: {
  member: TeamMemberInput; sessionId?: string; savedModel?: string; savedEffort?: string; snapshot?: Session; lastMessageId?: number; running?: boolean; catalog?: TeamModelCatalog; disabled?: boolean; onChange: (patch: Partial<TeamMemberInput>) => void;
}) {
  const hasSession = !!sessionId;
  const settings = useCurrentSessionSettings({ serverId: member.serverId, sessionId, snapshot, lastMessageId, running });
  const models = catalog?.status === 'ready' && (!catalog.sessionScoped || hasSession) ? catalog.models : [];
  const modelOptions = models.map(({ id, name }) => ({ value: id, label: name }));
  if (member.model && !models.some(({ id }) => id === member.model)) modelOptions.push({ value: member.model, label: member.model });
  const current = models.find(({ id }) => id === settings.model);
  // With no selection, use the reported model when available, then the first catalog entry as on iOS.
  const choicesFor = (id?: string) => id ? models.find((model) => model.id === id) : current ?? models[0];
  const efforts = choicesFor(member.model)?.efforts ?? [];
  const effortOptions = efforts.map(({ id, description }) => ({ value: id, label: id, title: description }));
  if (member.effort && !efforts.some(({ id }) => id === member.effort)) {
    effortOptions.push({ value: member.effort, label: member.effort, title: '' });
  }
  const automatic = hasSession ? 'Keep current' : 'Use tool settings';
  return <>
    {modelOptions.length > 0 && <label className="form-field min-w-0">Model
      <SelectMenu aria-label="Model" disabled={disabled} value={member.model ?? ''} options={[{ value: '', label: automatic }, ...modelOptions]}
        onValueChange={(value) => {
          const model = value || undefined;
          const choice = choicesFor(model);
          onChange({ model, ...(choice && !choice.efforts.some(({ id }) => id === member.effort) && { effort: undefined }) });
        }} />
    </label>}
    {effortOptions.length > 0 && <label className="form-field min-w-0">Reasoning effort
      <SelectMenu aria-label="Reasoning effort" disabled={disabled} value={member.effort ?? ''} options={[{ value: '', label: automatic }, ...effortOptions]}
        onValueChange={(effort) => onChange({ effort: effort || undefined })} />
    </label>}
    <div className="min-w-0 sm:col-span-2">
      <SessionSettingsSummary hasSession={hasSession} hasOverrides={!!(member.model || member.effort)}
        savedModel={savedModel} savedEffort={savedEffort} settings={settings} models={models} />
    </div>
  </>;
}
