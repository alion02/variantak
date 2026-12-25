import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cancelKungFu, createKungFu, kungFuAt, kungFuView, runKungFu, submitKungFu } from '../kungfu.js';
import type { Action, Kind, Settings } from '../rules.js';
import { defaultSettings, initialState, settleFlights } from '../rules.js';

const flatAt = (x: number, kind: Kind = 'F', y = 0): Action => ({ type: 'place', at: { x, y }, kind });
const spread = (x: number, ...drops: number[]): Action => ({
  type: 'spread',
  from: { x, y: 0 },
  drops: drops.map(at => ({ at: { x: at, y: 0 }, count: 1 })),
});
function settings(tps = ''): Settings {
  const s = defaultSettings(5);
  s.order = 'kung-fu';
  s.opening = 'none';
  s.tps = tps;
  for (const side of Object.values(s.sides)) {
    side.travelMs = 100;
    side.placementMs = 350;
    side.movementMs = 200;
    side.fill = side.flatOut = false;
    side.road = 'off';
  }
  return s;
}

test('countdown and equal-time placements resolve White first without charging the loser', () => {
  const s = settings();
  s.sides.B.fog = 'on';
  const run = createKungFu(1000);
  let state = initialState(s);
  submitKungFu(run, state, s, flatAt(0), 'B', 1400);
  submitKungFu(run, state, s, flatAt(0), 'W', 1500);
  assert.equal(kungFuAt(run), 4000);
  assert.deepEqual(runKungFu(run, state, s, 3999), []);
  const events = runKungFu(run, state, s, 4000);
  assert.deepEqual(
    events.map(e => e.actor),
    ['W'],
  );
  state = events[0].state;
  assert.equal(run.placements.B, undefined);
  assert.equal(run.placements.W, 4350);
  assert.equal(run.squares['0,0'], 4200);
  submitKungFu(run, state, s, flatAt(1), 'B', 4010);
  submitKungFu(run, state, s, flatAt(2), 'W', 4010);
  assert.equal(kungFuAt(run), 4010);
  state = runKungFu(run, state, s, 4010)[0].state;
  assert.equal(state.board['1,0'][0].color, 'B');
  assert.equal(kungFuAt(run), 4350);
});

test('one leg is published at a time; reservations permit a flat but reject a blocker', () => {
  const s = settings('x5/x5/x5/x5/11C,x4 1 2');
  s.sides.B.caps = 2;
  const run = createKungFu(1000);
  let state = initialState(s);
  submitKungFu(run, state, s, spread(0, 1, 2), 'W', 4000);
  state = runKungFu(run, state, s, 4000)[0].state;
  assert.equal(state.board['0,0'], undefined);
  // The whole stack left, so there is nothing on the origin to cool down.
  assert.equal(run.squares['0,0'], undefined);
  // Fog shows a leg that leaves or enters a seen square; a viewer's own hands always stay in sight.
  assert.deepEqual(kungFuView(run, new Set(['3,3']), 'B').flights, []);
  assert.equal(kungFuView(run, new Set(['0,0']), 'B').flights.length, 1);
  assert.equal(kungFuView(run, new Set(['1,0']), 'B').flights.length, 1);
  assert.equal(kungFuView(run, new Set(), 'W').flights.length, 1);
  const [flight] = kungFuView(run, new Set(['1,0']), 'B').flights;
  assert.deepEqual(Object.keys(flight).sort(), ['actor', 'arrive', 'depart', 'from', 'pieces', 'to']);
  assert.deepEqual(flight.to, { x: 1, y: 0 });
  assert.equal(flight.arrive, 4100);
  submitKungFu(run, state, s, flatAt(1, 'S'), 'B', 4010);
  assert.equal(runKungFu(run, state, s, 4010).length, 0);
  submitKungFu(run, state, s, flatAt(1, 'C'), 'B', 4020);
  assert.equal(runKungFu(run, state, s, 4020).length, 0);
  assert.equal(run.placements.B, undefined);
  submitKungFu(run, state, s, flatAt(1), 'B', 4030);
  state = runKungFu(run, state, s, 4030)[0].state;
  assert.equal(state.board['1,0'][0].color, 'B');
  [state] = runKungFu(run, state, s, 4100).map(e => e.state);
  assert.deepEqual(kungFuView(run).flights[0].to, { x: 2, y: 0 });
  state = runKungFu(run, state, s, 4200)[0].state;
  assert.equal(state.board['2,0'][0].kind, 'C');
  assert.equal(run.squares['2,0'], 4400);
});

test('stack placements respect reservations, reset cooldowns and cancel premoves for the old stack', () => {
  const s = settings('x5/x5/x5/x5/1,2,x3 1 2');
  s.sides.B.placeOnOwnStacks = 'any';
  const run = createKungFu(1000);
  let state = initialState(s);
  run.squares['1,0'] = 4200;
  submitKungFu(run, state, s, spread(1, 2), 'B', 4000);
  submitKungFu(run, state, s, spread(0, 1), 'W', 4000);
  state = runKungFu(run, state, s, 4000)[0].state;
  // A cap would prevent White's promised arrival onto Black's flat.
  submitKungFu(run, state, s, flatAt(1, 'C'), 'B', 4010);
  assert.deepEqual(runKungFu(run, state, s, 4010), []);
  assert.equal(run.placements.B, undefined);
  submitKungFu(run, state, s, flatAt(1), 'B', 4020);
  state = runKungFu(run, state, s, 4020)[0].state;
  assert.deepEqual(
    state.board['1,0'].map(p => p.color),
    ['B', 'B'],
  );
  assert.equal(run.placements.B, 4370);
  assert.equal(run.squares['1,0'], 4220);
  assert.deepEqual(run.pending, []);
  state = runKungFu(run, state, s, 4100)[0].state;
  assert.deepEqual(
    state.board['1,0'].map(p => p.color),
    ['B', 'B', 'W'],
  );
});

test('a later impossible reservation truncates the recorded spread and drops the rest', () => {
  const s = settings('x5/x5/x5/x5/11C,x4 1 2');
  const run = createKungFu(1000);
  let state = initialState(s);
  submitKungFu(run, state, s, spread(0, 1, 2), 'W', 4000);
  state = runKungFu(run, state, s, 4000)[0].state;
  submitKungFu(run, state, s, flatAt(2, 'C'), 'B', 4050);
  state = runKungFu(run, state, s, 4050)[0].state;
  const completed = runKungFu(run, state, s, 4100)[0];
  assert.deepEqual(completed.action, {
    type: 'spread',
    from: { x: 0, y: 0 },
    drops: [{ at: { x: 1, y: 0 }, count: 2 }],
  });
  assert.ok(!('label' in completed));
  assert.deepEqual(
    completed.state.board['1,0'].map(p => p.kind),
    ['F', 'C'],
  );
  assert.equal(run.flights.length, 0);
});

test('a wall is permitted for a reserved final capstone and the duck cannot occupy a reservation', () => {
  const s = settings('x5/x5/x5/x5/1C,x4 1 2');
  s.sides.B.duck = true;
  const run = createKungFu(1000);
  let state = initialState(s);
  submitKungFu(run, state, s, spread(0, 1), 'W', 4000);
  state = runKungFu(run, state, s, 4000)[0].state;
  submitKungFu(run, state, s, { ...flatAt(2), duck: { x: 1, y: 0 } }, 'B', 4010);
  assert.equal(runKungFu(run, state, s, 4010).length, 0);
  submitKungFu(run, state, s, { ...flatAt(1, 'S'), duck: { x: 2, y: 0 } }, 'B', 4020);
  state = runKungFu(run, state, s, 4020)[0].state;
  assert.equal(state.board['1,0'][0].kind, 'S');
  state = runKungFu(run, state, s, 4100)[0].state;
  assert.deepEqual(
    state.board['1,0'].map(p => p.kind),
    ['F', 'C'],
  );
  assert.deepEqual(state.duck, { x: 2, y: 0 });
  assert.deepEqual(Object.keys(run.squares).sort(), ['1,0']);
});

test('only occupied squares cool down', () => {
  const s = settings('x5/x5/x5/x5/12,x4 1 2');
  const run = createKungFu(1000);
  let state = initialState(s);
  submitKungFu(run, state, s, spread(0, 1), 'B', 4000);
  state = runKungFu(run, state, s, 4000)[0].state;
  assert.deepEqual(state.board['0,0'], [{ color: 'W', kind: 'F' }]);
  assert.equal(run.squares['0,0'], 4200);
  state = runKungFu(run, state, s, 4100)[0].state;
  assert.equal(run.squares['1,0'], 4300);
  submitKungFu(run, state, s, spread(1, 2), 'B', 4400);
  state = runKungFu(run, state, s, 4400)[0].state;
  assert.equal(run.squares['1,0'], undefined);
});

test('fog spends the placement cooldown if the new duck target was secretly occupied', () => {
  const s = settings('x5/x5/x5/x5/2,x4 1 2');
  s.sides.W.duck = true;
  s.sides.W.fog = 'on';
  const run = createKungFu(1000);
  const state = initialState(s);
  submitKungFu(run, state, s, { ...flatAt(1), duck: { x: 0, y: 0 } }, 'W', 4000);
  const attempt = runKungFu(run, state, s, 4000)[0];
  assert.equal(attempt.state.board, state.board);
  assert.equal(attempt.state.duck, state.duck);
  assert.deepEqual(attempt.state.last, []);
  assert.equal(run.placements.W, 4350);
});

test('fog spends the placement cooldown on a placement onto the unseen duck', () => {
  const s = settings('x5/x5/x5/x5/1,x3,D 1 2');
  s.sides.W.duck = true;
  s.sides.W.fog = 'on';
  const run = createKungFu(1000);
  const state = initialState(s);
  submitKungFu(run, state, s, { ...flatAt(4), duck: { x: 2, y: 2 } }, 'W', 4000);
  const attempt = runKungFu(run, state, s, 4000)[0];
  assert.equal(attempt.state.board, state.board);
  assert.deepEqual(attempt.state.duck, { x: 4, y: 0 });
  assert.equal(run.placements.W, 4350);
});

test('free fog probing in kung-fu drops failed hidden placements without cooldown or history', () => {
  const s = settings('x4,2/x5/x5/x5/1,x4 1 1');
  s.sides.W.fog = 'free';
  const run = createKungFu(1000);
  const state = initialState(s);
  // White's capstone probe hits Black's hidden wall on e5 and is refused for free.
  submitKungFu(run, state, s, flatAt(4, 'C', 4), 'W', 4000);
  assert.equal(run.pending.length, 1);
  assert.deepEqual(runKungFu(run, state, s, 4000), []);
  assert.equal(run.pending.length, 0);
  assert.equal(run.placements.W, undefined);
  assert.equal(run.squares['4,4'], undefined);
  assert.equal(kungFuAt(run), Infinity);
  // The same placement on a visible empty square is still a real move.
  submitKungFu(run, state, s, flatAt(1), 'W', 4000);
  const events = runKungFu(run, state, s, 4000);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].state.board['1,0'], [{ color: 'W', kind: 'F' }]);
  assert.equal(events[0].action?.type, 'place');
  assert.equal(run.placements.W, 4350);
});

test('a blocker into a hidden reserved square is charged like any other failed fog probe', () => {
  const s = settings('x5/x5/x5/x5/1,x,1,x,x 1 2');
  s.sides.B.fog = 'on';

  // Control: the same blocker onto White's hidden flat on c1 is a standard failed fog probe.
  const control = createKungFu(1000);
  const base = initialState(s);
  submitKungFu(control, base, s, flatAt(2, 'C'), 'B', 4000);
  const probe = runKungFu(control, base, s, 4000);
  assert.equal(probe.length, 1);
  assert.equal(probe[0].state.board, base.board);
  assert.equal(probe[0].state.ply, base.ply + 1);
  assert.equal(control.placements.B, 4350);

  // The empty b1 is just as hidden, and so is the flight heading for it: a wall or
  // capstone aimed there must still record the attempt and spend the cooldown.
  for (const kind of ['S', 'C'] as const) {
    const run = createKungFu(1000);
    let state = initialState(s);
    submitKungFu(run, state, s, spread(0, 1), 'W', 4000);
    state = runKungFu(run, state, s, 4000)[0].state;
    submitKungFu(run, state, s, flatAt(1, kind), 'B', 4010);
    const blocked = runKungFu(run, state, s, 4010);
    assert.equal(blocked.length, 1, `${kind} into the reserved square records the attempt`);
    assert.equal(blocked[0].state.board, state.board, `${kind} still places nothing`);
    assert.equal(blocked[0].state.ply, state.ply + 1);
    assert.equal(run.placements.B, 4360, `${kind} into the reserved square spends the cooldown`);
    // The refusal comes from fog, not from anything Black could see, so it costs a probe.
    state = blocked[0].state;
    assert.deepEqual(runKungFu(run, state, s, 4100)[0].state.board['1,0'], [{ color: 'W', kind: 'F' }]);
  }
});

test('free probing and a reservation in plain sight both refuse a blocker for free', () => {
  // Free probing never spends a hidden failure, reservations included.
  const freeS = settings('x5/x5/x5/x5/1,x,1,x,x 1 2');
  freeS.sides.B.fog = 'free';
  const free = createKungFu(1000);
  let freeState = initialState(freeS);
  submitKungFu(free, freeState, freeS, spread(0, 1), 'W', 4000);
  freeState = runKungFu(free, freeState, freeS, 4000)[0].state;
  submitKungFu(free, freeState, freeS, flatAt(1, 'C'), 'B', 4010);
  assert.deepEqual(runKungFu(free, freeState, freeS, 4010), []);
  assert.equal(free.placements.B, undefined);

  // Black owns a1, so b1 and White's leg into it are in plain sight: refusing is free.
  const s = settings('x5/x5/x5/x5/2,x,1,x,x 1 2');
  s.sides.B.fog = 'on';
  const run = createKungFu(1000);
  let state = initialState(s);
  submitKungFu(run, state, s, spread(2, 1), 'W', 4000);
  state = runKungFu(run, state, s, 4000)[0].state;
  submitKungFu(run, state, s, flatAt(1, 'S'), 'B', 4010);
  assert.deepEqual(runKungFu(run, state, s, 4010), []);
  assert.equal(run.placements.B, undefined);
  assert.deepEqual(runKungFu(run, state, s, 4100)[0].state.board['1,0'], [{ color: 'W', kind: 'F' }]);
});

test('a blind duck target refused by a reservation is charged like a failed fog probe', () => {
  const s = settings('x5/x5/x5/x5/1,x,1,x,x 1 2');
  s.sides.B.fog = 'on';
  s.sides.B.duck = true;
  const run = createKungFu(1000);
  let state = initialState(s);
  submitKungFu(run, state, s, spread(0, 1), 'W', 4000);
  state = runKungFu(run, state, s, 4000)[0].state;
  // Black cannot see b1, so its duck aiming there meets a reservation it never saw.
  submitKungFu(run, state, s, { ...flatAt(2), duck: { x: 1, y: 0 } }, 'B', 4010);
  const blocked = runKungFu(run, state, s, 4010);
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].state.board, state.board);
  assert.equal(blocked[0].state.duck, state.duck);
  assert.equal(run.placements.B, 4360);
  assert.deepEqual(runKungFu(run, blocked[0].state, s, 4100)[0].state.board['1,0'], [{ color: 'W', kind: 'F' }]);
});

test('swap opening makes each player place an opposing flat before anything else', () => {
  const s = settings();
  s.opening = 'swap';
  const run = createKungFu(1000);
  let state = initialState(s);
  assert.deepEqual(state.swap, ['W', 'B']);
  assert.throws(() => submitKungFu(run, state, s, flatAt(0, 'S'), 'W', 4000), /flat/);
  submitKungFu(run, state, s, flatAt(0), 'W', 4000);
  state = runKungFu(run, state, s, 4000)[0].state;
  assert.deepEqual(state.board['0,0'], [{ color: 'B', kind: 'F' }]);
  assert.deepEqual(state.swap, ['B']);
  // Black still owes the opening, so the black flat cannot be moved yet.
  assert.throws(() => submitKungFu(run, state, s, spread(0, 1), 'B', 4100), /placement/);
  submitKungFu(run, state, s, flatAt(2), 'B', 4100);
  state = runKungFu(run, state, s, 4100)[0].state;
  assert.deepEqual(state.board['2,0'], [{ color: 'W', kind: 'F' }]);
  assert.equal(state.swap, undefined);
  assert.deepEqual([state.reserves!.W.stones, state.reserves!.B.stones], [20, 20]);
  submitKungFu(run, state, s, flatAt(4, 'S'), 'W', 4400);
  state = runKungFu(run, state, s, 4400)[0].state;
  assert.deepEqual(state.board['4,0'], [{ color: 'W', kind: 'S' }]);
});

test('a swap position read from TPS after the first move leaves only Black owing', () => {
  const s = settings('x5/x5/x5/x5/2,x4 2 1');
  s.opening = 'swap';
  assert.deepEqual(initialState(s).swap, ['B']);
  s.tps = 'x5/x5/x5/x5/2,1,x3 1 2';
  assert.equal(initialState(s).swap, undefined);
  s.tps = '';
  s.opening = 'none';
  assert.equal(initialState(s).swap, undefined);
});

test('queued moves are shown only to their owner and can be withdrawn before they start', () => {
  const s = settings('x5/x5/x5/x5/11,x4 1 1');
  const run = createKungFu(1000);
  const state = initialState(s);
  submitKungFu(run, state, s, flatAt(3), 'W', 1500);
  submitKungFu(run, state, s, spread(0, 1), 'W', 1600);
  assert.deepEqual(
    kungFuView(run, undefined, 'W').pending.map(p => p.action.type),
    ['place', 'spread'],
  );
  assert.deepEqual(kungFuView(run, undefined, 'B').pending, []);
  assert.deepEqual(kungFuView(run).pending, []);
  assert.equal(kungFuView(run, undefined, undefined, ['W', 'B']).pending.length, 2);
  assert.equal(cancelKungFu(run, s, flatAt(3, 'S'), 'W'), false);
  assert.equal(cancelKungFu(run, s, flatAt(3), 'B'), false);
  assert.equal(cancelKungFu(run, s, flatAt(3), 'W'), true);
  assert.equal(cancelKungFu(run, s, spread(0, 1), 'W'), true);
  assert.deepEqual(runKungFu(run, state, s, 4000), []);
});

test('a validated spread still rechecks opening debt at launch', () => {
  const s = settings('x5/x5/x5/x5/1,x4 1 1');
  s.opening = 'swap';
  const run = createKungFu(1000);
  const state = initialState(s);
  // White may move its stone while Black has no spare flat for the swap.
  state.reserves!.B.stones = 0;
  submitKungFu(run, state, s, spread(0, 1), 'W', 3000);
  // A returned void piece before takeoff makes the opening placement compulsory again.
  const returned = { ...state, reserves: { ...state.reserves!, B: { ...state.reserves!.B, stones: 1 } } };
  assert.deepEqual(runKungFu(run, returned, s, 4000), []);
  assert.deepEqual(run.flights, []);
  assert.deepEqual(run.pending, []);
});

test('a queued spread is withdrawn when its origin stack changes', () => {
  const s = settings('x5/x5/x5/x5/1,2,x3 1 1');
  const run = createKungFu(1000);
  let state = initialState(s);
  run.squares['0,0'] = 5000;
  submitKungFu(run, state, s, spread(0, 1), 'W', 4000);
  submitKungFu(run, state, s, spread(1, 0), 'B', 4000);
  state = runKungFu(run, state, s, 4000)[0].state;
  assert.equal(run.pending.length, 1);
  assert.equal(runKungFu(run, state, s, 4100)[0].state.board['0,0'].length, 2);
  assert.deepEqual(run.pending, []);
});

test('fog blind probes in kung-fu do not dodge the swap opening', () => {
  const s = settings();
  s.opening = 'swap';
  s.sides.W.fog = s.sides.B.fog = 'on';
  const run = createKungFu(1000);
  let state = initialState(s);
  submitKungFu(run, state, s, flatAt(0), 'W', 4000);
  state = runKungFu(run, state, s, 4000)[0].state;
  assert.deepEqual(state.swap, ['B']);
  // White plays a second piece in Black's fog before Black fulfills swap.
  submitKungFu(run, state, s, flatAt(2, 'F', 2), 'W', 4350);
  state = runKungFu(run, state, s, 4350)[0].state;
  assert.deepEqual(state.board['2,2'], [{ color: 'W', kind: 'F' }]);
  // Black blindly probes White's stone on c3: pays cooldown, but still owes White's flat.
  submitKungFu(run, state, s, flatAt(2, 'F', 2), 'B', 4400);
  state = runKungFu(run, state, s, 4400)[0].state;
  assert.equal(run.placements.B, 4750);
  assert.deepEqual(state.swap, ['B']);
  assert.throws(() => submitKungFu(run, state, s, flatAt(4, 'S'), 'B', 4750), /flat/);
  assert.throws(() => submitKungFu(run, state, s, spread(0, 1), 'B', 4750), /placement/);
  submitKungFu(run, state, s, flatAt(4), 'B', 4750);
  state = runKungFu(run, state, s, 4750)[0].state;
  assert.deepEqual(state.board['4,0'], [{ color: 'W', kind: 'F' }]);
  assert.equal(state.swap, undefined);

  // Also check hidden duck target failures during swap in kung-fu.
  const duckS = settings();
  duckS.opening = 'swap';
  for (const side of Object.values(duckS.sides)) {
    side.fog = 'on';
    side.duck = true;
  }
  const duckRun = createKungFu(1000);
  let duckState = initialState(duckS);
  submitKungFu(duckRun, duckState, duckS, { ...flatAt(0), duck: { x: 2, y: 2 } }, 'W', 4000);
  duckState = runKungFu(duckRun, duckState, duckS, 4000)[0].state;
  // Blind probe onto hidden duck, then blind duck target onto hidden duck.
  submitKungFu(duckRun, duckState, duckS, { ...flatAt(2, 'F', 2), duck: { x: 3, y: 3 } }, 'B', 4100);
  duckState = runKungFu(duckRun, duckState, duckS, 4100)[0].state;
  assert.deepEqual(duckState.swap, ['B']);
  assert.equal(duckRun.placements.B, 4450);
  submitKungFu(duckRun, duckState, duckS, { ...flatAt(4), duck: { x: 2, y: 2 } }, 'B', 4450);
  duckState = runKungFu(duckRun, duckState, duckS, 4450)[0].state;
  assert.deepEqual(duckState.swap, ['B']);
  assert.equal(duckRun.placements.B, 4800);
  submitKungFu(duckRun, duckState, duckS, { ...flatAt(4), duck: { x: 3, y: 3 } }, 'B', 4800);
  duckState = runKungFu(duckRun, duckState, duckS, 4800)[0].state;
  assert.equal(duckState.swap, undefined);
  assert.deepEqual(duckState.board['4,0'], [{ color: 'W', kind: 'F' }]);
});

test('every kung-fu change carries an atomic flights snapshot conserving stones and capstones', () => {
  const s = settings('x5/x5/x5/x5/111C,x4 1 2');
  const run = createKungFu(1000);
  let state = initialState(s);
  submitKungFu(run, state, s, spread(0, 1, 2, 3), 'W', 4000);
  submitKungFu(run, state, s, flatAt(4, 'F', 4), 'B', 4000);

  const trace = [...runKungFu(run, state, s, 4000)];
  state = trace.at(-1)!.state;
  for (const t of [4100, 4200, 4300]) {
    const step = runKungFu(run, state, s, t);
    trace.push(...step);
    state = step.at(-1)!.state;
  }
  assert.equal(trace.length, 5); // W takeoff, B placement, leg 1, leg 2, leg 3
  assert.deepEqual(
    trace.map(e => e.flights.length),
    [1, 1, 1, 1, 0],
  );
  for (const event of trace) {
    const settled = settleFlights(event.state, s, event.flights);
    const whiteStones =
      Object.values(settled.board)
        .flat()
        .filter(p => p.color === 'W' && p.kind !== 'C').length + settled.reserves!.W.stones;
    const whiteCaps =
      Object.values(settled.board)
        .flat()
        .filter(p => p.color === 'W' && p.kind === 'C').length + settled.reserves!.W.caps;
    assert.equal(whiteStones, 21);
    assert.equal(whiteCaps, 1);
  }
});

test('split kung-fu timings and torus apply per player and stack controller', () => {
  const s = settings('x5/x5/x5/x5/21,21,x3 1 2');
  Object.assign(s.sides.W, { placementMs: 300, movementMs: 200, travelMs: 80, torus: true });
  Object.assign(s.sides.B, { placementMs: 700, movementMs: 500, travelMs: 250, torus: false });
  const run = createKungFu(1000);
  let state = initialState(s);

  // White wraps placements and premove cancellations; Black rejects off-board placements.
  submitKungFu(run, state, s, flatAt(8), 'W', 1500);
  assert.equal(cancelKungFu(run, s, flatAt(3), 'W'), true);
  assert.throws(() => submitKungFu(run, state, s, flatAt(5), 'B', 1500), /Cannot place/);

  submitKungFu(run, state, s, flatAt(8), 'W', 4000); // wraps to (3, 0)
  submitKungFu(run, state, s, flatAt(2, 'C'), 'B', 4000);
  for (const ev of runKungFu(run, state, s, 4000)) state = ev.state;
  assert.equal(run.placements.W, 4300);
  assert.equal(run.placements.B, 4700);
  assert.equal(run.squares['3,0'], 4200);
  assert.equal(run.squares['2,0'], 4500);

  // White spreads 1 stone off [B, W] at a1 across the torus seam to e1:
  // a1 is now controlled by B (movementMs 500), while W flies at W.travelMs (80) to e1 (movementMs 200).
  submitKungFu(run, state, s, spread(0, -1), 'W', 4010);
  state = runKungFu(run, state, s, 4010)[0].state;
  assert.equal(run.squares['0,0'], 4510);
  assert.equal(run.flights[0].arrive, 4090);
  state = runKungFu(run, state, s, 4090)[0].state;
  assert.equal(run.squares['4,0'], 4290);

  // White spreads [B, W] from b1 -> b2 -> b3, but Black drops a capstone on b3 mid-flight:
  // fallback drops W on top of B at b2, so b2 cools down for W (200ms), not B (500ms).
  submitKungFu(
    run,
    state,
    s,
    {
      type: 'spread',
      from: { x: 1, y: 0 },
      drops: [
        { at: { x: 1, y: 1 }, count: 1 },
        { at: { x: 1, y: 2 }, count: 1 },
      ],
    },
    'W',
    4800,
  );
  state = runKungFu(run, state, s, 4800)[0].state;
  s.sides.B.caps = 2;
  state = { ...state, reserves: { ...state.reserves!, B: { ...state.reserves!.B, caps: 1 } } };
  submitKungFu(run, state, s, flatAt(1, 'C', 2), 'B', 4820);
  state = runKungFu(run, state, s, 4820)[0].state;
  const stopped = runKungFu(run, state, s, 4880)[0];
  assert.deepEqual(stopped.spread?.drops, [{ at: { x: 1, y: 1 }, count: 2 }]);
  assert.equal(stopped.state.board['1,1'].at(-1)?.color, 'W');
  assert.equal(run.squares['1,1'], 5080);
});

test('kung-fu spread emits incremental spread progress without revealing unlanded legs', () => {
  const s = settings('x5/x5/x,11111,x3/x5/x5 1 2');
  s.sides.W.snak = 'full';
  const run = createKungFu(1000);
  let state = initialState(s);
  submitKungFu(
    run,
    state,
    s,
    {
      type: 'spread',
      from: { x: 1, y: 2 },
      drops: [
        { at: { x: 2, y: 2 }, count: 2 },
        { at: { x: 2, y: 1 }, count: 1 },
        { at: { x: 2, y: 0 }, count: 2 },
      ],
    },
    'W',
    4000,
  );

  const [ev0] = runKungFu(run, state, s, 4000);
  assert.equal(ev0.action, undefined);
  assert.deepEqual(ev0.spread, { id: 1, from: { x: 1, y: 2 }, drops: [], to: { x: 2, y: 2 }, carry: 5 });
  state = ev0.state;

  const [ev1] = runKungFu(run, state, s, 4100);
  assert.equal(ev1.action, undefined);
  assert.deepEqual(ev1.spread, {
    id: 1,
    from: { x: 1, y: 2 },
    drops: [{ at: { x: 2, y: 2 }, count: 2 }],
    to: { x: 2, y: 1 },
    carry: 5,
  });
  state = ev1.state;

  const [ev2] = runKungFu(run, state, s, 4200);
  assert.equal(ev2.action, undefined);
  assert.deepEqual(ev2.spread, {
    id: 1,
    from: { x: 1, y: 2 },
    drops: [
      { at: { x: 2, y: 2 }, count: 2 },
      { at: { x: 2, y: 1 }, count: 1 },
    ],
    to: { x: 2, y: 0 },
    carry: 5,
  });
  state = ev2.state;

  const [ev3] = runKungFu(run, state, s, 4300);
  assert.deepEqual(ev3.action, {
    type: 'spread',
    from: { x: 1, y: 2 },
    drops: [
      { at: { x: 2, y: 2 }, count: 2 },
      { at: { x: 2, y: 1 }, count: 1 },
      { at: { x: 2, y: 0 }, count: 2 },
    ],
  });
  assert.deepEqual(ev3.spread, {
    id: 1,
    from: { x: 1, y: 2 },
    drops: [
      { at: { x: 2, y: 2 }, count: 2 },
      { at: { x: 2, y: 1 }, count: 1 },
      { at: { x: 2, y: 0 }, count: 2 },
    ],
    carry: 5,
  });
});

test('partially completed spreads immediately end the game on road, takeoff uncover, or board fill', () => {
  // 1. Intermediate drop completes a road while a wall continues in flight.
  const roadS = settings('x,1,x3/x,1,x3/x,1,x3/x,1,x3/11S,x4 1 2');
  roadS.sides.W.road = roadS.sides.B.road = 'on';
  roadS.sides.W.placeOnOwnStacks = 'any';
  const run1 = createKungFu(1000);
  let state1 = initialState(roadS);
  submitKungFu(run1, state1, roadS, spread(0, 1, 2), 'W', 4000);
  state1 = runKungFu(run1, state1, roadS, 4000)[0].state;
  assert.equal(state1.result, undefined);
  // Black queues a placement at the exact arrival timestamp (4100); White's road resolves first and stops it.
  submitKungFu(run1, state1, roadS, flatAt(4, 'F', 4), 'B', 4100);
  const events1 = runKungFu(run1, state1, roadS, 4100);
  assert.equal(events1.length, 1);
  assert.deepEqual(events1[0].state.result, { winner: 'W', reason: 'road' });
  assert.equal(events1[0].state.ply, state1.ply + 1);
  assert.deepEqual(events1[0].state.board['1,0'], [{ color: 'W', kind: 'F' }]);
  assert.deepEqual(events1[0].spread, {
    id: 1,
    from: { x: 0, y: 0 },
    drops: [{ at: { x: 1, y: 0 }, count: 1 }],
    to: { x: 2, y: 0 },
    carry: 2,
  });
  assert.equal(events1[0].flights.length, 1);
  const settled1 = settleFlights(events1[0].state, roadS, events1[0].flights);
  assert.equal(Object.values(settled1.board).flat().length + settled1.reserves!.W.stones, 21);

  // 2. Lifting a wall off own flat (or own stone off opponent's flat) at takeoff uncovers a completed road immediately.
  const uncoverS = settings('x5/x5/x5/x5/11S,1,1,1,1 1 2');
  uncoverS.sides.W.road = 'on';
  const run2 = createKungFu(1000);
  const state2 = initialState(uncoverS);
  submitKungFu(
    run2,
    state2,
    uncoverS,
    {
      type: 'spread',
      from: { x: 0, y: 0 },
      drops: [{ at: { x: 0, y: 1 }, count: 1 }],
    },
    'W',
    4000,
  );
  const [ev2] = runKungFu(run2, state2, uncoverS, 4000);
  assert.deepEqual(ev2.state.result, { winner: 'W', reason: 'road' });
  assert.deepEqual(ev2.spread, { id: 1, from: { x: 0, y: 0 }, drops: [], to: { x: 0, y: 1 }, carry: 1 });
  assert.equal(ev2.flights.length, 1);

  const oppUncoverS = settings('x5/x5/x5/x5/21,2,2,2,2 1 2');
  oppUncoverS.sides.B.road = 'on';
  const runOpp = createKungFu(1000);
  const stateOpp = initialState(oppUncoverS);
  submitKungFu(
    runOpp,
    stateOpp,
    oppUncoverS,
    {
      type: 'spread',
      from: { x: 0, y: 0 },
      drops: [{ at: { x: 0, y: 1 }, count: 1 }],
    },
    'W',
    4000,
  );
  const [evOpp] = runKungFu(runOpp, stateOpp, oppUncoverS, 4000);
  assert.deepEqual(evOpp.state.result, { winner: 'B', reason: 'road' });

  // 3. Intermediate drop fills the last empty square on a 3x3 board while capstone continues in flight.
  const fillS = defaultSettings(3);
  fillS.order = 'kung-fu';
  fillS.opening = 'none';
  fillS.sides.W.caps = 1;
  fillS.tps = '1,2,1/2,1,2/111C,x,2 1 5';
  for (const side of Object.values(fillS.sides)) {
    side.travelMs = 100;
    side.placementMs = 350;
    side.movementMs = 200;
    side.road = 'off';
    side.fill = true;
    side.flatOut = false;
  }
  const run3 = createKungFu(1000);
  let state3 = initialState(fillS);
  submitKungFu(run3, state3, fillS, spread(0, 1, 2), 'W', 4000);
  state3 = runKungFu(run3, state3, fillS, 4000)[0].state;
  assert.equal(state3.result, undefined);
  const [ev3] = runKungFu(run3, state3, fillS, 4100);
  assert.deepEqual(ev3.state.result, { winner: 'W', reason: 'fill' });
  assert.deepEqual(ev3.spread, {
    id: 1,
    from: { x: 0, y: 0 },
    drops: [{ at: { x: 1, y: 0 }, count: 1 }],
    to: { x: 2, y: 0 },
    carry: 2,
  });
});
