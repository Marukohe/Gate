import type { GitCommit } from '../../../../server/src/types';

type Lane = { hash: string; color: number };
type Edge = { from: number; to: number; color: number };

export function historyGraph(commits: GitCommit[]) {
  let lanes: Lane[] = [];
  let colors = 0;
  let columns = 1;
  const rows = commits.map((commit) => {
    const prior = lanes;
    const incoming = prior.findIndex((lane) => lane.hash === commit.hash);
    const column = incoming === -1 ? prior.length : incoming;
    const color = incoming === -1 ? colors++ : prior[incoming].color;
    lanes = prior.filter((lane) => lane.hash !== commit.hash);

    // Continue the first parent in this lane when possible. Other parents reuse open lanes or branch to the right.
    const parents = [...new Set(commit.parents)];
    for (const [index, hash] of parents.entries()) {
      if (lanes.some((lane) => lane.hash === hash)) continue;
      if (index === 0) lanes.splice(column, 0, { hash, color });
      else lanes.push({ hash, color: colors++ });
    }
    const positions = new Map(lanes.map((lane, index) => [lane.hash, index]));
    const passing: Edge[] = prior.flatMap((lane, from) => lane.hash === commit.hash ? []
      : [{ from, to: positions.get(lane.hash)!, color: lane.color }]);
    const outgoing: Edge[] = parents.map((parent) => {
      const to = positions.get(parent)!;
      return { from: column, to, color: lanes[to].color };
    });
    columns = Math.max(columns, column + 1, prior.length, lanes.length);
    return { commit, column, color, incoming: incoming !== -1, passing, outgoing };
  });
  return { columns, rows };
}
