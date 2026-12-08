import { Router } from 'express';
import type { Database } from '../db.js';
import type { AgentService } from '../agents/service.js';
import type { AdoptionBundle } from './adoption.js';

// Only an account Gate accepts its parent's connections. Retries are safe because existing rows win.
export function adoptionRouter(db: Database, agents: AgentService) {
  const router = Router();
  router.post('/account/adopt', (req, res) => {
    db.adoptAccount(req.body as AdoptionBundle);
    agents.sync(db.agentServers());
    res.json({ adopted: (req.body as AdoptionBundle).connections.map(({ id }) => id) });
  });
  return router;
}
