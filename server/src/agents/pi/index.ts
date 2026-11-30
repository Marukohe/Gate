import type { AgentAdapter } from '../backend.js';
import { PiBackend } from './backend.js';

export const piAdapter: AgentAdapter = {
  tool: { id: 'pi', name: 'Pi', executable: 'pi', description: 'Configure Pi models on this SSH server. Live status covers work started through Gate.' },
  createBackend: () => new PiBackend(),
};
