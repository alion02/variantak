import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Action, Color, Kind, Piece, Pos, Settings, State } from '../rules.js';
import {
  actionId,
  applyAction,
  defaultSettings,
  duckKnown,
  finish,
  flatCount,
  formatTPS,
  hasLegalAction,
  hasRoad,
  impacted,
  initialState,
  inVoidRing,
  legalSpreadSteps,
  normalizeSettings,
  settleFlights,
  swapPending,
  tpsBoardSize,
  visibleSquares,
} from '../rules.js';

const p = (x: number, y: number): Pos => ({ x, y });
const piece = (color: Color, kind: Kind = 'F'): Piece => ({ color, kind });
const place = (x: number, y: number, kind: Kind = 'F'): Action => ({ type: 'place', at: p(x, y), kind });
const spread = (from: Pos, ...drops: [number, number, number][]): Action => ({
  type: 'spread',
  from,
  drops: drops.map(([x, y, count]) => ({ at: p(x, y), count })),
});
const open = { opening: 'none' };
const active = (settings: Settings, board: State['board'], turn: Color = 'W'): State => {
  const { swap: _, ...start } = initialState(settings);
  return { ...start, board, ply: 4, turn };
};

function playOpening(opening: Settings['opening']): { s: Settings; before: State; after: State } {
  const s = normalizeSettings({ opening });
  const before = initialState(s);
  const after = applyAction(before, s, place(2, 2));
  return { s, before, after };
}

test('normalization validates input and merges asymmetric defaults independently', () => {
  const s = normalizeSettings({
    size: 6,
    holes: ['A1', '0,0', 'f6'],
    komi: -0.5,
    order: 'kung-fu',
    sides: {
      B: {
        walls: false,
        carry: 9,
        placeOnOwnStacks: 'any',
        torus: true,
        placementMs: 4000,
        movementMs: 6000,
        travelMs: 500,
      },
    },
  });
  assert.equal(s.opening, 'none');
  assert.deepEqual(s.holes, ['0,0', '5,5']);
  assert.equal(s.sides.W.stones, 30);
  assert.equal(s.sides.W.carry, 6);
  assert.equal(s.sides.W.walls, true);
  assert.equal(s.sides.W.torus, false);
  assert.deepEqual([s.sides.W.placementMs, s.sides.W.movementMs, s.sides.W.travelMs], [8000, 12000, 1000]);
  assert.equal(s.sides.B.walls, false);
  assert.equal(s.sides.B.carry, 9);
  assert.equal(s.sides.B.placeOnOwnStacks, 'any');
  assert.equal(s.sides.W.placeOnOwnStacks, 'off');
  for (const mode of ['flat-or-cap', 'flat'] as const) {
    assert.equal(normalizeSettings({ sides: { B: { placeOnOwnStacks: mode } } }).sides.B.placeOnOwnStacks, mode);
  }
  // Games and presets stored before the dropdown still carry a boolean, which allowed any piece.
  assert.equal(normalizeSettings({ sides: { B: { placeOnOwnStacks: true } } }).sides.B.placeOnOwnStacks, 'any');
  assert.equal(normalizeSettings({ sides: { B: { placeOnOwnStacks: false } } }).sides.B.placeOnOwnStacks, 'off');
  assert.throws(() => normalizeSettings({ sides: { B: { placeOnOwnStacks: 'false' } } }), /place on own stacks/i);
  assert.equal(s.sides.B.torus, true);
  assert.deepEqual([s.sides.B.placementMs, s.sides.B.movementMs, s.sides.B.travelMs], [4000, 6000, 500]);
  const legacy = normalizeSettings({
    torus: true,
    placementMs: 500,
    movementMs: 700,
    travelMs: 90,
    sides: { B: { torus: false, travelMs: 150 } },
  });
  assert.deepEqual(
    [legacy.sides.W.torus, legacy.sides.W.placementMs, legacy.sides.W.movementMs, legacy.sides.W.travelMs],
    [true, 500, 700, 90],
  );
  assert.deepEqual(
    [legacy.sides.B.torus, legacy.sides.B.placementMs, legacy.sides.B.movementMs, legacy.sides.B.travelMs],
    [false, 500, 700, 150],
  );
  assert.throws(() => normalizeSettings({ size: 10 }), /size/i);
  assert.throws(() => normalizeSettings({ komi: 0.25 }), /half-integer/);
  assert.throws(() => normalizeSettings({ holes: ['f6'] }), /hole/i);
  assert.throws(() => normalizeSettings({ opening: 'pie', order: 'simultak' }), /opening/i);
  assert.throws(() => normalizeSettings({ sides: { W: { carry: 0 } } }), /carry/i);
  assert.throws(() => normalizeSettings({ sides: { W: { voidCaps: 'yes' } } }), /void/i);
  assert.throws(() => normalizeSettings({ sides: { W: { travelMs: 0 } } }), /travel/i);
  assert.throws(() => normalizeSettings({ sides: { B: { torus: 'yes' } } }), /torus/i);
});

test('reads TPS bottom-first stacks, active color, reserve counts and a duck', () => {
  const s = normalizeSettings({
    ...open,
    size: 3,
    holes: ['b2'],
    komi: 1.5,
    sides: { W: { caps: 1 } },
    tps: '[TPS "21C,x,2S/D,x2/x,1,x 2 7"]',
  });
  const state = initialState(s);
  assert.equal(state.turn, 'B');
  assert.equal(state.ply, 13);
  assert.deepEqual(state.board, {
    '0,2': [piece('B'), piece('W', 'C')],
    '2,2': [piece('B', 'S')],
    '1,0': [piece('W')],
  });
  assert.deepEqual(state.duck, p(0, 1));
  assert.deepEqual(state.reserves, { W: { stones: 9, caps: 0 }, B: { stones: 8, caps: 0 } });
  assert.deepEqual(flatCount(state, s), { W: 1, B: 1.5 });
  assert.throws(() => normalizeSettings({ size: 3, tps: 'x3/x3/x,2C,x 1 2' }), /reserves/);
  assert.throws(() => normalizeSettings({ size: 3, tps: 'x3/x2/x3 1 2' }), /width/);
  assert.throws(() => normalizeSettings({ size: 3, tps: 'D,D,x/x3/x3 1 2' }), /duck/);
  assert.throws(() => normalizeSettings({ size: 3, holes: ['b1'], tps: 'x3/x3/x,1,x 1 2' }), /square/);
});

test('swap, double, Danish and no-edge openings charge the right reserves', () => {
  const swap = playOpening('swap');
  assert.deepEqual(swap.after.board['2,2'], [piece('B')]);
  assert.equal(swap.after.reserves!.B.stones, swap.before.reserves!.B.stones - 1);
  assert.throws(() => applyAction(swap.after, swap.s, place(3, 3, 'S')), /opening/i);
  const afterBlack = applyAction(swap.after, swap.s, place(3, 3));
  assert.deepEqual(afterBlack.board['3,3'], [piece('W')]);
  assert.equal(afterBlack.reserves!.W.stones, swap.before.reserves!.W.stones - 1);
  assert.deepEqual(swap.before.board, {});

  const double = playOpening('double');
  assert.deepEqual(double.after.board['2,2'], [piece('B'), piece('B')]);
  assert.equal(double.after.reserves!.B.stones, double.before.reserves!.B.stones - 2);
  const danish = playOpening('danish');
  assert.deepEqual(danish.after.board['2,2'], [piece('B'), piece('W')]);
  assert.equal(danish.after.reserves!.W.stones, danish.before.reserves!.W.stones - 1);
  assert.deepEqual(applyAction(danish.after, danish.s, place(3, 3, 'C')).board['3,3'], [piece('B', 'C')]);
  const noedge = playOpening('noedge');
  assert.throws(() => applyAction(noedge.before, noedge.s, place(0, 2)), /edge/);
  assert.doesNotThrow(() => applyAction(noedge.after, noedge.s, place(0, 2)));
});

test('place on own stacks appends to an actor-controlled stack and charges only the new piece', () => {
  const s = normalizeSettings({ ...open, sides: { W: { placeOnOwnStacks: 'any' } }, tps: 'x5/x5/x5/x5/221,12,x3 1 2' });
  const before = initialState(s);
  for (const kind of ['F', 'S', 'C'] as const) {
    const next = applyAction(before, s, place(0, 0, kind));
    assert.deepEqual(next.board['0,0'], [piece('B'), piece('B'), piece('W'), piece('W', kind)]);
    assert.deepEqual(next.reserves!.W, {
      stones: before.reserves!.W.stones - Number(kind !== 'C'),
      caps: before.reserves!.W.caps - Number(kind === 'C'),
    });
    assert.deepEqual(next.reserves!.B, before.reserves!.B);
    assert.deepEqual(next.last, [p(0, 0)]);
    assert.throws(() => applyAction(before, s, place(1, 0, kind)), /occupied/); // Only the top determines control.
    assert.throws(() => applyAction(next, s, place(1, 0, kind)), /occupied/); // Disabled for Black.
  }
  assert.deepEqual(before.board['0,0'], [piece('B'), piece('B'), piece('W')]);
  s.sides.W.walls = false;
  assert.throws(() => applyAction(before, s, place(0, 0, 'S')), /Walls/);
  const emptyReserve = { ...before, reserves: { ...before.reserves!, W: { stones: 0, caps: 0 } } };
  assert.throws(() => applyAction(emptyReserve, s, place(0, 0)), /reserve/);
  assert.throws(() => applyAction(emptyReserve, s, place(0, 0, 'C')), /reserve/);
});

test('only a capstone can cover a friendly wall; reserve placement cannot cover an opposing wall or any cap', () => {
  const s = normalizeSettings({
    ...open,
    sides: { W: { caps: 2, placeOnOwnStacks: 'any' } },
    tps: '1,x4/1,x4/1,x4/1,x4/21S,2S,1C,2C,x 1 2',
  });
  const before = initialState(s);
  for (const kind of ['F', 'S', 'C'] as const) {
    if (kind !== 'C') assert.throws(() => applyAction(before, s, place(0, 0, kind)), /occupied/);
    for (const x of [1, 2, 3]) assert.throws(() => applyAction(before, s, place(x, 0, kind)), /occupied/);
  }
  const next = applyAction(before, s, place(0, 0, 'C'));
  assert.deepEqual(next.board['0,0'], [piece('B'), piece('W'), piece('W', 'C')]);
  assert.deepEqual(before.board['0,0'], [piece('B'), piece('W', 'S')]);
  assert.deepEqual(next.reserves!.W, { stones: before.reserves!.W.stones, caps: 0 });
  assert.deepEqual(next.result, { winner: 'W', reason: 'road' });
  assert.deepEqual(initialState({ ...s, tps: formatTPS(next, s) }).board, next.board);
});

test('the setting chooses which pieces may be placed on a controlled stack', () => {
  const cases = [
    ['off', ''],
    ['any', 'FSC'],
    ['flat-or-cap', 'FC'],
    ['flat', 'F'],
  ] as const;
  for (const [placeOnOwnStacks, allowed] of cases) {
    const s = normalizeSettings({
      ...open,
      sides: { W: { caps: 2, placeOnOwnStacks } },
      tps: 'x5/x5/x5/x5/1,21S,2S,1C,2C 1 2',
    });
    const before = initialState(s);
    for (const kind of ['F', 'S', 'C'] as const) {
      if (allowed.includes(kind)) assert.doesNotThrow(() => applyAction(before, s, place(0, 0, kind)));
      else assert.throws(() => applyAction(before, s, place(0, 0, kind)), /occupied/);
      if (kind === 'C' && allowed.includes(kind)) assert.doesNotThrow(() => applyAction(before, s, place(1, 0, kind)));
      else assert.throws(() => applyAction(before, s, place(1, 0, kind)), /occupied/);
      for (const x of [2, 3, 4]) assert.throws(() => applyAction(before, s, place(x, 0, kind)), /occupied/);
    }
  }
});

test('swap tests stack ownership and permissions for the actor, but still uses the opposing flat', () => {
  const s = normalizeSettings({ opening: 'swap', sides: { B: { placeOnOwnStacks: 'any' } } });
  const white = applyAction(initialState(s), s, place(2, 2)); // A black-controlled square.
  assert.throws(() => applyAction(white, s, place(2, 2, 'C')), /opening/);
  const black = applyAction(white, s, place(2, 2));
  assert.deepEqual(black.board['2,2'], [piece('B'), piece('W')]);
  assert.equal(black.swap, undefined);
  assert.deepEqual(black.reserves, { W: { stones: 20, caps: 1 }, B: { stones: 20, caps: 1 } });
  assert.throws(() => applyAction(black, s, place(2, 2)), /occupied/); // White controls it now but lacks the setting.
});

test('pie changes seats outside the engine and does not consume the next board move', () => {
  const { s, after } = playOpening('pie');
  const action: Action = { type: 'pie' };
  assert.throws(() => applyAction(after, s, action, 'W'), /turn/);
  const swapped = applyAction(after, s, action, 'B');
  assert.deepEqual(swapped.board, after.board);
  assert.equal(swapped.ply, 1);
  assert.equal(swapped.turn, 'B');
  assert.throws(() => applyAction(swapped, s, action, 'B'), /pie/);
  assert.equal(applyAction(swapped, s, place(1, 1)).turn, 'W');
});

test('alternating, doubled and Thue-Morse orders advance without consuming deferred turns', () => {
  const cases = [
    ['alternating', 'WBWBWBWBW'],
    ['doubled', 'WBBWWBBWW'],
    ['thue-morse', 'WBBWBWWBB'],
  ] as const;
  for (const [order, sequence] of cases) {
    const settings = normalizeSettings({ ...open, order });
    const start = initialState(settings);
    assert.equal(applyAction(start, settings, place(0, 0), 'W', { deferTurn: true }).turn, 'W');
    let state = start;
    let turns = state.turn as string;
    for (let i = 0; i < 8; i++) {
      state = applyAction(state, settings, place(i % 4, Math.floor(i / 4)));
      turns += state.turn;
    }
    assert.equal(turns, sequence, order);
  }
});

test('spreads move a top slice bottom first and flatten only with a lone final capstone', () => {
  const s = normalizeSettings({ ...open, sides: { W: { carry: 2, walls: false } } });
  const state = active(s, { '0,0': [piece('B'), piece('W'), piece('W', 'C')], '2,0': [piece('B', 'S')] });
  assert.throws(() => applyAction(state, s, spread(p(0, 0), [1, 0, 2], [2, 0, 1])), /carry/);
  assert.throws(() => applyAction(state, s, spread(p(0, 0), [2, 0, 1])), /drop/);
  assert.throws(() => applyAction(state, s, spread(p(0, 0), [1, 0, 0])), /positive/);
  assert.throws(() => applyAction(state, s, place(1, 1, 'S')), /Walls/);
  const next = applyAction(state, s, spread(p(0, 0), [1, 0, 1], [2, 0, 1]));
  assert.deepEqual(next.board, {
    '0,0': [piece('B')],
    '1,0': [piece('W')],
    '2,0': [piece('B'), piece('W', 'C')],
  });
  assert.deepEqual(next.last, [p(0, 0), p(1, 0), p(2, 0)]);
  assert.deepEqual(state.board['2,0'], [piece('B', 'S')]);

  const blocked = active(s, { '0,0': [piece('W'), piece('W', 'C')], '1,0': [piece('B', 'S')] });
  assert.throws(() => applyAction(blocked, s, spread(p(0, 0), [1, 0, 2])), /drop/);
  assert.deepEqual(applyAction(blocked, s, spread(p(0, 0), [1, 0, 1])).board['1,0'], [piece('B'), piece('W', 'C')]);
});

test('snak direction and revisits distinguish all five modes', () => {
  const cases = [
    ['off', false, false, false],
    ['full', true, true, true],
    ['snake', true, false, true],
    ['unique', true, false, false],
    ['stutterstep', false, true, false],
  ] as const;
  const turn = spread(p(1, 1), [2, 1, 1], [2, 2, 1]);
  const reverse = spread(p(1, 1), [2, 1, 1], [1, 1, 1]);
  const loop = spread(p(1, 1), [2, 1, 1], [2, 2, 1], [1, 2, 1], [1, 1, 1]);
  for (const [snak, ...expected] of cases) {
    const settings = normalizeSettings({ ...open, sides: { W: { snak } } });
    const start = active(settings, { '1,1': Array.from({ length: 4 }, () => piece('W')) });
    for (const [i, action] of [turn, reverse, loop].entries()) {
      if (expected[i]) assert.doesNotThrow(() => applyAction(start, settings, action), `${snak}/${i}`);
      else assert.throws(() => applyAction(start, settings, action), /drop/, `${snak}/${i}`);
    }
  }
});

test('wraps spreads and deduplicates normalized impacted squares and action bans', () => {
  const settings = normalizeSettings({ ...open, size: 3, torus: true, sides: { W: { duck: true } } });
  const start = active(settings, { '0,1': [piece('W'), piece('W'), piece('W')] });
  const action = { ...spread(p(0, 1), [-1, 1, 1], [-2, 1, 1], [-3, 1, 1]), duck: p(4, 2) };
  const canonical = { ...spread(p(0, 1), [2, 1, 1], [1, 1, 1], [0, 1, 1]), duck: p(1, 2) };
  assert.deepEqual(impacted(action, settings), ['0,1', '2,1', '1,1', '1,2']);
  assert.equal(actionId(action, settings), actionId(canonical, settings));
  const next = applyAction(start, settings, action);
  assert.deepEqual(next.duck, p(1, 2));
  assert.equal(next.result?.winner, 'W');
});

test('void drops outside and into holes can be lost or returned to each piece owner', () => {
  const s = normalizeSettings({ ...open, holes: ['b1'], sides: { W: { snak: 'full', void: 'return' } } });
  const start = active(s, { '0,0': [piece('B'), piece('W'), piece('W', 'C')] });
  const action = spread(p(0, 0), [-1, 0, 1], [0, 0, 1], [1, 0, 1]);
  assert.throws(() => applyAction(start, s, action), /drop/);
  s.sides.W.voidCaps = true;
  const returned = applyAction(start, s, action);
  assert.deepEqual(returned.board, { '0,0': [piece('W')] });
  assert.equal(returned.reserves!.B.stones, start.reserves!.B.stones + 1);
  assert.equal(returned.reserves!.W.caps, start.reserves!.W.caps + 1);
  s.sides.W.void = 'remove';
  assert.deepEqual(applyAction(start, s, action).reserves, start.reserves);
  s.sides.W.void = 'off';
  assert.throws(() => applyAction(start, s, action), /drop/);
});

test('duck must move to an empty different square and totally blocks a spread', () => {
  const s = normalizeSettings({ ...open, sides: { W: { duck: true } } });
  const start = { ...active(s, { '0,0': [piece('W', 'C')] }), duck: p(1, 0) };
  assert.throws(() => applyAction(start, s, spread(p(0, 0), [1, 0, 1])), /drop/);
  assert.throws(() => applyAction(start, s, place(1, 0)), /square/);
  assert.throws(() => applyAction(start, s, place(0, 1)), /duck/);
  assert.throws(() => applyAction(start, s, { ...place(0, 1), duck: p(1, 0) }), /empty/);
  const moved = applyAction(start, s, { ...spread(p(0, 0), [0, 1, 1]), duck: p(0, 0) });
  assert.deepEqual(moved.duck, p(0, 0));
  const kung = normalizeSettings({ order: 'kung-fu', sides: { W: { duck: true } } });
  assert.deepEqual(applyAction(start, kung, spread(p(0, 0), [0, 1, 1])).duck, p(1, 0));
  assert.throws(() => applyAction(start, kung, place(0, 1)), /duck/);
});

test('doubled and Thue-Morse move the duck exactly when a run hands over to the other color', () => {
  const moves = [
    place(0, 0),
    place(1, 0),
    spread(p(1, 0), [2, 0, 1]),
    spread(p(0, 0), [0, 1, 1]),
    place(3, 0),
    place(4, 0),
    place(1, 1),
  ];
  for (const [order, turns] of [
    ['doubled', 'WBBWWBBW'],
    ['thue-morse', 'WBBWBWWB'],
  ] as const) {
    const s = normalizeSettings({ ...open, order, sides: { W: { duck: true }, B: { duck: true } } });
    let state = initialState(s);
    for (const [i, move] of moves.entries()) {
      const handoff = turns[i] !== turns[i + 1];
      const duck = p(i % 5, 4);
      const withDuck = { ...move, duck };
      assert.throws(() => applyAction(state, s, handoff ? move : withDuck), /duck/, `${order} ply ${i}`);
      const next = applyAction(state, s, handoff ? withDuck : move);
      assert.deepEqual(next.duck, handoff ? duck : state.duck);
      assert.equal(next.duckBy, handoff ? state.turn : state.duckBy);
      assert.equal(next.turn, turns[i + 1]);
      state = next;
    }
  }
});

test('flat outcomes include komi and honor asymmetric termination triggers', () => {
  const s = normalizeSettings({
    ...open,
    size: 3,
    komi: 0.5,
    sides: {
      W: { stones: 1, flatOut: false, fill: false },
      B: { stones: 1 },
    },
  });
  const white = applyAction(initialState(s), s, place(0, 0));
  assert.equal(white.result, undefined);
  const black = applyAction(white, s, place(1, 0));
  assert.deepEqual(flatCount(black, s), { W: 1, B: 1.5 });
  assert.deepEqual(black.result, { winner: 'B', reason: 'flat-out' });
  assert.throws(() => applyAction(black, s, place(2, 0)), /ended/);
  const almostFull = normalizeSettings({
    ...open,
    size: 3,
    komi: 1,
    holes: ['b1', 'c1', 'a2', 'b2', 'c2', 'a3', 'b3'],
    sides: { W: { duck: true } },
  });
  const before = { ...initialState(almostFull), duck: p(2, 2) };
  const fill = applyAction(before, almostFull, place(0, 0));
  assert.deepEqual(fill.result, { winner: null, reason: 'fill' });
});

test('deferEnd leaves a decisive state available for round-level adjudication', () => {
  const s = normalizeSettings({ size: 3, order: 'simultak' });
  const start = active(s, { '0,0': [piece('W')], '1,0': [piece('W')] });
  const pending = applyAction(start, s, place(2, 0), 'W', { deferEnd: true });
  assert.equal(pending.result, undefined);
  assert.equal(pending.turn, start.turn);
  assert.deepEqual(finish(pending, s, 'W').result, { winner: 'W', reason: 'road' });
});

test('road priority, crossroads, and genuine noncontractible torus cycles', () => {
  const s = defaultSettings(5);
  const board = Object.fromEntries(Array.from({ length: 5 }, (_, x) => [`${x},1`, [piece('W', x === 4 ? 'C' : 'F')]]));
  for (let x = 0; x < 5; x++) board[`${x},2`] = [piece('B')];
  const both = active(s, board);
  assert.equal(finish(both, s, 'W').result?.winner, 'W');
  assert.equal(finish(both, s, 'B').result?.winner, 'B');
  const blackOnly = active(s, Object.fromEntries(Object.entries(board).filter(([k]) => k.endsWith(',2'))));
  assert.equal(finish(blackOnly, s, 'W').result?.winner, 'B');
  s.sides.W.road = 'crossroads';
  assert.equal(finish(blackOnly, s, 'W').result?.winner, 'W');
  s.sides.W.road = 'off';
  s.sides.B.road = 'off';
  assert.equal(finish(both, s, 'W').result, undefined);
  const t = normalizeSettings({ torus: true, size: 5 });
  const seam = active(t, { '0,0': [piece('W')], '4,0': [piece('W')], '0,1': [piece('W')], '4,1': [piece('W')] });
  assert.equal(hasRoad(seam, t, 'W'), false, 'a contractible square spanning the seam is not a winding road');
  const staircase = active(
    t,
    Object.fromEntries(
      Array.from({ length: 5 }, (_, i) => [
        [`${i},${i}`, [piece('W')]],
        [`${(i + 1) % 5},${i}`, [piece('W')]],
      ]).flat(),
    ),
  );
  assert.equal(hasRoad(staircase, t, 'W'), true, 'a road can wind in both axes');
  t.holes.push('4,4');
  assert.equal(hasRoad(staircase, t, 'W'), false);
});

test('free fog probing makes hidden placement failures free instead of spending the turn', () => {
  const normalized = normalizeSettings({ sides: { W: { fog: true }, B: { fog: false } } });
  assert.equal(normalized.sides.W.fog, 'on');
  assert.equal(normalized.sides.B.fog, 'off');
  assert.equal(normalizeSettings({ sides: { W: { fog: 'free' } } }).sides.W.fog, 'free');
  assert.throws(() => normalizeSettings({ sides: { W: { fog: 'sometimes' } } }), /fog/i);

  const s = normalizeSettings({ ...open, sides: { W: { fog: 'free' } } });
  const state = active(s, { '0,0': [piece('W')], '4,4': [piece('B', 'S')] });
  assert.equal(visibleSquares(state, s, 'W').has('4,4'), false);
  assert.throws(() => applyAction(state, s, place(4, 4, 'C')), /occupied/);
  assert.throws(() => applyAction(state, s, place(4, 4)), /occupied/);
  // The refused probe did not spend anything: a real placement still works.
  const placed = applyAction(state, s, place(1, 0));
  assert.deepEqual(placed.board['1,0'], [piece('W')]);
  assert.equal(placed.reserves!.W.stones, state.reserves!.W.stones - 1);
  assert.equal(placed.turn, 'B');
  // A successful placement into an empty fogged square is still a normal move.
  const blind = applyAction(state, s, place(2, 2));
  assert.deepEqual(blind.board['2,2'], [piece('W')]);
  assert.equal(blind.turn, 'B');
  // A hidden duck and a hidden stack refuse with the same message in every strict mode.
  const duckS = normalizeSettings({ ...open, sides: { W: { fog: 'free', duck: true } } });
  const duckState = { ...active(duckS, { '0,0': [piece('W')], '4,4': [piece('B', 'S')] }), duck: p(2, 2) };
  assert.equal(duckKnown(duckState, duckS, 'W'), false);
  assert.equal(visibleSquares(duckState, duckS, 'W').has('4,4'), false);
  const message = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return (error as Error).message;
    }
    return '';
  };
  assert.equal(
    message(() => applyAction(duckState, duckS, place(2, 2))),
    'Square is occupied',
  );
  assert.equal(
    message(() => applyAction(duckState, duckS, place(4, 4))),
    'Square is occupied',
  );
  assert.equal(
    message(() => applyAction(duckState, duckS, place(2, 2), 'W', { strictFog: true })),
    'Square is occupied',
  );
  assert.equal(
    message(() => applyAction(duckState, duckS, place(4, 4), 'W', { strictFog: true })),
    'Square is occupied',
  );
  // Public placement errors also match, so neither kind of hidden failure leaks through an earlier check.
  const noWalls = normalizeSettings({ ...open, sides: { W: { fog: 'free', duck: true, walls: false } } });
  const wallState = { ...active(noWalls, { '0,0': [piece('W')], '4,4': [piece('B', 'S')] }), duck: p(2, 2) };
  assert.equal(
    message(() => applyAction(wallState, noWalls, place(2, 2, 'S'))),
    'Walls are disabled',
  );
  assert.equal(
    message(() => applyAction(wallState, noWalls, place(4, 4, 'S'))),
    'Walls are disabled',
  );
});

test('fog visibility follows reachable drops and failed hidden placements are forfeits', () => {
  const s = normalizeSettings({
    ...open,
    sides: { W: { fog: true, duck: true, snak: 'unique', placeOnOwnStacks: 'any' } },
  });
  const state = {
    ...active(s, {
      '0,0': [piece('B'), piece('W')],
      '0,1': [piece('B', 'S')],
      '1,0': [piece('B')],
      '4,4': [piece('B')],
    }),
    duck: p(2, 0),
  };
  // The duck's square is seen, but the duck blocks the way beyond it.
  assert.deepEqual([...visibleSquares(state, s, 'W')].sort(), ['0,0', '1,0', '1,1', '2,0']);
  assert.equal(visibleSquares(state, s, 'B').size, 25);
  const failed = applyAction(state, s, place(4, 4));
  assert.equal(failed.turn, 'B');
  assert.equal(failed.ply, state.ply + 1);
  assert.deepEqual(failed.board, state.board);
  assert.deepEqual(failed.duck, state.duck);
  assert.deepEqual(failed.reserves, state.reserves);
  assert.deepEqual(failed.last, []);
  assert.throws(() => applyAction(state, s, place(4, 4), 'W', { strictFog: true }), /occupied/);
  assert.throws(() => applyAction(state, s, place(1, 0)), /occupied/);
  assert.throws(() => applyAction(state, s, { ...place(0, 0), duck: p(0, 0) }), /empty/);
  const stacked = applyAction(state, s, { ...place(0, 0), duck: p(1, 1) });
  assert.deepEqual(stacked.board['0,0'], [piece('B'), piece('W'), piece('W')]);
  assert.deepEqual(stacked.duck, p(1, 1));
});

test('fog hides the duck unless its square is seen or the player moved it there', () => {
  const s = normalizeSettings({ ...open, sides: { W: { fog: true, duck: true } } });
  const state = { ...active(s, { '0,0': [piece('W')], '4,4': [piece('B')] }), duck: p(2, 2) };
  assert.equal(duckKnown(state, s, 'W'), false);
  assert.equal(duckKnown(state, s, 'B'), true);
  // Placing onto the unseen duck is a blind probe: the turn is spent and nothing moves.
  const probe = applyAction(state, s, { ...place(2, 2), duck: p(3, 3) });
  assert.equal(probe.turn, 'B');
  assert.deepEqual(probe.board, state.board);
  assert.deepEqual(probe.duck, p(2, 2));
  // A hidden duck must refuse exactly like a hidden stack so probing cannot tell them apart.
  assert.throws(() => applyAction(state, s, place(2, 2), 'W', { strictFog: true }), /Square is occupied/);
  const hiddenDuck = applyAction(state, s, { ...place(2, 2), duck: p(3, 3) });
  assert.equal(hiddenDuck.turn, 'B'); // Non-strict blind probes still spend the turn.
  assert.deepEqual(hiddenDuck.board, state.board);
  assert.deepEqual(hiddenDuck.duck, state.duck);
  const moved = applyAction(state, s, { ...place(0, 4), duck: p(2, 3) });
  assert.equal(moved.duckBy, 'W');
  assert.equal(duckKnown(moved, s, 'W'), true);
  assert.throws(() => applyAction({ ...moved, turn: 'W' }, s, { ...place(2, 3), duck: p(3, 3) }), /Cannot place/);
  const near = { ...state, board: { ...state.board, '2,1': [piece('W')] } };
  assert.equal(duckKnown(near, s, 'W'), true);
  assert.throws(() => applyAction(near, s, { ...place(2, 2), duck: p(3, 3) }), /Cannot place/);
});

test('legal spread steps validate partial routes against the board after earlier drops', () => {
  const s = normalizeSettings({ ...open, sides: { W: { snak: 'stutterstep' } } });
  const from = p(0, 0);
  const start = active(s, { '0,0': [piece('W'), piece('W', 'C')], '2,0': [piece('B', 'S')], '0,1': [piece('B', 'C')] });
  assert.deepEqual(legalSpreadSteps(start, s, from, 2), [
    { at: p(1, 0), count: 1 },
    { at: p(1, 0), count: 2 },
  ]);
  assert.deepEqual(legalSpreadSteps(start, s, from, 2, [{ at: p(1, 0), count: 1 }]), [
    { at: p(2, 0), count: 1 },
    { at: p(0, 0), count: 1 },
  ]);
  assert.deepEqual(legalSpreadSteps(start, s, from, 2, [{ at: p(0, 1), count: 1 }]), []);
});

test('fogged squares cannot be spread into, while void squares remain legal', () => {
  const s = normalizeSettings({ ...open, holes: ['b1'], sides: { W: { fog: true, void: 'return', voidCaps: false } } });
  const hidden = active(s, { '0,0': [piece('W'), piece('W')], '0,1': [piece('B', 'S')], '2,0': [piece('B', 'S')] });
  const seen = visibleSquares(hidden, s, 'W');
  assert.equal(seen.has('0,1'), false);
  assert.equal(seen.has('2,0'), false);
  // Client only sees the masked board where fogged blockers are absent.
  const masked = active(s, { '0,0': [piece('W'), piece('W')] });
  const steps = legalSpreadSteps(masked, s, p(0, 0), 2, [], 'W', seen);
  assert.equal(
    steps.some(step => step.at.x === 0 && step.at.y === 1),
    false,
  );
  // Dropping into the void hole b1 is still allowed when dropping both stones there,
  // but leaving 1 stone to continue onto fogged c1 is impossible.
  assert.deepEqual(
    steps.filter(step => step.at.x === 1 && step.at.y === 0),
    [{ at: p(1, 0), count: 2 }],
  );
  assert.throws(
    () => applyAction(masked, s, spread(p(0, 0), [0, 1, 1]), 'W', { visible: seen }),
    /Illegal spread drop/,
  );
});

test('simultak exhaustion checks exact bans including duck choices and normalized coordinates', () => {
  const s = normalizeSettings({
    size: 3,
    torus: true,
    order: 'simultak',
    holes: ['b1', 'c1', 'a2', 'b2', 'c2', 'a3'],
    sides: { W: { duck: true, walls: false } },
  });
  const state = { ...initialState(s), duck: p(2, 2) };
  const ban1 = { ...place(3, 0), duck: p(1, 2) };
  const ban2 = { ...place(1, 2), duck: p(0, 0) };
  assert.equal(hasLegalAction(state, s, 'W'), true);
  assert.equal(hasLegalAction(state, s, 'W', [ban1]), true);
  assert.equal(hasLegalAction(state, s, 'W', [ban1, ban2]), false);
  assert.equal(applyAction(state, s, { type: 'pass' }, 'B').turn, 'W');
  assert.throws(() => applyAction(initialState(defaultSettings()), defaultSettings(), { type: 'pass' }), /pass/);
});

test('simultak exhaustion counts placing on the only occupied square, unless the move is banned', () => {
  const s = normalizeSettings({
    size: 3,
    order: 'simultak',
    holes: ['b1', 'c1', 'a2', 'b2', 'c2', 'a3', 'b3', 'c3'],
    sides: { W: { placeOnOwnStacks: 'any', walls: false, fill: false } },
    tps: 'x3/x3/1,x2 1 2',
  });
  const state = initialState(s);
  assert.equal(hasLegalAction(state, s, 'W'), true);
  assert.equal(hasLegalAction(state, s, 'W', [place(0, 0)]), false);
  assert.equal(hasLegalAction(state, s, 'B'), false);
});

test('exhaustion considers spreads when no placements are possible', () => {
  const s = normalizeSettings({
    size: 3,
    order: 'simultak',
    holes: ['c1', 'a2', 'b2', 'c2', 'a3', 'b3', 'c3'],
    sides: { W: { stones: 0, flatOut: false } },
  });
  const state = active(s, { '0,0': [piece('W')] });
  const only = spread(p(0, 0), [1, 0, 1]);
  assert.equal(hasLegalAction(state, s, 'W'), true);
  assert.equal(hasLegalAction(state, s, 'W', [only]), false);
});

test('a void spread never goes further than one square off the board', () => {
  const s = normalizeSettings({ ...open, sides: { W: { snak: 'full', void: 'return' } } });
  const start = active(s, { '0,0': [piece('W'), piece('W'), piece('W')] });
  assert.equal(inVoidRing(p(-1, 5), 5), true);
  assert.equal(inVoidRing(p(-2, 0), 5), false);
  assert.equal(inVoidRing(p(0, 6), 5), false);
  assert.throws(() => applyAction(start, s, spread(p(0, 0), [-1, 0, 1], [-2, 0, 2])), /drop/);
  const steps = legalSpreadSteps(start, s, p(0, 0), 3, [{ at: p(-1, 0), count: 1 }]);
  assert.equal(
    steps.some(step => step.at.x < -1),
    false,
  );
  assert.equal(
    steps.some(step => step.at.x === -1 && step.at.y === 1),
    true,
  );
  const along = applyAction(start, s, spread(p(0, 0), [-1, 0, 1], [-1, 1, 1], [0, 1, 1]));
  assert.deepEqual(along.board, { '0,1': [piece('W')] });
  assert.equal(along.reserves!.W.stones, start.reserves!.W.stones + 2);
});

test('turnless orders keep the swap opening and reject the other openings', () => {
  for (const order of ['simultak', 'kung-fu']) {
    assert.throws(() => normalizeSettings({ order, opening: 'double' }), /swap opening or none/);
    assert.throws(() => normalizeSettings({ order, opening: 'pie' }), /swap opening or none/);
    assert.equal(normalizeSettings({ order, opening: 'swap' }).opening, 'swap');
    assert.equal(normalizeSettings({ order, opening: 'none' }).opening, 'none');
  }
  const s = normalizeSettings({ order: 'simultak', opening: 'swap' });
  const start = initialState(s);
  assert.equal(swapPending(start, s, 'W') && swapPending(start, s, 'B'), true);
  assert.throws(() => applyAction(start, s, place(0, 0, 'S'), 'W'), /flat/);
  const first = applyAction(start, s, place(0, 0), 'W');
  assert.deepEqual(first.board['0,0'], [piece('B')]);
  assert.equal(swapPending(first, s, 'W'), false);
  assert.throws(() => applyAction(first, s, spread(p(0, 0), [1, 0, 1]), 'B'), /placement/);
  const second = applyAction(first, s, place(1, 0), 'B');
  assert.deepEqual(second.board['1,0'], [piece('W')]);
  assert.deepEqual(
    [second.reserves!.W.stones, second.reserves!.B.stones],
    [start.reserves!.W.stones - 1, start.reserves!.B.stones - 1],
  );
  assert.equal(swapPending(second, s, 'W') || swapPending(second, s, 'B'), false);
  assert.deepEqual(applyAction(second, s, place(2, 0, 'S'), 'W').board['2,0'], [piece('W', 'S')]);
});

test('failed fog probes during swap or Danish openings do not clear the opening obligation', () => {
  const s = normalizeSettings({
    opening: 'swap',
    sides: { W: { fog: true, duck: true }, B: { fog: true, duck: true } },
  });
  const afterWhite = applyAction(initialState(s), s, { ...place(0, 0), duck: p(2, 2) });
  assert.deepEqual(afterWhite.swap, ['B']);
  // Black blindly probes the hidden duck on c3: turn is forfeited, but Black still owes White's flat.
  const failed = applyAction(afterWhite, s, { ...place(2, 2), duck: p(3, 3) });
  assert.equal(failed.turn, 'W');
  assert.deepEqual(failed.swap, ['B']);
  assert.equal(swapPending(failed, s, 'B'), true);
  assert.equal(swapPending(failed, s, 'W'), false);
  const afterWhite2 = applyAction(failed, s, { ...place(1, 1, 'S'), duck: p(3, 3) });
  assert.throws(() => applyAction(afterWhite2, s, { ...place(4, 4, 'S'), duck: p(4, 3) }), /opening/i);
  const settled = applyAction(afterWhite2, s, { ...place(4, 4), duck: p(4, 3) });
  assert.deepEqual(settled.board['4,4'], [piece('W')]);
  assert.equal(settled.swap, undefined);

  const danish = normalizeSettings({ opening: 'danish', tps: 'x5/x5/x2,D,x2/x5/x5 1 1', sides: { W: { fog: true } } });
  const danishMiss = applyAction(initialState(danish), danish, place(2, 2));
  assert.deepEqual(danishMiss.swap, ['W']);
  const afterB = applyAction(danishMiss, danish, place(4, 4));
  const placed = applyAction(afterB, danish, place(0, 0));
  assert.deepEqual(placed.board['0,0'], [piece('B'), piece('W')]);
  assert.equal(placed.swap, undefined);
});

test('settleFlights and formatTPS round-trip stacks, duck, swap debt, wall crushes and void returns', () => {
  const s = normalizeSettings({
    size: 5,
    opening: 'swap',
    holes: ['c3'],
    sides: { W: { duck: true, void: 'return', voidCaps: true }, B: { duck: true } },
  });
  const start = initialState(s);
  const s1 = applyAction(start, s, { ...place(0, 0), duck: p(4, 4) });
  const tps1 = formatTPS(s1, s);
  const reparsed1 = initialState({ ...s, tps: tps1 });
  assert.deepEqual(reparsed1.board, s1.board);
  assert.deepEqual(reparsed1.duck, s1.duck);
  assert.deepEqual(reparsed1.swap, ['B']);

  // Airborne flights land in arrival then White-first priority, crushing walls and returning void drops.
  const mid = {
    ...active(s, { '1,0': [piece('B', 'S')] }),
    reserves: { W: { stones: 18, caps: 0 }, B: { stones: 20, caps: 1 } },
  };
  const flights = [
    { actor: 'B' as const, from: p(1, 1), to: p(1, 0), depart: 100, arrive: 300, pieces: [piece('B')] },
    { actor: 'W' as const, from: p(0, 0), to: p(1, 0), depart: 100, arrive: 200, pieces: [piece('W', 'C')] },
    { actor: 'W' as const, from: p(2, 1), to: p(2, 2), depart: 100, arrive: 250, pieces: [piece('W')] }, // into hole c3 -> returned
  ];
  // Wait: W's capstone arrives at 200 (flattening B's wall to [BF, WC]); B's flat at 300 lands on [BF, WC] in emergency settle.
  const settled = settleFlights(mid, s, flights);
  assert.deepEqual(settled.board['1,0'], [piece('B'), piece('W', 'C'), piece('B')]);
  assert.equal(settled.reserves!.W.stones, 19);
  const tpsMid = formatTPS(mid, s, [flights[1], flights[2]]);
  const roundTrip = initialState({ ...s, tps: tpsMid });
  assert.deepEqual(roundTrip.board['1,0'], [piece('B'), piece('W', 'C')]);
});

test('split torus applies per player to spreads, roads, crossroads, fog visibility, and bans', () => {
  const s = normalizeSettings({
    ...open,
    size: 4,
    sides: { W: { torus: true, fog: true, road: 'crossroads' }, B: { torus: false, fog: true, road: 'on' } },
  });
  const wrapBoard = active(s, { '0,0': [piece('W')], '0,2': [piece('B')] });
  // White wraps around the board seam; Black cannot.
  assert.equal(
    legalSpreadSteps(wrapBoard, s, p(0, 0), 1, [], 'W').some(d => d.at.x === 3 && d.at.y === 0),
    true,
  );
  assert.equal(
    legalSpreadSteps(wrapBoard, s, p(0, 2), 1, [], 'B').some(d => d.at.x === 3 && d.at.y === 2),
    false,
  );
  assert.doesNotThrow(() => applyAction(wrapBoard, s, spread(p(0, 0), [3, 0, 1]), 'W'));
  assert.throws(() => applyAction({ ...wrapBoard, turn: 'B' }, s, spread(p(0, 2), [3, 2, 1]), 'B'), /drop/);

  // Fog visibility wraps across edges only for White.
  assert.deepEqual([...visibleSquares(wrapBoard, s, 'W')].sort(), ['0,0', '0,1', '0,3', '1,0', '3,0']);
  assert.deepEqual([...visibleSquares(wrapBoard, s, 'B')].sort(), ['0,1', '0,2', '0,3', '1,2']);

  // Coordinate normalization in impacted/actionId/hasLegalAction respects each player's torus rule.
  assert.deepEqual(impacted(place(4, 1), s, 'W'), ['0,1']);
  assert.deepEqual(impacted(place(4, 1), s, 'B'), ['4,1']);
  assert.equal(actionId(place(4, 1), s, 'W'), actionId(place(0, 1), s, 'W'));
  assert.notEqual(actionId(place(4, 1), s, 'B'), actionId(place(0, 1), s, 'B'));

  // An S-shaped path spanning x=0..3 without closing a torus loop is a planar road for B, not a torus road for W.
  const whiteSpan = active(s, {
    '0,0': [piece('W')],
    '1,0': [piece('W')],
    '1,1': [piece('W')],
    '2,1': [piece('W')],
    '3,1': [piece('W')],
  });
  assert.equal(hasRoad(whiteSpan, s, 'W'), false);
  const blackSpan = active(s, {
    '0,0': [piece('B')],
    '1,0': [piece('B')],
    '1,1': [piece('B')],
    '2,1': [piece('B')],
    '3,1': [piece('B')],
  });
  assert.equal(hasRoad(blackSpan, s, 'B'), true);
  // White has crossroads, so completing Black's planar road wins for White.
  assert.deepEqual(finish(blackSpan, s, 'W').result, { winner: 'W', reason: 'road' });
});

test('tpsBoardSize reads a square TPS diagram and ignores incomplete text', () => {
  assert.equal(tpsBoardSize('x5/x5/x5/x5/x5 1 1'), 5);
  assert.equal(tpsBoardSize('[TPS "21C,x,2S/D,x2/x,1,x 2 7"]'), 3);
  assert.equal(
    tpsBoardSize('x,2,x,1,2,x/x2,2S,211,x,2/2,12C,x,1,D,x/1,1,121C,1221,x,2/x,2,1S,1,1,1/x,2,x2,2,x 2 17'),
    6,
  );
  assert.equal(tpsBoardSize('x9/x9/x9/x9/x9/x9/x9/x9/x9 1 1'), 9);
  assert.equal(tpsBoardSize(''), undefined);
  assert.equal(tpsBoardSize('x5/x5/x5'), undefined);
  assert.equal(tpsBoardSize('x6/x6/x6/x6/x6/x'), undefined);
  assert.equal(tpsBoardSize('x2/x2'), undefined);
  assert.equal(tpsBoardSize('x5/x5/x5/x5/x5/x5/x5/x5/x5/x5 1 1'), undefined);
});
