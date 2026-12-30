import type { GateSqlite } from '../sqlite.js';
import type { TeamMember, TeamRole, TeamRolePreset } from '../types.js';

export const ROLE_TITLE_MAX = 40;

export const TEAM_ROLE_PRESETS: readonly TeamRolePreset[] = [
  {
    id: 'lead',
    group: 'Lead',
    title: 'Lead',
    role: 'lead',
    handle: 'lead',
    duty: 'Understand requests, split work, assign members, review results and report to the user',
    description: 'Coordinates the team, breaks down requests, and reports verified results.',
  },
  {
    id: 'developer',
    group: 'Engineering',
    title: 'Developer',
    role: 'developer',
    handle: 'developer',
    duty: 'Implement features, fix bugs, and write automated tests',
    description: 'Builds features, fixes bugs, and adds tests.',
  },
  {
    id: 'frontend-developer',
    group: 'Engineering',
    title: 'Frontend developer',
    role: 'developer',
    handle: 'frontend',
    duty: 'Build web interfaces, interactions, responsive layouts, and browser tests',
    description: 'Focuses on web UI components, state, styling, and browser tests.',
  },
  {
    id: 'backend-developer',
    group: 'Engineering',
    title: 'Backend developer',
    role: 'developer',
    handle: 'backend',
    duty: 'Design APIs, data storage, server logic, and automated tests',
    description: 'Focuses on server logic, storage, APIs, and reliability.',
  },
  {
    id: 'ios-developer',
    group: 'Engineering',
    title: 'iOS developer',
    role: 'developer',
    handle: 'ios',
    duty: 'Build iOS and iPadOS apps with Swift/SwiftUI, client networking, and verification on a Mac with the iOS Simulator or a device',
    description: 'Focuses on iOS and iPadOS UI in Swift/SwiftUI, client integration, and Mac simulator or device checks.',
  },
  {
    id: 'android-developer',
    group: 'Engineering',
    title: 'Android developer',
    role: 'developer',
    handle: 'android',
    duty: 'Build Android apps with Kotlin/Jetpack Compose, client networking, and verification on an Android emulator or a device',
    description: 'Focuses on Android UI in Kotlin/Compose, client integration, and emulator or device checks.',
  },
  {
    id: 'macos-developer',
    group: 'Engineering',
    title: 'macOS developer',
    role: 'developer',
    handle: 'macos',
    duty: 'Build macOS apps with Swift/SwiftUI or AppKit, system integration, and verification on a Mac',
    description: 'Focuses on native macOS UI, system integration, and verification on a Mac.',
  },
  {
    id: 'windows-developer',
    group: 'Engineering',
    title: 'Windows developer',
    role: 'developer',
    handle: 'windows',
    duty: 'Build Windows desktop apps with C#/.NET, WinUI, WPF, or C++, system integration, and verification on a Windows machine',
    description: 'Focuses on Windows desktop UI, native system integration, and verification on Windows.',
  },
  {
    id: 'ux-designer',
    group: 'Design & content',
    title: 'UX designer',
    role: 'developer',
    handle: 'designer',
    duty: 'Design clear layouts, visual rules, and interactions; share mockups or before/after previews when changing UI',
    description: 'Improves layout, visual clarity, and interaction flows with mockups and UI polish.',
  },
  {
    id: 'marketing',
    group: 'Design & content',
    title: 'Marketing',
    role: 'developer',
    handle: 'marketing',
    duty: 'Create product websites, introduction copy, and release materials that match real implemented features; ask the user before publishing anything externally',
    description: 'Builds promo websites, product copy, and launch assets aligned with real features.',
  },
  {
    id: 'technical-writer',
    group: 'Design & content',
    title: 'Technical writer',
    role: 'developer',
    handle: 'writer',
    duty: 'Write and maintain user guides, API documentation, changelogs, and release notes matching actual behavior',
    description: 'Writes clear documentation, guides, and changelogs grounded in real behavior.',
  },
  {
    id: 'researcher',
    group: 'Research',
    title: 'Researcher',
    role: 'developer',
    handle: 'researcher',
    duty: 'Investigate codebases, papers, benchmarks, and options without editing project files by default; return evidence-backed findings',
    description: 'Researches technical questions and compares options without editing files by default.',
  },
  {
    id: 'reviewer',
    group: 'Quality',
    title: 'Reviewer',
    role: 'reviewer',
    handle: 'reviewer',
    duty: 'Review changes independently against requirements, read surrounding code, and run tests without editing files',
    description: 'Reviews diffs independently and catches real defects before integration.',
  },
  {
    id: 'tester',
    group: 'Quality',
    title: 'Tester',
    role: 'tester',
    handle: 'tester',
    duty: 'Verify finished work end to end against the user request, reproduce bugs, and report what was not verified',
    description: 'Runs end-to-end checks against the user request and reports unverified gaps.',
  },
  {
    id: 'release-engineer',
    group: 'Release',
    title: 'Release engineer',
    role: 'developer',
    handle: 'release',
    duty: 'Prepare builds, packaging, version updates, release checks, and rollback plans; ask the user before releasing, pushing, or deploying',
    description: 'Handles packaging, release checks, and deployment prep with user approval.',
  },
];

const RETIRED_ROLE_PRESETS: readonly TeamRolePreset[] = [
  {
    id: 'mobile-developer',
    group: 'Engineering',
    title: 'Mobile developer',
    role: 'developer',
    handle: 'mobile',
    duty: 'Build native mobile interfaces, client networking, and simulator or device checks',
    description: 'Focuses on native mobile UI, client integration, and simulator or device checks.',
  },
];

const hireablePresets = TEAM_ROLE_PRESETS.filter((preset) => preset.role !== 'lead').map((preset) => preset.id).join(', ');

export const HIRE_GUIDE =
  `- {"type":"hire","preset":"ux-designer|marketing|reviewer|tester|...","duty":"optional project-specific focus"} (or "role":"reviewer|tester") — add a helper for this task. Presets: ${hireablePresets}. Put only project-specific details in "duty" without repeating the preset; omit it when the preset alone is enough. Pick only platforms the user asks to build; never hire a platform the user skips, defers, or excludes. Only hire windows-developer when Windows is explicitly requested; for an unspecified desktop app, hire macos-developer and state macOS in the duty. Use each platform's matching preset instead of renaming developer, and keep duties consistent with the chosen platform. Add "permanent":true to propose a lasting member (always required for developer-backed presets); the user decides.`;

export function ensureMemberTitleColumn(db: GateSqlite) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('team_members') WHERE name = 'title'").get()) {
    db.exec('ALTER TABLE team_members ADD COLUMN title TEXT');
  }
}

export function parseRoleTitle(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'string' || value.length > 200 || /[\0\r\n]/.test(value)) throw new Error('Invalid role title');
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > ROLE_TITLE_MAX) throw new Error('Invalid role title');
  return trimmed;
}

export function memberRoleLabel({ role, title }: Pick<TeamMember, 'role' | 'title'>): string {
  if (!title) return role;
  return title.toLowerCase() === role ? title : `${title}, ${role}`;
}

export function memberSelfRole({ role, title }: Pick<TeamMember, 'role' | 'title'>): string {
  if (!title) return role;
  return title.toLowerCase() === role ? title : `${title} (${role})`;
}

const normalizeDuty = (text: string) => text.trim().replace(/\s+/g, ' ').replace(/[.。]+$/, '');
const endSentence = (text: string) => /[.!?。！？]$/.test(text) ? text : `${text}.`;

export function sameRoleDuty(a: string, b: string): boolean {
  return normalizeDuty(a) === normalizeDuty(b);
}

// Match a member's preset by title (including retired presets) when its workflow role matches;
// without a title, fall back to the workflow role preset. Custom titles have no preset.
export function memberRolePreset({ role, title }: Pick<TeamMember, 'role' | 'title'>): TeamRolePreset | undefined {
  const trimmed = title?.trim().toLowerCase();
  if (!trimmed) return TEAM_ROLE_PRESETS.find((preset) => preset.id === role);
  return [...TEAM_ROLE_PRESETS, ...RETIRED_ROLE_PRESETS].find(
    (preset) => preset.role === role && preset.title.toLowerCase() === trimmed,
  );
}

export function memberSelfDuty(member: Pick<TeamMember, 'role' | 'title' | 'duty'>): string {
  const preset = memberRolePreset(member);
  const custom = member.duty.trim();
  if (preset) {
    if (!custom || sameRoleDuty(custom, preset.duty)) {
      return `Role duty: ${endSentence(preset.duty)}`;
    }
    return `Role duty: ${endSentence(preset.duty)} Duty (takes precedence if they conflict): ${endSentence(custom)}`;
  }
  return `Duty: ${endSentence(custom || member.title?.trim() || member.role)}`;
}

export function memberRosterDuty(member: Pick<TeamMember, 'role' | 'title' | 'duty'>): string {
  const custom = member.duty.trim();
  if (custom) return custom;
  return memberRolePreset(member)?.description ?? member.title?.trim() ?? member.role;
}

export function findRolePreset(idOrTitle?: string): TeamRolePreset | undefined {
  if (!idOrTitle) return undefined;
  const trimmed = idOrTitle.trim().toLowerCase();
  if (!trimmed) return undefined;
  const slug = trimmed.replace(/[\s_]+/g, '-');
  return TEAM_ROLE_PRESETS.find((preset) => preset.id === slug || preset.title.toLowerCase() === trimmed);
}

// Map retired preset IDs to their active fallback without inspecting custom titles.
export function resolveProposalPresetId(id: unknown): TeamRolePreset | undefined {
  if (typeof id !== 'string') return undefined;
  const targetId = id === 'mobile-developer' ? 'developer' : id;
  return TEAM_ROLE_PRESETS.find((preset) => preset.id === targetId);
}

export interface HireDraft {
  handle: string;
  role: TeamRole;
  title?: string;
  duty: string;
  serverId: string;
  cwd: string;
  permanent: boolean;
}

export function uniqueHandle(base: string, taken: Iterable<string>): string {
  const used = new Set(Array.from(taken, (name) => name.toLowerCase()));
  if (!used.has(base.toLowerCase())) return base;
  const root = base.replace(/-\d+$/, '') || base;
  let suffix = 2;
  let candidate = `${root.slice(0, Math.max(1, 40 - String(suffix).length - 1))}-${suffix}`;
  while (used.has(candidate.toLowerCase())) {
    suffix++;
    candidate = `${root.slice(0, Math.max(1, 40 - String(suffix).length - 1))}-${suffix}`;
  }
  return candidate;
}

export function resolveHire(
  action: { preset?: string; role?: string; title?: string; duty?: string; permanent?: boolean },
  allMembers: TeamMember[],
  activeMembers: TeamMember[],
  lead: TeamMember,
  reservedHandles: Iterable<string> = [],
): HireDraft | undefined {
  const retiredPreset = (value?: string) => value?.trim().toLowerCase().replace(/[\s_]+/g, '-') === 'mobile-developer'
    ? TEAM_ROLE_PRESETS.find((entry) => entry.id === 'developer')
    : undefined;
  const byPreset = retiredPreset(action.preset) ?? findRolePreset(action.preset);
  const baseRole = (['developer', 'reviewer', 'tester'] as const).find((value) => value === action.role?.toLowerCase());
  const preset = byPreset ?? (!baseRole ? (retiredPreset(action.role) ?? findRolePreset(action.role)) : undefined);
  const role: TeamRole | undefined = preset ? (preset.role === 'lead' ? undefined : preset.role) : baseRole;
  if (!role) return undefined;
  const model = activeMembers.find((entry) => entry.role === role)
    ?? activeMembers.find((entry) => entry.role === 'developer')
    ?? lead;
  const baseHandle = preset ? preset.handle : role;
  const handle = uniqueHandle(baseHandle, [...allMembers.map((entry) => entry.handle), ...reservedHandles]);
  const customTitle = action.title?.replace(/[\0\r\n]+/g, ' ').trim().slice(0, ROLE_TITLE_MAX) || undefined;
  const title = preset?.title ?? customTitle;
  const matchedPreset = memberRolePreset({ role, title });
  const rawDuty = action.duty?.trim().slice(0, 500) ?? '';
  const duty = matchedPreset && (!rawDuty || sameRoleDuty(rawDuty, matchedPreset.duty)) ? '' : rawDuty;
  const permanent = Boolean(action.permanent) || role === 'developer';
  return { handle, role, ...(title && { title }), duty, serverId: model.serverId, cwd: model.cwd, permanent };
}
