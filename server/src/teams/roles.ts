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

// Retired presets stay recognizable for existing members, legacy clients,
// older lead prompts, and AI fallback parsing, without appearing in selectable lists.
export const LEGACY_ROLE_PRESETS: readonly TeamRolePreset[] = [
  {
    id: 'mobile-developer',
    group: 'Engineering',
    title: 'Mobile developer',
    role: 'developer',
    handle: 'mobile',
    duty: 'Build native mobile interfaces, client networking, and simulator or device checks',
    description: 'Focuses on iOS or Android UI, client integration, and device verification.',
  },
];

const hireablePresets = TEAM_ROLE_PRESETS.filter((preset) => preset.role !== 'lead').map((preset) => preset.id).join(', ');

export const HIRE_GUIDE =
  `- {"type":"hire","preset":"ux-designer|marketing|reviewer|tester|...","duty":"..."} (or "role":"reviewer|tester") — add a helper for this task. Presets: ${hireablePresets}. Only hire windows-developer when the user's request or project explicitly targets Windows; if a desktop app does not specify a platform, default to macos-developer and state macOS in the duty. Add "permanent":true to propose a lasting member (always required for developer-backed presets); the user decides.`;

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

export function findRolePreset(idOrTitle?: string): TeamRolePreset | undefined {
  if (!idOrTitle) return undefined;
  const trimmed = idOrTitle.trim().toLowerCase();
  if (!trimmed) return undefined;
  const slug = trimmed.replace(/[\s_]+/g, '-');
  const matches = (preset: TeamRolePreset) => preset.id === slug || preset.title.toLowerCase() === trimmed;
  return TEAM_ROLE_PRESETS.find(matches) ?? LEGACY_ROLE_PRESETS.find(matches);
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

const IOS_SIGNAL = /(?:^|[^a-z])(?:ios|ipados|iphone|ipad|uikit|xcode|cocoapods)(?=$|[^a-z])|(?:^|[^a-z0-9])apple(?=$|[^a-z0-9])|苹果手机|苹果平板/i;
const ANDROID_SIGNAL = /(?:^|[^a-z])(?:android|kotlin|jetpack|apk|aab)(?=$|[^a-z])|安卓/i;
const CROSS_MOBILE_SIGNAL = /(?:^|[^a-z])(?:flutter|react[\s-]?native|kmp|kmm|capacitor|ionic|uni-?app|cross[- ]?platform)(?=$|[^a-z])|跨平台|双端|两端/i;
const WINDOWS_SIGNAL = /(?:^|[^a-z])(?:windows|win32|win64|winui|wpf|uwp|msix)(?=$|[^a-z])|(?:^|[-_/\\.\s])win(?:10|11)?(?=$|[-_/\\.\s])/i;
const MACOS_SIGNAL = /(?:^|[^a-z])(?:macos|mac\s?os|appkit|cocoa)(?=$|[^a-z])|苹果电脑/i;
const DESKTOP_SIGNAL = /(?:^|[^a-z])(?:desktop|electron|tauri)(?=$|[^a-z])|桌面端|桌面应用|桌面版|桌面程序|桌面/i;
const WINDOWS_SPECIFIC_TECH = /(?:^|[^a-z])(?:win32|win64|winui|wpf|uwp|msix)(?=$|[^a-z])|c#\/\.net/i;

function presetById(id: string): TeamRolePreset {
  return TEAM_ROLE_PRESETS.find((preset) => preset.id === id)!;
}

function ensureMacosDuty(duty: string, fallbackDuty: string, replacedWindows: boolean): string {
  const trimmed = duty.trim();
  if (!trimmed) return fallbackDuty;
  if (replacedWindows && WINDOWS_SPECIFIC_TECH.test(trimmed)) return fallbackDuty;
  const rewritten = replacedWindows ? trimmed.replace(/\bwindows\b/gi, 'macOS') : trimmed;
  if (MACOS_SIGNAL.test(rewritten)) return rewritten.slice(0, 500);
  const suffix = /\p{Script=Han}/u.test(rewritten) ? '（macOS）' : ' (macOS)';
  return `${rewritten.slice(0, 500 - suffix.length)}${suffix}`;
}

export interface PlatformPresetResolution {
  preset: TeamRolePreset;
  title?: string;
  duty?: string;
  handle?: string;
  convertedFrom?: string;
}

export function resolvePlatformPreset(
  preset: TeamRolePreset,
  contextText: string,
  options: { duty?: string; title?: string; handle?: string; hintText?: string } = {},
): PlatformPresetResolution | undefined {
  const hasIos = IOS_SIGNAL.test(contextText);
  const hasAndroid = ANDROID_SIGNAL.test(contextText);
  const hasCrossMobile = CROSS_MOBILE_SIGNAL.test(contextText);
  const hasWindows = WINDOWS_SIGNAL.test(contextText);
  const hasMacos = MACOS_SIGNAL.test(contextText);
  const hasDesktop = DESKTOP_SIGNAL.test(contextText);

  if (preset.id === 'mobile-developer') {
    let target: TeamRolePreset;
    if (hasIos && !hasAndroid && !hasCrossMobile) target = presetById('ios-developer');
    else if (hasAndroid && !hasIos && !hasCrossMobile) target = presetById('android-developer');
    else if (!hasIos && !hasAndroid && !hasCrossMobile && options.hintText) {
      const hintIos = IOS_SIGNAL.test(options.hintText);
      const hintAndroid = ANDROID_SIGNAL.test(options.hintText);
      const hintCross = CROSS_MOBILE_SIGNAL.test(options.hintText);
      target = hintIos && !hintAndroid && !hintCross
        ? presetById('ios-developer')
        : hintAndroid && !hintIos && !hintCross
          ? presetById('android-developer')
          : presetById('developer');
    } else {
      target = presetById('developer');
    }
    const title = options.title && options.title.toLowerCase() !== 'mobile developer' ? options.title : undefined;
    const handle = options.handle && options.handle.toLowerCase() !== 'mobile' ? options.handle : target.handle;
    return { preset: target, title, duty: options.duty, handle, convertedFrom: preset.id };
  }

  if (preset.id === 'windows-developer') {
    if (hasWindows) return { preset, title: options.title, duty: options.duty, handle: options.handle };
    if (!hasDesktop && !hasMacos) return undefined;
    const macos = presetById('macos-developer');
    const title = options.title && !WINDOWS_SIGNAL.test(options.title) ? options.title : undefined;
    const handle = options.handle && !/^win(?:dows)?$/i.test(options.handle) ? options.handle : macos.handle;
    const duty = options.duty !== undefined ? ensureMacosDuty(options.duty, macos.duty, true) : macos.duty;
    return { preset: macos, title, duty, handle, convertedFrom: preset.id };
  }

  if (preset.id === 'macos-developer') {
    const duty = hasDesktop && !hasMacos && options.duty !== undefined
      ? ensureMacosDuty(options.duty, preset.duty, false)
      : options.duty;
    return { preset, title: options.title, duty, handle: options.handle };
  }

  if (preset.id === 'android-developer' && hasIos && !hasAndroid && !hasCrossMobile) return undefined;
  if (preset.id === 'ios-developer' && hasAndroid && !hasIos && !hasCrossMobile) return undefined;

  return { preset, title: options.title, duty: options.duty, handle: options.handle };
}

export function resolveHire(
  action: { preset?: string; role?: string; title?: string; duty?: string; permanent?: boolean },
  allMembers: TeamMember[],
  activeMembers: TeamMember[],
  lead: TeamMember,
  reservedHandles: Iterable<string> = [],
  platformContext?: string,
): HireDraft | undefined {
  const byPreset = findRolePreset(action.preset);
  const baseRole = (['developer', 'reviewer', 'tester'] as const).find((value) => value === action.role?.toLowerCase());
  const rawPreset = byPreset ?? (!baseRole ? findRolePreset(action.role) : undefined);
  const customTitle = action.title?.replace(/[\0\r\n]+/g, ' ').trim().slice(0, ROLE_TITLE_MAX) || undefined;
  const rawDuty = action.duty?.trim().slice(0, 500) || undefined;
  let preset = rawPreset;
  let resolvedTitle = customTitle;
  let resolvedDuty = rawDuty;
  if (preset && platformContext !== undefined) {
    const enforced = resolvePlatformPreset(preset, platformContext, {
      duty: rawDuty,
      title: customTitle,
      hintText: rawDuty,
    });
    if (!enforced) return undefined;
    preset = enforced.preset;
    resolvedTitle = enforced.title;
    resolvedDuty = enforced.duty;
  }
  const role: TeamRole | undefined = preset ? (preset.role === 'lead' ? undefined : preset.role) : baseRole;
  if (!role) return undefined;
  const model = activeMembers.find((entry) => entry.role === role)
    ?? activeMembers.find((entry) => entry.role === 'developer')
    ?? lead;
  const baseHandle = preset ? preset.handle : role;
  const handle = uniqueHandle(baseHandle, [...allMembers.map((entry) => entry.handle), ...reservedHandles]);
  const title = resolvedTitle ?? preset?.title;
  const duty = resolvedDuty || preset?.duty || role;
  const permanent = Boolean(action.permanent) || role === 'developer';
  return { handle, role, ...(title && { title }), duty, serverId: model.serverId, cwd: model.cwd, permanent };
}
