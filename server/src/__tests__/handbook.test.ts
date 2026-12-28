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

  it('distinguishes different entry boundaries around numbered lists in full and incremental prompts', () => {
    const a = '- 测试约定\n1. 先编译\n2. 检查页面\n- 正式版发布须经用户授权';
    const b = '- 测试约定\n1. 先编译\n- 检查页面\n2. 正式版发布须经用户授权';
    for (const previous of [undefined, '', '- 旧一\n- 旧二']) {
      const first = handbookPrompt(a, previous, true).join('\n');
      const second = handbookPrompt(b, previous, true).join('\n');
      expect(first).not.toBe(second);
      expect(first).toContain('[entry 1] 测试约定\n  | 1. 先编译\n  | 2. 检查页面');
      expect(first).toContain('[entry 2] 正式版发布须经用户授权');
      expect(second).toContain('[entry 2] 检查页面\n  | 2. 正式版发布须经用户授权');
    }
  });

  it('marks continuation lines even in removals and when the body imitates an entry label', () => {
    const text = '- Rule\r\n[entry 9] quoted\n2. detail';
    for (const prompt of [handbookPrompt(text, undefined, true), handbookPrompt('', text, true)]) {
      expect(prompt.join('\n')).toContain('Rule\n  | [entry 9] quoted\n  | 2. detail');
    }
  });

  it('sends full text on introduction or many edits and only the difference on a small change', () => {
    const before = 'Preamble\nmore\n- once\n- twice\n- twice';
    const after = '- inserted\n- once\n- twice\n- twice';
    expect(handbookPrompt(before, undefined, true).join('\n')).toContain('[entry 1] Preamble\n  | more\n[entry 2] once\n[entry 3] twice\n[entry 4] twice');
    expect(handbookPrompt(before, before, true)).toEqual([]);
    const delta = handbookPrompt(after, before, true).join('\n');
    expect(delta).toContain('[entry 1] inserted');
    expect(delta).not.toContain('twice');
    const add = handbookPrompt('- first\n' + after, after, false).join('\n');
    expect(add).toContain('[entry 1] first');
    expect(add).not.toContain('once');
    const many = after + Array.from({ length: 9 }, (_, i) => '\n- new ' + i).join('');
    expect(handbookPrompt(many, after, true).join('\n')).toContain('[entry 4] twice\n[entry 5] new 0');
    expect(handbookPrompt('', many, true).join('\n')).toContain('(empty)');
  });
});
