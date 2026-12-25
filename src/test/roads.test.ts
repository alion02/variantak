import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DIR_E, DIR_N, DIR_S, DIR_W, findRoadConnectors, ROAD_SEARCH_BUDGET } from '../roads.js';
import type { Color, Pos } from '../rules.js';

const DX = [0, 1, 0, -1];
const DY = [1, 0, -1, 0];
const BIT = [DIR_N, DIR_E, DIR_S, DIR_W];
const OPP_BIT = [DIR_S, DIR_W, DIR_N, DIR_E];

function fromRows(rows: string[], color: Color = 'W'): { size: number; colorAt: (p: Pos) => Color | undefined } {
  const size = rows.length;
  const set = new Set<string>();
  for (let r = 0; r < size; r++) {
    const y = size - 1 - r;
    const line = rows[r];
    assert.equal(line.length, size, `row ${r} length mismatch`);
    for (let x = 0; x < size; x++) {
      if (line[x] === color) set.add(`${x},${y}`);
    }
  }
  return { size, colorAt: p => (set.has(`${p.x},${p.y}`) ? color : undefined) };
}

function fmtLinks(links: Map<string, number>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, m] of [...links.entries()].sort()) {
    let s = '';
    if (m & DIR_N) s += 'N';
    if (m & DIR_E) s += 'E';
    if (m & DIR_S) s += 'S';
    if (m & DIR_W) s += 'W';
    out[k] = s;
  }
  return out;
}

/**
 * Literal brute-force oracle matching the problem definition:
 * enumerate all subsets of tiles that form a road, remove strict supersets,
 * and union the connectors of all remaining minimal sets.
 */
function bruteForceMinimalRoads(
  size: number,
  torus: boolean,
  color: Color,
  colorAt: (p: Pos) => Color | undefined,
): Map<string, number> {
  const tiles: Pos[] = [];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (colorAt({ x, y }) === color) tiles.push({ x, y });
    }
  }
  const idx = new Map<string, number>();
  tiles.forEach((p, i) => idx.set(`${p.x},${p.y}`, i));

  const isRoadMask = (mask: number): { lr: boolean; bt: boolean; ok: boolean } => {
    const seen = new Uint8Array(tiles.length);
    let lr = false;
    let bt = false;
    let wrapped = false;
    for (let i = 0; i < tiles.length; i++) {
      if (!((mask >> i) & 1) || seen[i]) continue;
      const queue = [i];
      const lx = new Int32Array(tiles.length);
      const ly = new Int32Array(tiles.length);
      seen[i] = 1;
      let l = false,
        r = false,
        b = false,
        t = false;
      for (let q = 0; q < queue.length; q++) {
        const u = queue[q];
        const p = tiles[u];
        l ||= p.x === 0;
        r ||= p.x === size - 1;
        b ||= p.y === 0;
        t ||= p.y === size - 1;
        for (let d = 0; d < 4; d++) {
          let nx = p.x + DX[d];
          let ny = p.y + DY[d];
          if (torus) {
            nx = (nx + size) % size;
            ny = (ny + size) % size;
          } else if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
          const v = idx.get(`${nx},${ny}`);
          if (v === undefined || !((mask >> v) & 1)) continue;
          const nlx = lx[u] + DX[d];
          const nly = ly[u] + DY[d];
          if (!seen[v]) {
            seen[v] = 1;
            lx[v] = nlx;
            ly[v] = nly;
            queue.push(v);
          } else if (torus && (lx[v] !== nlx || ly[v] !== nly)) {
            wrapped = true;
          }
        }
      }
      if (!torus) {
        if (l && r) lr = true;
        if (b && t) bt = true;
      }
    }
    return { lr, bt, ok: torus ? wrapped : lr || bt };
  };

  const roadSets: { mask: number; lr: boolean; bt: boolean }[] = [];
  const total = 1 << tiles.length;
  for (let mask = 1; mask < total; mask++) {
    const res = isRoadMask(mask);
    if (res.ok) roadSets.push({ mask, lr: res.lr, bt: res.bt });
  }
  const minimal = roadSets.filter(a => !roadSets.some(b => b.mask !== a.mask && (a.mask & b.mask) === b.mask));

  const links = new Map<string, number>();
  const add = (p: Pos, bit: number) => {
    const k = `${p.x},${p.y}`;
    links.set(k, (links.get(k) ?? 0) | bit);
  };
  for (const s of minimal) {
    for (let i = 0; i < tiles.length; i++) {
      if (!((s.mask >> i) & 1)) continue;
      const p = tiles[i];
      if (!torus) {
        if (s.lr && p.x === 0) add(p, DIR_W);
        if (s.lr && p.x === size - 1) add(p, DIR_E);
        if (s.bt && p.y === 0) add(p, DIR_S);
        if (s.bt && p.y === size - 1) add(p, DIR_N);
      }
      for (let d = 0; d < 4; d++) {
        let nx = p.x + DX[d];
        let ny = p.y + DY[d];
        if (torus) {
          nx = (nx + size) % size;
          ny = (ny + size) % size;
        } else if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
        const v = idx.get(`${nx},${ny}`);
        if (v !== undefined && (s.mask >> v) & 1) {
          add(p, BIT[d]);
          add(tiles[v], OPP_BIT[d]);
        }
      }
    }
  }
  return links;
}

/** Simple deterministic PRNG (mulberry32). */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('planar: excludes dead-end spurs and non-road boundary edges', () => {
  const b = fromRows(['W..', 'WW.', 'W..']);
  const res = findRoadConnectors(b.size, false, 'W', b.colorAt);
  assert.equal(res.exact, true);
  assert.deepEqual(fmtLinks(res.links), {
    '0,0': 'NS',
    '0,1': 'NS',
    '0,2': 'NS',
  });
});

test('planar: excludes chorded bump along a straight road', () => {
  const b = fromRows(['.....', '.WW..', 'WWWWW', '.....', '.....']);
  const res = findRoadConnectors(b.size, false, 'W', b.colorAt);
  assert.equal(res.exact, true);
  assert.deepEqual(fmtLinks(res.links), {
    '0,2': 'EW',
    '1,2': 'EW',
    '2,2': 'EW',
    '3,2': 'EW',
    '4,2': 'EW',
  });
});

test('planar: keeps chordless alternate detour (neither is a subset of the other)', () => {
  const b = fromRows(['.WWW.', '.W.W.', 'WWWWW', '.....', '.....']);
  const res = findRoadConnectors(b.size, false, 'W', b.colorAt);
  assert.equal(res.exact, true);
  // Detour (0,2)-(1,2)-(1,3)-(1,4)-(2,4)-(3,4)-(3,3)-(3,2)-(4,2) does NOT contain (2,2),
  // so neither path is a strict subset of the other.
  assert.equal(res.links.get('1,3'), DIR_N | DIR_S);
  assert.equal(res.links.get('2,4'), DIR_E | DIR_W);
  assert.equal(res.links.get('2,2'), DIR_E | DIR_W);
});

test('planar: rejects strict cross-axis supersets', () => {
  const b = fromRows(['..WW', '..W.', '..W.', 'WWW.']);
  const res = findRoadConnectors(b.size, false, 'W', b.colorAt);
  assert.equal(res.exact, true);
  assert.deepEqual(fmtLinks(res.links), {
    '2,0': 'NS',
    '2,1': 'NS',
    '2,2': 'NS',
    '2,3': 'NS',
  });
});

test('planar: excludes adjacent edge shared by no minimal road', () => {
  // (0,0)-(1,0) connects two vertical minimal roads at the bottom edge.
  const b = fromRows(['.W.', 'WW.', 'WW.']);
  const res = findRoadConnectors(b.size, false, 'W', b.colorAt);
  assert.equal(res.exact, true);
  assert.deepEqual(fmtLinks(res.links), {
    '0,0': 'NS',
    '0,1': 'ES',
    '1,0': 'NS',
    '1,1': 'NSW',
    '1,2': 'NS',
  });
});

test('torus: lights a 3x3 wraparound road including seam edges', () => {
  const b = fromRows(['...', 'WWW', '...']);
  const res = findRoadConnectors(b.size, true, 'W', b.colorAt);
  assert.equal(res.exact, true);
  assert.deepEqual(fmtLinks(res.links), {
    '0,1': 'EW',
    '1,1': 'EW',
    '2,1': 'EW',
  });
});

test('torus: excludes contractible cycles and dead-end spurs attached to a torus road', () => {
  const b = fromRows(['.....', 'W...W', 'W...W', 'WWWWW', '..W..']);
  const res = findRoadConnectors(b.size, true, 'W', b.colorAt);
  assert.equal(res.exact, true);
  // Bottom row (y=1) is a minimal horizontal loop; left/right seam loop (x=0,4; y=1,2,3) is contractible!
  // Wait: (0,1)-(4,1) connects across seam, so x=0,4 with y=1,2,3 IS contractible (just a 2x3 rectangle).
  assert.deepEqual(fmtLinks(res.links), {
    '0,1': 'EW',
    '1,1': 'EW',
    '2,1': 'EW',
    '3,1': 'EW',
    '4,1': 'EW',
  });
});

test('torus: excludes a 1-step chorded bump on a wrapping loop', () => {
  const b = fromRows(['.....', '.WW..', 'WWWWW', '.....', '.....']);
  const res = findRoadConnectors(b.size, true, 'W', b.colorAt);
  assert.equal(res.exact, true);
  assert.deepEqual(fmtLinks(res.links), {
    '0,2': 'EW',
    '1,2': 'EW',
    '2,2': 'EW',
    '3,2': 'EW',
    '4,2': 'EW',
  });
});

test('torus: lights diagonal winding staircase and ignores pure contractible squares', () => {
  const b = fromRows(['WW..', '.WW.', '..WW', 'W..W']);
  const res = findRoadConnectors(b.size, true, 'W', b.colorAt);
  assert.equal(res.exact, true);
  assert.deepEqual(fmtLinks(res.links), fmtLinks(bruteForceMinimalRoads(b.size, true, 'W', b.colorAt)));

  const contractible = fromRows(['W..W', '....', '....', 'W..W']);
  const none = findRoadConnectors(contractible.size, true, 'W', contractible.colorAt);
  assert.equal(none.exact, true);
  assert.equal(none.links.size, 0);
});

test('exact search matches brute-force minimal-road oracle on random 3x3 and 4x4 planar and torus boards', () => {
  const next = rng(0x5a17c3);
  for (const torus of [false, true]) {
    for (const size of [3, 4]) {
      // Keep tile count <= 14 for fast brute-force enumeration (2^14 = 16384).
      const trials = size === 3 ? 200 : 120;
      for (let t = 0; t < trials; t++) {
        const set = new Set<string>();
        const density = 0.35 + next() * 0.45;
        const limit = size === 3 ? 9 : 13;
        const coords: Pos[] = [];
        for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) coords.push({ x, y });
        for (let i = coords.length - 1; i > 0; i--) {
          const j = Math.floor(next() * (i + 1));
          [coords[i], coords[j]] = [coords[j], coords[i]];
        }
        for (const p of coords) {
          if (set.size >= limit) break;
          if (next() < density) set.add(`${p.x},${p.y}`);
        }
        const colorAt = (p: Pos): Color | undefined => (set.has(`${p.x},${p.y}`) ? 'W' : undefined);
        const got = findRoadConnectors(size, torus, 'W', colorAt);
        const expected = bruteForceMinimalRoads(size, torus, 'W', colorAt);
        assert.equal(got.exact, true, `expected exact for size=${size} torus=${torus} trial=${t}`);
        assert.deepEqual(
          fmtLinks(got.links),
          fmtLinks(expected),
          `mismatch for size=${size} torus=${torus} trial=${t} set=${[...set].sort().join(' ')}`,
        );
      }
    }
  }
});

test('falls back deterministically to biconnected-component approximation when budget is exceeded', () => {
  // Planar: 9x9 full board with a horizontal/vertical road hits the budget cleanly.
  const full9 = (p: Pos): Color | undefined => (p.x >= 0 && p.y >= 0 ? 'W' : undefined);
  const planarRes = findRoadConnectors(9, false, 'W', full9, 100);
  assert.equal(planarRes.exact, false);
  assert.equal(planarRes.links.size, 81);
  // Repeating gives the identical result.
  const planarRes2 = findRoadConnectors(9, false, 'W', full9, 100);
  assert.equal(planarRes2.exact, false);
  assert.deepEqual(fmtLinks(planarRes2.links), fmtLinks(planarRes.links));

  // Planar fallback still strips dead-end spurs and boundary-parallel edges.
  const rect = fromRows(['WWWWWWW', 'WWWWWWW', 'WWWWWWW', '.......', '.......', '.......', '.......']);
  const rectRes = findRoadConnectors(rect.size, false, 'W', rect.colorAt, 1);
  assert.equal(rectRes.exact, false);
  // Corner (0,6) has no vertical edge lit because L-L edges are stripped.
  assert.equal((rectRes.links.get('0,6') ?? 0) & DIR_S, 0);
  assert.equal((rectRes.links.get('0,6') ?? 0) & DIR_W, DIR_W);
  assert.equal((rectRes.links.get('0,6') ?? 0) & DIR_E, DIR_E);

  // Torus fallback strips dead-end spurs and bridges even when exact search hits the budget.
  const torusDense = fromRows(['WWWWWWW', 'WWWWWWW', 'WWWWWWW', '.......', '...W...', '.......', '.......']);
  const torusRes = findRoadConnectors(torusDense.size, true, 'W', torusDense.colorAt, 1);
  assert.equal(torusRes.exact, false);
  assert.equal(torusRes.links.has('3,2'), false);
  assert.ok(torusRes.links.has('0,6'));
});

test('default budget finishes worst-case 9x9 full board within a few milliseconds', () => {
  const full9 = (): Color => 'W';
  for (const torus of [false, true]) {
    const t0 = performance.now();
    const res = findRoadConnectors(9, torus, 'W', full9, ROAD_SEARCH_BUDGET);
    const ms = performance.now() - t0;
    assert.equal(res.exact, false);
    assert.ok(ms < 20, `expected fast fallback for torus=${torus}, took ${ms.toFixed(2)}ms`);
  }
});
