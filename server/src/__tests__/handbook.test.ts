import { describe, expect, it } from 'vitest';
import { handbookPrompt } from '../teams/handbook.js';
import { parseReply } from '../teams/protocol.js';
import type { DeliveryPurpose } from '../teams/store.js';

const parse = (purpose: DeliveryPurpose, action: object) =>
  parseReply('```gate-team\n' + JSON.stringify({ actions: [action] }) + '\n```', purpose);
const edits = [
  { type: 'remember', text: 'agreement', entry: 1, suggestion: 2 },
  { type: 'forget', entry: 1, text: 'expired' },
  { type: 'decline', suggestion: 2, text: 'not applicable' },
];

describe('handbook protocol', () => {
  it.each(['work', 'review', 'accept', 'chat'] as const)('only accepts suggestions from a %s turn', purpose => {
    expect(parse(purpose, { type: 'suggest', text: 'Try this' })).toMatchObject({ actions: [{ type: 'suggest', text: 'Try this' }] });
    expect(parse(purpose, { type: 'suggest', text: ' ' })).toHaveProperty('problem');
    for (const edit of edits) expect(parse(purpose, edit)).toHaveProperty('problem');
  });

  it.each(['lead', 'report'] as const)('accepts edits and decisions on a %s turn', purpose => {
    for (const edit of edits) expect(parse(purpose, edit)).toMatchObject({ actions: [edit] });
    expect(parse(purpose, { type: 'suggest', text: 'Try this' })).toHaveProperty('problem');
  });

  it('rejects malformed numbers and missing reasons instead of treating the edit as an addition', () => {
    for (const entry of [null, false, true, 0, -2, 1.1, 'x', [1], Number.MAX_SAFE_INTEGER + 1]) {
      expect(parse('lead', { type: 'remember', entry, text: 'edit' })).toHaveProperty('problem');
      expect(parse('lead', { type: 'remember', suggestion: entry, text: 'edit' })).toHaveProperty('problem');
    }
    for (const action of [{ type: 'forget', text: 'no id' }, { type: 'forget', entry: 1 }, { type: 'decline', suggestion: 1 },
      { type: 'decline', text: 'no id' }, { type: 'remember', suggestion: 1 }]) {
      expect(parse('lead', action)).toHaveProperty('problem');
    }
  });

  it('sends full text on introduction or many edits and only the difference on a small change', () => {
    const before = 'Preamble\nmore\n- once\n- twice\n- twice';
    const after = '- inserted\n- once\n- twice\n- twice';
    expect(handbookPrompt(before, undefined, true).join('\n')).toContain('1. Preamble\nmore\n2. once\n3. twice\n4. twice');
    expect(handbookPrompt(before, before, true)).toEqual([]);
    const delta = handbookPrompt(after, before, true).join('\n');
    expect(delta).toContain('1. inserted');
    expect(delta).not.toContain('twice');
    const add = handbookPrompt('- first\n' + after, after, false).join('\n');
    expect(add).toContain('1. first');
    expect(add).not.toContain('once');
    const many = after + Array.from({ length: 9 }, (_, i) => '\n- new ' + i).join('');
    expect(handbookPrompt(many, after, true).join('\n')).toContain('4. twice\n5. new 0');
    expect(handbookPrompt('', many, true).join('\n')).toContain('(empty)');
  });
});
