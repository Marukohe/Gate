export interface Server {
  id: string; name: string; host: string; port: number; username: string;
  // `local` connects to Gate's own machine without SSH (hosted directly inside GATE_ACCOUNT=1, or via AccountGates on a parent Gate).
  authType: 'password' | 'privateKey' | 'local'; password?: string; privateKeyPath?: string;
  defaultWorkingDir?: string; tool?: string; executablePath?: string; codexPath?: string; createdAt: number;
  sshAccountId?: string;
}
export type PublicServer = Omit<Server, 'password'> & { hasPassword: boolean; gatewayId?: string };
export interface Gateway { id: string; name: string; url: string }
export interface GatewayStatus extends Gateway { error?: string }
export interface SshHost { alias: string; host: string; port: number; username: string; identityFiles: string[] }
export interface LocalHostInfo { hostname: string; username: string; added: boolean }
export interface ToolDefinition { id: string; name: string; executable: string; description: string }
export interface ToolInventory {
  platform: string;
  tools: ToolStatus[];
}
export interface ToolStatus {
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
  installableTools?: MonitorTool[];
  id: string; name: string; host: string; username: string;
  port?: number; createdAt?: number;
  state: 'connecting' | 'connected' | 'error'; error?: string; hasFilters?: boolean; sessions: Session[]; hasMore: boolean;
  tool?: string; toolName?: string; statusNote?: string;
  supportsSuggestions?: boolean;
  supportsUsage?: boolean;
  gatewayId?: string; gatewayName?: string;
}
export interface Item {
  id: string; kind: 'user' | 'assistant' | 'tool' | 'notice'; text: string; title?: string; status?: string;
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
export interface Question { id: string; text: string; options: string[]; secret: boolean }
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
  serverId: string; threadId?: string; type: 'changed' | 'item' | 'delta' | 'disconnected';
  item?: Item; itemId?: string; delta?: string;
}

export interface ArchivedSession { id: string; name: string; cwd: string; archivedAt: number }
export interface VisibilitySettings { excludedDirectories: string[]; archivedSessions: ArchivedSession[] }
export interface VisibilityOptions extends VisibilitySettings { directories: string[]; directoryScope?: 'account' | 'tool' }
