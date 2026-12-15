import type { AgentAdapter } from '../backend.js';
import { PiBackend } from './backend.js';

export const piAdapter: AgentAdapter = {
  installer: { source: 'Pi', npm: '@earendil-works/pi-coding-agent',
    script: { url: 'https://pi.dev/install.sh', shell: 'sh', update: ['update', '--self'], needsNode: true },
    login: [],
    optionalLogin: {
      args: ['--list-models'],
      signedIn(output) {
        if (/No models available/i.test(output)) return false;
        return /^\s*provider\s+model\b/m.test(output) ? true : undefined;
      },
    },
    hint: 'Type /login to choose a provider, then /quit when done.' },
  tool: { id: 'pi', name: 'Pi', executable: 'pi', description: 'Configure Pi models on this SSH server. Live status covers work started through Gate.' },
  createBackend: () => new PiBackend(),
};
