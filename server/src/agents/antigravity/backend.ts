import { AcpBackend } from '../acp/backend.js';
import type { AcpConnector, AcpRpc } from '../acp/connection.js';
import type { Item } from '../../types.js';
import { agy, connectAgy } from './connection.js';
import { UsageError, usageAccount } from '../usage-account.js';
import { readAgyEmail } from './account.js';
import { accountUsage } from './usage.js';

const USER_REQUEST_RE = /<USER_REQUEST>\r?\n?([\s\S]*?)\r?\n?<\/USER_REQUEST>/;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|heic)$/i;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

interface TranscriptImageTurn {
  text: string;
  images: string[];
}

export function parseAgyTranscriptImageTurns(stdout: string): TranscriptImageTurn[] {
  const turns: TranscriptImageTurn[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let record: any;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (record?.type !== 'USER_INPUT' || !Array.isArray(record.media) || !record.media.length) continue;
    const seen = new Set<string>();
    const images: string[] = [];
    for (const entry of record.media) {
      const uri = typeof entry?.uri === 'string' ? entry.uri.trim() : '';
      const mime = typeof entry?.mime_type === 'string' ? entry.mime_type.toLowerCase() : '';
      if (!uri || !uri.startsWith('/') || /[\0\r\n]/.test(uri)) continue;
      if (!mime.startsWith('image/') && !IMAGE_EXT_RE.test(uri)) continue;
      if (seen.has(uri)) continue;
      seen.add(uri);
      images.push(uri);
    }
    if (!images.length) continue;
    const rawContent = typeof record.content === 'string' ? record.content : '';
    const match = USER_REQUEST_RE.exec(rawContent);
    const text = (match ? match[1] : rawContent).trim();
    turns.push({ text, images });
  }
  return turns;
}

export function applyAgyHistoryImages(items: Item[], turns: TranscriptImageTurn[]): void {
  if (!turns.length) return;
  const userItems = items.filter((item) => item.kind === 'user');
  if (!userItems.length) return;

  // Match from newest to oldest so bounded tail reads always hydrate the most recent history cleanly.
  let userIdx = userItems.length - 1;
  for (let i = turns.length - 1; i >= 0 && userIdx >= 0; i--) {
    const turn = turns[i];
    for (let j = userIdx; j >= 0; j--) {
      const candidate = userItems[j];
      if (candidate.images?.length) continue;
      const candidateText = candidate.text.trim();
      const matched = turn.text
        ? candidateText === turn.text
        : candidateText === '' || candidateText === '[image]';
      if (matched) {
        candidate.images = turn.images;
        userIdx = j - 1;
        break;
      }
    }
  }
}

async function hydrateAgyHistoryImages(rpc: AcpRpc, sessionId: string, items: Item[]): Promise<void> {
  if (!SESSION_ID_RE.test(sessionId)) return;
  if (!items.some((item) => item.kind === 'user' && !item.images?.length)) return;
  const cmd = `f="$HOME/.gemini/antigravity-cli/brain/${sessionId}/.system_generated/logs/transcript.jsonl"; [ -f "$f" ] && grep -F '"USER_INPUT"' "$f" | grep -F '"media":[' | tail -n 120 || true`;
  const result = await rpc.shell('/', cmd);
  if (!result.stdout) return;
  const turns = parseAgyTranscriptImageTurns(result.stdout);
  applyAgyHistoryImages(items, turns);
}

export class AgyService extends AcpBackend {
  constructor(connector: AcpConnector = connectAgy) {
    super(agy, connector, {
      autoApprove: true,
      afterReplay: hydrateAgyHistoryImages,
    });
  }

  async accountUsage(serverId: string) {
    const rpc = await this.agentConnection(serverId);
    const email = async () => rpc.openTerminal && (await readAgyEmail(rpc.openTerminal)).email;
    // The limits do not say whose they are. Trust the login only if it was the same before and after.
    const login = await email();
    let raw: string;
    try {
      raw = await rpc.runTool(['--print', '/usage', '--output-format', 'json', '--print-timeout', '12s'], 15_000);
    } catch {
      throw new UsageError('Could not read account limits from the remote Antigravity CLI.');
    }
    const buckets = accountUsage(raw);
    const key = login?.toLowerCase();
    if (!login || !key || (await email())?.toLowerCase() !== key) return { buckets };
    return { buckets, account: usageAccount(agy.id, [key], login) };
  }
}
