import { antigravityAdapter } from '../agents/antigravity/index.js';
import { AgyService } from '../agents/antigravity/backend.js';
import { agy, AGY_ACP_ARGS } from '../agents/antigravity/connection.js';
import { claudeAdapter, createClaudeBackend } from '../agents/claude/index.js';
import type { AcpConnector } from '../agents/acp/connection.js';

// Only tools needing the desktop login context are routed through the child.
const tools = new Map([
  [agy.id, { adapter: antigravityAdapter, name: agy.name, args: AGY_ACP_ARGS, runtime: undefined,
    backend: (connect: AcpConnector) => new AgyService(connect) }],
  [claudeAdapter.tool.id, { adapter: claudeAdapter, name: claudeAdapter.tool.name, args: [], runtime: 'node', backend: createClaudeBackend }],
] as const);
export const desktopTool = (id?: string) => tools.get(id || '');
