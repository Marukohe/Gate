import { expect, it, vi } from 'vitest';
import { readClaudeUsage } from '../usage.js';

function cli(response: unknown, subtype = 'success') {
  return { runTool: vi.fn(async () => [
    JSON.stringify({ type: 'system' }),
    JSON.stringify({ type: 'control_response', response: { request_id: 'gate-account-usage', subtype, response } }),
  ].join('\n')) };
}

it('reads subscription windows without sending a user message or persisting a session', async () => {
  const rpc = cli({ rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 0 }, seven_day: { utilization: 27, resets_at: '2026-12-01T19:00:00Z' },
    model_scoped: [{ display_name: 'Sonnet', utilization: 100 }], seven_day_opus: { utilization: null },
  } });
  await expect(readClaudeUsage(rpc)).resolves.toEqual([
    { id: 'claude', name: 'All models', windows: [{ durationMinutes: 300, usedPercent: 0 },
      { durationMinutes: 10080, usedPercent: 27, resetsAt: Date.parse('2026-12-01T19:00:00Z') }] },
    { id: 'model-Sonnet', name: 'Sonnet', windows: [{ durationMinutes: 10080, usedPercent: 100 }] },
  ]);
  expect(rpc.runTool).toHaveBeenCalledWith(expect.arrayContaining(['--no-session-persistence']), expect.any(Number),
    { executable: 'claude', stdin: JSON.stringify({ type: 'control_request', request_id: 'gate-account-usage',
      request: { subtype: 'get_usage', skip_behaviors: true } }) + '\n' });
});

it('distinguishes unavailable plan limits from an incompatible CLI response', async () => {
  await expect(readClaudeUsage(cli({ rate_limits_available: false }))).rejects.toThrow('unavailable for this login');
  await expect(readClaudeUsage(cli(null, 'error'))).rejects.toThrow('Update the Claude CLI');
  await expect(readClaudeUsage(cli({ rate_limits_available: true, rate_limits: null }))).rejects.toThrow('Try again shortly');
});
