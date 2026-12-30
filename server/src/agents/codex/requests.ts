import type { Request } from '../../types.js';
import type { RpcMessage } from './connection.js';
import { isRecord } from '../shared.js';

interface CodexQuestionInput {
  id?: unknown;
  question?: unknown;
  options?: { label?: unknown }[];
  isSecret?: unknown;
}

function elicitationProperties(params: Record<string, unknown>): Record<string, Record<string, unknown>> {
  const schema = isRecord(params.requestedSchema) ? params.requestedSchema : null;
  const props = schema && isRecord(schema.properties) ? schema.properties : null;
  if (!props) return {};
  const result: Record<string, Record<string, unknown>> = {};
  for (const [key, value] of Object.entries(props)) {
    if (isRecord(value)) result[key] = value;
  }
  return result;
}

function elicitationOptions(prop: Record<string, unknown>): string[] {
  if (Array.isArray(prop.enum)) return prop.enum.map(String);
  if (Array.isArray(prop.oneOf)) {
    return prop.oneOf
      .map((entry) => isRecord(entry) ? String(entry.const ?? entry.title ?? '') : '')
      .filter(Boolean);
  }
  if (prop.type === 'boolean') return ['true', 'false'];
  return [];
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
        // Codex offers mutually exclusive options.
        multiple: false,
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
  if (message.method === 'mcpServer/elicitation/request') {
    const serverName = typeof p.serverName === 'string' ? p.serverName : '';
    const prompt = typeof p.message === 'string' ? p.message : '';
    const mode = typeof p.mode === 'string' ? p.mode : '';
    if (mode === 'url') {
      const url = typeof p.url === 'string' ? p.url : '';
      return {
        ...base,
        title: serverName ? `${serverName} requires browser verification` : 'Respond in the Codex terminal',
        detail: [prompt, url].filter(Boolean).join('\n') || base.detail,
      };
    }
    const properties = elicitationProperties(p);
    const entries = Object.entries(properties);
    // Codex uses form-mode elicitation with an empty schema for MCP tool call confirmations.
    if (!entries.length) {
      return {
        ...base, kind: 'approval',
        title: serverName ? `Allow ${serverName} tool call?` : 'Allow this MCP request?',
        detail: [prompt, serverName && `Server: ${serverName}`].filter(Boolean).join('\n') || base.detail,
        choices: ['accept', 'decline', 'cancel'],
      };
    }
    return {
      ...base, kind: 'question',
      title: serverName ? `${serverName} needs your input` : 'MCP server needs your input',
      detail: prompt,
      questions: entries.map(([key, prop]) => ({
        id: key,
        text: [typeof prop.title === 'string' ? prop.title : key, typeof prop.description === 'string' ? prop.description : '']
          .filter(Boolean).join(' — '),
        options: elicitationOptions(prop),
        secret: false,
        // A list takes several values, but the form is answered with one.
        ...(prop.type !== 'array' && { multiple: false }),
      })),
    };
  }
  return base;
}

export function decision(request: Request, params: Record<string, unknown>, value: unknown): object {
  const input = isRecord(value) ? value : {};
  if (request.method === 'mcpServer/elicitation/request') {
    if (request.kind === 'approval') {
      const chosen = typeof input.decision === 'string' ? input.decision : '';
      if (!request.choices.includes(chosen)) throw new Error('Choose an offered decision');
      return { action: chosen, content: chosen === 'accept' ? {} : null, _meta: null };
    }
    if (request.kind === 'question') {
      const rawAnswers = isRecord(input.answers) ? input.answers : {};
      const properties = elicitationProperties(params);
      const content: Record<string, unknown> = {};
      for (const q of request.questions) {
        const text = rawAnswers[q.id];
        if (typeof text !== 'string' || !text.trim() || text.length > 10_000) throw new Error('Answer every question');
        const type = properties[q.id]?.type;
        if (type === 'boolean') {
          if (text !== 'true' && text !== 'false') throw new Error(`Choose true or false for ${q.id}`);
          content[q.id] = text === 'true';
        } else if (type === 'number' || type === 'integer') {
          const num = Number(text);
          if (!Number.isFinite(num) || (type === 'integer' && !Number.isInteger(num))) {
            throw new Error(`Enter a valid ${type} for ${q.id}`);
          }
          content[q.id] = num;
        } else if (type === 'array') {
          content[q.id] = [text];
        } else {
          content[q.id] = text;
        }
      }
      return { action: 'accept', content, _meta: null };
    }
  }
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
