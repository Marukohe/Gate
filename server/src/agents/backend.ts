import type { DirectoryListing, FolderListing, ModelOption, MonitorServer, Server, ServerEvent, Session, SessionDetail, ShellResult, SideQuestionResult, SideQuestionTurn, ToolDefinition, AccountUsage } from '../types.js';

// Draft Git actions have a selected directory before a native session exists.
export type ShellTarget = string | { cwd: string };
export type TurnProgress = { status: 'running' | 'done' | 'failed'; error?: string };

// Only native, structured authentication failures qualify. Never infer this from display text.
export class SignedOutError extends Error {
  readonly errorCode = 'signed_out';
}

export class SessionDirectoryRequired extends Error {}

// Each backend owns its tool's connections and translates its sessions, actions, and events into Gate types.
export interface AgentBackend {
  // An isolated text-only query. Return undefined only before submitting a prompt.
  suggest?(id: string, prompt: string, cwd: string, signal: AbortSignal, archive: (id: string) => void): Promise<string | undefined>;
  readonly supportsServiceTier?: boolean;
  readonly supportsUsage?: boolean;
  signedIn?(id: string): void;
  hasActiveWork?(id?: string): boolean;
  // Sync receives the complete set of connections owned by this adapter, including an empty set on removal.
  sync(servers: Server[]): void;
  monitor(): { servers: MonitorServer[] };
  monitorVersion?(): number | undefined;
  detail(serverId: string, sessionId: string, cursor?: string): Promise<SessionDetail>;
  recoverSession?(serverId: string, sessionId: string, cwd: string): Promise<void>;
  workingDirectory(serverId: string, sessionId: string): Promise<string>;
  create(serverId: string, cwd: string): Promise<Session>;
  // Copies a native conversation into a new native session. The source session is left unchanged.
  fork?(serverId: string, sessionId: string): Promise<Session>;
  // Compacts a native conversation in place when explicitly requested for a supporting tool.
  compact?(serverId: string, sessionId: string, signal?: AbortSignal): Promise<void>;
  models(serverId: string, sessionId?: string): Promise<ModelOption[]>;
  // Switch the native model now when its other settings depend on the active model.
  selectModel?(serverId: string, sessionId: string, model: string): Promise<ModelOption[]>;
  // Use an already open native connection only. Read-only inventory must not start or recycle a backend.
  loginStatus?(serverId: string): Promise<{ signedIn?: boolean; loginRequired?: boolean } | undefined>;
  // Authorize the running backend itself when an independent CLI cannot refresh its credentials.
  deviceLogin?(serverId: string, signal: AbortSignal, print: (line: string) => void): Promise<void>;
  accountUsage?(serverId: string): Promise<AccountUsage>;
  input(serverId: string, sessionId: string, text: string, turnId?: string, model?: string, effort?: string, images?: unknown, serviceTier?: string): Promise<unknown>;
  // Ephemeral side question (/btw) that answers using session context without interrupting or mutating history.
  sideQuestion?(serverId: string, sessionId: string, question: string, history?: SideQuestionTurn[], signal?: AbortSignal): Promise<SideQuestionResult>;
  startTrackedTurn?(serverId: string, sessionId: string, prompt: string, images?: string[]): Promise<{ turnId: string }>;
  turnProgress?(serverId: string, sessionId: string, turnId: string): Promise<TurnProgress | null>;
  rename?(serverId: string, sessionId: string, name: string): Promise<void>;
  interrupt(serverId: string, sessionId: string, turnId: string): Promise<unknown>;
  answer(serverId: string, sessionId: string, requestId: string, value: unknown): Promise<void>;
  directory(serverId: string, sessionId: string, path: string): Promise<DirectoryListing>;
  folders(serverId: string, path: string): Promise<FolderListing>;
  file(serverId: string, sessionId: string, path: string): Promise<{ path: string; data: Buffer }>;
  shell(serverId: string, target: ShellTarget, command: string): Promise<ShellResult>;
  on(event: 'event', listener: (event: ServerEvent) => void): unknown;
  close(): void;
}

export type CliInstaller = {
  url: string;
  shell: 'sh' | 'bash';
  update: string[];
  needsNode?: boolean;
  brew?: string;
};

export type InstallRecipe = {
  source: string;
  login: string[];
  legacyExecutables?: string[];
  checkLogin?: {
    args: string[];
    // Require sign-in before connecting a new tool. Existing connections stay usable.
    required?: boolean;
    connectionProvesLogin?: boolean;
    // The setup policy alone cannot decide whether a provider requires interactive login.
    loginRequired?: (output: string) => boolean | undefined;
    externalAuthEnv?: string[];
    includeStderr?: boolean;
    signedIn: (output: string, exitCode: number) => boolean | undefined;
  };
  hint?: string;
} & (
  | { script: CliInstaller; npm: string | ((current: string) => string); manifest?: never }
  | { script: CliInstaller; manifest: (platform: string) => string; npm?: never }
);

export interface AgentAdapter {
  readonly installer?: InstallRecipe;
  readonly tool: ToolDefinition;
  createBackend(): AgentBackend;
}
