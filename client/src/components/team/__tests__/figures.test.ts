import { describe, expect, it } from 'vitest';
import type { TeamRole, TeamRolePreset } from '@shared/types';
import { figureOf, figureUrl } from '../figures';

// The presets of server/src/teams/roles.ts. The browser tests compare the pictures with what the server really sends.
const presets = ([
  ['lead', 'Lead', 'lead'],
  ['developer', 'Developer', 'developer'],
  ['frontend-developer', 'Frontend developer', 'developer'],
  ['backend-developer', 'Backend developer', 'developer'],
  ['mobile-developer', 'Mobile developer', 'developer'],
  ['ux-designer', 'UX designer', 'developer'],
  ['marketing', 'Marketing', 'developer'],
  ['technical-writer', 'Technical writer', 'developer'],
  ['researcher', 'Researcher', 'developer'],
  ['reviewer', 'Reviewer', 'reviewer'],
  ['tester', 'Tester', 'tester'],
  ['release-engineer', 'Release engineer', 'developer'],
] as [string, string, TeamRole][]).map(([id, title, role]) => ({ id, title, role }) as TeamRolePreset);

describe('figures', () => {
  it('has a picture of its own for every role preset', () => {
    const urls = presets.map(({ id }) => figureUrl(id));
    expect(urls.every(Boolean)).toBe(true);
    expect(new Set(urls).size).toBe(12);
  });
  it('follows the title when it names a preset and the part in the team otherwise', () => {
    expect(presets.map((preset) => figureOf(preset, presets))).toEqual(presets.map(({ id }) => id));
    expect(figureOf({ role: 'developer', title: ' backend DEVELOPER ' }, presets)).toBe('backend-developer');
    expect(figureOf({ role: 'reviewer', title: 'Data analyst' }, presets)).toBe('reviewer');
    expect(figureOf({ role: 'tester' }, presets)).toBe('tester');
    expect(figureOf({ role: 'developer', title: '' }, presets)).toBe('developer');
  });
  it('falls back to the part in the team for a Gate without presets and for presets without a picture', () => {
    expect(figureOf({ role: 'developer', title: 'UX designer' })).toBe('developer');
    expect(figureOf({ role: 'developer', title: 'Poet' }, [...presets, { ...presets[1], id: 'poet', title: 'Poet' }])).toBe('developer');
  });
});
