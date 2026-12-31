export interface Server {
  id: string; name: string; host: string; port: number; username: string;
  // `local` connects to Gate's own machine without SSH (hosted directly inside GATE_ACCOUNT=1, or via AccountGates on a parent Gate).
  authType: 'password' | 'privateKey' | 'local'; password?: string; privateKeyPath?: string; passphrase?: string;
  defaultWorkingDir?: string; tool?: string; executablePath?: string; codexPath?: string; createdAt: number;
  sshAccountId?: string;
}
export type PublicServer = Omit<Server, 'password' | 'passphrase'> & {
  hasPassword: boolean; hasPassphrase?: boolean; gatewayId?: string;
};
export interface Gateway { id: string; name: string; url: string }
export interface GatewayStatus extends Gateway { error?: string }
export interface SshHost {
  alias: string; host: string; port: number; username: string; identityFiles: string[]; encryptedKeys?: string[];
}
export type SshErrorCode = 'auth_failed' | 'passphrase_required' | 'passphrase_incorrect' | 'key_unreadable' |
  'key_invalid' | 'key_not_found' | 'host_not_found' | 'connection_refused' | 'timeout' | 'not_ssh' | 'unsupported_system' | 'other';
export interface LocalHostInfo { hostname: string; username: string; added: boolean }
export interface ToolDefinition { id: string; name: string; executable: string; description: string }
export interface ToolInventory {
  platform: string;
  tools: ToolStatus[];
}
export interface ToolStatus {
  loginRequired?: boolean;
  id: string; name: string; source: string; hint?: string;
  signedIn?: boolean;
  version?: string; latest?: string;
  state: 'missing' | 'installed' | 'signin' | 'error';
  error?: string;
  connectionId?: string;
}
export interface ToolJob {
  id: string;
  phase: 'checking' | 'installing' | 'verifying' | 'done' | 'failed';
  error?: string;
}
export type SessionState = 'running' | 'waiting' | 'idle' | 'saved' | 'error' | 'unknown';
export interface GateUpdateStatus {
  version: string;
  latestVersion: string | null;
  phase: 'idle' | 'checking' | 'installing' | 'waiting' | 'restarting' | 'failed';
  error?: string;
}
export interface Session {
  id: string; name: string; cwd: string; projectPath?: string; preview: string; updatedAt: number;
  state: SessionState; canInput: boolean;
  /** Monitor only. Listed inside this team instead of the standalone session lists. */
  teamId?: string;
  /** Native maintenance is busy, but does not represent a user task. */
  compacting?: boolean;
  model?: string; effort?: string; serviceTier?: string | null; attentionReason?: string;
}
export interface SessionCapabilities { rename: boolean; images: boolean; steer: boolean; models: boolean; effort: boolean; selectModel?: boolean; interrupt: boolean; usage?: boolean; todos?: boolean; fork?: boolean; compact?: boolean; sideQuestion?: boolean }
export interface SideQuestionTurn { question: string; response: string }
export interface SideQuestionResult { response: string; synthetic?: boolean; fallbackNotice?: string }
export interface SessionTodo {
  id: number;
  serverId: string;
  sessionId: string;
  prompt: string;
  images?: string[];
  status: 'queued' | 'sending' | 'running' | 'done' | 'needs_review';
  turnId: string | null;
  error: string | null;
}
export interface ModelOption {
  id: string; name: string; efforts: { id: string; description: string }[]; defaultEffort?: string;
  serviceTiers?: { id: string; name: string; description?: string }[]; defaultServiceTier?: string;
}
// contextPercent covers tools that report context occupancy without token counts.
export interface SessionUsage { contextTokens?: number; contextWindow?: number; totalTokens?: number; contextPercent?: number }
// label names a window that is not time-based (for example credits); detail adds the native amounts.
export interface UsageWindow { usedPercent: number; durationMinutes?: number; resetsAt?: number; label?: string; detail?: string }
// Private to /usage. Compare keys only within a tool. ageMs is time since the last successful read.
export interface UsageAccount { key: string; label?: string }
export interface AccountUsage { buckets: UsageBucket[]; account?: UsageAccount; ageMs?: number }
export interface UsageBucket { id: string; name?: string; plan?: string; windows: UsageWindow[] }
export interface MonitorTool {
  id: string;
  name: string;
  job?: ToolJob;
  version?: string;
  latest?: string;
  platform?: string;
}
export interface MonitorServer {
  /** Keep account updates from interrupting even a hidden session. */
  compacting?: boolean;
  /** Unfiltered busy status for sessions hidden by directory exclusion or archive filters. */
  hiddenBusy?: boolean;
  hiddenBusySessions?: string[];
  installableTools?: MonitorTool[];
  id: string; name: string; host: string; username: string;
  port?: number; createdAt?: number;
  state: 'connecting' | 'connected' | 'error'; error?: string; hasFilters?: boolean; sessions: Session[]; hasMore: boolean;
  errorCode?: SshErrorCode | 'signed_out';
  system?: string; arch?: string;
  tool?: string; toolName?: string; statusNote?: string;
  supportsSuggestions?: boolean;
  supportsUsage?: boolean;
  supportsImages?: boolean;
  gatewayId?: string; gatewayName?: string;
}
export type TeamActivityDoing = 'reading' | 'editing' | 'searching' | 'testing' | 'running' | 'browsing' | 'thinking' | 'compacting';

export interface Item {
  errorCode?: 'signed_out';
  id: string; kind: 'user' | 'assistant' | 'tool' | 'notice'; text: string; title?: string; status?: string;
  activity?: TeamActivityDoing;
  images?: string[];
}
export interface ShellResult {
  stdout: string; stderr: string; exitCode: number | null; signal?: string;
  timedOut: boolean; truncated: boolean; error?: string;
}
export interface GitChange { path: string; originalPath?: string; index: string; worktree: string }
export interface GitStatus { root: string; branch: string | null; upstream?: string | null; changes: GitChange[]; truncated: boolean }
export type GitSyncAction = 'pull' | 'push';
export interface GitSyncResult { output: string; truncated: boolean }
export type GitDiffKind = 'staged' | 'unstaged' | 'untracked';
export interface GitDiff { text: string; truncated: boolean }
export interface GitRef { kind: 'head' | 'branch' | 'remote' | 'tag'; name: string }
export interface GitCommit { hash: string; parents: string[]; subject: string; author: string; date: string; refs: GitRef[] }
export type GitHistoryScope = 'current' | 'all';
export interface GitHistory {
  root: string; scope: GitHistoryScope; head: string | null;
  commits: GitCommit[]; nextCursor: string | null; truncated: boolean;
}
export interface GitWorktree {
  path: string; branch: string | null; head: string | null; bare: boolean; locked: boolean; prunable: boolean;
}
export interface GitWorktrees { root: string; worktrees: GitWorktree[]; truncated: boolean }
export interface DirectoryListing {
  cwd: string; path: string; truncated: boolean;
  entries: { name: string; kind: 'directory' | 'file' | 'other'; symlink: boolean; size: number }[];
}
export interface FolderListing { path: string; folders: string[]; truncated: boolean }
export interface WorkspaceMatch { path: string; relativePath: string; line?: number; text?: string }
export interface WorkspaceSearch { root: string; matches: WorkspaceMatch[]; truncated: boolean }
export interface ScheduleSettings {
  cwd: string; prompt: string; time: string; timeZone: string; weekday: number | null;
  intervalSeconds?: number | null;
}
export interface ScheduledPrompt extends ScheduleSettings {
  id: string; serverId: string; sessionId: string | null; nextRunAt: number | null; lastRunAt: number | null;
  lastSessionId: string | null; lastStatus: 'submitting' | 'submitted' | 'skipped' | 'failed' | null; lastError: string | null;
}
export type FilePreview = { path: string; size: number } &
  ({ kind: 'text'; text: string } | { kind: 'image' | 'download' });
export interface Question {
  id: string; text: string; options: string[]; secret: boolean;
  /** Whether several options may be chosen, joined by ", " in the answer. Left out when the tool does not say; older Gates never send it. */
  multiple?: boolean;
}
export interface Request {
  id: string; threadId: string; turnId?: string; method: string; title: string; detail: string;
  kind: 'approval' | 'question' | 'permissions' | 'unsupported'; choices: string[]; questions: Question[]; answering: boolean;
  choiceLabels?: Record<string, string>;
}
export interface SessionDetail {
  session: Session; items: Item[]; nextCursor: string | null; turnId: string | null; requests: Request[];
  capabilities?: SessionCapabilities; toolName?: string; statusNote?: string;
  usage?: SessionUsage;
  renameScope?: 'display';
  nativeName?: string;
  // Changes when a backend without stable message IDs replays authoritative history after reconnecting.
  historyVersion?: string;
}
export interface ServerEvent {
  serverId: string; threadId?: string; type: 'changed' | 'item' | 'delta' | 'disconnected' | 'team';
  teamId?: string;
  item?: Item; itemId?: string; delta?: string;
}

export interface ArchivedSession { id: string; name: string; cwd: string; archivedAt: number }
export interface VisibilitySettings { excludedDirectories: string[]; archivedSessions: ArchivedSession[] }
export interface VisibilityOptions extends VisibilitySettings { directories: string[]; directoryScope?: 'account' | 'tool' }

export type TeamRole = 'lead' | 'developer' | 'reviewer' | 'tester';
export interface TeamRolePreset {
  id: string; group: string; title: string; role: TeamRole; handle: string; duty: string; description: string;
}
export interface TeamMember {
  id: string; teamId: string; handle: string; role: TeamRole; title?: string; duty: string;
  serverId: string; cwd: string; model?: string; effort?: string;
  paused: boolean;
  // Set for a helper that only serves one task.
  taskId?: string;
  // The member's one native session in this team.
  sessionId?: string;
  // Former members stay listed so that earlier messages keep their names.
  removed?: boolean;
}
export type TeamMemberInput = Pick<TeamMember, 'handle' | 'role' | 'title' | 'duty' | 'serverId' | 'cwd' | 'model' | 'effort'> & {
  id?: string;
  // POST /teams only, for the lead. Use the connection-qualified serverId with this native ID.
  sessionId?: string;
};
export interface Team { id: string; name: string; goal: string; handbook: string; paused: boolean; createdAt: number }
export interface TeamUpdate extends Partial<Pick<Team, 'name' | 'goal' | 'handbook' | 'paused'>> {
  members?: TeamMemberInput[];
  // Exact text when editing began, including whitespace. Omit for an unconditional update.
  handbookBefore?: string;
}
export interface TeamHandbookConflict { error: string; handbook: string }
export type TeamTaskPhase = 'planning' | 'working' | 'accepting' | 'reporting' | 'done' | 'cancelled';
export interface TeamWorkspace { serverId: string; endpoint: string; root: string; directory: string; branch: string | null; base: string | null }
export interface TeamTask {
  id: string; teamId: string; number: number; title: string; request: string; understanding: string;
  phase: TeamTaskPhase; turns: number; turnLimit: number; acceptRounds: number; createdAt: number; finishedAt?: number;
  workspaces: TeamWorkspace[];
}
export type TeamItemStatus = 'waiting' | 'working' | 'review' | 'merging' | 'conflict' | 'done' | 'dropped';
export interface TeamItem {
  id: string; taskId: string; key: string; title: string; assigneeId: string; after: string[]; review: boolean;
  // Set while the item may change files. Only changed or reviewed work gets a final check.
  files: boolean;
  status: TeamItemStatus; rounds: number; reviewerId?: string; summary?: string; base?: string; commit?: string;
  // The plan view skips long fields that only the full assignment needs.
  detail?: string; evidence?: string[]; unverified?: string[];
}
export interface FullTeamItem extends TeamItem {
  detail: string; evidence: string[]; unverified: string[];
}
export type TeamMessageKind = 'message' | 'plan' | 'handoff' | 'ask' | 'answer' | 'notify' | 'done' | 'approve' | 'reject' |
  'doubt' | 'resolved' | 'question' | 'report' | 'system';
export interface TeamMessageImage { id: string; type: string }
export interface TeamMessagePayload {
  items?: string[]; reasons?: string[]; evidence?: string[]; unverified?: string[]; options?: string[];
  images?: TeamMessageImage[];
  // Doubts, questions and blocked notifications stay open until settled or resumed.
  open?: boolean; blocked?: boolean; answer?: string; commit?: string; acceptance?: boolean; round?: number;
  // Final checks of the same result, one for each machine with changes, and the total for that check round.
  check?: number; checks?: number;
  // Routine Gate system records (branch creation, worktree cleanup, handbook notes, member joins).
  routine?: boolean;
  // First system record when starting a team from a conversation.
  leadSession?: boolean; serverId?: string; sessionId?: string; sessionName?: string;
  // On a failed final check question, a missing outcome also means uncertain.
  checkOutcome?: 'ended' | 'uncertain';
  deliveryId?: string; itemId?: string; mergeId?: string; budget?: boolean; hire?: { handle: string; role: TeamRole; title?: string; duty: string; serverId: string; cwd: string };
  workspaces?: TeamWorkspace[]; replyTo?: number;
  // Questions one turn asked together. The member continues when all are answered.
  turn?: string;
  // Everybody one question went to, with the answers so far.
  asked?: { id: string; answer?: string }[];
  // A lead's question before any assignments, and the replies intended for the user.
  forUser?: boolean;
  // The full result behind a short remark.
  summary?: string;
  // The lead's reading of the request, and open points members listed before the final check.
  understanding?: string; earlier?: string[];
}
// from and to hold a member ID, 'user' or 'gate'.
export interface TeamMessage {
  id: number; teamId: string; taskId?: string; itemId?: string; from: string; to?: string; kind: TeamMessageKind; text: string;
  payload: TeamMessagePayload; serverId?: string; sessionId?: string; createdAt: number;
}
export interface TeamActivity {
  memberId: string; taskId?: string; itemId?: string; state: 'queued' | 'running'; note?: string; doing?: TeamActivityDoing; startedAt?: number;
  serverId: string; sessionId?: string;
}
export interface TeamMemberProgress {
  says?: string[];
  changedAt?: number;
}
export interface TeamWaitingSession {
  memberId: string; handle: string; serverId: string; sessionId: string;
}
export interface TeamSummary extends Team {
  running: number; needsUser: number; activeTasks: number;
  waitingSessions?: TeamWaitingSession[];
  // Permanent members only. Order indexes the full TeamDetail roster for avatar colors.
  members?: { id: string; handle: string; role: TeamRole; title?: string; duty?: string; order: number }[];
  // The newest message that is meant for the user.
  latest?: { id: number; kind: 'question' | 'report'; text: string };
  // Newest directly visible message, excluding the link to the lead's conversation.
  last?: { id: number; from: string; handle?: string; kind: TeamMessageKind; text: string; createdAt: number };
}
export interface TeamList {
  teams: TeamSummary[]; sessions: string[]; roles?: readonly TeamRolePreset[]; images?: boolean; backlog?: boolean;
  // Without this capability older Gates ignore sessionId on creation.
  leadSession?: boolean;
  // Gate supplies each member's matched role preset duty automatically, so clients may leave duty empty or supplemental.
  presetDuty?: boolean;
}
export type TeamBacklogStatus = 'open' | 'started' | 'dismissed' | 'done';
export interface TeamBacklogEntry {
  id: number; title: string; text: string; by: string; taskNumber?: number; createdAt: number;
}
export interface TeamDetail {
  team: Team; members: TeamMember[]; tasks: TeamTask[]; items: TeamItem[]; messages: TeamMessage[]; activity: TeamActivity[];
  questions?: TeamMessage[];
  waitingSessions?: TeamWaitingSession[];
  backlog?: TeamBacklogEntry[];
  hasMore: boolean;
}
// Only clients opting in with X-Gate-Team-Version receive a version. Changed rows
// replace by ID, including old questions. Activity, waitingSessions and backlog are complete replacements.
export interface TeamDelta {
  delta: true; version: string; messages: TeamMessage[];
  team?: Team; members?: TeamMember[]; tasks?: TeamTask[]; items?: TeamItem[]; activity?: TeamActivity[];
  waitingSessions?: TeamWaitingSession[];
  backlog?: TeamBacklogEntry[];
}
export type TeamRead = (TeamDetail & { version?: string }) | TeamDelta;
export interface TeamProject {
  key: string; serverName: string; path: string; name: string; suggested: boolean; reason?: string;
  tools: { serverId: string; tool: string; toolName: string }[];
}
export type ProposedMember = TeamMemberInput & { reason?: string; projectKey?: string; keep?: boolean };
export interface TeamProposal {
  name: string; members: ProposedMember[]; projects: TeamProject[];
  source?: 'ai' | 'rules'; reason?: string; fallback?: 'unavailable' | 'timeout' | 'error' | 'invalid';
}
export interface TeamProposalJob {
  id: string; status: 'running' | 'done' | 'cancelled';
  tool?: { serverId: string; tool: string; toolName: string; serverName: string };
  proposal?: TeamProposal;
}
