import { expect, it } from 'vitest';
import { describeRequest, decision } from '../requests.js';

it('requires complete question answers and preserves the native response shape', () => {
  const request = describeRequest({ id: 9, method: 'item/tool/requestUserInput', params: { threadId: 'thread',
    questions: [{ id: 'repo', question: 'Which repository?', options: [{ label: 'Current' }] }] } });
  expect(request.questions[0].multiple).toBe(false);
  expect(() => decision(request, {}, { answers: { repo: ' ' } })).toThrow('Answer every question');
  expect(decision(request, {}, { answers: { repo: 'Current' } })).toEqual({ answers: { repo: { answers: ['Current'] } } });
});

it('says that a form field takes one value unless it is a list', () => {
  const { questions } = describeRequest({ id: 12, method: 'mcpServer/elicitation/request', params: { threadId: 'thread', serverName: 'forms', mode: 'form',
    requestedSchema: { type: 'object', properties: { env: { type: 'string', enum: ['a', 'b'] }, ok: { type: 'boolean' }, tags: { type: 'array' } } } } });
  expect(questions.map(({ id, multiple }) => [id, multiple])).toEqual([['env', false], ['ok', false], ['tags', undefined]]);
  expect(questions[2]).not.toHaveProperty('multiple');
});

it('limits permission grants to the requested scope and current turn', () => {
  const params = { threadId: 'thread', permissions: { network: { enabled: true } } };
  const request = describeRequest({ id: 10, method: 'item/permissions/requestApproval', params });
  expect(decision(request, params, { decision: 'accept', scope: 'session', permissions: { filesystem: {} } }))
    .toEqual({ permissions: params.permissions, scope: 'turn' });
  expect(decision(request, params, { decision: 'decline' })).toEqual({ permissions: {}, scope: 'turn' });
  const unsupported = describeRequest({ id: 11, method: 'new/unknown', params });
  expect(() => decision(unsupported, params, { decision: 'accept' })).toThrow('Codex terminal');
});
