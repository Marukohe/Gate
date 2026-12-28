import { antigravityAdapter } from './antigravity/index.js';
import { claudeAdapter, createClaudeBackend } from './claude/index.js';
import { codexAdapter } from './codex/index.js';
import { openCodeAdapter } from './opencode/index.js';
import { piAdapter } from './pi/index.js';
import { createQoderBackend, qoderAdapter } from './qoder/index.js';
import { AgentService } from './service.js';
import type { Database } from '../db.js';

export function createAgentService(db?: Database) {
  // An explicit default preserves older server records that have no tool ID.
  // SDK tools remember the model and effort chosen per conversation on the Gate that runs them.
  const claude = { ...claudeAdapter, createBackend: () => createClaudeBackend(db?.sessionSettings) };
  const qoder = { ...qoderAdapter, createBackend: () => createQoderBackend(undefined, db?.sessionSettings) };
  return new AgentService([codexAdapter, antigravityAdapter, openCodeAdapter, piAdapter, claude, qoder], codexAdapter.tool.id, db);
}
