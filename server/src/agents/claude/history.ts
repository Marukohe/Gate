import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
export const COMPACT_PREFIX = 'This session is being continued from a previous conversation';

function looksCompactedHead(message: any): boolean {
  if (!message || message.type !== 'user') return false;
  if (message.isCompactSummary === true) return true;
  const content = message.message?.content;
  if (typeof content === 'string') return content.startsWith(COMPACT_PREFIX);
  if (Array.isArray(content)) {
    return content.some((block: any) => block?.type === 'text' && typeof block.text === 'string' && block.text.startsWith(COMPACT_PREFIX));
  }
  return false;
}

async function resolveSessionFile(id: string, dir: string | undefined, projectsRoot: string): Promise<string | null> {
  if (dir) {
    const encoded = dir.replace(/[^A-Za-z0-9]/g, '-');
    const direct = join(projectsRoot, encoded, `${id}.jsonl`);
    try {
      const info = await stat(direct);
      if (info.isFile() && info.size <= MAX_TRANSCRIPT_BYTES) return direct;
    } catch { /* fall through to scan */ }
  }
  try {
    const folders = await readdir(projectsRoot, { withFileTypes: true });
    for (const entry of folders) {
      if (!entry.isDirectory()) continue;
      const candidate = join(projectsRoot, entry.name, `${id}.jsonl`);
      try {
        const info = await stat(candidate);
        if (info.isFile() && info.size <= MAX_TRANSCRIPT_BYTES) return candidate;
      } catch { /* continue */ }
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * `@anthropic-ai/claude-agent-sdk`'s `getSessionMessages` follows only `parentUuid`, which stops at
 * `compact_boundary` (`parentUuid: null`, `logicalParentUuid: <pre-compaction uuid>`). When the SDK
 * returns a post-compaction slice starting at the compaction summary, walk `parentUuid || logicalParentUuid`
 * through the native Claude JSONL transcript so earlier turns remain accessible via history paging.
 */
export async function prependCompactedClaudeHistory(
  id: string,
  messages: any[],
  dir?: string,
  projectsRoot = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects'),
): Promise<any[]> {
  if (!messages.length || !SESSION_ID_RE.test(id)) return messages;
  const first = messages[0];
  if (!looksCompactedHead(first) || typeof first?.uuid !== 'string') return messages;

  try {
    const file = await resolveSessionFile(id, dir, projectsRoot);
    if (!file) return messages;
    const raw = await readFile(file, 'utf8');
    const byUuid = new Map<string, any>();
    for (const line of raw.split('\n')) {
      if (!line || line[0] !== '{') continue;
      try {
        const entry = JSON.parse(line);
        if (typeof entry?.uuid === 'string') byUuid.set(entry.uuid, entry);
      } catch { /* skip malformed line */ }
    }
    const start = byUuid.get(first.uuid);
    if (!start) return messages;

    const existing = new Set<string>(messages.map((m) => m?.uuid).filter((u): u is string => typeof u === 'string'));
    const visited = new Set<string>();
    const earlier: any[] = [];
    let cur: any = start;
    while (cur && typeof cur.uuid === 'string' && !visited.has(cur.uuid)) {
      visited.add(cur.uuid);
      if (
        !existing.has(cur.uuid) &&
        (cur.type === 'user' || cur.type === 'assistant') &&
        !cur.isMeta &&
        !cur.isSidechain &&
        cur.message
      ) {
        earlier.push(cur);
      }
      const nextUuid = typeof cur.parentUuid === 'string' && cur.parentUuid
        ? cur.parentUuid
        : (typeof cur.logicalParentUuid === 'string' && cur.logicalParentUuid ? cur.logicalParentUuid : null);
      cur = nextUuid ? byUuid.get(nextUuid) : null;
    }
    if (!earlier.length) return messages;
    earlier.reverse();
    return [...earlier, ...messages];
  } catch {
    return messages;
  }
}
