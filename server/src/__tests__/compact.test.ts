import { EventEmitter } from 'node:events';
import type { Server as HttpServer } from 'node:http';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { accountBusy } from '../account/deploy.js';
import { createClaudeBackend } from '../agents/claude/index.js';
import { CodexService } from '../agents/codex/backend.js';
import { CodexRpc } from '../agents/codex/connection.js';
import { SdkBackend, type SdkModule, type SdkQuery } from '../agents/sdk/backend.js';
import { AgentService } from '../agents/service.js';
import { createDb, type Database } from '../db.js';
import { Gateways } from '../gateways.js';
import { HttpError } from '../http-error.js';
import { registerSessionRoutes } from '../routes/sessions.js';
import type { Server } from '../types.js';

const localServer = (id: string, tool: string): Server =>
  ({ id, name: 'Local', host: 'localhost', port: 22, username: 'u', authType: 'local', tool, createdAt: 1 });

const httpServers: HttpServer[] = [];
const wsServers: WebSocketServer[] = [];
const dbs: Database[] = [];
const gatewaysList: Gateways[] = [];
const services: AgentService[] = [];

afterEach(async () => {
  while (gatewaysList.length) gatewaysList.pop()!.close();
  while (services.length) services.pop()!.close();
  while (wsServers.length) {
    const wss = wsServers.pop()!;
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
  while (httpServers.length) {
    const s = httpServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
  while (dbs.length) dbs.pop()!.close();
});

async function listen(app: express.Express) {
  const server = await new Promise<HttpServer>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  httpServers.push(server);
  return { server, port: (server.address() as { port: number }).port };
}

describe('Native session compact API on main', () => {
  it('still checks running and waiting on account Gates without compaction flags', () => {
    for (const state of ['idle', 'running', 'waiting']) {
      expect(accountBusy({ servers: [{ sessions: [{ state }] }] })).toBe(state !== 'idle');
    }
  });

  it('supports Claude /compact, updates contextTokens from compact_boundary, handles abort/timeout/failure, and omits compact on unsupported flavors', async () => {
    const pushed: any[] = [];
    let failCompact = false;
    let holdCompact = false;
    let delayStop = false;
    let interrupts = 0;
    let wakeCompact: (() => void) | undefined;
    let compactReceived: (() => void) | undefined;

    const makeQuery = (prompt: AsyncIterable<any>): SdkQuery => {
      async function* stream() {
        for await (const msg of prompt) {
          pushed.push(msg);
          const text = msg.message?.content?.[0]?.text;
          if (text === '/compact') {
            yield { type: 'system', subtype: 'status', status: 'compacting' };
            compactReceived?.();
            if (holdCompact) {
              await new Promise<void>((resolve) => { wakeCompact = resolve; });
              yield { type: 'result', subtype: 'error', is_error: true, errors: ['Interrupted'] };
              continue;
            }
            if (failCompact) {
              yield { type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'Nothing to compact' };
              yield { type: 'result', subtype: 'error', is_error: true, errors: ['Nothing to compact'] };
            } else {
              yield { type: 'system', subtype: 'status', status: null, compact_result: 'success' };
              yield { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 180_000, post_tokens: 24_000 } };
              yield { type: 'result', subtype: 'success', is_error: false, result: '' };
            }
          } else {
            yield { type: 'assistant', uuid: `a-${pushed.length}`, message: { id: `m-${pushed.length}`, usage: { input_tokens: 100, cache_read_input_tokens: 179_900 }, content: [{ type: 'text', text: 'Hi' }] } };
            yield { type: 'result', subtype: 'success', is_error: false, result: 'Hi' };
          }
        }
      }
      const gen = stream();
      return Object.assign(gen, {
        interrupt: async () => {
          interrupts++;
          if (delayStop) return;
          wakeCompact?.();
          wakeCompact = undefined;
        },
        setModel: async () => {},
        close: () => { void gen.return(undefined); },
      });
    };

    const sdk: SdkModule = {
      query: ({ prompt }) => makeQuery(prompt),
      listSessions: async () => [],
      getSessionMessages: async () => [],
      forkSession: async () => ({ sessionId: 'forked' }),
    };

    const claude = createClaudeBackend(undefined, async () => sdk);
    (claude as any).executable = async () => ({ file: '/usr/bin/claude', path: '/usr/bin' });
    claude.sync([localServer('c1', 'claude')]);
    const session = await claude.create('c1', '/tmp');

    await claude.input('c1', session.id, 'Hello');
    for (let i = 0; i < 40 && (await claude.detail('c1', session.id)).turnId !== null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const before = await claude.detail('c1', session.id);
    expect(before.capabilities?.compact).toBe(true);
    expect(before.usage?.contextTokens).toBe(180_000);

    await claude.compact('c1', session.id);
    const after = await claude.detail('c1', session.id);
    expect(after.usage?.contextTokens).toBe(24_000);
    expect(after.items.some((item) => item.text === '/compact')).toBe(false);

    failCompact = true;
    await expect(claude.compact('c1', session.id)).rejects.toThrow('Nothing to compact');
    const afterFail = await claude.detail('c1', session.id);
    expect(afterFail.session.state).toBe('idle');
    expect(afterFail.session.compacting).toBeUndefined();
    expect(afterFail.items.some((item) => item.kind === 'notice')).toBe(false);
    failCompact = false;

    // AbortSignal interrupts an active Claude compaction cleanly.
    holdCompact = true;
    const receivedP = new Promise<void>((r) => { compactReceived = r; });
    const ac = new AbortController();
    const abortP = claude.compact('c1', session.id, ac.signal);
    await receivedP;
    const active = (await claude.detail('c1', session.id)).session;
    await expect(claude.input('c1', session.id, 'Too early')).rejects.toThrow('running turn');
    const tool = claude.monitor().servers[0];
    const monitored = tool.sessions.find(row => row.id === session.id);
    expect(accountBusy({ servers: [{ ...tool, sessions: [] }] })).toBe(true);
    ac.abort();
    await expect(abortP).rejects.toThrow();
    expect(interrupts).toBe(1);
    expect(active).toMatchObject({ state: 'running', compacting: true });
    expect(monitored).toMatchObject({ state: 'running', compacting: true });
    expect((await claude.detail('c1', session.id)).session.compacting).toBeUndefined();
    expect((await claude.detail('c1', session.id)).turnId).toBeNull();

    // The timeout releases the caller before Claude has acknowledged the stop.
    delayStop = true;
    (claude as any).compactTimeoutMs = 50;
    await expect(claude.compact('c1', session.id)).rejects.toThrow('timed out');
    expect((await claude.detail('c1', session.id)).session).toMatchObject({ state: 'running', compacting: true });
    wakeCompact?.();
    await vi.waitFor(async () => expect((await claude.detail('c1', session.id)).turnId).toBeNull());
    expect((await claude.detail('c1', session.id)).session.compacting).toBeUndefined();

    // Non-compact SDK flavor (like Qoder) does not advertise compact and rejects calls.
    const other = new SdkBackend({
      tool: { id: 'qoder', name: 'Qoder CLI', executable: 'qodercli', description: '' },
      load: async () => sdk,
      options: () => ({}),
      permission: () => ({ behavior: 'allow', updatedInput: {} }),
    });
    (other as any).executable = async () => ({ file: '/usr/bin/qodercli', path: '/usr/bin' });
    other.sync([localServer('q1', 'qoder')]);
    const qSession = await other.create('q1', '/tmp');
    expect((await other.detail('q1', qSession.id)).capabilities?.compact).toBeUndefined();
    await expect(other.compact('q1', qSession.id)).rejects.toThrow('does not support native context compaction');
    claude.close();
    other.close();
  });

  it('bounds Codex compaction total wait including slow single RPC queries and never sends turn/interrupt', async () => {
    const rpcEvents = new EventEmitter();
    const timeoutsPassed: number[] = [];
    const requests: string[] = [];
    let hangTurnsPoll = false;
    let turnsList: { id: string; status: string }[] = [{ id: 't-prev', status: 'completed' }];

    const fakeRpc = Object.assign(rpcEvents, {
      request: async (method: string, _params?: any, timeoutMs?: number) => {
        requests.push(method);
        if (method === 'thread/turns/list') {
          if (timeoutMs !== undefined) timeoutsPassed.push(timeoutMs);
          if (hangTurnsPoll) {
            // Simulate a slow network query that would exceed the 80s total deadline if unbounded.
            await new Promise<void>((resolve) => setTimeout(resolve, 2_000));
          }
          return { data: turnsList };
        }
        if (method === 'thread/compact/start') {
          turnsList = [{ id: 'tc-1', status: 'inProgress' }, ...turnsList];
          hangTurnsPoll = true;
          return {};
        }
        return {};
      },
      send: async () => {},
      projectPaths: async (dirs: string[]) => dirs,
      listDirectory: async () => ({ entries: [], truncated: false }),
      listFolders: async () => ({ path: '/', folders: [], truncated: false }),
      readFile: async () => Buffer.alloc(0),
      shell: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }),
      close: () => {},
    }) as unknown as CodexRpc;

    const codex = new CodexService(async () => fakeRpc, 80);
    codex.sync([localServer('cx', 'codex')]);

    const t0 = Date.now();
    await expect(codex.compact('cx', 'th-slow')).rejects.toThrow('Codex compaction timed out.');
    const elapsed = Date.now() - t0;

    // Must NOT wait for the 2,000ms slow query; bounded tightly to the 80ms budget!
    expect(elapsed).toBeLessThan(500);
    expect(timeoutsPassed.length).toBeGreaterThanOrEqual(2);
    expect(timeoutsPassed.every((t) => t > 0 && t <= 80)).toBe(true);
    expect(requests).not.toContain('turn/interrupt');
    codex.close();

    // Also verify real CodexRpc honors per-request timeoutMs over WebSocket.
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    wsServers.push(wss);
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const { port } = wss.address() as { port: number };
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    const rpc = new CodexRpc(ws, 30_000);
    const r0 = Date.now();
    await expect(rpc.request('thread/turns/list', { threadId: 'th-1' }, 50)).rejects.toThrow('Codex request timed out');
    expect(Date.now() - r0).toBeLessThan(400);
    rpc.close();

    // Slow thread/resume inside subscribe() must also count toward the total deadline and never send thread/compact/start.
    const slowResumeMethods: string[] = [];
    const slowResumeRpc = Object.assign(new EventEmitter(), {
      request: async (method: string) => {
        slowResumeMethods.push(method);
        if (method === 'thread/resume') {
          await new Promise<void>((resolve) => setTimeout(resolve, 700));
          return {};
        }
        return { data: [] };
      },
      send: async () => {},
      projectPaths: async (dirs: string[]) => dirs,
      listDirectory: async () => ({ entries: [], truncated: false }),
      listFolders: async () => ({ path: '/', folders: [], truncated: false }),
      readFile: async () => Buffer.alloc(0),
      shell: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }),
      close: () => {},
    }) as unknown as CodexRpc;
    const slowCodex = new CodexService(async () => slowResumeRpc, 120);
    slowCodex.sync([localServer('cx-slow-resume', 'codex')]);
    const sr0 = Date.now();
    await expect(slowCodex.compact('cx-slow-resume', 'th-resume')).rejects.toThrow('Codex compaction timed out.');
    expect(Date.now() - sr0).toBeLessThan(450);
    // Wait past the 700ms resume to confirm thread/compact/start is still never issued after timeout.
    await new Promise((r) => setTimeout(r, 650));
    expect(slowResumeMethods).toEqual(['thread/resume']);
    slowCodex.close();
  });

  it('forwards POST /servers/:id/sessions/:thread/compact and capabilities.compact through Gateways to a peer/account Gate', async () => {
    const rpcEvents = new EventEmitter();
    let turnsList: { id: string; status: string }[] = [{ id: 't0', status: 'completed' }];
    const requests: string[] = [];
    const fakeRpc = Object.assign(rpcEvents, {
      request: async (method: string, params?: any) => {
        requests.push(method);
        if (method === 'thread/read') return { thread: { id: params.threadId, cwd: '/tmp', status: { type: 'idle' } } };
        if (method === 'thread/items/list') return { data: [], nextCursor: null };
        if (method === 'thread/list') return { data: [{ id: 'th-remote', cwd: '/tmp', status: { type: 'idle' } }] };
        if (method === 'thread/turns/list') return { data: turnsList };
        if (method === 'thread/compact/start') {
          turnsList = [{ id: 'tc-remote', status: 'inProgress' }, ...turnsList];
          return {};
        }
        return {};
      },
      send: async () => {},
      projectPaths: async (dirs: string[]) => dirs,
      listDirectory: async () => ({ entries: [], truncated: false }),
      listFolders: async () => ({ path: '/', folders: [], truncated: false }),
      readFile: async () => Buffer.alloc(0),
      shell: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }),
      close: () => {},
    }) as unknown as CodexRpc;

    // Peer / account Gate exposing /api/monitor and /api/servers/:id/sessions/:thread[/compact].
    const peerDb = createDb(':memory:');
    dbs.push(peerDb);
    const codex = new CodexService(async () => fakeRpc, 3_000);
    const peerAgents = new AgentService([{ tool: { id: 'codex', name: 'Codex', executable: 'codex', description: '' }, createBackend: () => codex }], 'codex');
    services.push(peerAgents);
    peerAgents.sync([localServer('local-codex', 'codex')]);
    await codex.refresh('local-codex');

    const peerApp = express();
    peerApp.use(express.json());
    peerApp.get('/api/monitor', (_req, res) => { res.json(peerAgents.monitor()); });
    const peerApi = express.Router();
    registerSessionRoutes(peerApi, {
      db: peerDb,
      agents: peerAgents,
      hosts: (async () => []) as any,
      discover: (async () => []) as any,
      manager: {} as any,
      sync: () => {},
    });
    peerApp.use('/api', peerApi);
    peerApp.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(error instanceof HttpError ? error.status : 400).json({ error: error.message });
    });
    const peer = await listen(peerApp);

    // Parent Gate forwarding /api/servers/:id/* through Gateways.
    const parentDb = createDb(':memory:');
    dbs.push(parentDb);
    const gateways = new Gateways(parentDb, () => {});
    gatewaysList.push(gateways);
    gateways.attachAccount(
      { id: 'acct-1', instanceId: 'inst-1', name: 'Peer', url: `http://127.0.0.1:${peer.port}`, token: 'tok' },
      () => localServer('local-codex', 'codex'),
    );
    await gateways.monitor();

    const parentApp = express();
    parentApp.use(express.json());
    parentApp.get('/api/monitor', async (_req, res) => { res.json(await gateways.monitor(true)); });
    parentApp.use('/api', gateways.router());
    const parent = await listen(parentApp);
    const outerDb = createDb(':memory:');
    dbs.push(outerDb);
    outerDb.saveGateway({ id: 'outer', instanceId: 'outer-1', name: 'Parent', url: 'http://127.0.0.1:' + parent.port, token: 'tok' });
    const outer = new Gateways(outerDb, () => {});
    gatewaysList.push(outer);

    // Parent forwards session detail (including capabilities.compact) and POST /compact to peer Gate.
    const detailRes = await fetch(`http://127.0.0.1:${parent.port}/api/servers/local-codex/sessions/th-remote`);
    expect(detailRes.status).toBe(200);
    const detail = await detailRes.json() as { capabilities?: { compact?: boolean } };
    expect(detail.capabilities?.compact).toBe(true);

    const compactRequest = fetch(`http://127.0.0.1:${parent.port}/api/servers/local-codex/sessions/th-remote/compact`, { method: 'POST' });
    await vi.waitFor(() => expect(requests).toContain('thread/compact/start'), { interval: 5 });
    const active = await outer.monitor();
    expect(peerAgents.busy).toBe(true);
    expect(accountBusy({ servers: [{ ...active.servers[0], sessions: [] }] })).toBe(true);
    expect(await peerAgents.scheduleAvailability('local-codex', 'th-remote')).toBe('busy');
    await expect(peerAgents.input('local-codex', 'th-remote', 'Too early')).rejects.toThrow('compaction');
    await expect(peerAgents.input('local-codex', 'th-remote', 'Steer', 'tc-remote')).rejects.toThrow('compaction');
    const detailDuring = await fetch('http://127.0.0.1:' + parent.port + '/api/servers/local-codex/sessions/th-remote');
    turnsList[0].status = 'completed';
    const compactRes = await compactRequest;
    expect(peerAgents.busy).toBe(false);
    expect(active.servers[0].sessions[0]).toMatchObject({ state: 'running', compacting: true });
    expect(await detailDuring.json()).toMatchObject({ session: { state: 'running', compacting: true } });
    const idle = await outer.monitor();
    expect(idle.servers[0].sessions[0].compacting).toBeUndefined();
    expect(accountBusy(idle)).toBe(false);
    expect(compactRes.status).toBe(200);
    expect(await compactRes.json()).toEqual({ compacted: true });
    expect(requests).toContain('thread/compact/start');
    expect(requests).not.toContain('turn/interrupt');
  });

  it('keeps late Codex cleanup marked until idle, then allows the next normal turn', async () => {
    let state = 'idle';
    let turns: { id: string; status: string }[] = [];
    const rpc = Object.assign(new EventEmitter(), {
      request: async (method: string) => {
        if (method === 'thread/list') return { data: [{ id: 'th', status: { type: state } }] };
        if (method === 'thread/turns/list') return { data: turns };
        if (method === 'thread/compact/start') {
          state = 'active';
          turns = [{ id: 'compact', status: 'inProgress' }];
        }
        if (method === 'turn/start') state = 'active';
        return {};
      },
      projectPaths: async (dirs: string[]) => dirs,
      close: () => {},
    }) as unknown as CodexRpc;
    const backend = new CodexService(async () => rpc, 60);
    backend.sync([localServer('cx', 'codex')]);
    const current = async () => {
      await backend.refresh('cx');
      return backend.monitor().servers[0].sessions[0];
    };
    try {
      await current();
      await expect(backend.compact('cx', 'th')).rejects.toThrow('timed out');
      expect(await current()).toMatchObject({ state: 'running', compacting: true });
      await expect(backend.input('cx', 'th', 'Busy')).rejects.toThrow('compaction');
      turns[0].status = 'failed';
      state = 'idle';
      await backend.input('cx', 'th', 'Next');
      const next = await current();
      expect(next.state).toBe('running');
      expect(next.compacting).toBeUndefined();
    } finally { backend.close(); }
  });

  it('never triggers automatic compaction on normal high-token conversations when /compact is not requested', async () => {
    // 1) Claude normal conversation at 260,000 context tokens.
    const claudeInputs: string[] = [];
    const makeQuery = (prompt: AsyncIterable<any>): SdkQuery => {
      async function* stream() {
        for await (const msg of prompt) {
          const text: string = msg.message?.content?.[0]?.text ?? '';
          claudeInputs.push(text);
          yield {
            type: 'assistant',
            uuid: `a-${claudeInputs.length}`,
            message: {
              id: `m-${claudeInputs.length}`,
              usage: { input_tokens: 1_000, cache_read_input_tokens: 259_000, output_tokens: 50 },
              content: [{ type: 'text', text: `Reply ${claudeInputs.length}` }],
            },
          };
          yield { type: 'result', subtype: 'success', is_error: false, result: `Reply ${claudeInputs.length}` };
        }
      }
      const gen = stream();
      return Object.assign(gen, {
        interrupt: async () => {},
        setModel: async () => {},
        close: () => { void gen.return(undefined); },
      });
    };
    const sdk: SdkModule = {
      query: ({ prompt }) => makeQuery(prompt),
      listSessions: async () => [],
      getSessionMessages: async () => [],
      forkSession: async () => ({ sessionId: 'forked' }),
    };

    const claude = createClaudeBackend(undefined, async () => sdk);
    (claude as any).executable = async () => ({ file: '/usr/bin/claude', path: '/usr/bin' });

    // 2) Codex normal conversation at 260,000 context tokens.
    const rpcEvents = new EventEmitter();
    const codexMethods: string[] = [];
    const codexItems: any[] = [];
    const fakeRpc = Object.assign(rpcEvents, {
      request: async (method: string, params?: any) => {
        codexMethods.push(method);
        if (method === 'thread/start') return { thread: { id: 'th-normal', cwd: '/tmp', status: { type: 'idle' } } };
        if (method === 'thread/read') return { thread: { id: params.threadId, cwd: '/tmp', status: { type: 'idle' } } };
        if (method === 'thread/items/list') return { data: codexItems, nextCursor: null };
        if (method === 'thread/turns/list') return { data: [{ id: 'tn-1', status: 'completed' }] };
        if (method === 'turn/start') {
          const text = params.input?.[0]?.text ?? '';
          codexItems.unshift(
            { item: { id: `ca-${codexMethods.length}`, type: 'agentMessage', text: `Codex reply: ${text}` } },
            { item: { id: `cu-${codexMethods.length}`, type: 'userMessage', content: [{ type: 'text', text }] } },
          );
          rpcEvents.emit('event', {
            method: 'thread/tokenUsage/updated',
            params: { threadId: params.threadId, tokenUsage: { last: { totalTokens: 260_000 }, total: { totalTokens: 520_000 } } },
          });
          return { turn: { id: `tn-${codexMethods.length}` } };
        }
        return {};
      },
      send: async () => {},
      projectPaths: async (dirs: string[]) => dirs,
      listDirectory: async () => ({ entries: [], truncated: false }),
      listFolders: async () => ({ path: '/', folders: [], truncated: false }),
      readFile: async () => Buffer.alloc(0),
      shell: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }),
      close: () => {},
    }) as unknown as CodexRpc;
    const codex = new CodexService(async () => fakeRpc);

    const agents = new AgentService([
      { tool: { id: 'claude', name: 'Claude Code', executable: 'claude', description: '' }, createBackend: () => claude },
      { tool: { id: 'codex', name: 'Codex', executable: 'codex', description: '' }, createBackend: () => codex },
    ], 'codex');
    services.push(agents);
    agents.sync([localServer('c-norm', 'claude'), localServer('x-norm', 'codex')]);

    // Multiple normal turns on Claude over 260k tokens -> zero /compact calls, usage and items untouched.
    const cSession = await agents.create('c-norm', '/tmp');
    for (const msg of ['First normal turn', 'Second normal turn']) {
      await agents.input('c-norm', cSession.id, msg);
      for (let i = 0; i < 40 && (await agents.detail('c-norm', cSession.id)).turnId !== null; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    const cDetail = await agents.detail('c-norm', cSession.id);
    expect(claudeInputs).toEqual(['First normal turn', 'Second normal turn']);
    expect(cDetail.usage?.contextTokens).toBe(260_000);
    expect(cDetail.items.map((i) => i.text)).toEqual(['First normal turn', 'Reply 1', 'Second normal turn', 'Reply 2']);

    // Multiple normal turns on Codex over 260k tokens -> zero thread/compact/start calls, usage and items untouched.
    const xSession = await agents.create('x-norm', '/tmp');
    await agents.input('x-norm', xSession.id, 'First codex turn');
    await agents.input('x-norm', xSession.id, 'Second codex turn');
    const xDetail = await agents.detail('x-norm', xSession.id);
    expect(codexMethods).not.toContain('thread/compact/start');
    expect(codexMethods).not.toContain('turn/interrupt');
    expect(xDetail.usage?.contextTokens).toBe(260_000);
    expect(xDetail.items.map((i) => i.text)).toEqual([
      'First codex turn',
      'Codex reply: First codex turn',
      'Second codex turn',
      'Codex reply: Second codex turn',
    ]);
  });

  it('keeps normal Claude session token usage and events unchanged when Claude emits an automatic compact_boundary', async () => {
    const events: string[] = [];
    const makeQuery = (prompt: AsyncIterable<any>): SdkQuery => {
      async function* stream() {
        for await (const _msg of prompt) {
          yield {
            type: 'assistant',
            uuid: 'a-auto',
            message: {
              id: 'm-auto',
              usage: { input_tokens: 100, cache_read_input_tokens: 179_900 },
              content: [{ type: 'text', text: 'Normal reply' }],
            },
          };
          // Claude Code's own auto-compaction emits compact_boundary without any Gate /compact request.
          yield {
            type: 'system',
            subtype: 'compact_boundary',
            compact_metadata: { trigger: 'auto', pre_tokens: 180_000, post_tokens: 24_000 },
          };
          yield { type: 'result', subtype: 'success', is_error: false, result: 'Normal reply' };
        }
      }
      const gen = stream();
      return Object.assign(gen, {
        interrupt: async () => {},
        setModel: async () => {},
        close: () => { void gen.return(undefined); },
      });
    };

    const sdk: SdkModule = {
      query: ({ prompt }) => makeQuery(prompt),
      listSessions: async () => [],
      getSessionMessages: async () => [],
      forkSession: async () => ({ sessionId: 'forked' }),
    };

    const claude = createClaudeBackend(undefined, async () => sdk);
    (claude as any).executable = async () => ({ file: '/usr/bin/claude', path: '/usr/bin' });
    claude.sync([localServer('c-auto', 'claude')]);
    const session = await claude.create('c-auto', '/tmp');
    claude.on('event', (event) => { events.push(event.type); });

    await claude.input('c-auto', session.id, 'Normal message');
    for (let i = 0; i < 40 && (await claude.detail('c-auto', session.id)).turnId !== null; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const detail = await claude.detail('c-auto', session.id);
    // Token usage stays at the assistant message's 180,000 (not overwritten by compact_boundary),
    // and only the normal 4 events fire (user item, input changed, assistant item, finish changed).
    expect(detail.usage?.contextTokens).toBe(180_000);
    expect(events).toEqual(['item', 'changed', 'item', 'changed']);
    claude.close();
  });
});
