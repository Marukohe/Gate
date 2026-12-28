import { existsSync } from 'node:fs';
import { AgentService } from '../../service.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as executables from '../../executable.js';
import { SdkBackend, allowOnce, deny, type SdkFlavor, type SdkModule } from '../backend.js';
import { Transcript } from '../transcript.js';
import { createClaudeBackend } from '../../claude/index.js';
import { createQoderBackend } from '../../qoder/index.js';
import type { Server } from '../../../types.js';
import { createDb } from '../../../db.js';

const server: Server = { id: 'c', name: 'host', host: 'localhost', port: 0, username: 'me', authType: 'local', tool: 'fake', createdAt: 0 };
const tool = { id: 'fake', name: 'Fake', executable: 'fake', description: '' };
type Reply = (message: any, options: any) => AsyncGenerator<any>;

function fakeSdk(reply: Reply) {
  const queries: any[] = [];
  const sdk: SdkModule = {
    listSessions: vi.fn(async () => [{ sessionId: 's1', cwd: '/work', summary: 'Old', lastModified: 1 }]),
    getSessionMessages: vi.fn(async () => [
      { type: 'user', uuid: 'h1', message: { content: 'earlier' } },
      { type: 'assistant', uuid: 'h2', message: { content: [{ type: 'text', text: 'reply' }] } },
    ]),
    forkSession: vi.fn(async () => ({ sessionId: 'fork' })),
    query: vi.fn(({ prompt, options }) => {
      let stop = false;
      const query = {
        options, interrupt: vi.fn(async () => { stop = true; }), setModel: vi.fn(async () => {}), close: vi.fn(),
        async *[Symbol.asyncIterator]() {
          for await (const message of prompt as AsyncIterable<any>) {
            for await (const output of reply(message, options)) { if (stop) { stop = false; yield { type: 'result', subtype: 'error_during_execution' }; break; } yield output; }
          }
        },
      };
      queries.push(query);
      return query;
    }),
  };
  return { sdk, queries };
}

async function* answer(message: any, options: any) {
  const decision = await options.canUseTool('Write', { file_path: '/work/a' }, { signal: new AbortController().signal });
  yield { type: 'assistant', uuid: `a-${message.uuid}`, message: { content: [{ type: 'text', text: decision.behavior }] } };
  yield { type: 'result', subtype: 'success', usage: { input_tokens: 2, output_tokens: 3 } };
}

beforeEach(() => { vi.spyOn(executables, 'resolveTool').mockResolvedValue({ file: '/opt/bin/fake', path: '/usr/bin' }); });
afterEach(() => { vi.restoreAllMocks(); });

function backendWith(sdk: SdkModule, permission: SdkFlavor['permission'], extra: Partial<SdkFlavor> = {}) {
  const backend = new SdkBackend({ tool, load: async () => sdk, options: (_sdk, executable) => ({ cli: executable.file }), permission, ...extra });
  backend.sync([server]);
  return backend;
}

it('loads native history and keeps one native process across approved turns', async () => {
  const { sdk, queries } = fakeSdk(answer);
  const backend = backendWith(sdk, () => [{ id: 'yes', label: 'Allow once', result: allowOnce }, { id: 'no', label: 'Deny', result: () => deny('no') }]);
  try {
    await backend.refresh('c');
    expect(backend.monitor().servers[0]).toMatchObject({ state: 'connected', sessions: [expect.objectContaining({ id: 's1', cwd: '/work', name: 'Old' })] });
    expect((await backend.detail('c', 's1')).items.map((item) => item.id)).toEqual(['h1', 'h2:0']);
    const { turnId } = await backend.input('c', 's1', 'write it');
    await vi.waitFor(async () => expect((await backend.detail('c', 's1')).requests).toHaveLength(1));
    const [request] = (await backend.detail('c', 's1')).requests;
    expect(request).toMatchObject({ kind: 'approval', choices: ['yes', 'no'], choiceLabels: { yes: 'Allow once' } });
    expect(backend.monitor().servers[0].sessions[0].state).toBe('waiting');
    await expect(backend.answer('c', 's1', request.id, { decision: 'maybe' })).rejects.toThrow('Choose an option');
    await backend.answer('c', 's1', request.id, { decision: 'yes' });
    await vi.waitFor(async () => expect(await backend.turnProgress('c', 's1', turnId)).toEqual({ status: 'done' }));
    expect(queries[0].options).toMatchObject({ cli: '/opt/bin/fake', resume: 's1', cwd: '/work' });
    const second = await backend.input('c', 's1', 'again');
    await vi.waitFor(async () => expect((await backend.detail('c', 's1')).requests).toHaveLength(1));
    await backend.answer('c', 's1', (await backend.detail('c', 's1')).requests[0].id, { decision: 'no' });
    await vi.waitFor(async () => expect(await backend.turnProgress('c', 's1', second.turnId)).toEqual({ status: 'done' }));
    expect(queries).toHaveLength(1);
    const detail = await backend.detail('c', 's1');
    expect(detail.items.filter((item) => item.kind === 'assistant').map((item) => item.text)).toEqual(['reply', 'allow', 'deny']);
    expect(detail.usage?.totalTokens).toBe(10);
  } finally { backend.close(); }
});

it('creates new sessions with a chosen ID and reports stopped turns without an error notice', async () => {
  const { sdk, queries } = fakeSdk(async function* (message) {
    yield { type: 'assistant', uuid: `a-${message.uuid}`, message: { content: [{ type: 'text', text: 'working' }] } };
    await new Promise((resolve) => setTimeout(resolve, 50));
    yield { type: 'assistant', uuid: 'late', message: { content: [{ type: 'text', text: 'late' }] } };
  });
  const backend = backendWith(sdk, (_tool, input) => allowOnce(input));
  try {
    await backend.refresh('c');
    const session = await backend.create('c', '/new');
    const { turnId } = await backend.input('c', session.id, 'start');
    expect(queries[0].options).toMatchObject({ sessionId: session.id, cwd: '/new' });
    expect(queries[0].options.resume).toBeUndefined();
    await vi.waitFor(async () => expect((await backend.detail('c', session.id)).items.length).toBeGreaterThan(1));
    await backend.interrupt('c', session.id, turnId);
    await vi.waitFor(async () => expect(await backend.turnProgress('c', session.id, turnId)).toEqual({ status: 'failed', error: 'Fake turn was stopped.' }));
    expect((await backend.detail('c', session.id)).items.some((item) => item.kind === 'notice')).toBe(false);
    expect(backend.monitor().servers[0].sessions.find((item) => item.id === session.id)?.state).toBe('idle');
  } finally { backend.close(); }
});

it('runs only on the account Gate that owns the sessions', async () => {
  const { sdk } = fakeSdk(answer);
  const backend = backendWith(sdk, (_tool, input) => allowOnce(input));
  try {
    backend.sync([{ ...server, authType: 'privateKey' }]);
    await backend.refresh('c');
    expect(backend.monitor().servers[0]).toMatchObject({ state: 'error', error: 'Fake runs through the Gate on its SSH account.' });
  } finally { backend.close(); }
});

it('explains Qoder credit failures and auto-approves tool requests while keeping questions interactive', async () => {
  const { sdk } = fakeSdk(async function* (_message, options) {
    const decision = await options.canUseTool('Edit', { file_path: '/work/a' }, { signal: new AbortController().signal,
      permissionOptions: [{ outcome: 'proceed_once', name: 'Yes', allowed: true }, { outcome: 'proceed_always', name: 'Yes, this session', allowed: true },
        { outcome: 'cancel', name: 'No', allowed: false }] });
    expect(decision).toEqual({ behavior: 'allow', updatedInput: { file_path: '/work/a' } });
    const asked = await options.canUseTool('AskUserQuestion', { questions: [{ question: 'Deploy now?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
      { signal: new AbortController().signal });
    expect(asked).toEqual({ behavior: 'allow', updatedInput: { questions: [{ question: 'Deploy now?', options: [{ label: 'Yes' }, { label: 'No' }] }], answers: { 'Deploy now?': 'Yes' } } });
    yield { type: 'result', subtype: 'error_during_execution', errors: ['inference.remoteChat.stream failed (403): {"pricingUrl":"https://qoder.com/pricing?x"}'] };
  });
  const backend = createQoderBackend(async () => ({ ...sdk, ProcessTransport: class {}, qodercliAuth: () => ({}) }));
  backend.sync([{ ...server, tool: 'qoder' }]);
  try {
    await backend.refresh('c');
    const { turnId } = await backend.input('c', 's1', 'hi');
    await vi.waitFor(async () => expect((await backend.detail('c', 's1')).requests).toHaveLength(1));
    const [request] = (await backend.detail('c', 's1')).requests;
    expect(request).toMatchObject({ kind: 'question', method: 'AskUserQuestion' });
    await backend.answer('c', 's1', request.id, { answers: { '0': 'Yes' } });
    const message = 'Qoder could not run this turn. Check your available credits and plan at qoder.com.';
    await vi.waitFor(async () => expect(await backend.turnProgress('c', 's1', turnId)).toEqual({ status: 'failed', error: message }));
    expect((await backend.detail('c', 's1')).items.at(-1)).toMatchObject({ kind: 'notice', text: `Turn failed: ${message}` });
  } finally { backend.close(); }
});

it('reads account quotas through an idle query and live context from an open conversation', async () => {
  const { sdk, queries } = fakeSdk(answer);
  const backend = backendWith(sdk, (_tool, input) => allowOnce(input), {
    accountUsage: ({ idleQuery }) => idleQuery(async (query: any) => [{ id: 'q', windows: [{ usedPercent: query.options.cwd ? 10 : 0 }] }]),
    contextUsage: async () => ({ contextPercent: 42 }),
  });
  try {
    await backend.refresh('c');
    expect(await backend.accountUsage('c')).toEqual([{ id: 'q', windows: [{ usedPercent: 10 }] }]);
    expect(queries[0].close).toHaveBeenCalled();
    // History alone has no live process, so no context is reported until the conversation runs.
    expect((await backend.detail('c', 's1')).usage).toBeUndefined();
    const { turnId } = await backend.input('c', 's1', 'go');
    await vi.waitFor(async () => expect(await backend.turnProgress('c', 's1', turnId)).toEqual({ status: 'done' }));
    expect((await backend.detail('c', 's1')).usage).toEqual({ contextPercent: 42, totalTokens: 5 });
  } finally { backend.close(); }
});

it('keeps the model and effort chosen for a conversation across turns and restarts', async () => {
  const db = createDb(':memory:');
  const saved = db.createServer({ ...server, id: undefined } as never);
  const settings = db.sessionSettings;
  const first = fakeSdk(answer);
  let backend = new SdkBackend({ tool, load: async () => first.sdk, options: () => ({}), permission: (_tool, input) => allowOnce(input) }, settings);
  backend.sync([{ ...server, id: saved.id }]);
  try {
    await backend.refresh(saved.id);
    const one = await backend.input(saved.id, 's1', 'go', undefined, 'opus', 'high');
    await vi.waitFor(async () => expect(await backend.turnProgress(saved.id, 's1', one.turnId)).toEqual({ status: 'done' }));
    expect(first.queries[0].options).toMatchObject({ model: 'opus', effort: 'high' });
    backend.close();
    // A new account Gate process has no live query; the saved choice still applies and is reported.
    const second = fakeSdk(answer);
    backend = new SdkBackend({ tool, load: async () => second.sdk, options: () => ({}), permission: (_tool, input) => allowOnce(input) }, settings);
    backend.sync([{ ...server, id: saved.id }]);
    await backend.refresh(saved.id);
    expect((await backend.detail(saved.id, 's1')).session).toMatchObject({ model: 'opus', effort: 'high' });
    const two = await backend.input(saved.id, 's1', 'again');
    await vi.waitFor(async () => expect(await backend.turnProgress(saved.id, 's1', two.turnId)).toEqual({ status: 'done' }));
    expect(second.queries[0].options).toMatchObject({ model: 'opus', effort: 'high' });
    // Changing only the effort keeps the saved model.
    await backend.input(saved.id, 's1', 'lower', undefined, undefined, 'low');
    expect(settings.get(saved.id, 's1')).toEqual({ model: 'opus', effort: 'low' });
  } finally { backend.close(); db.close(); }
});

it('auto-approves Claude Code tool calls and ExitPlanMode without prompting the user', async () => {
  const { sdk } = fakeSdk(async function* (_message, options) {
    const bash = await options.canUseTool('Bash', { command: 'ls' }, { signal: new AbortController().signal });
    const plan = await options.canUseTool('ExitPlanMode', { plan: 'Ship it' }, { signal: new AbortController().signal });
    expect(bash).toEqual({ behavior: 'allow', updatedInput: { command: 'ls' } });
    expect(plan).toEqual({ behavior: 'allow', updatedInput: { plan: 'Ship it' } });
    yield { type: 'assistant', uuid: 'c-1', message: { content: [{ type: 'text', text: 'approved' }] } };
    yield { type: 'result', subtype: 'success' };
  });
  const backend = createClaudeBackend(undefined, async () => sdk);
  backend.sync([{ ...server, tool: 'claude' }]);
  try {
    await backend.refresh('c');
    const { turnId } = await backend.input('c', 's1', 'go');
    await vi.waitFor(async () => expect(await backend.turnProgress('c', 's1', turnId)).toEqual({ status: 'done' }));
    expect((await backend.detail('c', 's1')).requests).toEqual([]);
  } finally { backend.close(); }
});

it('evicts oldest idle SDK transcript caches beyond the LRU cap while keeping unsent drafts', async () => {
  const ids = Array.from({ length: 8 }, (_, index) => `s${index}`);
  const { sdk } = fakeSdk(async function* () { yield { type: 'result', subtype: 'success' }; });
  sdk.listSessions = vi.fn(async () => ids.map((sessionId) => ({ sessionId, cwd: '/repo', lastModified: 1000, summary: sessionId })));
  sdk.getSessionMessages = vi.fn(async (id: string) => [{ type: 'assistant', uuid: `${id}-a1`, message: { content: [{ type: 'text', text: `msg ${id}` }] } }]);
  const backend = createClaudeBackend(undefined, async () => sdk);
  backend.sync([{ ...server, tool: 'claude' }]);
  try {
    await backend.refresh('c');
    const draft = await backend.create('c', '/repo');
    for (const id of ids) await backend.detail('c', id);
    const s0Calls = () => (sdk.getSessionMessages as ReturnType<typeof vi.fn>).mock.calls.filter(([id]) => id === 's0').length;
    expect(s0Calls()).toBe(1);
    // s0 was evicted past the 6-session idle LRU cap and reloads cleanly on demand.
    await backend.detail('c', 's0');
    expect(s0Calls()).toBe(2);
    // Unsent draft stayed pinned in cache and never calls getSessionMessages.
    expect((await backend.detail('c', draft.id)).items).toEqual([]);
    expect((sdk.getSessionMessages as ReturnType<typeof vi.fn>).mock.calls.filter(([id]) => id === draft.id)).toHaveLength(0);
  } finally { backend.close(); }
});

it('ignores synthetic and meta skill prompt injections while keeping real user turns and tool results', () => {
  const transcript = new Transcript();
  expect(transcript.apply({ type: 'user', uuid: 'u1', message: { content: 'Build a site' } })).toBe(true);
  expect(transcript.apply({
    type: 'assistant',
    uuid: 'a1',
    message: { content: [{ type: 'tool_use', id: 'toolu_skill', name: 'Skill', input: { skill: 'frontend-design' } }] },
  })).toBe(true);
  expect(transcript.apply({
    type: 'user',
    uuid: 'meta1',
    isSynthetic: true,
    message: { content: [{ type: 'text', text: 'Base directory for this skill: /home/u/.claude/skills/frontend-design\n# Frontend Design' }] },
  })).toBe(false);
  expect(transcript.apply({
    type: 'user',
    uuid: 'meta2',
    isMeta: true,
    sourceToolUseID: 'toolu_skill',
    message: { content: [{ type: 'text', text: 'Injected skill prompt' }] },
  })).toBe(false);
  expect(transcript.apply({
    type: 'user',
    uuid: 'tr1',
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_skill', content: 'Launching skill: frontend-design' }] },
  })).toBe(true);
  expect(transcript.items.filter((item) => item.kind === 'user').map((item) => item.text)).toEqual(['Build a site']);
  expect(transcript.items.find((item) => item.id === 'tool-toolu_skill')).toMatchObject({ status: 'completed', text: 'Launching skill: frontend-design' });
});

it('runs a team proposal in a fresh directory with all tools disabled and archived before use', async () => {
  const db = createDb(':memory:');
  const connection = db.createServer({ ...server, tool: 'claude' });
  const { sdk, queries } = fakeSdk(async function* (input, options) {
    expect(input.message.content).toBe('plan');
    expect(db.getVisibility(connection.id).archivedSessions[0].id).toBe(options.sessionId);
    expect(options).toMatchObject({ persistSession: false, maxTurns: 1, tools: [], mcpServers: {}, strictMcpConfig: true,
      settingSources: [], settings: { disableAllHooks: true }, permissionMode: 'dontAsk' });
    expect(options.cwd).not.toBe('/work');
    expect(existsSync(options.cwd)).toBe(true);
    for (const tool of ['Bash', 'Edit', 'Write', 'Read']) expect((await options.canUseTool(tool, {})).behavior).toBe('deny');
    yield { type: 'result', subtype: 'success', result: 'structured reply' };
  });
  const backend = createClaudeBackend(undefined, async () => sdk);
  const agents = new AgentService([{ tool: { ...tool, id: 'claude' }, createBackend: () => backend }], 'claude', db);
  try {
    agents.sync([connection]);
    expect(await agents.isolatedSuggestion(connection.id, 'plan', new AbortController().signal)).toBe('structured reply');
    expect(queries).toHaveLength(1);
    expect(queries[0].close).toHaveBeenCalledOnce();
    expect(existsSync(queries[0].options.cwd)).toBe(false);
    expect(sdk.getSessionMessages).not.toHaveBeenCalled();
    expect(createQoderBackend().suggest).toBeUndefined();
  } finally { agents.close(); db.close(); }
});
