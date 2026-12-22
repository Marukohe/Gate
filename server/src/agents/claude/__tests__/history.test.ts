import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { prependCompactedClaudeHistory } from '../history.js';

describe('prependCompactedClaudeHistory', () => {
  it('walks logicalParentUuid across compact_boundary to restore pre-compaction turns', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gate-claude-hist-'));
    try {
      const projects = join(root, 'projects');
      const dir = '/repo/app';
      const encoded = '-repo-app';
      await mkdir(join(projects, encoded), { recursive: true });

      const lines = [
        { type: 'user', uuid: 'u1', parentUuid: null, message: { content: 'First prompt' } },
        { type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { content: [{ type: 'text', text: 'First answer' }] } },
        { type: 'user', uuid: 'meta1', parentUuid: 'a1', isMeta: true, message: { content: 'internal meta' } },
        { type: 'user', uuid: 'side1', parentUuid: 'meta1', isSidechain: true, message: { content: 'sidechain' } },
        { type: 'assistant', uuid: 'a2', parentUuid: 'side1', message: { content: [{ type: 'text', text: 'Second answer' }] } },
        { type: 'system', subtype: 'compact_boundary', uuid: 'cb1', parentUuid: null, logicalParentUuid: 'a2' },
        { type: 'attachment', uuid: 'att1', parentUuid: 'cb1' },
        { type: 'user', uuid: 'sum1', parentUuid: 'att1', isCompactSummary: true, message: { content: 'This session is being continued from a previous conversation that ran out of context.' } },
        { type: 'assistant', uuid: 'a3', parentUuid: 'sum1', message: { content: [{ type: 'text', text: 'Post-compact reply' }] } },
      ];
      await writeFile(join(projects, encoded, 'sess-1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

      const sdkSlice = [lines[7], lines[8]];
      const merged = await prependCompactedClaudeHistory('sess-1', sdkSlice, dir, projects);
      expect(merged.map((m) => m.uuid)).toEqual(['u1', 'a1', 'a2', 'sum1', 'a3']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns the original slice untouched when the session was not compacted', async () => {
    const sdkSlice = [{ type: 'user', uuid: 'u1', message: { content: 'Hello' } }];
    expect(await prependCompactedClaudeHistory('sess-2', sdkSlice, '/repo/app', '/nonexistent')).toBe(sdkSlice);
  });
});
