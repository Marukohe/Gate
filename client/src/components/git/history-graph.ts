import type { GitCommit } from '../../../../server/src/types';

type Lane = { hash: string; color: number; reserved?: boolean };
type Edge = { from: number; to: number; color: number };

export function historyGraph(commits: GitCommit[], head: string | null) {
  // Reserve the left lane even when another tip precedes HEAD by several pages.
  let lanes: Lane[] = head ? [{ hash: head, color: 0, reserved: true }] : [];
  let colors = lanes.length;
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
      const existing = lanes.findIndex((lane) => lane.hash === hash);
      if (existing !== -1) {
        if (index === 0 && color === 0) {
          // A side branch may have reached the common ancestor before HEAD.
          lanes.splice(existing, 1);
          lanes.unshift({ hash, color });
        } else if (lanes[existing].reserved) {
          lanes[existing] = { hash, color: lanes[existing].color };
        }
        continue;
      }
      if (index === 0) lanes.splice(column, 0, { hash, color });
      else lanes.push({ hash, color: colors++ });
    }
    const positions = new Map(lanes.map((lane, index) => [lane.hash, index]));
    const passing: Edge[] = prior.flatMap((lane, from) => lane.reserved || lane.hash === commit.hash ? []
      : [{ from, to: positions.get(lane.hash)!, color: lane.color }]);
    const outgoing: Edge[] = parents.map((parent, index) => {
      const to = positions.get(parent)!;
      return { from: column, to, color: index === 0 ? color : lanes[to].color };
    });
    columns = Math.max(columns, column + 1, prior.length, lanes.length);
    return { commit, isHead: commit.hash === head, column, color, incoming: incoming !== -1 && !prior[incoming].reserved, passing, outgoing };
  });
  return { columns, rows };
}
