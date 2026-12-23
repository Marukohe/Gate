import type { AgentService } from './agents/service.js';
import type { Database } from './db.js';
import type { SessionTodo } from './types.js';

export function createTodoRunner(store: Database['todos'], agents: Pick<AgentService, 'todoInput' | 'todoProgress'>) {
  let closed = false;
  const checking = new Set<number>();
  store.recover();
  async function run(todo: SessionTodo) {
    const { id, serverId, sessionId, status, turnId, prompt, images } = todo;
    try {
      if (status === 'running' && turnId) {
        const progress = await agents.todoProgress(serverId, sessionId, turnId).catch(() => undefined);
        // An unreachable backend can recover. Only a successful lookup can tell us that the turn is missing.
        if (closed || progress === undefined || progress?.status === 'running') return;
        if (progress?.status === 'done') store.finish(id, 'done', null);
        else store.finish(id, 'needs_review', progress?.error?.slice(0, 1000) ||
          'The tool could not confirm how this turn ended. Check the conversation before continuing.');
        return;
      }
      let claimed = false;
      try {
        const result = await agents.todoInput(serverId, sessionId, prompt, () => {
          claimed = !closed && store.claim(id);
          return claimed;
        }, images);
        if (!closed && typeof result === 'object') store.started(id, result.turnId);
      } catch (error) {
        // Before claim no prompt was sent. A failed write after claim has an uncertain outcome and must not be replayed.
        if (!closed && claimed) store.finish(id, 'needs_review',
          `Submission could not be confirmed. ${(error as Error).message}`.slice(0, 1000));
      }
    } finally {
      checking.delete(id);
    }
  }
  return {
    get busy() { return checking.size > 0 || store.busy(); },
    async tick() {
      if (closed) return;
      const work = [];
      for (const todo of store.heads()) {
        if (checking.has(todo.id)) continue;
        checking.add(todo.id);
        work.push(run(todo));
      }
      await Promise.all(work);
    },
    close() { closed = true; },
  };
}
