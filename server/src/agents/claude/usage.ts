import { accountField, usageAccount, UsageError } from '../usage-account.js';
import type { AccountUsage, UsageBucket, UsageWindow } from '../../types.js';
import type { AcpRpc } from '../acp/rpc.js';

type NativeWindow = { utilization?: number | null; resets_at?: string | null };
type Limits = {
  five_hour?: NativeWindow; seven_day?: NativeWindow;
  seven_day_opus?: NativeWindow; seven_day_sonnet?: NativeWindow;
  model_scoped?: (NativeWindow & { display_name: string })[];
};
const requestId = 'gate-account-usage';
const identityId = 'gate-account-identity';
const incompatible = 'Claude Code did not return structured usage. Update the Claude CLI on this server.';

function window(value: NativeWindow | undefined, durationMinutes: number): UsageWindow[] {
  const usedPercent = value?.utilization;
  if (typeof usedPercent !== 'number' || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return [];
  const reset = Date.parse(value?.resets_at ?? '');
  return [{ durationMinutes, usedPercent, resetsAt: reset > 0 ? reset : undefined }];
}

async function controls(rpc: Pick<AcpRpc, 'runTool'>, identify: boolean) {
  // No user message goes to stdin. Read the login from the same non-persistent process as the limits.
  const requests = [{ type: 'control_request', request_id: requestId, request: { subtype: 'get_usage', skip_behaviors: true } },
    ...(identify ? [{ type: 'control_request', request_id: identityId, request: { subtype: 'initialize' } }] : [])];
  const output = await rpc.runTool(['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}'],
  20_000, { executable: 'claude', stdin: requests.map(r => JSON.stringify(r) + '\n').join('') });
  let reply, account;
  for (const line of output.split('\n')) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message?.type !== 'control_response') continue;
    const response = message.response;
    if (response?.request_id === requestId) reply = response;
    if (identify && response?.request_id === identityId && response.subtype === 'success') account = response.response?.account;
  }
  return { reply, account };
}

export async function readClaudeUsage(rpc: Pick<AcpRpc, 'runTool'>): Promise<AccountUsage> {
  let result = await controls(rpc, true).catch(() => undefined);
  // API-key logins also report tokenSource "none", but lack subscription limits.
  const keySource = result?.account?.apiKeySource;
  if (result?.account?.tokenSource === 'none' && (!keySource || keySource === 'none') &&
      !result.reply?.response?.rate_limits_available) {
    throw new UsageError('Claude Code is not signed in. Open AI tools and choose Sign in.');
  }
  // An older CLI may reject the combined input. Retry the original usage-only request.
  if (!result?.reply) result = await controls(rpc, false).catch(() => undefined);
  if (!result) throw new UsageError('Could not read Claude Code usage. Check that the claude CLI runs on this account.');
  const { reply, account } = result;
  const data = reply?.response;
  if (reply?.subtype !== 'success' || typeof data?.rate_limits_available !== 'boolean') throw new UsageError(incompatible);
  if (!data.rate_limits_available) throw new UsageError('Claude plan limits are unavailable for this login. Check /usage in Claude Code on this account.');
  const limits: Limits | null = data.rate_limits;
  if (!limits) throw new UsageError('Claude Code could not retrieve the current plan limits. Try again shortly.');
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
  if (!buckets.length) throw new UsageError('Claude Code reported no utilization for the current plan windows.');
  const email = accountField(account?.email);
  const org = accountField(account?.organization);
  if (!email || !org) return { buckets };
  return { buckets, account: usageAccount('claude', [email.toLowerCase(), org], email) };
}
