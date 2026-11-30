import { quote } from '../../ssh.js';

export interface PiSavedSession {
  path: string; cwd: string; name?: string; preview: string; updatedAt: number;
}
export interface PiCatalog { sessions: PiSavedSession[]; hasMore: boolean }

// Run the installed SDK inside Pi's own extension loader so managed installs and custom executable wrappers work.
// This temporary metadata command initializes no user extensions and sends no prompts.
const listSessions = `import { writeFileSync } from 'node:fs';
import { SessionManager, SettingsManager, getAgentDir } from '@earendil-works/pi-coding-agent';
export default async function () {
  const directory = process.env.PI_CODING_AGENT_SESSION_DIR || SettingsManager.create(process.cwd(), getAgentDir()).getSessionDir();
  const sessions = directory ? await SessionManager.listAll(directory) : await SessionManager.listAll();
  const result = { hasMore: sessions.length > 100, sessions: sessions.slice(0, 100).map((session) => ({
    path: session.path, cwd: session.cwd, name: session.name?.slice(0, 1000),
    preview: session.firstMessage.slice(0, 240), updatedAt: session.modified.getTime(),
  })) };
  writeFileSync(1, 'gate-pi-catalog:' + JSON.stringify(result) + '\\n');
  process.exit(0);
}`;

export function catalogCommand(launch: string) {
  return `scratch=$(mktemp -d "\${TMPDIR:-/tmp}/gate-pi.XXXXXXXX") || exit 1
trap 'rm -f -- "$scratch/catalog.ts"; rmdir -- "$scratch"' EXIT
trap 'exit 1' HUP INT TERM
printf '%s\\n' ${quote(listSessions)} > "$scratch/catalog.ts" || exit 1
${launch} --extension "$scratch/catalog.ts" </dev/null`;
}

export function readCatalog(output: string): PiCatalog {
  const marker = 'gate-pi-catalog:';
  const line = output.split('\n').find((line) => line.startsWith(marker));
  if (!line) throw new Error('Pi did not return a session list. Use Pi 1.7.0 or a compatible version.');
  const result = JSON.parse(line.slice(marker.length)) as PiCatalog;
  return { ...result, sessions: result.sessions.filter(({ path, cwd }) =>
    typeof path === 'string' && path.startsWith('/') && typeof cwd === 'string' && cwd.startsWith('/') && !/[\0\r\n]/.test(path + cwd)) };
}
