import { describe, expect, it } from 'vitest';
import type { ProposedMember, TeamRolePreset } from '@shared/types';
import { retiredRoles } from '../figures';
import { addedDuty, adoptRows, changeRole, draftRow, freeHandle, lacksDuty, memberProblem, mergeKept, presetOf } from '../roster';

const member = (handle: string, role: ProposedMember['role'] = 'developer', extra?: Partial<ProposedMember>): ProposedMember =>
  ({ handle, role, title: '', duty: '', serverId: 's', cwd: '/repo', ...extra });
const preset = (id: string, role: TeamRolePreset['role'], duty: string): TeamRolePreset => ({ id, group: 'All', title: id, role, handle: id, duty, description: '' });
const presets = [preset('Lead', 'lead', 'Plan'), preset('Developer', 'developer', 'Build'), preset('Marketing', 'developer', 'Promote')];
const choice = ({ role, title, handle, duty }: TeamRolePreset) => ({ role, title, handle, duty });

describe('team roster', () => {
  it('changes a preset duty with the role and offers the preset for a duty the user wrote', () => {
    const [plain, own] = changeRole(changeRole([draftRow(member('a', 'developer', { duty: 'Build' })), draftRow(member('b', 'developer', { duty: 'Mine' }), { ownDuty: true })]
      .map((row, index) => ({ ...row, key: String(index) })), '0', choice(presets[2]), presets), '1', choice(presets[2]), presets);
    expect(plain).toMatchObject({ title: 'Marketing', duty: 'Promote', keep: true });
    expect(own).toMatchObject({ title: 'Marketing', duty: 'Mine', offer: 'Promote' });
  });

  it('replaces the duty of a preset that is no longer offered', () => {
    const [{ duty, title }] = retiredRoles;
    const rows = ['', ' My own part.'].map((more, index) => draftRow(member('a', 'developer', { title, duty: duty + more }), { key: String(index), ownDuty: true }));
    const [plain, own] = changeRole(changeRole(rows, '0', choice(presets[2]), presets), '1', choice(presets[2]), presets);
    expect(plain).toMatchObject({ title: 'Marketing', duty: 'Promote', offer: undefined });
    expect(own).toMatchObject({ title: 'Marketing', duty: `${duty} My own part.`, offer: 'Promote' });
  });

  it('keeps the duty with another role where Gate adds the preset, except for a copy of one', () => {
    const roles = (duty: string, to = choice(presets[2]) as Parameters<typeof changeRole>[2]) =>
      changeRole([draftRow(member('a', 'developer', { duty }), { key: 'a' })], 'a', to, presets, true)[0];
    expect(roles('Mine')).toMatchObject({ title: 'Marketing', duty: 'Mine', keep: true });
    expect(roles('Mine').offer).toBeUndefined();
    for (const copy of [' Build ', 'Plan', retiredRoles[0].duty]) expect(roles(copy).duty).toBe('');
    expect(roles('Mine', { role: 'tester', title: 'Poet', duty: 'Rhyme', custom: true })).toMatchObject({ role: 'tester', title: 'Poet', duty: 'Rhyme' });
    const rows = changeRole([draftRow(member('a', 'lead', { duty: 'Plan' }), { key: 'a' }), draftRow(member('b', 'developer', { duty: 'Mine' }), { key: 'b' })], 'b', choice(presets[0]), presets, true);
    expect(rows.map(({ handle, role, title, duty }) => [handle, role, title, duty])).toEqual([['a', 'developer', 'Developer', ''], ['b', 'lead', 'Lead', 'Mine']]);
  });

  it('finds the preset of a member as the Gate does', () => {
    const own = [...presets, preset('developer', 'developer', 'Build')];
    expect(presetOf({ role: 'developer', title: ' marketing ' }, own)?.duty).toBe('Promote');
    expect(presetOf({ role: 'developer', title: '' }, own)?.duty).toBe('Build');
    expect(presetOf({ role: 'developer', title: 'Mobile developer' }, own)?.duty).toBe(retiredRoles[0].duty);
    expect(presetOf({ role: 'reviewer', title: 'Marketing' }, own)).toBeUndefined();
    expect(presetOf({ role: 'developer', title: 'Poet' }, own)).toBeUndefined();
    expect(['Promote', ' Promote\n', 'Promote more', ''].map((duty) => addedDuty({ role: 'developer', title: 'Marketing', duty }, own))).toEqual(['', '', 'Promote more', '']);
  });

  it('asks for the duty of an own role, but not of a saved member that did not change', () => {
    const saved = [{ ...member('a', 'developer', { title: 'Poet' }), id: '1' }], row = draftRow(saved[0], { key: '1' });
    expect(lacksDuty(draftRow(member('a', 'developer', { title: 'Poet', duty: ' ' })), presets)).toBe(true);
    expect(lacksDuty(draftRow(member('a', 'developer', { title: 'Marketing' })), presets)).toBe(false);
    expect(lacksDuty(row, presets, saved)).toBe(false);
    expect(lacksDuty({ ...row, handle: 'b' }, presets, saved)).toBe(true);
    expect(memberProblem(row, [row], row.cwd, true)).toBe('Needs a duty');
  });

  it('keeps one lead', () => {
    const rows = changeRole([draftRow(member('a', 'lead', { duty: 'Plan' }), { key: 'a' }), draftRow(member('b'), { key: 'b' })], 'b', choice(presets[0]), presets);
    expect(rows.map(({ handle, role, duty }) => [handle, role, duty])).toEqual([['a', 'developer', 'Build'], ['b', 'lead', 'Plan']]);
  });

  it('finds free and valid names', () => {
    expect(freeHandle('data analyst!', [{ handle: 'Data-Analyst' }])).toBe('data-analyst-2');
    expect(freeHandle('设计师', [])).toBe('设计师');
    expect(freeHandle('gate', [])).toBe('gate-2');
    const rows = [member('a'), member('A'), member('user'), member('b', 'developer', { cwd: 'repo' })];
    expect(rows.map((row) => memberProblem(row, rows))).toEqual(['Another member has this name', 'Another member has this name', 'This name is reserved', 'Use a full path for the working directory']);
  });

  it('keeps the rows of members that an answer returns again', () => {
    const before = [draftRow(member('a', 'lead')), draftRow(member('b'), { ownDuty: true })];
    const after = adoptRows([member('b', 'developer', { keep: true }), member('c')], before);
    expect(after[0]).toMatchObject({ key: before[1].key, ownDuty: true });
    expect(before.map(({ key }) => key)).not.toContain(after[1].key);
  });

  it('puts the kept members into the list of an older Gate', () => {
    const kept = [draftRow(member('chief', 'lead'), { keep: true }), draftRow(member('tester', 'reviewer'), { keep: true })];
    const merged = mergeKept(kept, [member('lead', 'lead'), member('repo'), member('tester', 'tester')]);
    expect(merged.map(({ handle, role }) => [handle, role])).toEqual([['chief', 'lead'], ['tester', 'reviewer'], ['repo', 'developer'], ['tester-2', 'tester']]);
  });
});
