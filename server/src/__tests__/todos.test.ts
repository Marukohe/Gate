import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createDb } from '../db.js';
import { createTodoRunner } from '../todos.js';
import type { AgentService } from '../agents/service.js';

const connection = { name: 'Test', host: 'localhost', username: 'user', port: 22, authType: 'privateKey' as const };
const agentsForTest = () => ({
  todoInput: vi.fn<AgentService['todoInput']>((_server, _session, prompt, claim) =>
    Promise.resolve(claim() ? { turnId: prompt } : 'unavailable')),
  todoProgress: vi.fn<AgentService['todoProgress']>(async () => ({ status: 'running' })),
});

it('runs one todo at a time per native session and pauses on a failed turn', async () => {
  const db = createDb(':memory:');
  try {
    const first = db.createServer(connection);
    const other = db.createServer(connection);
    const one = db.todos.add(first.id, 'same-native-id', 'First task');
    const two = db.todos.add(first.id, 'same-native-id', 'Second task');
    const three = db.todos.add(first.id, 'same-native-id', 'Third task');
    db.todos.add(other.id, 'same-native-id', 'Other tool task');
    const agents = agentsForTest();
    agents.todoInput.mockResolvedValueOnce('busy');
    const runner = createTodoRunner(db.todos, agents);
    await runner.tick();
    expect(db.todos.list(first.id, one.sessionId).map((row) => row.status)).toEqual(['queued', 'queued', 'queued']);
    expect(db.todos.list(other.id, one.sessionId)[0].status).toBe('running');

    await Promise.all([runner.tick(), runner.tick()]);
    expect(db.todos.list(first.id, one.sessionId).map((row) => row.status)).toEqual(['running', 'queued', 'queued']);
    expect(agents.todoInput.mock.calls.filter((call) => call[0] === first.id).map((call) => call[2]))
      .toEqual(['First task', 'First task']);
    expect(db.todos.remove(first.id, one.sessionId, one.id)).toBe(false);
    agents.todoProgress.mockImplementation(async (_server, _session, turn) => turn === 'First task' ? { status: 'done' } :
      turn === 'Second task' ? { status: 'failed', error: 'Stopped' } : { status: 'running' });
    await runner.tick();
    expect(db.todos.list(first.id, one.sessionId).map((row) => row.status)).toEqual(['done', 'queued', 'queued']);
    await runner.tick();
    await runner.tick();
    expect(db.todos.list(first.id, one.sessionId)[1]).toMatchObject({ status: 'needs_review', error: 'Stopped' });
    await runner.tick();
    expect(db.todos.list(first.id, one.sessionId)[2].status).toBe('queued');
    expect(db.todos.remove(other.id, one.sessionId, two.id)).toBe(false);
    expect(db.todos.remove(first.id, one.sessionId, two.id)).toBe(true);
    await runner.tick();
    expect(db.todos.list(first.id, one.sessionId).find((row) => row.id === three.id)?.status).toBe('running');
  } finally { db.close(); }
});

it('does not replay an unconfirmed submission and checks a known native turn after restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'gate-todos-'));
  const path = join(directory, 'gate.db');
  let db = createDb(path);
  try {
    const { id } = db.createServer(connection);
    const uncertain = db.todos.add(id, 'uncertain', 'May have been sent');
    db.todos.add(id, 'uncertain', 'Follow-up');
    const running = db.todos.add(id, 'confirmed', 'Existing native turn');
    expect(db.todos.claim(uncertain.id)).toBe(true);
    expect(db.todos.claim(running.id)).toBe(true);
    db.todos.started(running.id, 'native-turn');
    db.close();
    db = createDb(path);
    const agents = agentsForTest();
    agents.todoProgress.mockRejectedValueOnce(new Error('Disconnected')).mockResolvedValueOnce({ status: 'done' });
    const runner = createTodoRunner(db.todos, agents);
    await runner.tick();
    expect(db.todos.list(id, 'confirmed')[0].status).toBe('running');
    await runner.tick();
    expect(agents.todoProgress).toHaveBeenCalledWith(id, 'confirmed', 'native-turn');
    expect(db.todos.list(id, 'confirmed')[0].status).toBe('done');
    expect(db.todos.list(id, 'uncertain').map((row) => row.status)).toEqual(['needs_review', 'queued']);
    expect(agents.todoInput).not.toHaveBeenCalled();
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

it('persists and forwards image attachments when starting a todo turn', async () => {
  const db = createDb(':memory:');
  try {
    const server = db.createServer(connection);
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const created = db.todos.add(server.id, 'native', 'Inspect screenshot', [png]);
    expect(created.images).toEqual([png]);
    expect(db.todos.list(server.id, 'native')[0].images).toEqual([png]);
    const agents = agentsForTest();
    const runner = createTodoRunner(db.todos, agents);
    await runner.tick();
    expect(agents.todoInput).toHaveBeenCalledWith(server.id, 'native', 'Inspect screenshot', expect.any(Function), [png]);
  } finally { db.close(); }
});
