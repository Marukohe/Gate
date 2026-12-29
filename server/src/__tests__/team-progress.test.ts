import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentService } from '../agents/service.js';
import { gateAuth } from '../auth.js';
import { createDb } from '../db.js';
import { Gateways } from '../gateways.js';
import { httpStatus } from '../http-error.js';
import { teamRoutes } from '../routes/teams.js';
import { extractRecentSays, stripGateTeamBlocks, TeamEngine } from '../teams/engine.js';
import { deliveryTag } from '../teams/protocol.js';
import { createTeamTransport, type TeamTransport, type TurnState } from '../teams/transport.js';
import type { Item, MonitorServer, SessionDetail, TeamMemberProgress } from '../types.js';

function startApp(app: express.Express) {
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve) => {
    const server = createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function createFakeTransport() {
  let nextSession = 1;
  const sessions = new Map<string, { busy: boolean; items: Item[]; cwd: string }>();
  const readCounts = new Map<string, number>();

  const transport: TeamTransport = {
    servers: async () => [{
      id: 'srv-1', name: 'Local', host: 'localhost', port: 22, username: 'me',
      state: 'connected', tool: 'claude', toolName: 'Claude Code', sessions: [], hasMore: false,
    }],
    start: async (_serverId, cwd, prompt) => {
      const sessionId = `sess-${nextSession++}`;
      sessions.set(sessionId, {
        busy: true,
        cwd,
        items: [{ id: `u-${Date.now()}-${Math.random()}`, kind: 'user', text: prompt }],
      });
      return { sessionId };
    },
    send: async (_serverId, sessionId, prompt) => {
      const entry = sessions.get(sessionId);
      if (!entry) throw new Error('missing session');
      entry.busy = true;
      entry.items.push({ id: `u-${Date.now()}-${Math.random()}`, kind: 'user', text: prompt });
    },
    read: async (_serverId, sessionId): Promise<TurnState> => {
      readCounts.set(sessionId, (readCounts.get(sessionId) ?? 0) + 1);
      const entry = sessions.get(sessionId);
      if (!entry) throw new Error('missing session');
      return { busy: entry.busy, asking: false, turnId: null, items: [...entry.items], cwd: entry.cwd };
    },
    shell: async () => ({ stdout: '', stderr: '', exitCode: 0, timedOut: false, truncated: false }),
    worktrees: async () => null,
    addWorktree: async () => {},
    interrupt: async () => {},
    rename: async () => {},
  };

  return { transport, sessions, readCounts };
}

describe('extractRecentSays and stripGateTeamBlocks', () => {
  it('strips complete, multi-backtick, empty, and unclosed streaming gate-team blocks while preserving normal fences', () => {
    expect(stripGateTeamBlocks('先改接口。\n\n```gate-team\n{"say":"done","actions":[]}\n```').trim()).toBe('先改接口。');
    expect(stripGateTeamBlocks('检查完毕。\n\n````gate-team\n{"say":"with ``` fence","actions":[]}\n````').trim()).toBe('检查完毕。');
    expect(stripGateTeamBlocks('正在流式输出。\n```gate-team\n{"say":"half').trim()).toBe('正在流式输出。');
    expect(stripGateTeamBlocks('```gate-team\n```').trim()).toBe('');
    expect(stripGateTeamBlocks('```gate-team\n{"say":"only block","actions":[]}\n```').trim()).toBe('');
    expect(stripGateTeamBlocks('看看代码：\n```ts\nconst x = 1;\n```').trim()).toBe('看看代码：\n```ts\nconst x = 1;\n```');
  });

  it('keeps up to 3 assistant remarks newest-first, ignores tool/user/notice items, and truncates to 200 code points safely', () => {
    const emojiLong = '🚀'.repeat(210);
    const items: Item[] = [
      { id: '1', kind: 'user', text: '[team message abc] 去做任务' },
      { id: '2', kind: 'assistant', text: '第一句会被挤掉' },
      { id: '3', kind: 'tool', title: 'Bash', text: 'npm test', status: 'completed' },
      { id: '4', kind: 'assistant', text: '第二句保留' },
      { id: '5', kind: 'notice', text: 'Compacted context' },
      { id: '6', kind: 'assistant', text: emojiLong },
      { id: '7', kind: 'user', text: '用户中途插话，不应出现' },
      { id: '8', kind: 'assistant', text: '最新一句\n换行合并。\n\n```gate-team\n{"say":"汇报","actions":[]}\n```' },
      { id: '9', kind: 'assistant', text: '```gate-team\n{"say":"纯块应跳过","actions":[]}\n```' },
    ];
    const says = extractRecentSays(items);
    expect(says).toHaveLength(3);
    expect(says[0]).toBe('最新一句 换行合并。');
    expect([...says[1]]).toHaveLength(200);
    expect(says[1]).toBe(`${'🚀'.repeat(199)}…`);
    expect(says[2]).toBe('第二句保留');
  });

  it('strips complete and streaming gate-team blocks split across multiple assistant items', () => {
    const completeSplit: Item[] = [
      { id: '1', kind: 'assistant', text: '先检查了日志。' },
      { id: '2', kind: 'assistant', text: '准备收尾。\n\n```gate-team\n{"say":"做完了",' },
      { id: '3', kind: 'assistant', text: '"actions":[{"type":"done","summary":"ok"}]}\n```' },
    ];
    expect(extractRecentSays(completeSplit)).toEqual(['准备收尾。', '先检查了日志。']);

    const streamingSplit: Item[] = [
      { id: '1', kind: 'assistant', text: '正在整理说明。\n```gate-team\n{"say":"半截",' },
      { id: '2', kind: 'assistant', text: '"actions":[{"type":"done","summary":"流式未闭合' },
    ];
    expect(extractRecentSays(streamingSplit)).toEqual(['正在整理说明。']);

    const fourBacktickSplit: Item[] = [
      { id: '1', kind: 'assistant', text: '外层四反引号。\n````gate-team\n{"say":"```ts\\ncode\\n```",' },
      { id: '2', kind: 'assistant', text: '```\n"actions":[]}' },
      { id: '3', kind: 'assistant', text: '````' },
    ];
    expect(extractRecentSays(fourBacktickSplit)).toEqual(['外层四反引号。']);
  });
});

describe('GET /api/teams/:id/members/:member/progress', () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  afterEach(async () => {
    vi.useRealTimers();
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setupHttp(token = 'secret-token') {
    const db = createDb(':memory:');
    cleanups.push(() => db.close());
    const fake = createFakeTransport();
    const engine = new TeamEngine(db.teams, fake.transport, () => {}, { pollInterval: 0, settleTime: 0 });
    const app = express();
    app.use(express.json());
    app.use('/api', gateAuth(token, 'inst-1').router);
    app.use('/api', teamRoutes(db, engine, fake.transport, () => {}));
    app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(httpStatus(error)).json({ error: error.message });
    });
    const srv = await startApp(app);
    cleanups.push(srv.close);

    const headers = { Authorization: `Bearer ${token}` };
    const getProgress = async (teamId: string, memberId: string, auth = true) => {
      const res = await fetch(`${srv.url}/api/teams/${teamId}/members/${memberId}/progress`, {
        headers: auth ? headers : undefined,
      });
      return { status: res.status, cacheControl: res.headers.get('cache-control'), body: await res.json() as TeamMemberProgress & { error?: string } };
    };

    const team = db.teams.createTeam('Gate', 'Build Gate', [
      { handle: 'Claude', role: 'lead', duty: 'Lead', serverId: 'srv-1', cwd: '/repo' },
      { handle: 'WorkerA', role: 'developer', duty: 'Backend', serverId: 'srv-1', cwd: '/repo' },
    ]);
    const members = db.teams.members(team.id);
    const lead = members.find((m) => m.role === 'lead')!;
    const dev = members.find((m) => m.role === 'developer')!;
    return { db, fake, engine, app, srv, team, lead, dev, getProgress, token };
  }

  it('enforces auth, returns 404 for unknown team/member, and never reads session on GET', async () => {
    const { db, fake, team, lead, dev, getProgress } = await setupHttp();
    const otherTeam = db.teams.createTeam('Other', 'Other', [
      { handle: 'Lead2', role: 'lead', duty: '', serverId: 'srv-1', cwd: '/repo' },
      { handle: 'Dev2', role: 'developer', duty: '', serverId: 'srv-1', cwd: '/repo' },
    ]);
    const otherMember = db.teams.members(otherTeam.id)[0];

    expect((await getProgress(team.id, dev.id, false)).status).toBe(401);
    expect((await getProgress('no-such-team', dev.id)).status).toBe(404);
    expect((await getProgress(team.id, 'no-such-member')).status).toBe(404);
    expect((await getProgress(team.id, otherMember.id)).status).toBe(404);

    // Unread member: no says and no changedAt, no-store header, zero transport reads.
    const initial = await getProgress(team.id, lead.id);
    expect(initial.status).toBe(200);
    expect(initial.cacheControl).toBe('no-store');
    expect(initial.body).toEqual({});
    expect('says' in initial.body).toBe(false);
    expect(fake.readCounts.size).toBe(0);
  });

  it('distinguishes unread vs silent turn, tracks says and changedAt, keeps last turn when idle, resets on new turn, and clears after restart', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-12-29T05:00:00.000Z'));
    const { db, fake, engine, srv, team, lead, getProgress, token } = await setupHttp();

    // Start turn 1 for lead via a user message.
    engine.say(team, '请看一下进展');
    await engine.tick(); // sends delivery 1 -> status running, not yet polled!
    const delivery1 = db.teams.deliveries('running').find((d) => d.memberId === lead.id)!;
    expect(delivery1).toBeTruthy();
    const sess1 = fake.sessions.get(delivery1.sessionId!)!;
    const readsBeforeGet = fake.readCounts.get(delivery1.sessionId!) ?? 0;

    // Before first poll: says is omitted (unread).
    const beforePoll = await getProgress(team.id, lead.id);
    expect(beforePoll.status).toBe(200);
    expect(beforePoll.body).toEqual({});
    expect(fake.readCounts.get(delivery1.sessionId!) ?? 0).toBe(readsBeforeGet);

    // Poll 1: member only ran a tool, has not spoken -> says: [] (empty array, distinct from unread).
    vi.setSystemTime(new Date('2026-12-29T05:00:05.000Z'));
    sess1.items.push({ id: 't1', kind: 'tool', title: 'Read engine.ts', text: '...', status: 'running' });
    await engine.tick();
    const afterSilentPoll = await getProgress(team.id, lead.id);
    expect(afterSilentPoll.body).toEqual({ says: [], changedAt: Date.parse('2026-12-29T05:00:05.000Z') });

    // Poll 2 with no change: changedAt stays at 05:00:05.
    vi.setSystemTime(new Date('2026-12-29T05:00:20.000Z'));
    await engine.tick();
    expect((await getProgress(team.id, lead.id)).body).toEqual({ says: [], changedAt: Date.parse('2026-12-29T05:00:05.000Z') });

    // Poll 3: member speaks 4 times (including a streaming gate-team block and >200 char text); changedAt advances.
    vi.setSystemTime(new Date('2026-12-29T05:00:30.000Z'));
    const longMsg = '甲'.repeat(230);
    sess1.items.push(
      { id: 'a1', kind: 'assistant', text: '第一句太早应被挤出' },
      { id: 'a2', kind: 'assistant', text: '先查了路由' },
      { id: 'a3', kind: 'assistant', text: longMsg },
      { id: 'a4', kind: 'assistant', text: '准备整理结果\n```gate-team\n{"say":"in-progress' },
    );
    await engine.tick();
    const readsAfterPoll3 = fake.readCounts.get(delivery1.sessionId!)!;
    const afterSpeech = await getProgress(team.id, lead.id);
    expect(afterSpeech.body.changedAt).toBe(Date.parse('2026-12-29T05:00:30.000Z'));
    expect(afterSpeech.body.says).toHaveLength(3);
    expect(afterSpeech.body.says![0]).toBe('准备整理结果');
    expect([...afterSpeech.body.says![1]]).toHaveLength(200);
    expect(afterSpeech.body.says![1].endsWith('…')).toBe(true);
    expect(afterSpeech.body.says![2]).toBe('先查了路由');
    // HTTP GET must NOT trigger extra transport.read calls.
    expect(fake.readCounts.get(delivery1.sessionId!)).toBe(readsAfterPoll3);

    // Turn 1 finishes with a final gate-team block: idle member still exposes turn 1's says & changedAt.
    vi.setSystemTime(new Date('2026-12-29T05:00:40.000Z'));
    sess1.items[sess1.items.length - 1] = {
      id: 'a4',
      kind: 'assistant',
      text: '已确认没有问题。\n\n```gate-team\n{"say":"检查完了","actions":[]}\n```',
    };
    sess1.busy = false;
    await engine.tick();
    expect(db.teams.deliveries('running')).toHaveLength(0);
    const whenIdle = await getProgress(team.id, lead.id);
    expect(whenIdle.body.changedAt).toBe(Date.parse('2026-12-29T05:00:40.000Z'));
    expect(whenIdle.body.says?.[0]).toBe('已确认没有问题。');
    expect(whenIdle.body.says?.[2]).toBe('先查了路由');

    // Start turn 2 for the same member: before turn 2 is polled, old turn 1 says must NOT leak!
    vi.setSystemTime(new Date('2026-12-29T05:01:00.000Z'));
    engine.say(team, '再查第二个问题');
    await engine.tick(); // sends delivery 2 -> running, not yet polled
    const delivery2 = db.teams.deliveries('running').find((d) => d.memberId === lead.id)!;
    expect(delivery2.id).not.toBe(delivery1.id);
    expect((await getProgress(team.id, lead.id)).body).toEqual({});

    // Poll turn 2 before speech -> empty array (not turn 1's remarks).
    vi.setSystemTime(new Date('2026-12-29T05:01:05.000Z'));
    await engine.tick();
    expect((await getProgress(team.id, lead.id)).body).toEqual({ says: [], changedAt: Date.parse('2026-12-29T05:01:05.000Z') });

    // Poll turn 2 after speech -> only turn 2's remarks.
    vi.setSystemTime(new Date('2026-12-29T05:01:10.000Z'));
    sess1.items.push({ id: 'a5', kind: 'assistant', text: '开始看第二个问题' });
    await engine.tick();
    expect((await getProgress(team.id, lead.id)).body).toEqual({
      says: ['开始看第二个问题'],
      changedAt: Date.parse('2026-12-29T05:01:10.000Z'),
    });

    // Simulate server restart: brand new TeamEngine over the same DB (with delivery2 still running in SQLite).
    const restartedEngine = new TeamEngine(db.teams, fake.transport, () => {}, { pollInterval: 0, settleTime: 0 });
    expect(restartedEngine.memberProgress(team.id, lead.id)).toEqual({});
    vi.setSystemTime(new Date('2026-12-29T05:01:15.000Z'));
    await restartedEngine.tick();
    expect(restartedEngine.memberProgress(team.id, lead.id)).toEqual({
      says: ['开始看第二个问题'],
      changedAt: Date.parse('2026-12-29T05:01:15.000Z'),
    });

    // Long turn where the prompt scrolled off the latest page and only tools remain visible:
    // earlier captured says for the same delivery are preserved instead of wiped to [].
    vi.setSystemTime(new Date('2026-12-29T05:01:20.000Z'));
    sess1.items = [{ id: 't-only', kind: 'tool', title: 'Run tests', text: 'vitest', status: 'running' }];
    await restartedEngine.tick();
    expect(restartedEngine.memberProgress(team.id, lead.id)).toEqual({
      says: ['开始看第二个问题'],
      changedAt: Date.parse('2026-12-29T05:01:20.000Z'),
    });

    // Finish turn 2 cleanly, then test renew clearing cached progress and DELETE team returning 404.
    vi.setSystemTime(new Date('2026-12-29T05:01:25.000Z'));
    sess1.items = [
      { id: 'u2', kind: 'user', text: `${deliveryTag(delivery2.id)} ...` },
      { id: 'a5', kind: 'assistant', text: '第二个问题已查清。\n```gate-team\n{"say":"好了","actions":[]}\n```' },
    ];
    sess1.busy = false;
    await engine.tick();
    expect((await getProgress(team.id, lead.id)).body.says).toEqual(['第二个问题已查清。']);

    engine.renew(lead.id);
    expect((await getProgress(team.id, lead.id)).body).toEqual({});

    const delRes = await fetch(`${srv.url}/api/teams/${team.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(delRes.status).toBe(204);
    expect((await getProgress(team.id, lead.id)).status).toBe(404);
  });

  it('keeps unread when turn 2 prompt has not echoed yet and excludes post-reply unrelated user turns when busy or idle', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-12-29T06:00:00.000Z'));
    const { db, fake, engine, team, lead, getProgress } = await setupHttp();

    // Turn 1 completes with its prompt + reply.
    engine.say(team, '第一轮任务');
    await engine.tick();
    const delivery1 = db.teams.deliveries('running').find((d) => d.memberId === lead.id)!;
    const sess = fake.sessions.get(delivery1.sessionId!)!;
    sess.items.push({
      id: 'a1',
      kind: 'assistant',
      text: '第一轮发言。\n```gate-team\n{"say":"第一轮好了","actions":[]}\n```',
    });
    sess.busy = false;
    await engine.tick();
    expect(db.teams.deliveries('running')).toHaveLength(0);
    expect((await getProgress(team.id, lead.id)).body.says).toEqual(['第一轮发言。']);

    // Turn 2 starts, but on the first busy poll the latest page only has Turn 1's trailing assistant
    // item (Turn 1 prompt scrolled off, Turn 2 prompt has not echoed yet).
    vi.setSystemTime(new Date('2026-12-29T06:01:00.000Z'));
    engine.say(team, '第二轮任务');
    await engine.tick(); // sends delivery 2
    const delivery2 = db.teams.deliveries('running').find((d) => d.memberId === lead.id)!;
    expect(delivery2.id).not.toBe(delivery1.id);
    const turn2Prompt = sess.items.at(-1)!;
    sess.items = [{ id: 'a1', kind: 'assistant', text: '第一轮末尾残留发言。' }];
    sess.busy = true;

    vi.setSystemTime(new Date('2026-12-29T06:01:05.000Z'));
    await engine.tick();
    // Must stay unread — never attribute Turn 1's trailing assistant item to Turn 2.
    expect((await getProgress(team.id, lead.id)).body).toEqual({});

    // Once Turn 2 prompt echoes, Turn 2 is attributed cleanly (silent so far).
    vi.setSystemTime(new Date('2026-12-29T06:01:10.000Z'));
    sess.items = [{ id: 'a1', kind: 'assistant', text: '第一轮末尾残留发言。' }, turn2Prompt];
    await engine.tick();
    expect((await getProgress(team.id, lead.id)).body).toEqual({
      says: [],
      changedAt: Date.parse('2026-12-29T06:01:10.000Z'),
    });

    // Turn 2 emits a reply with a complete gate-team block (split across two assistant items!),
    // followed by an unrelated normal user question and assistant answer in the same session.
    vi.setSystemTime(new Date('2026-12-29T06:01:20.000Z'));
    sess.items.push(
      { id: 'a2-1', kind: 'assistant', text: '第二轮进展说明。\n```gate-team\n{"say":"第二轮好了",' },
      { id: 'a2-2', kind: 'assistant', text: '"actions":[]}\n```' },
      { id: 'u-unrelated', kind: 'user', text: '顺便问个无关问题' },
      { id: 'a-unrelated', kind: 'assistant', text: '这是无关回答，绝对不能出现在进展里' },
    );
    await engine.tick(); // still busy
    expect((await getProgress(team.id, lead.id)).body.says).toEqual(['第二轮进展说明。']);

    // Even when the session goes idle and Turn 2 finishes, the unrelated reply must stay excluded.
    vi.setSystemTime(new Date('2026-12-29T06:01:25.000Z'));
    sess.busy = false;
    await engine.tick();
    expect(db.teams.deliveries('running')).toHaveLength(0);
    expect((await getProgress(team.id, lead.id)).body.says).toEqual(['第二轮进展说明。']);
  });

  it('merges paginated assistant items across long turns without losing or duplicating the latest 3 remarks', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-12-29T06:10:00.000Z'));
    const { db, fake, engine, team, lead, getProgress } = await setupHttp();

    engine.say(team, '长轮次翻页测试');
    await engine.tick();
    const delivery = db.teams.deliveries('running').find((d) => d.memberId === lead.id)!;
    const sess = fake.sessions.get(delivery.sessionId!)!;

    // Poll 1: prompt + 3 remarks visible.
    vi.setSystemTime(new Date('2026-12-29T06:10:05.000Z'));
    sess.items.push(
      { id: 'a1', kind: 'assistant', text: '第一句' },
      { id: 'a2', kind: 'assistant', text: '第二句' },
      { id: 'a3', kind: 'assistant', text: '第三句' },
    );
    await engine.tick();
    expect((await getProgress(team.id, lead.id)).body.says).toEqual(['第三句', '第二句', '第一句']);

    // Poll 2: prompt, a1, a2 scrolled off the latest page; only a3 + tool remain.
    vi.setSystemTime(new Date('2026-12-29T06:10:10.000Z'));
    sess.items = [
      { id: 'a3', kind: 'assistant', text: '第三句' },
      { id: 't1', kind: 'tool', title: 'Bash', text: 'npm test', status: 'running' },
    ];
    await engine.tick();
    expect((await getProgress(team.id, lead.id)).body.says).toEqual(['第三句', '第二句', '第一句']);

    // Poll 3: a3 streams more text in place without duplicating.
    vi.setSystemTime(new Date('2026-12-29T06:10:15.000Z'));
    sess.items = [
      { id: 'a3', kind: 'assistant', text: '第三句补充' },
      { id: 't1', kind: 'tool', title: 'Bash', text: 'npm test', status: 'completed' },
    ];
    await engine.tick();
    expect((await getProgress(team.id, lead.id)).body.says).toEqual(['第三句补充', '第二句', '第一句']);

    // Poll 4: a3 also scrolled off; new a4 appears on the latest page.
    vi.setSystemTime(new Date('2026-12-29T06:10:20.000Z'));
    sess.items = [
      { id: 't2', kind: 'tool', title: 'Read', text: 'routes.ts', status: 'completed' },
      { id: 'a4', kind: 'assistant', text: '第四句' },
    ];
    await engine.tick();
    expect((await getProgress(team.id, lead.id)).body.says).toEqual(['第四句', '第三句补充', '第二句']);

    // Poll 5 & 6: a split gate-team block spans across scrolled pages (a5 opens, a6 closes).
    vi.setSystemTime(new Date('2026-12-29T06:10:25.000Z'));
    sess.items = [
      { id: 'a5', kind: 'assistant', text: '```gate-team\n{"say":"收尾",' },
    ];
    await engine.tick();
    expect((await getProgress(team.id, lead.id)).body.says).toEqual(['第四句', '第三句补充', '第二句']);

    vi.setSystemTime(new Date('2026-12-29T06:10:30.000Z'));
    sess.items = [
      { id: 'a6', kind: 'assistant', text: '"actions":[{"type":"done","summary":"done"}]}\n```' },
    ];
    await engine.tick();
    expect((await getProgress(team.id, lead.id)).body.says).toEqual(['第四句', '第三句补充', '第二句']);
  });

  it('does not resurrect the previous turn after a newly started turn is cancelled or fails without a found prompt', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date('2026-12-29T06:20:00.000Z'));
    const { db, fake, engine, team, dev, getProgress } = await setupHttp();

    // Case 1: Turn 1 finishes on dev, Turn 2 starts and is cancelled before its first poll.
    const first = engine.say(team, '第一轮任务', { memberIds: [dev.id] });
    await engine.tick();
    const delivery1 = db.teams.deliveries('running').find((d) => d.memberId === dev.id)!;
    const sess = fake.sessions.get(delivery1.sessionId!)!;
    sess.items.push({
      id: 'd1-a1',
      kind: 'assistant',
      text: '第一句。\n```gate-team\n{"say":"第一轮完成","actions":[]}\n```',
    });
    sess.busy = false;
    await engine.tick();
    expect(db.teams.deliveries('running')).toHaveLength(0);
    expect((await getProgress(team.id, dev.id)).body).toEqual({
      says: ['第一句。'],
      changedAt: Date.parse('2026-12-29T06:20:00.000Z'),
    });

    vi.setSystemTime(new Date('2026-12-29T06:21:00.000Z'));
    const second = engine.say(team, '第二轮任务', { memberIds: [dev.id] });
    expect(second.taskId).not.toBe(first.taskId);
    await engine.tick(); // claims and sends Turn 2 -> running, not yet polled
    expect(db.teams.deliveries('running').some((d) => d.memberId === dev.id && d.taskId === second.taskId)).toBe(true);
    expect((await getProgress(team.id, dev.id)).body).toEqual({});

    await engine.cancel(second.taskId);
    expect(db.teams.deliveries('running')).toHaveLength(0);
    expect(db.teams.task(second.taskId)?.phase).toBe('cancelled');
    // Must stay unread ({}), never resurrect Turn 1's says or changedAt.
    expect((await getProgress(team.id, dev.id)).body).toEqual({});

    // Case 2: Turn 3 finishes and caches remarks, then Turn 4 starts and fails because its prompt never appears.
    sess.busy = false;
    vi.setSystemTime(new Date('2026-12-29T06:22:00.000Z'));
    engine.say(team, '第三轮任务', { memberIds: [dev.id] });
    await engine.tick();
    expect(db.teams.deliveries('running').some((d) => d.memberId === dev.id)).toBe(true);
    sess.items.push({
      id: 'd3-a1',
      kind: 'assistant',
      text: '第三轮发言。\n```gate-team\n{"say":"第三轮完成","actions":[]}\n```',
    });
    sess.busy = false;
    await engine.tick();
    expect((await getProgress(team.id, dev.id)).body.says).toEqual(['第三轮发言。']);

    vi.setSystemTime(new Date('2026-12-29T06:23:00.000Z'));
    const fourth = engine.say(team, '第四轮任务', { memberIds: [dev.id] });
    await engine.tick(); // starts Turn 4 -> running
    expect((await getProgress(team.id, dev.id)).body).toEqual({});

    // Simulate missing prompt in session history when session goes idle -> Turn 4 fails.
    sess.items = [{ id: 'd3-a1', kind: 'assistant', text: '第三轮发言。' }];
    sess.busy = false;
    vi.setSystemTime(new Date('2026-12-29T06:23:05.000Z'));
    await engine.tick();
    expect(db.teams.deliveries('running')).toHaveLength(0);
    expect(db.teams.deliveries('failed').some((d) => d.taskId === fourth.taskId && d.memberId === dev.id)).toBe(true);
    // Must stay unread ({}), never resurrect Turn 3's says or changedAt.
    expect((await getProgress(team.id, dev.id)).body).toEqual({});
  });

  it('serves cached progress for a member running on a remote Gateway without extra peer reads', async () => {
    const peerToken = 'peer-secret';
    const localToken = 'local-secret';
    const remoteItems: Item[] = [];
    let peerDetailReads = 0;

    // Peer Gate serving one remote tool connection and its native session detail.
    const peerApp = express();
    peerApp.use(express.json());
    peerApp.use('/api', gateAuth(peerToken, 'peer-inst-1').router);
    peerApp.get('/api/gate', (_req, res) => res.json({ protocol: 1, instanceId: 'peer-inst-1' }));
    peerApp.get('/api/monitor', (_req, res) => {
      const server: MonitorServer = {
        id: 'remote-srv', name: 'RemoteBox', host: 'remote.local', port: 22, username: 'me',
        state: 'connected', tool: 'claude', toolName: 'Claude Code', sessions: [], hasMore: false,
      };
      res.json({ servers: [server] });
    });
    peerApp.post('/api/servers/remote-srv/sessions', (req, res) => {
      const prompt = String(req.body?.prompt ?? '');
      remoteItems.push({ id: 'ru-1', kind: 'user', text: prompt });
      res.json({ session: { id: 'remote-thread-1' } });
    });
    peerApp.get('/api/servers/remote-srv/sessions/remote-thread-1', (_req, res) => {
      peerDetailReads++;
      const detail: SessionDetail = {
        session: {
          id: 'remote-thread-1',
          name: 'Team remote',
          cwd: '/repo',
          preview: '',
          state: 'running',
          updatedAt: Date.now(),
          canInput: true,
        },
        items: [...remoteItems],
        nextCursor: null,
        turnId: 'turn-1',
        requests: [],
        capabilities: { rename: false, images: false, steer: true, models: false, effort: false, interrupt: true },
      };
      res.json(detail);
    });
    const peer = await startApp(peerApp);
    cleanups.push(peer.close);

    // Owning Gate connects to the peer via real Gateways + createTeamTransport.
    const db = createDb(':memory:');
    cleanups.push(() => db.close());
    const gateways = new Gateways(db, () => {});
    cleanups.push(() => gateways.close());

    const localAgents = {
      monitor: () => ({ servers: [] }),
    } as unknown as AgentService;
    const transport = createTeamTransport(localAgents, gateways);
    const engine = new TeamEngine(db.teams, transport, () => {}, { pollInterval: 0, settleTime: 0 });

    const app = express();
    app.use(express.json());
    app.use('/api', gateAuth(localToken, 'local-inst-1').router);
    app.use('/api', gateways.router());
    app.use('/api', teamRoutes(db, engine, transport, () => {}));
    app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(httpStatus(error)).json({ error: error.message });
    });
    const owning = await startApp(app);
    cleanups.push(owning.close);

    const gwRes = await fetch(`${owning.url}/api/gateways`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${localToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'PeerGate', url: peer.url, token: peerToken }),
    });
    expect(gwRes.status).toBe(201);
    const savedGateway = await gwRes.json() as { id: string };

    // Wait for peer monitor to attach and expose the namespaced remote server ID.
    const deadline = Date.now() + 5_000;
    let namespacedServerId = '';
    while (Date.now() < deadline) {
      const snap = await gateways.monitor();
      const found = snap.servers.find((s) => s.gatewayId === savedGateway.id);
      if (found) { namespacedServerId = found.id; break; }
      await new Promise((r) => setTimeout(r, 30));
    }
    expect(namespacedServerId).toBe(`${savedGateway.id}~remote-srv`);

    const team = db.teams.createTeam('RemoteTeam', 'Cross-gateway work', [
      { handle: 'RemoteLead', role: 'lead', duty: 'Lead', serverId: namespacedServerId, cwd: '/repo' },
      { handle: 'RemoteDev', role: 'developer', duty: 'Dev', serverId: namespacedServerId, cwd: '/repo' },
    ]);
    const lead = db.teams.members(team.id).find((m) => m.role === 'lead')!;

    engine.say(team, '帮我检查远端仓库');
    await engine.tick(); // creates session on peer Gateway
    const delivery = db.teams.deliveries('running')[0];
    expect(delivery?.sessionId).toBe('remote-thread-1');
    expect(remoteItems[0]?.text.startsWith(deliveryTag(delivery.id))).toBe(true);

    remoteItems.push(
      { id: 'rt-1', kind: 'tool', title: 'Bash', text: 'git status', status: 'completed' },
      { id: 'ra-1', kind: 'assistant', text: '正在远端机器核对分支状态。' },
    );
    await engine.tick(); // polls remote session via Gateways
    expect(peerDetailReads).toBe(1);

    const res = await fetch(`${owning.url}/api/teams/${team.id}/members/${lead.id}/progress`, {
      headers: { Authorization: `Bearer ${localToken}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json() as TeamMemberProgress;
    expect(body.says).toEqual(['正在远端机器核对分支状态。']);
    expect(typeof body.changedAt).toBe('number');
    // Serving progress must NOT trigger another read to the remote peer Gateway.
    expect(peerDetailReads).toBe(1);
  });
});
