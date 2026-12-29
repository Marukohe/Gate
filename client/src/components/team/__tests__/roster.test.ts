import { describe, expect, it } from 'vitest';
import type { ProposedMember, TeamRolePreset } from '@shared/types';
import { retiredRoles } from '../figures';
import { adoptRows, changeRole, draftRow, freeHandle, memberProblem, mergeKept } from '../roster';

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
