/**
 * Shared commit-lane layout used by the 2D SVG graph and the 3D explorer.
 * Preserves actual parent relationships; only assigns visual lanes.
 */
export function assignLanes(commits) {
  const hashes = new Set(commits.map((commit) => commit.hash));
  const activeHeads = [];
  const positions = new Map();

  commits.forEach((commit, row) => {
    let lane = activeHeads.indexOf(commit.hash);
    if (lane === -1) {
      lane = activeHeads.indexOf(null);
      if (lane === -1) lane = activeHeads.length;
      activeHeads[lane] = commit.hash;
    }
    positions.set(commit.hash, { lane, row });
    activeHeads[lane] = null;

    for (const [parentIndex, parent] of commit.parents.entries()) {
      if (!hashes.has(parent) || activeHeads.includes(parent)) continue;
      if (parentIndex === 0) {
        activeHeads[lane] = parent;
      } else {
        let parentLane = activeHeads.indexOf(null);
        if (parentLane === -1) parentLane = activeHeads.length;
        activeHeads[parentLane] = parent;
      }
    }
  });
  return positions;
}

export const BRANCH_COLORS = [
  "#d65b45",
  "#4f79a1",
  "#6f8d5d",
  "#8b6c9d",
  "#b88738",
  "#4d8986",
  "#b65f73",
  "#6f82b2",
  "#737e88",
  "#a56f4c",
];

export function colorForLane(lane) {
  return BRANCH_COLORS[lane % BRANCH_COLORS.length];
}
