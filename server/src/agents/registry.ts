import { antigravityAdapter } from './antigravity/index.js';
import { claudeAdapter } from './claude/index.js';
import { codexAdapter } from './codex/index.js';
import { openCodeAdapter } from './opencode/index.js';
import { piAdapter } from './pi/index.js';
import { createQoderBackend, qoderAdapter } from './qoder/index.js';
import { AgentService } from './service.js';
import type { Database } from '../db.js';

export function createAgentService(db?: Database) {
  // An explicit default preserves older server records that have no tool ID.
  const qoder = { ...qoderAdapter, createBackend: () => createQoderBackend(undefined, db) };
  return new AgentService([codexAdapter, antigravityAdapter, openCodeAdapter, piAdapter, claudeAdapter, qoder], codexAdapter.tool.id);
}
