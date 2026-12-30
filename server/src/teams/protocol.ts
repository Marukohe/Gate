import { createHash } from 'node:crypto';
import { handbookActions, handbookGuide, handbookPrompt, isHandbookRecord, parseHandbookAction, suggestGuide, type HandbookInbox } from './handbook.js';
import type { Team, TeamBacklogEntry, FullTeamItem as TeamItem, TeamMember, TeamMessage, TeamTask } from '../types.js';
import { formatLeadBacklog, LATER_GUIDE_LEAD, LATER_GUIDE_MEMBER } from './backlog.js';
import { HIRE_GUIDE, memberRoleLabel, memberRosterDuty, memberSelfDuty, memberSelfRole } from './roles.js';
import type { Delivery, DeliveryPurpose, DirectStart, Told } from './store.js';

export interface TeamAction {
  entry?: number; suggestion?: number; small?: boolean; finalCheck?: string;
  type: string; to?: string; recipients: string[]; text?: string; key?: string; title?: string; detail?: string; add?: string; after: string[]; review?: boolean; files?: boolean;
  understanding?: string; task?: number; doubt?: number; role?: string; preset?: string; duty?: string; permanent?: boolean;
  summary?: string; evidence: string[]; unverified: string[]; reasons: string[]; options: string[];
}
export interface TeamReply { say: string; actions: TeamAction[] }

// Automatic reports use the lead protocol but can be withdrawn without cancelling unrelated lead turns.
type Protocol = Exclude<DeliveryPurpose, 'report'>;
const allowed: Record<Protocol, string[]> = {
  lead: ['plan', 'assign', 'drop', 'accept', 'ask', 'ask_user', 'hire', 'resolve', ...handbookActions, 'merge_into', 'finish', 'report', 'doubt', 'later'],
  work: ['done', 'ask', 'ask_user', 'blocked', 'doubt', 'notify', 'resolve', 'suggest', 'later'],
  review: ['approve', 'reject', 'ask', 'doubt', 'notify', 'blocked', 'suggest', 'later'],
  accept: ['approve', 'reject', 'doubt', 'blocked', 'suggest', 'later'],
  chat: ['start', 'doubt', 'notify', 'resolve', 'ask_user', 'suggest', 'later'],
};

const words = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max) || undefined : undefined;
const list = (value: unknown) => (Array.isArray(value) ? value : typeof value === 'string' ? [value] : [])
  .map((entry) => words(entry, 1000)).filter((entry): entry is string => !!entry).slice(0, 20);
const count = (value: unknown) => {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim().replace(/^#/, '');
    if (!/^\d+$/.test(trimmed)) return undefined;
    const number = Number(trimmed);
    return Number.isSafeInteger(number) && number > 0 ? number : undefined;
  }
  return undefined;
};

export const hasReplyFence = (text: string) => /^[ \t]*`{3,}gate-team\b/m.test(text);

export function replyBlock(text: string): string | undefined {
  const blocks = [...text.matchAll(/^[ \t]*(`{3,})gate-team[^\n]*\n([\s\S]*?)\n[ \t]*\1[ \t]*$/gm)];
  return blocks.at(-1)?.[2];
}

export function parseReply(text: string, purpose: DeliveryPurpose): TeamReply | { problem: string } {
  if (purpose === 'report') purpose = 'lead';
  const block = replyBlock(text);
  if (block === undefined) return { problem: 'Your reply did not end with a gate-team block.' };
  let value: unknown;
  try { value = JSON.parse(block); } catch (error) { return { problem: `The gate-team block is not valid JSON: ${(error as Error).message}` }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { problem: 'The gate-team block must contain one JSON object.' };
  const { say, actions } = value as { say?: unknown; actions?: unknown };
  if (actions !== undefined && !Array.isArray(actions)) return { problem: '"actions" must be a list.' };
  const parsed: TeamAction[] = [];
  for (const entry of actions ?? []) {
    const source = entry as Record<string, unknown> | null;
    const type = words(source?.type, 40);
    if (!source || !type || !allowed[purpose].includes(type)) {
      return { problem: `Action "${type ?? '?'}" is not available here. Use one of: ${allowed[purpose].join(', ')}.` };
    }
    const handbook = type === 'suggest' || handbookActions.includes(type) ? parseHandbookAction(type, source) : undefined;
    if (handbook && 'problem' in handbook) return handbook;
    const entryId = type === 'later' ? count(source.entry) : undefined;
    const body = words(source.text, 8000);
    if (type === 'start' && 'task' in source && !count(source.task)) {
      return { problem: 'Use a positive task number for "task" or omit it to start here.' };
    }
    if (type === 'later' && 'entry' in source && source.entry !== undefined) {
      if (!entryId) return { problem: 'A "later" close action needs a positive integer "entry" number.' };
      if (!body) return { problem: 'A "later" close action needs a non-empty "text" reason.' };
    }
    const add = type === 'assign' && typeof source.add === 'string' ? source.add.trim() : undefined;
    if (type === 'assign' && 'add' in source && (!add || add.length > 8000 || !words(source.key, 40) ||
        ['detail', 'after', 'files', 'review', 'small'].some(key => key in source))) {
      return { problem: 'To append requirements, use assign with an existing key and just "add" (1–8000 characters).' };
    }
    const finalCheck = purpose === 'review' && type === 'approve' ? words(source.finalCheck, 1000) : undefined;
    if (purpose === 'review' && type === 'approve' && source.finalCheck !== undefined && !finalCheck) {
      return { problem: 'To require a separate final check, give a reason in "finalCheck", otherwise omit it.' };
    }
    const recipients = [...new Set(list(source.to).flatMap((entry) => entry.split(/[\s,，、]+/)).map((entry) => entry.replace(/^@/, '').slice(0, 80)).filter(Boolean))];
    const target = type === 'assign' ? list(source.to)[0]?.split(/[,，、]/)[0]?.trim().replace(/^@/, '').slice(0, 80) : undefined;
    parsed.push({
      type, to: target || recipients[0], recipients, ...(handbook ?? { text: body, ...(entryId !== undefined && { entry: entryId }) }), key: words(source.key, 40), title: words(source.title, 200),
      detail: words(source.detail, 8000), ...(add && { add }), after: list(source.after), review: typeof source.review === 'boolean' ? source.review : undefined,
      ...((type === 'assign' || type === 'start') && source.small === true && { small: true }),
      ...(finalCheck && { finalCheck }),
      files: typeof source.files === 'boolean' ? source.files : undefined,
      understanding: words(source.understanding, 4000), task: count(source.task), doubt: count(source.doubt), role: words(source.role, 40),
      preset: words(source.preset, 40), duty: words(source.duty, 500), permanent: source.permanent === true, summary: words(source.summary, 4000),
      evidence: list(source.evidence), unverified: list(source.unverified), reasons: list(source.reasons), options: list(source.options).slice(0, 6),
    });
  }
  const spoken = words(say, 4000) ?? '';
  if (!spoken && !parsed.length) return { problem: 'Say something to the team or use an action.' };
  return { say: spoken, actions: parsed };
}

const smallCriteria = 'One visible effect, narrow scope and easy rollback. Exclude data changes, database migrations, APIs, permissions, login, deletion and deployment workflows.';
const assignmentGuide = 'Give the goal and completion criteria without repeating the handbook. To supplement unfinished work use {"type":"assign","key":"api","add":"only the new requirements"}.';
const smallGuide = 'Add "small":true only for a small file change. ' + smallCriteria + ' When unsure, omit it. This requires review and can avoid a separate final check.';

const workActions = `Finish the turn with one of done, ask, ask_user or blocked:
- {"type":"done","summary":"the full result","evidence":["command and result"],"unverified":["what you did not check"]}
- {"type":"ask","to":["handle"],"text":"..."} — ask one or more members. You are called again when all have answered.
- {"type":"ask_user","text":"...","options":["..."]} — only for decisions that belong to the user.
- {"type":"blocked","text":"why you cannot continue"} — goes to the lead.
You may add {"type":"notify","to":"handle","text":"..."} when your change affects somebody, and {"type":"doubt","text":"..."} for a concern that must be settled before delivery.
${LATER_GUIDE_MEMBER}`;
type Guide = Protocol | 'read';
const guides: Record<Guide, string> = {
  read: `Do the work yourself, but do not change files. Put the complete result in "summary"; the group reads it there.
${workActions}`,
  lead: `You lead. Understand the request, split it, assign it and report. Read the code when you need to, but do not edit files.
Gate starts each assignment, hands finished work to the next person, arranges reviews and an independent check of changed files. Do not relay messages yourself.
Independent file assignments to different members can run in parallel. Give each a clear scope. Gate integrates their branches after review and starts dependent work after integration.
Use the lightest way that serves the request: answer it yourself, ask members and finish with their answers, or assign work.
Actions:
- {"type":"plan","title":"short task name","understanding":"what the user wants and what is out of scope"} — always include this in your first reply.
- {"type":"assign","key":"api","to":"handle","title":"...","detail":"what to do and how to tell it is finished","after":["other key"],"review":true}
  Assign the whole plan at once. Items without "after" start immediately. Repeat a key to change an unfinished item. Prefer few, self-contained items. ${assignmentGuide}
  Add "files":false when an item changes no files, such as research or a test run. It gets no branch, and no review or final check unless you set "review":true.
  ${smallGuide}
- {"type":"drop","key":"api"} — cancel an unfinished item.
- {"type":"accept","key":"api","text":"why the review objection is not blocking"} — only for an unresolved review dispute sent to you by Gate. Never accept your own work or overrule a final check.
- {"type":"ask","to":["handle","handle"],"text":"..."} — ask one or more members something they can answer right away, or "to":"all". The group sees it as one message to all of them, so leave "say" empty unless you have something else to say. You are called again when all have answered.
- {"type":"ask_user","text":"...","options":["...","..."]} — only for decisions that belong to the user.
${HIRE_GUIDE}
- {"type":"resolve","doubt":12,"text":"how it was settled"} — close a doubt raised by somebody else.
${handbookGuide}
${LATER_GUIDE_LEAD}
- {"type":"merge_into","task":3} — the message continues that task, open or finished. Use before assigning work, or instead of a duplicate report for completed work without file changes.
- {"type":"finish"} — the request is answered. The user reads the whole group, so after members answered, leave "say" empty or add only what is new. Do not repeat or summarize their answers unless the user asked for that.
- {"type":"report","text":"..."} — the final result for the user, only when Gate asks you to report.`,
  work: `Do the work yourself, test it, and commit it on the current branch before you report it.
${workActions}`,
  review: `Review with fresh eyes. Do not edit files. Check the change against the assignment, read the code around it and run what helps.
Finish with approve or reject:
- {"type":"approve","evidence":["what you checked and the result"],"unverified":["what you could not check"]}
- {"type":"reject","reasons":["specific problem and where it is"]} — only for problems that must be fixed.
You may instead {"type":"ask","to":"handle","text":"..."}, or add {"type":"doubt","text":"..."}.
${LATER_GUIDE_MEMBER}`,
  accept: `You did not build this. Decide whether the result does what the user asked for in their own words. Do not edit files. Run it, test it, and rely on what you observe rather than on reports.
Finish with approve or reject:
- {"type":"approve","evidence":["what you ran and the result"],"unverified":["what you could not check"]}
- {"type":"reject","reasons":["what does not match the request"]}
${LATER_GUIDE_MEMBER}`,
  chat: `Answer in "say". Run or read what you need to answer, but do not change files. You may add {"type":"doubt","text":"..."} for a concern that must be settled before delivery,
or {"type":"notify","to":"handle","text":"..."}.
${LATER_GUIDE_MEMBER}`,
};

// Enough once the session has seen the full guide.
const reminders: Record<Guide, string> = {
  lead: `This is a lead turn: ${allowed.lead.join(', ')}. Do not edit files.`,
  work: 'This is a work turn. Test and commit before you report. Finish with done, ask, ask_user or blocked.',
  read: 'This is a work turn, but do not change files. Finish with done and the complete result in "summary", or with ask, ask_user or blocked.',
  review: 'This is a review turn. Look at the current change itself and do not edit files. Finish with approve or reject, or ask.',
  accept: 'This is a final check. You did not build this. Run it yourself, judge it only against the words of the user above, and do not edit files. Finish with approve or reject.',
  chat: 'This is a conversation. Answer in "say" and do not change files.',
};

const format = `End your final reply with this block and nothing after it. It is the only part the group sees:
\`\`\`gate-team
{"say":"one to three short sentences for the group","actions":[]}
\`\`\``;

// The tag identifies this message in native history even when the tool rewrites item IDs.
export const deliveryTag = (id: string) => `[team message ${id.slice(0, 8)}]`;

// The introduction is long, and tools compress long sessions. Repeat it now and then.
export const REINTRODUCE = 20;

export interface PromptContext {
  team: Team; task: TeamTask; member: TeamMember; members: TeamMember[]; items: TeamItem[]; doubts: TeamMessage[];
  delivery: Delivery; directory: string; branch: string | null; integrationDirectory?: string;
  // What the member's session heard before. Empty for a new session.
  told: Partial<Told>; settings: string;
  // Recent group messages for the lead, addressed ones for members, and the complete current task.
  messages: TeamMessage[]; taskMessages: TeamMessage[]; taskNumber: (taskId?: string) => number | undefined;
  machine: (serverId: string) => string; patch?: { text: string; cut: boolean };
  imageNote?: string; sentImages?: string[]; notedImages?: string[];
  handbook: HandbookInbox;
  directRequest?: boolean; smallReview?: boolean;
  directStarts?: DirectStart[];
  backlog?: TeamBacklogEntry[];
  otherTasks: (TeamTask & { result?: string })[];
}

export function describePlan(items: TeamItem[], members: TeamMember[]) {
  const name = (id: string) => members.find((entry) => entry.id === id)?.handle ?? 'former member';
  return items.filter(({ status }) => status !== 'dropped').map((entry) => `- [${entry.key}] ${entry.title} — @${name(entry.assigneeId)}, ${entry.status}` +
    (entry.after.length ? `, after ${entry.after.join(', ')}` : '') + (entry.summary ? `\n  ${entry.summary}` : '')).join('\n');
}

// Retain the existing persisted profile format so active sessions can start receiving deltas immediately
// and downgrades continue parsing `told.team` without resending the whole profile.
type ProfileRow = [handle: string, role: string, duty: string, serverId: string, cwd: string];
type Profile = [name: string, goal: string, duty: string, roster: ProfileRow[]];
function previousProfile(value?: string): Profile | undefined {
  if (!value) return;
  try {
    const profile = JSON.parse(value);
    if (Array.isArray(profile) && profile.length === 4 && Array.isArray(profile[3]) &&
        profile[3].every((row: unknown) => Array.isArray(row) && row.length === 5)) return profile as Profile;
  } catch { /* Unknown or legacy format. Send the whole profile once. */ }
}

function previousRosterIds(ids: unknown, length: number): (string | null)[] | undefined {
  if (!Array.isArray(ids) || ids.length !== length) return;
  if (!ids.every((id): id is string | null => id === null || (typeof id === 'string' && id.length > 0))) return;
  const known = ids.filter((id): id is string => id !== null);
  if (new Set(known).size !== known.length) return;
  return ids;
}

function previousRosterSessions(sessions: unknown, length: number): (string | null)[] | undefined {
  if (!Array.isArray(sessions) || sessions.length !== length) return;
  if (!sessions.every((id): id is string | null => id === null || (typeof id === 'string' && id.length > 0))) return;
  return sessions;
}

function renameSessionNote(
  old: { row: ProfileRow; session?: string | null },
  current: Pick<TeamMember, 'id' | 'serverId' | 'cwd' | 'sessionId'>,
  isSelf: boolean,
): 'same session' | 'new session' | undefined {
  if (old.row[3] !== current.serverId || old.row[4] !== current.cwd) return 'new session';
  if (isSelf) return 'same session';
  if (old.session === undefined) return 'same session';
  const currSession = current.sessionId ?? null;
  if (old.session !== null && old.session !== currSession) return 'new session';
  if (old.session === currSession) return 'same session';
  return undefined;
}

export function mentions(entry: TeamMessage, member: TeamMember, members: TeamMember[] = []) {
  if (entry.to === member.id || entry.payload.asked?.some(person => person.id === member.id)) return true;
  if (entry.kind !== 'message') return false;
  // As in the group chat, Chinese prose may immediately follow a name. Prefer a longer
  // matching handle and exclude email addresses and scoped package names.
  for (const { index } of entry.text.matchAll(/(?<![\w@＠./-])[@＠]/g)) {
    const after = entry.text.slice(index + 1).toLowerCase();
    if (!after.startsWith(member.handle.toLowerCase())) continue;
    const next = after.charAt(member.handle.length);
    if (next === '/' || /^[\w-]{2}/.test(member.handle.slice(-1) + next)) continue;
    if (!members.some(m => m.handle.length > member.handle.length && after.startsWith(m.handle.toLowerCase()))) return true;
  }
  return false;
}

// Compare against the last acknowledged send, not the last plan. Multiple supplements
// can arrive before a single turn. Changed prerequisites require a fresh explanation too.
function workRequirements(item: TeamItem, items: TeamItem[], members: TeamMember[], member: TeamMember, event: string,
  known?: { length: number; hash: string }) {
  const before = item.after.flatMap(key => items.filter(i => i.key === key && i.status === 'done'));
  const hash = (text: string) => createHash('sha256').update(JSON.stringify([
    item.title, item.files, item.review, before.map(i => [i.key, i.commit, i.summary]), text,
  ])).digest('hex');
  const snapshot = { length: item.detail.length, hash: hash(item.detail) };
  const parts: string[] = [];
  if (known?.hash === snapshot.hash) return { parts, snapshot };
  if (known && item.detail.startsWith('\n\n', known.length) && hash(item.detail.slice(0, known.length)) === known.hash) {
    parts.push(`Additional requirements for [${item.key}]:\n${item.detail.slice(known.length + 2)}`);
    return { parts, snapshot };
  }
  // Deliveries queued by older versions already contain the full assignment.
  if (!event.includes('\n\n' + item.detail) && !(item.detail === item.title && event.includes(item.title))) {
    parts.push(`Assignment [${item.key}]: ${item.detail}`);
  }
  if (before.length && !event.includes('Finished before you:')) {
    const results = before.map(i => `- [${i.key}] ${i.summary ?? i.title}${i.commit ? ` (commit ${i.commit.slice(0, 10)})` : ''}`);
    parts.push(`Finished before you:\n${results.join('\n')}`);
    if (before.some(i => i.commit) && !items.some(i => i.commit && i.status === 'done' &&
        members.find(m => m.id === i.assigneeId)?.serverId === member.serverId)) {
      parts.push('That work is on another machine, so its files may not be in your working directory.');
    }
  }
  return { parts, snapshot };
}

// Message IDs keep their original order when a direct request moves between
// tasks. Only member-started plans point back to the initiating user message.
// An answer to a clarification isn't a new request, even if it comes later.
export function reportToAmend(messages: TeamMessage[]) {
  const report = messages.findLast(m => m.kind === 'report');
  if (!report || messages.some(m => m.id > report.id && m.from === 'user' && m.kind === 'message')) return;
  if (messages.some(m => m.id > report.id && m.kind === 'plan' && m.payload.replyTo && m.payload.replyTo < report.id)) return report;
}

export function buildPrompt(context: PromptContext): { prompt: string; told: Told } {
  const { team, task, member, members, items, messages, taskMessages, doubts, delivery, directory, branch, otherTasks, machine, patch, imageNote, sentImages, notedImages, told } = context;
  const purpose = delivery.purpose === 'report' ? 'lead' : delivery.purpose;
  const name = (id?: string) => id === 'user' ? 'the user' : id === 'gate' ? 'Gate' : `@${members.find((entry) => entry.id === id)?.handle ?? 'former member'}`;
  const recipients = ({ to, payload }: TeamMessage) => payload.asked?.map(({ id }) => id) ?? (to ? [to] : []);
  const describeImages = (count?: number) => count ? `[${count} image${count === 1 ? '' : 's'}]` : '';
  const addressed = (entry: TeamMessage) => mentions(entry, member, members);
  const entryText = (entry: TeamMessage) => {
    let body = entry.text;
    if (!(entry.from === 'user' && entry.taskId === task.id) && !addressed(entry)) {
      body = body.replace(/\s+/g, ' ').trim().slice(0, 400);
    } else if (body.length > 8000) {
      const chars = Array.from(body);
      if (chars.length > 8000) {
        const where = entry.taskId ? `task #${context.taskNumber(entry.taskId)}, ` : '';
        body = chars.slice(0, 8000).join('') + `… (Full message in group chat, ${where}message #${entry.id})`;
      }
    }
    const images = describeImages(entry.payload.images?.length);
    return [body, images].filter(Boolean).join(' ');
  };
  const log = (entries: TeamMessage[]) => entries.map((entry) => `- ${entry.taskId && entry.taskId !== task.id ? `[#${context.taskNumber(entry.taskId)}] ` : ''}` +
    `${name(entry.from)}${recipients(entry).length ? ` to ${recipients(entry).map(name).join(', ')}` : ''}: ${entryText(entry)}`).join('\n');

  const introduce = !told.turns || told.turns >= REINTRODUCE;
  const newTask = introduce || !told.tasks?.includes(task.id);
  const active = members.filter(entry => !entry.paused);
  const roster: ProfileRow[] = active
    .map(entry => [entry.handle, memberRoleLabel(entry), entry.duty, entry.serverId, entry.cwd]);
  const rosterIds = active.map(entry => entry.id);
  const rosterSessions = active.map(entry => entry.sessionId ?? null);
  const about = JSON.stringify([team.name, team.goal, member.duty, roster]);

  const parts = [`${deliveryTag(delivery.id)} Team "${team.name}", task #${task.number}`];
  const idsChanged = told.rosterIds !== undefined &&
    (told.rosterIds.length !== rosterIds.length || told.rosterIds.some((id, index) => id !== rosterIds[index]));
  if (introduce || told.team !== about || idsChanged) {
    // Keep prior roster even during periodic reintroduction so renames since the last turn are still announced.
    const previous = previousProfile(told.team);
    const priorIds = previous ? previousRosterIds(told.rosterIds, previous[3].length) : undefined;
    const priorSessions = previous ? previousRosterSessions(told.rosterSessions, previous[3].length) : undefined;
    type PriorEntry = { row: ProfileRow; session?: string | null };
    const priorById = priorIds ? new Map<string, PriorEntry>() : undefined;
    const unresolvedByHandle = priorIds ? new Map<string, PriorEntry>() : undefined;
    if (priorIds && previous) {
      for (let i = 0; i < priorIds.length; i++) {
        const entry: PriorEntry = { row: previous[3][i], session: priorSessions?.[i] };
        const id = priorIds[i];
        if (id !== null) priorById!.set(id, entry);
        else unresolvedByHandle!.set(entry.row[0], entry);
      }
    }
    const priorByHandle = previous ? new Map<string, PriorEntry>(previous[3].map(row => [row[0], { row }])) : undefined;
    const selfPrior = priorById
      ? (priorById.get(member.id) ?? unresolvedByHandle!.get(member.handle))
      : priorByHandle?.get(member.handle);
    const selfRenamed = !!selfPrior && selfPrior.row[0] !== member.handle;
    const selfSessionNote = selfPrior ? renameSessionNote(selfPrior, member, true) : undefined;
    const selfDetailsChanged = introduce || !previous || previous[2] !== member.duty || selfPrior?.row[1] !== memberRoleLabel(member);
    if (selfRenamed && !selfDetailsChanged) {
      parts.push(`You are now @${member.handle} (renamed from @${selfPrior.row[0]}${selfSessionNote ? `, ${selfSessionNote}` : ''}).`);
    } else if (selfRenamed) {
      parts.push(`You are now @${member.handle} (renamed from @${selfPrior.row[0]}${selfSessionNote ? `, ${selfSessionNote}` : ''}), the ${memberSelfRole(member)} of this team. ${memberSelfDuty(member)}`);
    } else if (selfDetailsChanged) {
      parts.push(`You are @${member.handle}, the ${memberSelfRole(member)} of this team. ${memberSelfDuty(member)}`);
    }
    if (introduce || !previous || previous[1] !== team.goal) parts.push(`Team goal: ${team.goal}`);

    const lines: string[] = [];
    if (introduce || !previous) {
      for (let i = 0; i < active.length; i++) {
        const id = rosterIds[i];
        const [handle, role, , serverId, cwd] = roster[i];
        const summary = memberRosterDuty(active[i]);
        const old = priorById?.get(id);
        if (old && old.row[0] !== handle) {
          const note = renameSessionNote(old, active[i], id === member.id);
          lines.push(`- @${handle} (renamed from @${old.row[0]}, same member${note ? `, ${note}` : ''}; ${role}, ${machine(serverId)}:${cwd}): ${summary}`);
        } else {
          lines.push(`- @${handle} (${role}, ${machine(serverId)}:${cwd}): ${summary}`);
        }
      }
    } else if (priorById) {
      const currentIds = new Set(rosterIds);
      const unmatchedCurrentHandles = new Set(
        active.filter(entry => !priorById.has(entry.id)).map(entry => entry.handle),
      );
      for (const [id, old] of priorById) {
        if (!currentIds.has(id)) lines.push(`- No longer available: @${old.row[0]}`);
      }
      for (const [handle] of unresolvedByHandle!) {
        if (!unmatchedCurrentHandles.has(handle)) lines.push(`- No longer available: @${handle}`);
      }
      for (let i = 0; i < active.length; i++) {
        const id = rosterIds[i];
        const [handle, role, duty, serverId, cwd] = roster[i];
        const summary = memberRosterDuty(active[i]);
        const old = priorById.get(id);
        if (old) {
          if (old.row[0] !== handle) {
            const sameDetails = old.row[1] === role && old.row[2] === duty && old.row[3] === serverId && old.row[4] === cwd;
            const note = renameSessionNote(old, active[i], id === member.id);
            lines.push(sameDetails
              ? `- Renamed @${old.row[0]} to @${handle} (same member${note ? `, ${note}` : ''})`
              : `- Renamed @${old.row[0]} to @${handle} (same member${note ? `, ${note}` : ''}; ${role}, ${machine(serverId)}:${cwd}): ${summary}`);
          } else if (old.row[1] !== role || old.row[2] !== duty || old.row[3] !== serverId || old.row[4] !== cwd) {
            lines.push(`- Updated @${handle} (${role}, ${machine(serverId)}:${cwd}): ${summary}`);
          }
        } else {
          const fallback = unresolvedByHandle!.get(handle);
          if (!fallback) {
            lines.push(`- Added @${handle} (${role}, ${machine(serverId)}:${cwd}): ${summary}`);
          } else if (fallback.row[1] !== role || fallback.row[2] !== duty || fallback.row[3] !== serverId || fallback.row[4] !== cwd) {
            lines.push(`- Updated @${handle} (${role}, ${machine(serverId)}:${cwd}): ${summary}`);
          }
        }
      }
    } else {
      const currentHandles = new Set(roster.map(row => row[0]));
      for (const row of previous[3]) {
        if (!currentHandles.has(row[0])) lines.push(`- No longer available: @${row[0]}`);
      }
      for (let i = 0; i < active.length; i++) {
        const [handle, role, duty, serverId, cwd] = roster[i];
        const summary = memberRosterDuty(active[i]);
        const old = priorByHandle!.get(handle);
        if (!old) {
          lines.push(`- Added @${handle} (${role}, ${machine(serverId)}:${cwd}): ${summary}`);
        } else if (old.row[1] !== role || old.row[2] !== duty || old.row[3] !== serverId || old.row[4] !== cwd) {
          lines.push(`- Updated @${handle} (${role}, ${machine(serverId)}:${cwd}): ${summary}`);
        }
      }
    }
    if (lines.length) parts.push([introduce || !previous ? 'Members:' : 'Member changes:', ...lines].join('\n'));
  }
  const reread = delivery.nudged && purpose === 'lead' && told.handbook !== team.handbook;
  parts.push(...handbookPrompt(team.handbook, introduce || reread ? undefined : told.handbook, member.role === 'lead'));
  if (context.handbook.lines.length) parts.push('Handbook suggestions (proposals are not agreements):\n' + context.handbook.lines.join('\n'));
  if (introduce) {
    parts.push(`Rules:
- This session is your place in the team for every task and conversation. Use what you learned earlier, and check files again before you rely on them.
- Write to the group in the language the user used.
- Ask the user first before anything that leaves the task's branch or cannot be undone: publishing, releasing, pushing, merging, deploying, deleting data, messaging other people. When the user has asked for exactly that step, do it.
- Work only on this machine and in the directory named for the task. Do not log in to other machines or accounts, even when keys or saved hosts would allow it, unless your duty above names the machine and what to use it for. Ask the member who works there to run or check something.
- Never use interactive question tools. Questions go through the block described below.
- State only what you did or observed. List what you did not verify.`);
  }
  // The final check always gets all of the user's words, because it judges the result against them.
  const fullRequest = newTask || purpose === 'accept' || context.smallReview;
  if (fullRequest) {
    // A request merged into the task can predate its original message.
    const firstUser = taskMessages.find(({ from, text }) => from === 'user' && text === task.request);
    const later = taskMessages.filter((entry) => entry.from === 'user' && (firstUser ? entry.id !== firstUser.id : entry.text !== task.request));
    const firstImages = describeImages(firstUser?.payload.images?.length);
    const requestText = task.request || firstImages || '(no text)';
    const laterBlock = later.map((entry) => {
      const images = describeImages(entry.payload.images?.length);
      const body = [entry.text, images].filter(Boolean).join('\n');
      return `"""\n${body}\n"""`;
    }).join('\n');
    parts.push(`The user asked, in their own words:\n"""\n${requestText}\n"""` +
      (later.length ? `\nLater they added:\n${laterBlock}` : '') +
      (task.understanding && purpose !== 'accept' ? `\nThe lead's understanding: ${task.understanding}` : ''));
  }
  if (branch && purpose === 'review' && context.integrationDirectory) {
    parts.push(`The author's worktree is ${directory} on branch ${branch}.`);
  } else if (branch) {
    parts.push(introduce || told.directory !== directory
      ? `Directory for this task: ${directory} (Git worktree on branch ${branch}; install dependencies if you need them). Your session opened in ${member.cwd}, ` +
        "which is the user's own checkout. Never change files there. Change to the task's directory first in every command, and use full paths when you edit."
      : `Directory for this task: ${directory} (branch ${branch}).`);
  } else if (introduce || told.directory !== directory) parts.push(`Directory for this task: ${directory}`);
  if (context.integrationDirectory && purpose !== 'review') {
    parts.push(`Branch for this assignment: ${branch}. Gate owns the integration checkout at ${context.integrationDirectory}. Keep edits in the assignment checkout and let Gate integrate the reviewed change.`);
  }

  if (purpose === 'lead') {
    parts.push('Decide internal disagreements and blockers yourself. Use ask_user only for user authorization, a change to the user’s requirements, or a decision you genuinely cannot make. Only the user can overrule a failed final check.');
    parts.push('Give independent file assignments distinct scopes so members can work in parallel. Gate integrates each reviewed branch before starting its dependents.');
    if (items.length) parts.push(`Current plan:\n${describePlan(items, members)}`);
    if (task.phase === 'done' && task.workspaces.length) {
      parts.push('Finished worktrees may have been cleaned up. Gate restores retained task branches when new work starts.');
    } else if (task.workspaces.length) {
      parts.push(`Work in progress is in:\n${task.workspaces.map((entry) => `- ${entry.directory}${entry.branch ? ` (branch ${entry.branch})` : ''}`).join('\n')}`);
    }
    if ((newTask || delivery.purpose === 'report') && otherTasks.length) {
      parts.push(`Other tasks of this team:\n${otherTasks.map((entry) => `- #${entry.number} ${entry.title} (${entry.phase === 'done' ? 'finished' : 'open'}` +
        `${entry.workspaces.map(({ branch, root }) => branch ? `, branch ${branch} of ${root}` : '').join('')})` +
        (entry.result && (introduce || !told.tasks?.includes(entry.id)) ? `. Result: ${entry.result}` : '')).join('\n')}`);
    }
    const previous = delivery.purpose === 'report' && reportToAmend(taskMessages);
    if (previous) parts.push('A member attached a request sent before your previous report. Your report will replace it in place. ' +
      'Give one complete result covering the original work and the follow-up. Keep any details still relevant from the previous report:\n' + previous.text);
    const backlogSection = delivery.purpose === 'report' || !told.tasks?.includes(task.id) ? formatLeadBacklog(context.backlog) : undefined;
    if (backlogSection) parts.push(backlogSection);
  }
  // Reintroductions restore instructions, never rewind the group or task discussion.
  const discussion = { ...told.discussion };
  let message = told.message ?? 0;
  const lead = member.role === 'lead';
  const since = Math.max(discussion[task.id] ?? 0, lead || !told.discussion ? message : 0);
  const readAhead = new Set(told.readAhead);
  const news = (entry: TeamMessage) => !readAhead.has(entry.id) && entry.from !== member.id && entry.id !== delivery.replyTo &&
    entry.kind !== 'handoff' && !(entry.kind === 'system' && isHandbookRecord(entry.text)) &&
    !(fullRequest && entry.from === 'user' && entry.taskId === task.id) && !(recipients(entry).includes(member.id) && ['notify', 'ask', 'answer'].includes(entry.kind)) &&
    (purpose === 'lead' || entry.from !== 'gate');

  // Reviews can show user requests before task discussion. Checks and direct
  // replies can show mentions before earlier messages from other tasks.
  for (const entry of taskMessages) {
    if (entry.id !== delivery.replyTo && !(fullRequest && entry.from === 'user')) continue;
    if (lead || addressed(entry)) {
      if (entry.id > message) readAhead.add(entry.id);
    } else if (purpose === 'review' && entry.id > since) readAhead.add(entry.id);
  }
  if (purpose !== 'review') {
    const check = purpose === 'accept';
    let heard: TeamMessage[];
    if (lead && !check) {
      heard = messages.filter(news).slice(purpose === 'lead' ? -30 : -15);
      message = messages.at(-1)?.id ?? message;
      for (const id of readAhead) if (id <= message) readAhead.delete(id);
    } else {
      // Only mentions queue up. Ordinary discussion is a short snapshot even
      // when the task has been idle for many turns.
      const local = taskMessages.filter(entry => entry.id > since && news(entry));
      const updates = local.filter(entry => entry.from === 'user' && (entry.id > message || !addressed(entry)));
      const recent = local.filter(entry => entry.from !== 'user' && !addressed(entry)).slice(-5);
      for (const entry of updates) if (addressed(entry)) readAhead.add(entry.id);
      const direct = (check ? taskMessages : messages).filter(entry => entry.id > message && news(entry) && addressed(entry));
      const batch = direct.slice(0, Math.max(0, 15 - updates.length));
      heard = [...updates, ...recent, ...batch].sort((a, b) => a.id - b.id);
      discussion[task.id] = taskMessages.at(-1)?.id ?? since;
      if (!lead) for (const entry of taskMessages) if (readAhead.has(entry.id) && !addressed(entry)) readAhead.delete(entry.id);
      if (check) {
        for (const entry of lead ? heard : batch) readAhead.add(entry.id);
      } else {
        message = direct.length > batch.length ? batch.at(-1)?.id ?? message : messages.at(-1)?.id ?? message;
        for (const entry of messages) if (entry.id <= message && addressed(entry)) readAhead.delete(entry.id);
      }
    }
    const heading = check ? 'What members said in the group. These are claims, not proof:'
      : 'In the group since your last turn, for your information:';
    if (heard.length) parts.push(`${heading}\n${log(heard)}`);
  }
  const notices = messages.filter(({ id, kind, to }) => id > (told.lastNotice ?? 0) &&
    id !== delivery.replyTo && kind === 'notify' && to === member.id);
  if (notices.length) parts.push('Notices for you:\n' + notices.map(entry => {
    const prefix = `- ${name(entry.from)}: `;
    if (!entry.taskId || entry.taskId === task.id) return prefix + entry.text;
    const chars = Array.from(entry.text);
    const where = `task #${context.taskNumber(entry.taskId)}, message #${entry.id}`;
    return chars.length > 300
      ? prefix + chars.slice(0, 300).join('') + `… (Full notice in group chat, ${where})`
      : prefix + entry.text + ` (${where})`;
  }).join('\n'));
  if (doubts.length && purpose !== 'accept') {
    parts.push(`Open doubts (someone other than the person who raised them must resolve them):\n${doubts.map((entry) => `- ${entry.id}: ${name(entry.from)}: ${entry.text}`).join('\n')}`);
  }
  if (context.directStarts?.length) {
    const started = context.directStarts.map(({ number, handle, key, title }) => `- #${number} @${handle} started [${key}] ${title}`);
    parts.push(`Members started these assignments directly for the user. Do not assign them again.\n${started.join('\n')}`);
  }
  parts.push(delivery.event);
  const assignments = introduce ? {} : { ...told.assignments };
  const item = items.find(entry => entry.id === delivery.itemId);
  if (item && purpose === 'work') {
    const result = workRequirements(item, items, members, member, delivery.event, assignments[item.id]);
    parts.push(...result.parts);
    assignments[item.id] = result.snapshot;
  }
  if (purpose === 'accept') {
    const requirements = items.filter(i => i.status === 'done' && i.detail !== i.title);
    if (requirements.length) parts.push('Assignment requirements:\n' + requirements.map(i => `[${i.key}] ${i.detail}`).join('\n'));
  } else if (purpose === 'review' && item && !delivery.event.includes('Assignment: ' + item.detail)) {
    parts.push(`Assignment: ${item.detail}`);
  }
  if (context.smallReview) parts.push(`This review may serve as the final check. Read the actual change and run it against the user's own words above, including follow-ups. Report evidence and what you could not verify.
Small changes: ${smallCriteria}
If the change is correct but needs a separate check, approve with "finalCheck":"why it needs another check". Reject incorrect work as usual.`);
  if (patch) parts.push(`Patch${patch.cut ? ' (cut off; ask the author for the rest)' : ''}:\n${patch.text}`);
  if (imageNote) parts.push(imageNote);

  const guide = purpose === 'work' && items.some(({ id, files }) => id === delivery.itemId && !files) ? 'read' : purpose;
  if (context.directRequest && otherTasks.length) {
    parts.push(`Other tasks of this team:\n${otherTasks.map(t => `- #${t.number} ${t.title} (${t.phase === 'done' ? 'finished' : 'open'})`).join('\n')}`);
  }
  if (context.directRequest) parts.push(`The user addressed only you. For a question, answer in "say". If the user asks you to do work, start it yourself now. Do not refer them to the lead or ask them to send it again.
Use one action {"type":"start","title":"short title","detail":"what to do and how to verify it","files":true}. Set "files":false for work that changes no files. Gate queues a separate work turn for you, with a branch and review for file changes.
${otherTasks.length ? 'If this continues an existing task, add its number to start (for example "task":3). This reopens a finished task. For a new request or when unsure, omit "task" to keep this work separate.\n' : ''}${smallGuide}
If a decision is essential, use {"type":"ask_user","text":"..."} before starting.`);
  else if (purpose === 'chat') parts.push('You cannot start work from this message. The lead arranges work addressed to several people.');
  const explained = introduce || told.handbook === undefined ? [] : told.guides ?? [];
  const explain = delivery.nudged || !explained.includes(guide);
  if (explain && purpose !== 'lead') parts.push(suggestGuide);
  if (purpose === 'lead' && !explain && delivery.purpose !== 'report') parts.push(assignmentGuide + ' ' + smallGuide);
  parts.push(explain ? `${guides[guide]}\n\n${format}` : `${reminders[guide]} End with the gate-team block as before, and nothing after it.`);
  const nextImages = [...new Set([...(introduce ? [] : told.images ?? []), ...(sentImages ?? [])])].slice(-200);
  const sentSet = new Set(nextImages);
  const nextNoted = [...new Set([...(introduce ? [] : told.notedImages ?? []), ...(notedImages ?? [])].filter((id) => !sentSet.has(id)))].slice(-200);
  return { prompt: parts.join('\n\n'), told: {
    turns: introduce ? 1 : told.turns! + 1, team: about, rosterIds, rosterSessions, handbook: team.handbook, suggestions: context.handbook.pending,
    guides: [...new Set([...explained, guide])],
    assignments, discussion, lastNotice: notices.at(-1)?.id ?? told.lastNotice,
    tasks: [...new Set([...(introduce ? [] : told.tasks ?? []), task.id])].slice(-50), directory, settings: context.settings,
    ...(nextImages.length ? { images: nextImages } : {}),
    ...(nextNoted.length ? { notedImages: nextNoted } : {}),
    lastDirectStart: context.directStarts?.at(-1)?.id ?? told.lastDirectStart,
    message, readAhead: [...readAhead],
  } };
}
