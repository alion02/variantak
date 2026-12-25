import type { Color, Pos } from './rules.js';

/** Board-direction bitmasks (0=N:+y, 1=E:+x, 2=S:-y, 3=W:-x). */
export const DIR_N = 1;
export const DIR_E = 2;
export const DIR_S = 4;
export const DIR_W = 8;

const DX = [0, 1, 0, -1];
const DY = [1, 0, -1, 0];
const BIT = [DIR_N, DIR_E, DIR_S, DIR_W];
const OPP_BIT = [DIR_S, DIR_W, DIR_N, DIR_E];

/**
 * Deterministic effort cap for exact minimal-road search.
 * Bounds worst-case work without wall-clock checks so results are identical across devices.
 */
export const ROAD_SEARCH_BUDGET = 40_000;

export type RoadConnectors = {
  /** Winning-road connector bitmask per square key ("x,y"); only squares with nonzero mask are included. */
  links: Map<string, number>;
  /** True when the exact minimal-road search completed within the budget; false when the polynomial fallback was used. */
  exact: boolean;
};

type Edge = { u: number; v: number; d: number };

/** Compute biconnected components using iterative Tarjan's algorithm. */
function biconnectedComponents(nodeCount: number, edges: Edge[], startNodes?: number[]): number[][] {
  const head = new Int32Array(nodeCount).fill(-1);
  const next = new Int32Array(edges.length * 2);
  const to = new Int32Array(edges.length * 2);
  const eidOf = new Int32Array(edges.length * 2);
  let ptr = 0;
  const addArc = (u: number, v: number, eid: number) => {
    to[ptr] = v;
    eidOf[ptr] = eid;
    next[ptr] = head[u];
    head[u] = ptr++;
  };
  for (let i = 0; i < edges.length; i++) {
    const { u, v } = edges[i];
    addArc(u, v, i);
    addArc(v, u, i);
  }

  const disc = new Int32Array(nodeCount);
  const low = new Int32Array(nodeCount);
  const parent = new Int32Array(nodeCount).fill(-1);
  const edgeStack: number[] = [];
  const components: number[][] = [];
  let timer = 0;

  const roots = startNodes ?? Array.from({ length: nodeCount }, (_, i) => i);
  for (const root of roots) {
    if (disc[root] || head[root] === -1) continue;
    disc[root] = low[root] = ++timer;
    const stack: { u: number; arc: number; child: number; childEid: number }[] = [
      { u: root, arc: head[root], child: -1, childEid: -1 },
    ];
    while (stack.length) {
      const frame = stack[stack.length - 1];
      if (frame.child !== -1) {
        const { u, child, childEid } = frame;
        frame.child = -1;
        low[u] = Math.min(low[u], low[child]);
        if (low[child] >= disc[u]) {
          const comp: number[] = [];
          while (edgeStack.length) {
            const popped = edgeStack.pop()!;
            comp.push(popped);
            if (popped === childEid) break;
          }
          components.push(comp);
        }
      }
      if (frame.arc === -1) {
        stack.pop();
        continue;
      }
      const arc = frame.arc;
      frame.arc = next[arc];
      const v = to[arc];
      const eid = eidOf[arc];
      if (!disc[v]) {
        parent[v] = frame.u;
        edgeStack.push(eid);
        disc[v] = low[v] = ++timer;
        frame.child = v;
        frame.childEid = eid;
        stack.push({ u: v, arc: head[v], child: -1, childEid: -1 });
      } else if (v !== parent[frame.u] && disc[v] < disc[frame.u]) {
        edgeStack.push(eid);
        low[frame.u] = Math.min(low[frame.u], disc[v]);
      }
    }
  }
  return components;
}

/** Build flat adjacency lists (up to 4 neighbors per vertex) for a subset of edges. */
function buildAdj(nodeCount: number, edges: Edge[]) {
  const deg = new Uint8Array(nodeCount);
  const nbr = new Int32Array(nodeCount * 4).fill(-1);
  const dir = new Uint8Array(nodeCount * 4);
  const push = (u: number, v: number, d: number) => {
    const off = u * 4 + deg[u]++;
    nbr[off] = v;
    dir[off] = d;
  };
  for (const e of edges) {
    push(e.u, e.v, e.d);
    push(e.v, e.u, e.d ^ 2);
  }
  return { deg, nbr, dir };
}

/** Check whether a torus edge component contains at least one cycle with nonzero translation. */
function hasNonContractibleCycle(nodeCount: number, edges: Edge[], edgeIds: number[]): boolean {
  const { deg, nbr, dir } = buildAdj(
    nodeCount,
    edgeIds.map(id => edges[id]),
  );
  const seen = new Uint8Array(nodeCount);
  const lx = new Int32Array(nodeCount);
  const ly = new Int32Array(nodeCount);
  const queue: number[] = [];
  for (const eid of edgeIds) {
    const start = edges[eid].u;
    if (seen[start]) continue;
    seen[start] = 1;
    lx[start] = 0;
    ly[start] = 0;
    queue.length = 0;
    queue.push(start);
    for (let qi = 0; qi < queue.length; qi++) {
      const u = queue[qi];
      const base = u * 4;
      for (let i = 0; i < deg[u]; i++) {
        const v = nbr[base + i];
        const d = dir[base + i];
        const nx = lx[u] + DX[d];
        const ny = ly[u] + DY[d];
        if (!seen[v]) {
          seen[v] = 1;
          lx[v] = nx;
          ly[v] = ny;
          queue.push(v);
        } else if (lx[v] !== nx || ly[v] !== ny) {
          return true;
        }
      }
    }
  }
  return false;
}

function maskToMap(size: number, mask: Uint8Array): Map<string, number> {
  const links = new Map<string, number>();
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const m = mask[y * size + x];
      if (m) links.set(`${x},${y}`, m);
    }
  }
  return links;
}

/**
 * Find the winning road connectors to light up for a single color.
 *
 * Enumerates all inclusion-minimal (chordless) road vertex sets and lights up
 * their connectors. When the deterministic effort budget is exceeded, falls back
 * to the polynomial-time biconnected-component approximation (with same-edge
 * boundary links stripped on planar boards).
 */
export function findRoadConnectors(
  size: number,
  torus: boolean,
  color: Color,
  colorAt: (p: Pos) => Color | undefined,
  budget = ROAD_SEARCH_BUDGET,
): RoadConnectors {
  const n = size * size;
  if (size < 1) return { links: new Map(), exact: true };

  const isRoad = new Uint8Array(n);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (colorAt({ x, y }) === color) isRoad[y * size + x] = 1;
    }
  }

  return torus ? solveTorus(size, isRoad, budget) : solvePlanar(size, isRoad, budget);
}

function solvePlanar(size: number, isRoad: Uint8Array, budget: number): RoadConnectors {
  const n = size * size;
  const isL = new Uint8Array(n);
  const isR = new Uint8Array(n);
  const isB = new Uint8Array(n);
  const isT = new Uint8Array(n);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = y * size + x;
      if (!isRoad[i]) continue;
      if (x === 0) isL[i] = 1;
      if (x === size - 1) isR[i] = 1;
      if (y === 0) isB[i] = 1;
      if (y === size - 1) isT[i] = 1;
    }
  }

  const axisBlock = (startFlag: Uint8Array, endFlag: Uint8Array): Edge[] => {
    const src = n;
    const dst = n + 1;
    const edges: Edge[] = [];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = y * size + x;
        if (!isRoad[u]) continue;
        // East edge: skip if both endpoints lie on the start or both on the end edge.
        if (x + 1 < size) {
          const v = u + 1;
          if (isRoad[v] && !(startFlag[u] && startFlag[v]) && !(endFlag[u] && endFlag[v])) {
            edges.push({ u, v, d: 1 });
          }
        }
        // North edge: skip if both endpoints lie on the start or both on the end edge.
        if (y + 1 < size) {
          const v = u + size;
          if (isRoad[v] && !(startFlag[u] && startFlag[v]) && !(endFlag[u] && endFlag[v])) {
            edges.push({ u, v, d: 0 });
          }
        }
      }
    }
    const virtualEdge = edges.length;
    edges.push({ u: src, v: dst, d: 0 });
    for (let i = 0; i < n; i++) {
      if (startFlag[i]) edges.push({ u: src, v: i, d: 0 });
      if (endFlag[i]) edges.push({ u: i, v: dst, d: 0 });
    }
    const comps = biconnectedComponents(n + 2, edges, [src]);
    const real: Edge[] = [];
    for (const comp of comps) {
      if (!comp.includes(virtualEdge)) continue;
      for (const eid of comp) {
        const e = edges[eid];
        if (e.u < n && e.v < n) real.push(e);
      }
      break;
    }
    return real;
  };

  const lrEdges = axisBlock(isL, isR);
  const btEdges = axisBlock(isB, isT);
  if (!lrEdges.length && !btEdges.length) return { links: new Map(), exact: true };

  const approxMask = () => {
    const mask = new Uint8Array(n);
    const apply = (edges: Edge[], startFlag: Uint8Array, endFlag: Uint8Array, startBit: number, endBit: number) => {
      for (const e of edges) {
        mask[e.u] |= BIT[e.d];
        mask[e.v] |= OPP_BIT[e.d];
        if (startFlag[e.u]) mask[e.u] |= startBit;
        if (startFlag[e.v]) mask[e.v] |= startBit;
        if (endFlag[e.u]) mask[e.u] |= endBit;
        if (endFlag[e.v]) mask[e.v] |= endBit;
      }
    };
    apply(lrEdges, isL, isR, DIR_W, DIR_E);
    apply(btEdges, isB, isT, DIR_S, DIR_N);
    return mask;
  };

  const exactMask = new Uint8Array(n);
  const visited = new Uint8Array(n);
  const adjCount = new Uint8Array(n);
  const bfsSeen = new Uint32Array(n);
  const bfsQueue = new Int32Array(n);
  const path = new Int32Array(n);
  const pathDir = new Uint8Array(n);
  let bfsStamp = 0;
  let effort = 0;

  const searchAxis = (
    edges: Edge[],
    startFlag: Uint8Array,
    endFlag: Uint8Array,
    crossA: Uint8Array,
    crossB: Uint8Array,
    startBit: number,
    endBit: number,
  ): boolean => {
    if (!edges.length) return true;
    const { deg, nbr, dir } = buildAdj(n, edges);

    // Reachability check: can `from` reach endFlag through unvisited, non-startFlag vertices with adjCount === 0?
    const canReachEnd = (from: number): boolean => {
      const stamp = ++bfsStamp;
      let qh = 0;
      let qt = 0;
      bfsSeen[from] = stamp;
      bfsQueue[qt++] = from;
      while (qh < qt) {
        const u = bfsQueue[qh++];
        if (++effort > budget) return false;
        const base = u * 4;
        for (let i = 0; i < deg[u]; i++) {
          const v = nbr[base + i];
          if (bfsSeen[v] === stamp || visited[v] || startFlag[v] || adjCount[v] !== 0) continue;
          if (endFlag[v]) return true;
          bfsSeen[v] = stamp;
          bfsQueue[qt++] = v;
        }
      }
      return false;
    };

    const recordPath = (len: number) => {
      exactMask[path[0]] |= startBit;
      exactMask[path[len - 1]] |= endBit;
      for (let i = 0; i < len - 1; i++) {
        const d = pathDir[i];
        exactMask[path[i]] |= BIT[d];
        exactMask[path[i + 1]] |= OPP_BIT[d];
      }
    };

    const push = (u: number) => {
      visited[u] = 1;
      const base = u * 4;
      for (let i = 0; i < deg[u]; i++) adjCount[nbr[base + i]]++;
    };
    const pop = (u: number) => {
      visited[u] = 0;
      const base = u * 4;
      for (let i = 0; i < deg[u]; i++) adjCount[nbr[base + i]]--;
    };

    const dfs = (
      curr: number,
      len: number,
      aCount: number,
      bCount: number,
      v0InA: boolean,
      v0InB: boolean,
    ): boolean => {
      if (++effort > budget) return false;
      const base = curr * 4;
      for (let i = 0; i < deg[curr]; i++) {
        const next = nbr[base + i];
        if (visited[next] || startFlag[next] || adjCount[next] !== 1) continue;
        const na = aCount + crossA[next];
        const nb = bCount + crossB[next];
        const d = dir[base + i];
        if (endFlag[next]) {
          // Reject paths that contain a strict cross-axis road subset.
          if (na > 0 && nb > 0) {
            const validCornerToCorner =
              (v0InA && na === 1 && crossB[next] === 1 && nb === 1) ||
              (v0InB && nb === 1 && crossA[next] === 1 && na === 1);
            if (!validCornerToCorner) continue;
          }
          path[len] = next;
          pathDir[len - 1] = d;
          recordPath(len + 1);
          continue;
        }
        // Any non-terminal completion strictly extends `path + [next]`, so an existing cross-axis road makes it non-minimal.
        if (na > 0 && nb > 0) continue;
        // Check reachability BEFORE pushing `next`, so `adjCount` counts only earlier path vertices.
        const reachable = canReachEnd(next);
        if (effort > budget) return false;
        if (!reachable) continue;
        push(next);
        path[len] = next;
        pathDir[len - 1] = d;
        if (!dfs(next, len + 1, na, nb, v0InA, v0InB)) {
          pop(next);
          return false;
        }
        pop(next);
      }
      return true;
    };

    for (let s = 0; s < n; s++) {
      if (!startFlag[s] || deg[s] === 0) continue;
      push(s);
      path[0] = s;
      const ok = dfs(s, 1, crossA[s], crossB[s], crossA[s] === 1, crossB[s] === 1);
      pop(s);
      if (!ok) return false;
    }
    return true;
  };

  if (
    !searchAxis(lrEdges, isL, isR, isB, isT, DIR_W, DIR_E) ||
    !searchAxis(btEdges, isB, isT, isL, isR, DIR_S, DIR_N)
  ) {
    return { links: maskToMap(size, approxMask()), exact: false };
  }
  return { links: maskToMap(size, exactMask), exact: true };
}

function solveTorus(size: number, isRoad: Uint8Array, budget: number): RoadConnectors {
  const n = size * size;
  if (size < 3) return { links: new Map(), exact: true };

  const edges: Edge[] = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = y * size + x;
      if (!isRoad[u]) continue;
      const east = y * size + ((x + 1) % size);
      if (isRoad[east]) edges.push({ u, v: east, d: 1 });
      const north = ((y + 1) % size) * size + x;
      if (isRoad[north]) edges.push({ u, v: north, d: 0 });
    }
  }
  if (!edges.length) return { links: new Map(), exact: true };

  const comps = biconnectedComponents(n, edges).filter(
    comp => comp.length >= size && hasNonContractibleCycle(n, edges, comp),
  );
  if (!comps.length) return { links: new Map(), exact: true };

  const approxMask = () => {
    const mask = new Uint8Array(n);
    for (const comp of comps) {
      for (const eid of comp) {
        const e = edges[eid];
        mask[e.u] |= BIT[e.d];
        mask[e.v] |= OPP_BIT[e.d];
      }
    }
    return mask;
  };

  const exactMask = new Uint8Array(n);
  const visited = new Uint8Array(n);
  const adjCount = new Uint8Array(n);
  const isAdjToS = new Uint8Array(n);
  const dxToS = new Int8Array(n);
  const dyToS = new Int8Array(n);
  const bfsSeen = new Uint32Array(n);
  const bfsQueue = new Int32Array(n);
  const path = new Int32Array(n);
  const pathDir = new Uint8Array(n);
  let bfsStamp = 0;
  let effort = 0;

  for (const comp of comps) {
    const blockEdges = comp.map(id => edges[id]);
    const { deg, nbr, dir } = buildAdj(n, blockEdges);
    const active: number[] = [];
    const inBlock = new Uint8Array(n);
    for (const e of blockEdges) {
      if (!inBlock[e.u]) {
        inBlock[e.u] = 1;
        active.push(e.u);
      }
      if (!inBlock[e.v]) {
        inBlock[e.v] = 1;
        active.push(e.v);
      }
    }
    active.sort((a, b) => a - b);

    const push = (u: number) => {
      visited[u] = 1;
      const base = u * 4;
      for (let i = 0; i < deg[u]; i++) adjCount[nbr[base + i]]++;
    };
    const pop = (u: number) => {
      visited[u] = 0;
      const base = u * 4;
      for (let i = 0; i < deg[u]; i++) adjCount[nbr[base + i]]--;
    };

    const recordCycle = (len: number, closeDir: number) => {
      for (let i = 0; i < len - 1; i++) {
        const d = pathDir[i];
        exactMask[path[i]] |= BIT[d];
        exactMask[path[i + 1]] |= OPP_BIT[d];
      }
      exactMask[path[len - 1]] |= BIT[closeDir];
      exactMask[path[0]] |= OPP_BIT[closeDir];
    };

    // Exact reachability check (called BEFORE pushing `from`): can `from` reach an unvisited
    // neighbor `t > s` of `s` with adjCount === 1 through unvisited non-neighbors of `s` with adjCount === 0?
    const canClose = (from: number, s: number): boolean => {
      const stamp = ++bfsStamp;
      let qh = 0;
      let qt = 0;
      bfsSeen[from] = stamp;
      bfsQueue[qt++] = from;
      while (qh < qt) {
        const u = bfsQueue[qh++];
        if (++effort > budget) return false;
        const base = u * 4;
        for (let i = 0; i < deg[u]; i++) {
          const v = nbr[base + i];
          if (v <= s || bfsSeen[v] === stamp || visited[v]) continue;
          if (isAdjToS[v]) {
            if (adjCount[v] === 1) return true;
            continue;
          }
          if (adjCount[v] !== 0) continue;
          bfsSeen[v] = stamp;
          bfsQueue[qt++] = v;
        }
      }
      return false;
    };

    for (const s of active) {
      if (deg[s] < 2) continue;
      const sBase = s * 4;
      for (let i = 0; i < deg[s]; i++) {
        const v = nbr[sBase + i];
        const d = dir[sBase + i];
        isAdjToS[v] = 1;
        // Direction from v back to s is opposite to d.
        dxToS[v] = -DX[d];
        dyToS[v] = -DY[d];
      }
      push(s);
      path[0] = s;

      const dfs = (curr: number, len: number, lx: number, ly: number, v1: number): boolean => {
        if (++effort > budget) return false;
        const base = curr * 4;
        for (let i = 0; i < deg[curr]; i++) {
          const next = nbr[base + i];
          if (next <= s || visited[next]) continue;
          const d = dir[base + i];
          const nx = lx + DX[d];
          const ny = ly + DY[d];
          if (isAdjToS[next]) {
            // Only `s` and `curr` may be adjacent to `next` for the cycle to be chordless.
            // Require `v1 < next` so each cycle is visited in exactly one orientation.
            if (adjCount[next] === 2 && v1 < next && (nx + dxToS[next] !== 0 || ny + dyToS[next] !== 0)) {
              const closeDir = dxToS[next] === 0 ? (dyToS[next] === 1 ? 0 : 2) : dxToS[next] === 1 ? 1 : 3;
              path[len] = next;
              pathDir[len - 1] = d;
              recordCycle(len + 1, closeDir);
            }
            continue;
          }
          if (adjCount[next] !== 1) continue;
          // Check reachability BEFORE pushing `next`, so `adjCount` counts only earlier path vertices.
          const reachable = canClose(next, s);
          if (effort > budget) return false;
          if (!reachable) continue;
          push(next);
          path[len] = next;
          pathDir[len - 1] = d;
          if (!dfs(next, len + 1, nx, ny, v1)) {
            pop(next);
            return false;
          }
          pop(next);
        }
        return true;
      };

      let ok = true;
      for (let i = 0; i < deg[s]; i++) {
        const v1 = nbr[sBase + i];
        if (v1 <= s) continue;
        const d1 = dir[sBase + i];
        push(v1);
        path[1] = v1;
        pathDir[0] = d1;
        ok = dfs(v1, 2, DX[d1], DY[d1], v1);
        pop(v1);
        if (!ok) break;
      }

      pop(s);
      for (let i = 0; i < deg[s]; i++) {
        isAdjToS[nbr[sBase + i]] = 0;
      }
      if (!ok) return { links: maskToMap(size, approxMask()), exact: false };
    }
  }
  return { links: maskToMap(size, exactMask), exact: true };
}
