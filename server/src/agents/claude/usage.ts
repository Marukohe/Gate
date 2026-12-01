import type { UsageBucket, UsageWindow } from '../../types.js';
import type { AcpRpc } from '../acp/rpc.js';

type NativeWindow = { utilization?: number | null; resets_at?: string | null };
type Limits = {
  five_hour?: NativeWindow; seven_day?: NativeWindow;
  seven_day_opus?: NativeWindow; seven_day_sonnet?: NativeWindow;
  model_scoped?: (NativeWindow & { display_name: string })[];
};
const requestId = 'gate-account-usage';
const incompatible = 'Claude Code did not return structured usage. Update the Claude CLI on this server.';

function window(value: NativeWindow | undefined, durationMinutes: number): UsageWindow[] {
  const usedPercent = value?.utilization;
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return [];
  const reset = Date.parse(value?.resets_at ?? '');
  return [{ durationMinutes, usedPercent, resetsAt: reset > 0 ? reset : undefined }];
}

export async function readClaudeUsage(rpc: Pick<AcpRpc, 'runTool'>): Promise<UsageBucket[]> {
  // Only a control request goes to stdin. A user message here would start a model turn.
  const request = { type: 'control_request', request_id: requestId, request: { subtype: 'get_usage', skip_behaviors: true } };
  let output: string;
  try {
    output = await rpc.runTool(['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}'],
    20_000, { executable: 'claude', stdin: JSON.stringify(request) + '\n' });
  } catch { throw new Error('Could not read Claude Code usage. Check that the claude CLI runs on this account.'); }
  for (const line of output.split('\n')) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const reply = message?.response;
    if (message?.type !== 'control_response' || reply?.request_id !== requestId) continue;
    const data = reply.response;
    if (reply.subtype !== 'success' || typeof data?.rate_limits_available !== 'boolean') throw new Error(incompatible);
    if (!data.rate_limits_available) throw new Error('Claude plan limits are unavailable for this login. Check /usage in Claude Code on this account.');
    const limits: Limits | null = data.rate_limits;
    if (!limits) throw new Error('Claude Code could not retrieve the current plan limits. Try again shortly.');
    const weekly = 7 * 24 * 60;
    const windows = [...window(limits.five_hour, 300), ...window(limits.seven_day, weekly)];
    const buckets: UsageBucket[] = windows.length ? [{ id: 'claude', name: 'All models', windows }] : [];
    const models = Array.isArray(limits.model_scoped) && limits.model_scoped.length ? limits.model_scoped :
      [{ ...limits.seven_day_opus, display_name: 'Opus' }, { ...limits.seven_day_sonnet, display_name: 'Sonnet' }];
    for (const model of models) {
      const windows = window(model, weekly);
      if (windows.length && typeof model?.display_name === 'string' && model.display_name) {
        buckets.push({ id: 'model-' + model.display_name, name: model.display_name, windows });
      }
    }
    if (!buckets.length) throw new Error('Claude Code reported no utilization for the current plan windows.');
    return buckets;
  }
  throw new Error(incompatible);
}
