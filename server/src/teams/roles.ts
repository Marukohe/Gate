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
const MOBILE_TITLE_SIGNAL = /(?:^|[^a-z])mobile(?=$|[^a-z])|移动端|移动开发/i;
const WINDOWS_SPECIFIC_TECH = /(?:^|[^a-z])(?:win32|win64|winui|wpf|uwp|msix)(?=$|[^a-z])|c#\/\.net/i;
const CLAUSE_SPLIT = /[，,。；;！？!?()（）【】[\]\n]+|\s*(?:但是?|而是|不过|然而)\s*|\s+\b(?:but|however|instead)\b\s+/i;
const NEGATION_RE = /(?:(?:暂(?:时)?|先|目前|大(?:部分)?时候|基本)?(?:不(?:会(?:去)?|需(?:要)?|要|用|做|开发|支持|考虑|涉及|兼容|含|包括|包含|是)|没(?:有)?|无需|排除|去掉|跳过|除了)\s*|\b(?:no|not|without|skip(?:ping)?|exclud(?:e|ing)|except|don't|do\s+not|won't|will\s+not|never)\b(?:\s+(?:need|want|target(?:ing)?|support(?:ing)?|build(?:ing)?|develop(?:ing)?|for|include|including|do|doing))?\s+)/i;

function presetById(id: string): TeamRolePreset {
  return TEAM_ROLE_PRESETS.find((preset) => preset.id === id)!;
}

interface PlatformSignals {
  hasIos: boolean;
  hasAndroid: boolean;
  hasCrossMobile: boolean;
  hasWindows: boolean;
  hasMacos: boolean;
  hasDesktop: boolean;
  excludedIos: boolean;
  excludedAndroid: boolean;
  excludedWindows: boolean;
  excludedMacos: boolean;
}

function analyzePlatformContext(contextText: string): PlatformSignals {
  const signals: PlatformSignals = {
    hasIos: false,
    hasAndroid: false,
    hasCrossMobile: false,
    hasWindows: false,
    hasMacos: false,
    hasDesktop: false,
    excludedIos: false,
    excludedAndroid: false,
    excludedWindows: false,
    excludedMacos: false,
  };
  const applyPositive = (text: string) => {
    if (!text) return;
    if (IOS_SIGNAL.test(text)) { signals.hasIos = true; signals.excludedIos = false; }
    if (ANDROID_SIGNAL.test(text)) { signals.hasAndroid = true; signals.excludedAndroid = false; }
    if (CROSS_MOBILE_SIGNAL.test(text)) signals.hasCrossMobile = true;
    if (WINDOWS_SIGNAL.test(text)) { signals.hasWindows = true; signals.excludedWindows = false; }
    if (MACOS_SIGNAL.test(text)) { signals.hasMacos = true; signals.excludedMacos = false; }
    if (DESKTOP_SIGNAL.test(text)) signals.hasDesktop = true;
  };
  const applyNegated = (text: string) => {
    if (!text) return;
    if (IOS_SIGNAL.test(text)) { signals.hasIos = false; signals.excludedIos = true; }
    if (ANDROID_SIGNAL.test(text)) { signals.hasAndroid = false; signals.excludedAndroid = true; }
    if (WINDOWS_SIGNAL.test(text)) { signals.hasWindows = false; signals.excludedWindows = true; }
    if (MACOS_SIGNAL.test(text)) { signals.hasMacos = false; signals.excludedMacos = true; }
  };
  for (const rawClause of contextText.split(CLAUSE_SPLIT)) {
    const clause = rawClause.trim();
    if (!clause) continue;
    const match = NEGATION_RE.exec(clause);
    if (!match) {
      applyPositive(clause);
    } else {
      applyPositive(clause.slice(0, match.index));
      applyNegated(clause.slice(match.index + match[0].length));
    }
  }
  return signals;
}

export function inferPlatformPresetFromTitle(title?: string): TeamRolePreset | undefined {
  if (!title) return undefined;
  const exact = findRolePreset(title);
  if (exact && ['ios-developer', 'android-developer', 'macos-developer', 'windows-developer', 'mobile-developer'].includes(exact.id)) {
    return exact;
  }
  const hasIos = IOS_SIGNAL.test(title);
  const hasAndroid = ANDROID_SIGNAL.test(title);
  const hasWindows = WINDOWS_SIGNAL.test(title);
  const hasMacos = MACOS_SIGNAL.test(title);
  if (hasWindows && !hasMacos) return presetById('windows-developer');
  if (hasAndroid && !hasIos) return presetById('android-developer');
  if (hasIos && !hasAndroid) return presetById('ios-developer');
  if (hasMacos && !hasWindows) return presetById('macos-developer');
  if (MOBILE_TITLE_SIGNAL.test(title) && !hasIos && !hasAndroid) return LEGACY_ROLE_PRESETS[0];
  return undefined;
}

function replaceWindowsWithMacos(text: string): string {
  return text.replace(/(?<![a-z])windows(?![a-z])/gi, 'macOS');
}

function ensureMacosDuty(duty: string, fallbackDuty: string, replacedWindows: boolean): string {
  const trimmed = duty.trim();
  if (!trimmed) return fallbackDuty;
  if (replacedWindows && WINDOWS_SPECIFIC_TECH.test(trimmed)) return fallbackDuty;
  const rewritten = replacedWindows ? replaceWindowsWithMacos(trimmed) : trimmed;
  if (MACOS_SIGNAL.test(rewritten)) return rewritten.slice(0, 500);
  const suffix = /\p{Script=Han}/u.test(rewritten) ? '（macOS）' : ' (macOS)';
  return `${rewritten.slice(0, 500 - suffix.length)}${suffix}`;
}

function ensureMacosReason(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) return trimmed;
  const zh = /\p{Script=Han}/u.test(trimmed);
  if (WINDOWS_SPECIFIC_TECH.test(trimmed)) {
    return zh ? '桌面端未指定平台，默认负责 macOS 桌面端开发。' : 'Defaults to macOS desktop development when no desktop platform is specified.';
  }
  const rewritten = replaceWindowsWithMacos(trimmed);
  if (MACOS_SIGNAL.test(rewritten)) return rewritten.slice(0, 500);
  const suffix = zh ? '（默认 macOS）' : ' (macOS by default)';
  return `${rewritten.slice(0, 500 - suffix.length)}${suffix}`;
}

export interface PlatformPresetResolution {
  preset: TeamRolePreset;
  title?: string;
  duty?: string;
  reason?: string;
  handle?: string;
  convertedFrom?: string;
}

export function resolvePlatformPreset(
  preset: TeamRolePreset,
  contextText: string,
  options: { duty?: string; reason?: string; title?: string; handle?: string; hintText?: string } = {},
): PlatformPresetResolution | undefined {
  const signals = analyzePlatformContext(contextText);
  const titlePreset = inferPlatformPresetFromTitle(options.title);
  let effectivePreset = preset;
  let effectiveTitle = options.title;
  if (titlePreset) {
    if (preset.id === 'developer') {
      effectivePreset = titlePreset;
    } else if (titlePreset.id !== preset.id) {
      if (titlePreset.id === 'mobile-developer') {
        effectiveTitle = undefined;
      } else {
        const titleAllowed = resolvePlatformPreset(titlePreset, contextText);
        if (!titleAllowed || titleAllowed.convertedFrom) return undefined;
      }
    }
  }

  if (effectivePreset.id === 'mobile-developer') {
    let target: TeamRolePreset;
    if (signals.hasIos && !signals.hasAndroid && !signals.hasCrossMobile && !signals.excludedIos) {
      target = presetById('ios-developer');
    } else if (signals.hasAndroid && !signals.hasIos && !signals.hasCrossMobile && !signals.excludedAndroid) {
      target = presetById('android-developer');
    } else if (!signals.hasIos && !signals.hasAndroid && !signals.hasCrossMobile && options.hintText) {
      const hint = analyzePlatformContext(options.hintText);
      target = hint.hasIos && !hint.hasAndroid && !hint.hasCrossMobile && !signals.excludedIos
        ? presetById('ios-developer')
        : hint.hasAndroid && !hint.hasIos && !hint.hasCrossMobile && !signals.excludedAndroid
          ? presetById('android-developer')
          : presetById('developer');
    } else {
      target = presetById('developer');
    }
    const title = effectiveTitle && !MOBILE_TITLE_SIGNAL.test(effectiveTitle) ? effectiveTitle : undefined;
    const handle = options.handle && options.handle.toLowerCase() !== 'mobile' ? options.handle : target.handle;
    return { preset: target, title, duty: options.duty, reason: options.reason, handle, convertedFrom: effectivePreset.id };
  }

  if (effectivePreset.id === 'windows-developer') {
    if (signals.excludedWindows) return undefined;
    if (signals.hasWindows) return { preset: effectivePreset, title: effectiveTitle, duty: options.duty, reason: options.reason, handle: options.handle };
    if ((!signals.hasDesktop && !signals.hasMacos) || signals.excludedMacos) return undefined;
    const macos = presetById('macos-developer');
    const title = effectiveTitle && !WINDOWS_SIGNAL.test(effectiveTitle) ? effectiveTitle : undefined;
    const handle = options.handle && !/^win(?:dows)?$/i.test(options.handle) ? options.handle : macos.handle;
    const duty = options.duty !== undefined ? ensureMacosDuty(options.duty, macos.duty, true) : macos.duty;
    const reason = options.reason !== undefined ? ensureMacosReason(options.reason) : undefined;
    return { preset: macos, title, duty, reason, handle, convertedFrom: effectivePreset.id };
  }

  if (effectivePreset.id === 'macos-developer') {
    if (signals.excludedMacos) return undefined;
    const duty = signals.hasDesktop && !signals.hasMacos && options.duty !== undefined
      ? ensureMacosDuty(options.duty, effectivePreset.duty, false)
      : options.duty;
    return { preset: effectivePreset, title: effectiveTitle, duty, reason: options.reason, handle: options.handle };
  }

  if (effectivePreset.id === 'android-developer' && (signals.excludedAndroid || (signals.hasIos && !signals.hasAndroid && !signals.hasCrossMobile))) {
    return undefined;
  }
  if (effectivePreset.id === 'ios-developer' && (signals.excludedIos || (signals.hasAndroid && !signals.hasIos && !signals.hasCrossMobile))) {
    return undefined;
  }

  return { preset: effectivePreset, title: effectiveTitle, duty: options.duty, reason: options.reason, handle: options.handle };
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
  if (platformContext !== undefined) {
    if (preset) {
      const enforced = resolvePlatformPreset(preset, platformContext, {
        duty: rawDuty,
        title: customTitle,
        hintText: rawDuty,
      });
      if (!enforced) return undefined;
      preset = enforced.preset;
      resolvedTitle = enforced.title;
      resolvedDuty = enforced.duty;
    } else if (baseRole === 'developer' && customTitle) {
      const titlePreset = inferPlatformPresetFromTitle(customTitle);
      if (titlePreset) {
        const enforced = resolvePlatformPreset(titlePreset, platformContext, {
          duty: rawDuty,
          title: customTitle,
          hintText: rawDuty,
        });
        if (!enforced) return undefined;
        preset = enforced.preset;
        resolvedTitle = enforced.title;
        resolvedDuty = enforced.duty;
      }
    } else if (baseRole && customTitle) {
      const titlePreset = inferPlatformPresetFromTitle(customTitle);
      if (titlePreset) {
        if (titlePreset.id === 'mobile-developer') {
          resolvedTitle = undefined;
        } else {
          const allowed = resolvePlatformPreset(titlePreset, platformContext);
          if (!allowed || allowed.convertedFrom) return undefined;
        }
      }
    }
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
