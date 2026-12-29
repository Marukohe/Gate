import { describe, expect, it } from 'vitest';
import { isDirectTeamMessage, isRoutineSystemMessage, placeTeamMessage } from '../team-visibility.js';
import type { TeamMessage, TeamMessageKind, TeamMessagePayload } from '../types.js';

const msg = (
  kind: TeamMessageKind,
  overrides: Partial<Pick<TeamMessage, 'from' | 'to' | 'text' | 'payload'>> = {},
): Pick<TeamMessage, 'from' | 'to' | 'kind' | 'text' | 'payload'> => ({
  from: 'lead',
  kind,
  text: 'Sample text',
  payload: {} as TeamMessagePayload,
  ...overrides,
});

describe('team-visibility (shared Simple-mode placement rules)', () => {
  it('quotes the answer alone when a lead asks for the user', () => {
    const payload = { forUser: true };
    expect(placeTeamMessage(msg('ask', { payload }))).toBe('fold');
    expect(placeTeamMessage(msg('answer', { from: 'dev', to: 'lead', payload }))).toBe('show');
    expect(placeTeamMessage(msg('answer', { from: 'dev', to: 'lead' }))).toBe('fold');
  });

  it('places user-authored and user-addressed messages directly', () => {
    expect(placeTeamMessage(msg('message', { from: 'user', to: 'lead' }))).toBe('show');
    expect(placeTeamMessage(msg('answer', { from: 'user', to: 'lead' }))).toBe('show');
    expect(placeTeamMessage(msg('message', { from: 'dev', to: 'user' }))).toBe('show');
    expect(placeTeamMessage(msg('report', { from: 'lead', to: 'user' }))).toBe('show');
    expect(placeTeamMessage(msg('question', { from: 'gate', to: 'user' }))).toBe('show');
    expect(placeTeamMessage(msg('system', { from: 'gate', to: 'user', text: '@dev has shown no progress' }))).toBe('alert');
    expect(isDirectTeamMessage(msg('system', { from: 'gate', to: 'user' }))).toBe(true);
  });

  it('places question, plan, report, and unknown kinds as show', () => {
    for (const kind of ['question', 'plan', 'report'] as const) {
      expect(placeTeamMessage(msg(kind))).toBe('show');
      expect(isDirectTeamMessage(msg(kind))).toBe(true);
    }
    expect(placeTeamMessage(msg('future_kind' as TeamMessageKind))).toBe('show');
    expect(isDirectTeamMessage(msg('future_kind' as TeamMessageKind))).toBe(true);
  });

  it('distinguishes open vs resolved doubts, blocked vs voluntary notifies, and acceptance vs review rejects', () => {
    expect(placeTeamMessage(msg('doubt', { payload: { open: true } }))).toBe('alert');
    expect(placeTeamMessage(msg('doubt', { payload: {} }))).toBe('alert');
    expect(placeTeamMessage(msg('doubt', { payload: { open: false } }))).toBe('fold');
    expect(isDirectTeamMessage(msg('doubt', { payload: { open: true } }))).toBe(true);
    expect(isDirectTeamMessage(msg('doubt', { payload: { open: false } }))).toBe(false);

    expect(placeTeamMessage(msg('notify', { from: 'dev', to: 'lead', payload: { blocked: true, open: true } }))).toBe('alert');
    expect(placeTeamMessage(msg('notify', { from: 'dev', to: 'lead', payload: { blocked: true, open: false } }))).toBe('alert');
    expect(placeTeamMessage(msg('notify', { from: 'dev', to: 'ios', payload: {} }))).toBe('fold');
    expect(isDirectTeamMessage(msg('notify', { payload: { blocked: true, open: false } }))).toBe(true);
    expect(isDirectTeamMessage(msg('notify', { payload: {} }))).toBe(false);

    expect(placeTeamMessage(msg('reject', { from: 'tester', to: 'lead', payload: { acceptance: true } }))).toBe('alert');
    expect(placeTeamMessage(msg('reject', { from: 'reviewer', to: 'dev', payload: { round: 1 } }))).toBe('fold');
    expect(isDirectTeamMessage(msg('reject', { payload: { acceptance: true } }))).toBe(true);
    expect(isDirectTeamMessage(msg('reject', { payload: { round: 1 } }))).toBe(false);
  });

  it('handles gate messages, member-to-member messages, broadcasts, and folded workflow kinds', () => {
    expect(placeTeamMessage(msg('message', { from: 'gate', to: 'lead' }))).toBe('alert');
    expect(placeTeamMessage(msg('message', { from: 'dev', to: 'reviewer' }))).toBe('fold');
    expect(placeTeamMessage(msg('message', { from: 'lead', to: undefined }))).toBe('show');

    for (const kind of ['handoff', 'done', 'approve', 'ask', 'answer', 'resolved'] as const) {
      expect(placeTeamMessage(msg(kind, { from: 'dev', to: 'lead' }))).toBe('fold');
      expect(isDirectTeamMessage(msg(kind, { from: 'dev', to: 'lead' }))).toBe(false);
    }
  });

  it('classifies routine vs user-affecting system messages with explicit flag and legacy prefix fallback', () => {
    expect(isRoutineSystemMessage(msg('system', { from: 'gate', payload: { routine: true }, text: 'Anything' }))).toBe(true);
    expect(placeTeamMessage(msg('system', { from: 'gate', payload: { routine: true }, text: 'Anything' }))).toBe('routine');
    expect(isDirectTeamMessage(msg('system', { from: 'gate', payload: { routine: true } }))).toBe(false);

    // Explicit routine: false overrides prefix matching.
    expect(isRoutineSystemMessage(msg('system', { from: 'gate', payload: { routine: false }, text: 'Created branch team/1' }))).toBe(false);
    expect(placeTeamMessage(msg('system', { from: 'gate', payload: { routine: false }, text: 'Created branch team/1' }))).toBe('alert');

    // Legacy fallback without payload.routine matches only the four routine prefixes.
    for (const text of [
      'Created branch team/1-abcd in /repo-team-1, starting from main 1234567890.',
      'Task #12: removed 2 worktrees. Branches and commits are preserved.',
      'Added to the handbook: Keep replies concise.',
      '@Alex joined the team as reviewer: Review PRs',
    ]) {
      expect(placeTeamMessage(msg('system', { from: 'gate', text }))).toBe('routine');
      expect(isDirectTeamMessage(msg('system', { from: 'gate', text }))).toBe(false);
    }

    // User-affecting or unrecognized system notices stay alerts.
    for (const text of [
      'The task was stopped. Finished work stays on its branch.',
      'Your own checkout in /repo changed while @dev was working.',
      'Integration conflict for [api]. @dev will resolve it on team-work/1.',
      'Nobody else on the team works on the machine with /repo.',
      'Something unexpected happened.',
    ]) {
      expect(placeTeamMessage(msg('system', { from: 'gate', text }))).toBe('alert');
      expect(isDirectTeamMessage(msg('system', { from: 'gate', text }))).toBe(true);
    }
  });
});
