import { Router } from 'express';
import type { Database } from './db.js';
import type { AgentService } from './agents/service.js';
import { sshHosts } from './ssh-config.js';
import { ToolManager } from './agents/installer.js';
import { discoverTools } from './agents/discovery.js';
import type { Gateways } from './gateways.js';
import type { AccountGates } from './account/manager.js';
import { registerAutomationRoutes } from './routes/automation.js';
import { registerMonitorRoutes } from './routes/monitor.js';
import { registerServerRoutes } from './routes/servers.js';
import { registerSessionRoutes } from './routes/sessions.js';
import { registerWorkspaceRoutes } from './routes/workspace.js';
import type { RouteContext } from './routes/helpers.js';

export function routes(
  db: Database,
  agents: AgentService,
  hosts = sshHosts,
  discover = discoverTools,
  gateways?: Gateways,
  manager = new ToolManager(db, agents),
  accounts?: Pick<AccountGates, 'status' | 'version'> & { reconcile?: () => void },
) {
  const router = Router();
  const sync = () => {
    agents.sync(db.agentServers());
    accounts?.reconcile?.();
  };
  sync();
  const ctx: RouteContext = { db, agents, hosts, discover, gateways, manager, accounts, sync };
  registerServerRoutes(router, ctx);
  registerAutomationRoutes(router, ctx);
  registerMonitorRoutes(router, ctx);
  registerSessionRoutes(router, ctx);
  registerWorkspaceRoutes(router, ctx);
  return router;
}
