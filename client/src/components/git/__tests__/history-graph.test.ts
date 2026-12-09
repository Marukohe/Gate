import { describe, expect, it } from 'vitest';
import { historyGraph } from '../history-graph';
import type { GitCommit } from '@shared/types';

const commit = (hash: string, parents: string[]): GitCommit => ({
  hash, shortHash: hash.slice(0, 7), parents, subject: hash,
  author: 'Dev', authoredAt: 1700000000, refs: [],
});

describe('historyGraph', () => {
  it('reserves lane 0 for HEAD even when another branch precedes it and tracks merge lanes', () => {
    const commits = [
      commit('other-tip', ['base']),
      commit('head-merge', ['main-1', 'feature-1']),
      commit('feature-1', ['base']),
      commit('main-1', ['base']),
      commit('base', []),
    ];
    const graph = historyGraph(commits, 'head-merge');

    expect(graph.columns).toBeGreaterThanOrEqual(3);
    expect(graph.rows[0]).toMatchObject({ isHead: false, column: 1 });
    expect(graph.rows[1]).toMatchObject({ isHead: true, column: 0, color: 0 });
    expect(graph.rows[1].outgoing).toHaveLength(2);
    expect(graph.rows[3]).toMatchObject({ column: 0, color: 0 });
    expect(graph.rows[4]).toMatchObject({ column: 0, color: 0 });
  });
});
