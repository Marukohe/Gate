import type { Request } from '../../types.js';
import type { RpcMessage } from './connection.js';
import { isRecord } from '../shared.js';

interface CodexQuestionInput {
  id?: unknown;
  question?: unknown;
  options?: { label?: unknown }[];
  isSecret?: unknown;
}

export function describeRequest(message: RpcMessage): Request {
  const p = isRecord(message.params) ? message.params : {};
  const threadId = typeof p.threadId === 'string' ? p.threadId : '';
  const turnId = typeof p.turnId === 'string' ? p.turnId : undefined;
  const reason = typeof p.reason === 'string' ? p.reason : undefined;
  const base: Request = {
    id: String(message.id), threadId, turnId, method: message.method!,
    title: 'Respond in the Codex terminal', detail: reason ?? message.method!, kind: 'unsupported',
    choices: [], questions: [], answering: false,
  };
  if (message.method === 'item/tool/requestUserInput' && Array.isArray(p.questions)) {
    return {
      ...base, kind: 'question', title: 'Codex needs your answer',
      questions: (p.questions as CodexQuestionInput[]).map((q) => ({
        id: String(q.id), text: String(q.question),
        options: Array.isArray(q.options) ? q.options.map((o) => String(o.label)) : [],
        secret: !!q.isSecret,
      })),
    };
  }
  if (['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(message.method!)) {
    const available = Array.isArray(p.availableDecisions) ? p.availableDecisions : null;
    return {
      ...base, kind: 'approval',
      title: message.method!.includes('commandExecution') ? 'Allow this command?' : 'Allow these file changes?',
      detail: [p.command, p.cwd ?? p.grantRoot, reason, p.networkApprovalContext ? JSON.stringify(p.networkApprovalContext) : '']
        .filter((part): part is string => typeof part === 'string' && part.length > 0).join('\n'),
      choices: ['accept', 'decline', 'cancel'].filter((choice) => !available || available.includes(choice)),
    };
  }
  if (message.method === 'item/permissions/requestApproval') {
    return {
      ...base, kind: 'permissions', title: 'Allow these permissions for this turn?',
      detail: [reason, JSON.stringify(p.permissions, null, 2)].filter(Boolean).join('\n'),
      choices: ['accept', 'decline'],
    };
  }
  return base;
}

export function decision(request: Request, params: Record<string, unknown>, value: unknown): object {
  const input = isRecord(value) ? value : {};
  if (request.kind === 'approval' || request.kind === 'permissions') {
    const chosen = typeof input.decision === 'string' ? input.decision : '';
    if (!request.choices.includes(chosen)) throw new Error('Choose an offered decision');
    return request.kind === 'permissions'
      ? { permissions: chosen === 'accept' ? params.permissions : {}, scope: 'turn' }
      : { decision: chosen };
  }
  if (request.kind === 'question') {
    const rawAnswers = isRecord(input.answers) ? input.answers : {};
    const answers: Record<string, { answers: string[] }> = {};
    for (const q of request.questions) {
      const text = rawAnswers[q.id];
      if (typeof text !== 'string' || !text.trim() || text.length > 10_000) throw new Error('Answer every question');
      answers[q.id] = { answers: [text] };
    }
    return { answers };
  }
  throw new Error('This request must be answered in the Codex terminal');
}
