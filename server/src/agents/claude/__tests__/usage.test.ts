import { expect, it, vi } from 'vitest';
import { readClaudeUsage } from '../usage.js';

function cli(response: unknown, subtype = 'success', account?: unknown) {
  return { runTool: vi.fn(async () => [
    JSON.stringify({ type: 'system' }),
    JSON.stringify({ type: 'control_response', response: { request_id: 'gate-account-usage', subtype, response } }),
    JSON.stringify({ type: 'control_response', response: { request_id: 'gate-account-identity', subtype: 'success', response: { account } } }),
  ].join('\n')) };
}

it('reads subscription windows without sending a user message or persisting a session', async () => {
  const rpc = cli({ rate_limits_available: true, rate_limits: {
    five_hour: { utilization: 0 }, seven_day: { utilization: 27, resets_at: '2026-12-01T19:00:00Z' },
    model_scoped: [{ display_name: 'Sonnet', utilization: 100 }], seven_day_opus: { utilization: null },
  } });
  await expect(readClaudeUsage(rpc)).resolves.toEqual({ buckets: [
    { id: 'claude', name: 'All models', windows: [{ durationMinutes: 300, usedPercent: 0 },
      { durationMinutes: 10080, usedPercent: 27, resetsAt: Date.parse('2026-12-01T19:00:00Z') }] },
    { id: 'model-Sonnet', name: 'Sonnet', windows: [{ durationMinutes: 10080, usedPercent: 100 }] },
  ] });
  expect(rpc.runTool).toHaveBeenCalledWith(expect.arrayContaining(['--no-session-persistence']), expect.any(Number),
    { executable: 'claude', stdin: JSON.stringify({ type: 'control_request', request_id: 'gate-account-usage',
      request: { subtype: 'get_usage', skip_behaviors: true } }) + '\n' +
      JSON.stringify({ type: 'control_request', request_id: 'gate-account-identity', request: { subtype: 'initialize' } }) + '\n' });
});

it('uses the same Claude identity across hosts, qualifying normalized email by organization', async () => {
  const limits = { rate_limits_available: true, rate_limits: { five_hour: { utilization: 5 } } };
  const read = async (email: string, organization?: string) =>
    (await readClaudeUsage(cli(limits, 'success', { email, organization }))).account;
  const a = await read('Demo@example.com', 'Team');
  expect(a).toEqual({ key: expect.stringMatching(/^[a-f0-9]{64}$/), label: 'Demo@example.com' });
  expect((await read(' demo@EXAMPLE.com ', ' Team '))?.key).toBe(a!.key);
  expect((await read('Demo@example.com', 'Other'))?.key).not.toBe(a!.key);
  expect(await read('Demo@example.com')).toBeUndefined();
  expect(await read('', 'Team')).toBeUndefined();
});

it('falls back to usage alone if the CLI rejects combined control input', async () => {
  const rpc = cli({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 5 } } });
  rpc.runTool.mockRejectedValueOnce(new Error('private@example.com'));
  expect(await readClaudeUsage(rpc)).toEqual({ buckets: [{ id: 'claude', name: 'All models', windows: [{ durationMinutes: 300, usedPercent: 5 }] }] });
  expect(rpc.runTool).toHaveBeenLastCalledWith(expect.any(Array), expect.any(Number),
    expect.objectContaining({ stdin: expect.not.stringContaining('initialize') }));
});

it('distinguishes unavailable plan limits from an incompatible CLI response', async () => {
  for (const apiKeySource of [undefined, 'none']) {
    await expect(readClaudeUsage(cli({ rate_limits_available: false }, 'success', { tokenSource: 'none', apiKeySource })))
      .rejects.toThrow('Claude Code is not signed in. Open AI tools and choose Sign in.');
  }
  await expect(readClaudeUsage(cli({ rate_limits_available: false }, 'success', {
    tokenSource: 'none', apiKeySource: 'ANTHROPIC_API_KEY',
  }))).rejects.toThrow('unavailable for this login');
  await expect(readClaudeUsage(cli({ rate_limits_available: false }, 'success', { tokenSource: 'oauth' })))
    .rejects.toThrow('unavailable for this login');
  await expect(readClaudeUsage(cli({ rate_limits_available: false }))).rejects.toThrow('unavailable for this login');
  await expect(readClaudeUsage(cli(null, 'error'))).rejects.toThrow('Update the Claude CLI');
  await expect(readClaudeUsage(cli({ rate_limits_available: true, rate_limits: null }))).rejects.toThrow('Try again shortly');
});
