import { describe, expect, it } from 'vitest';
import { clampSidebarWidth, fitSidebarWidths, sidebarLimits } from '../sidebar-widths';

describe('sidebar widths', () => {
  it('clamps widths to configured bounds and falls back on non-finite values', () => {
    expect(clampSidebarWidth('sessions', 100)).toBe(sidebarLimits.sessions.min);
    expect(clampSidebarWidth('sessions', 999)).toBe(sidebarLimits.sessions.max);
    expect(clampSidebarWidth('sessions', 350.6)).toBe(351);
    expect(clampSidebarWidth('files', Number.NaN)).toBe(sidebarLimits.files.default);
    expect(clampSidebarWidth('files', Number.POSITIVE_INFINITY)).toBe(sidebarLimits.files.default);
  });

  it('shrinks open sidebars proportionally to reserve 440px for conversation without mutating closed preferences', () => {
    const preferred = { sessions: 460, files: 640 };
    const wide = fitSidebarWidths(preferred, 1800, true, true);
    expect(wide).toEqual(preferred);

    const tight = fitSidebarWidths(preferred, 1100, true, true);
    expect(tight.sessions).toBeGreaterThanOrEqual(sidebarLimits.sessions.min);
    expect(tight.files).toBeGreaterThanOrEqual(sidebarLimits.files.min);
    expect(tight.sessions + tight.files).toBeLessThanOrEqual(1100 - 440);

    const filesClosed = fitSidebarWidths(preferred, 1000, true, false);
    expect(filesClosed.files).toBe(preferred.files);
    expect(filesClosed.sessions).toBeLessThanOrEqual(1000 - 440);
  });
});
