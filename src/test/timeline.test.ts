import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyAction, defaultSettings, initialState, settleFlights } from '../rules.js';
import { entryLabel, notation, openingDemo, sandboxSettings as settings, Timeline, type Entry } from '../timeline.js';

const entryAt = (timeline: Timeline, x: number, y: number) => {
  const old = timeline.current.state;
  const action = { type: 'place', kind: 'F', at: { x, y } } as const;
  return { state: applyAction(old, settings, action), actor: old.turn, action };
};

test('sandbox forks on rewind and retains the entire main line', () => {
  const timeline = new Timeline(openingDemo());
  assert.equal(timeline.cursor, 14);
  timeline.move(11);
  const entry = entryAt(timeline, 0, 1);
  timeline.append(entry, notation(entry.action, settings), true);
  assert.equal(timeline.cursor, 12);
  assert.equal(timeline.main.length, 15);
  assert.deepEqual(timeline.branches, [{ id: 1, parentId: 0, forkIndex: 11, head: '6... a2' }]);
  const branch = timeline.selected;
  timeline.choose(0);
  assert.equal(timeline.cursor, 14);
  const mainBoard = timeline.current.state.board;
  assert.equal(mainBoard['0,1'], undefined);
  timeline.choose(branch);
  const branchBoard = timeline.current.state.board;
  assert.equal(branchBoard['0,1'][0].color, 'B');
});

test('new analysis moves never modify the archived main line', () => {
  const timeline = new Timeline(openingDemo());
  timeline.append(entryAt(timeline, 0, 1), 'a2');
  timeline.append(entryAt(timeline, 0, 2), 'a3');
  assert.equal(timeline.main.length, 15);
  assert.equal(timeline.entries.length, 17);
  timeline.move(0);
  timeline.append(entryAt(timeline, 1, 0), 'b1');
  assert.equal(timeline.entries.length, 2);
  timeline.choose(1);
  assert.equal(timeline.entries.length, 17);
});

test('branching off a branch beyond main.length preserves every intermediate move', () => {
  const timeline = new Timeline(openingDemo()); // main length 15 (indices 0..14)
  timeline.move(13);
  for (const [x, y, name] of [[0, 1, 'a2'], [0, 2, 'a3'], [0, 4, 'a5'], [1, 0, 'b1']] as const) {
    timeline.append(entryAt(timeline, x, y), name);
  }
  assert.equal(timeline.selected, 1);
  assert.equal(timeline.entries.length, 18); // indices 0..17 > main.length (15)

  // Rewind to index 16 (>= main.length) on Branch 1 and play an alternative move.
  timeline.move(16);
  assert.equal(timeline.cursor, 16);
  timeline.append(entryAt(timeline, 1, 3), 'b4');
  assert.equal(timeline.selected, 2);
  assert.equal(timeline.entries.length, 18);
  assert.deepEqual(timeline.branches[1], { id: 2, parentId: 1, forkIndex: 16, head: '> 9. b4' });

  // Every step on Branch 2 must advance ply by exactly 1 and add only its own move.
  for (let i = 1; i < timeline.entries.length; i++) {
    assert.equal(timeline.entries[i].state.ply, timeline.entries[i - 1].state.ply + 1);
  }
  assert.deepEqual(
    timeline.entries.slice(14).map(e => notation(e.action, settings)),
    ['a2', 'a3', 'a5', 'b4'],
  );
});

test('replaying an existing move reuses the line instead of duplicating branches, and remove cleans up', () => {
  const timeline = new Timeline(openingDemo());
  timeline.move(11);
  // Playing the exact move already on main[12] advances along main instead of creating a branch.
  const mainNext = timeline.main[12];
  timeline.append(mainNext, notation(mainNext.action, settings));
  assert.equal(timeline.selected, 0);
  assert.equal(timeline.cursor, 12);
  assert.equal(timeline.branches.length, 0);

  // Forking at 11 creates Branch 1; repeating the same fork from main[11] selects Branch 1.
  timeline.move(11);
  const alt = entryAt(timeline, 0, 1);
  timeline.append(alt, 'a2');
  timeline.append(entryAt(timeline, 0, 2), 'a3');
  assert.equal(timeline.branches.length, 1);
  timeline.choose(0);
  timeline.move(11);
  timeline.append(alt, 'a2');
  assert.equal(timeline.branches.length, 1);
  assert.equal(timeline.selected, 1);
  assert.equal(timeline.cursor, 12);

  // Scrubbed cursor stays at the corresponding move when switching back to main; deleting Branch 1 returns to fork.
  timeline.choose(0);
  assert.equal(timeline.cursor, 12);
  timeline.choose(1);
  timeline.remove(1);
  assert.equal(timeline.selected, 0);
  assert.equal(timeline.cursor, 11);
  assert.equal(timeline.branches.length, 0);
});

test('kung-fu timeline scrubs continuous time while stepping completed moves and settling mid-flight forks', () => {
  const ks = defaultSettings(5);
  ks.order = 'kung-fu';
  ks.opening = 'none';
  ks.tps = 'x5/x5/x5/x5/11C,x4 1 2';
  const s0 = initialState(ks);
  const flight1 = { actor: 'W' as const, from: { x: 0, y: 0 }, to: { x: 1, y: 0 }, depart: 4000, arrive: 4400,
    pieces: [{ color: 'W' as const, kind: 'F' as const }, { color: 'W' as const, kind: 'C' as const }] };
  const s1 = { ...s0, board: {}, last: [{ x: 0, y: 0 }] };
  const flight2 = { actor: 'W' as const, from: { x: 1, y: 0 }, to: { x: 2, y: 0 }, depart: 4400, arrive: 4800,
    pieces: [{ color: 'W' as const, kind: 'C' as const }] };
  const s2 = { ...s0, board: { '1,0': [{ color: 'W' as const, kind: 'F' as const }] }, last: [{ x: 0, y: 0 }, { x: 1, y: 0 }] };
  const placeB = { type: 'place' as const, at: { x: 4, y: 4 }, kind: 'F' as const };
  const s3 = applyAction(s2, ks, placeB, 'B', { ignoreTurn: true });
  const spreadW = { type: 'spread' as const, from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 1 }, { at: { x: 2, y: 0 }, count: 1 }] };
  const s4 = {
    ...s3,
    ply: s3.ply + 1,
    board: { ...s3.board, '2,0': [{ color: 'W' as const, kind: 'C' as const }] },
    last: [{ x: 0, y: 0 }, { x: 1, y: 0 }, { x: 2, y: 0 }],
  };
  const frames: Entry[] = [
    { state: s0, label: 'Start', at: 4000 },
    { state: s1, actor: 'W', at: 4000, flights: [flight1] },
    { state: s2, actor: 'W', at: 4400, flights: [flight2] },
    { state: s3, actor: 'B', action: placeB, at: 4550, flights: [flight2] },
    { state: s4, actor: 'W', action: spreadW, at: 4800 },
  ];
  const timeline = new Timeline(frames);
  assert.equal(timeline.isTimed, true);
  assert.deepEqual(timeline.stepIndices, [0, 3, 4]);
  assert.deepEqual(timeline.timeRange(), { start: 4000, end: 4800, current: 4800 });

  // Scrubbing to start (4000ms) lands on Start (0), while 4001ms lands on takeoff (1) and 4500ms resolves frame 2.
  timeline.seekTime(4000);
  assert.equal(timeline.cursor, 0);
  assert.equal(timeline.time, 4000);
  timeline.seekTime(4001);
  assert.equal(timeline.cursor, 1);
  assert.equal(timeline.time, 4001);
  timeline.seekTime(4500);
  assert.equal(timeline.cursor, 2);
  assert.equal(timeline.time, 4500);
  assert.equal(timeline.activeStep, 0);
  assert.equal(timeline.current.flights?.length, 1);

  // Unmasking fog history preserves scrubbed mid-flight timestamps and exact step moves.
  const maskedLive = new Timeline([frames[0], frames[3], frames[4]]);
  maskedLive.move(1); // stepped to placeB at index 1 in masked history
  maskedLive.syncMain(frames, true);
  assert.equal(maskedLive.cursor, 3); // re-anchored to placeB at index 3 in unmasked history

  // Prev snaps back from mid-flight to activeStep (0), Next steps to completed moves 3 then 4.
  timeline.stepBy(-1);
  assert.equal(timeline.cursor, 0);
  assert.equal(timeline.time, 4000);
  timeline.stepBy(1);
  assert.equal(timeline.cursor, 3);
  assert.equal(timeline.time, 4550);

  // Branching from mid-flight frame 3 settles the airborne capstone onto c1 before applying the branch move.
  const settled = settleFlights(timeline.current.state, ks, timeline.current.flights);
  const reply = { type: 'place' as const, at: { x: 0, y: 4 }, kind: 'F' as const };
  const branchState = applyAction(settled, ks, reply, 'W', { ignoreTurn: true });
  timeline.append({ state: branchState, action: reply, actor: 'W' }, 'a5', false, ks);
  assert.equal(timeline.selected, 1);
  assert.equal(timeline.entries.at(-2)?.label, 'Flights land');
  assert.deepEqual(timeline.current.state.board['2,0'], [{ color: 'W', kind: 'C' }]);
  assert.deepEqual(timeline.current.state.board['0,4'], [{ color: 'W', kind: 'F' }]);
});

test('notation and entryLabel show snak paths, wrapping, duck targets, and conflict/truncated annotations', () => {
  const torus = structuredClone(settings);
  torus.sides.W.torus = true;
  torus.sides.B.void = 'remove';
  assert.equal(notation({ type: 'spread', from: { x: 4, y: 0 }, drops: [{ at: { x: 0, y: 0 }, count: 1 }, { at: { x: 0, y: 1 }, count: 1 }], duck: { x: 1, y: 1 } }, torus, 'W'), '2e1>1+1 / Db2');
  assert.equal(notation({ type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: -1, y: 0 }, count: 1 }] }, torus, 'B'), 'a1<');
  const dummy = initialState(settings);
  assert.equal(entryLabel({ state: dummy, actor: 'W', action: { type: 'spread', from: { x: 4, y: 0 }, drops: [{ at: { x: 0, y: 0 }, count: 1 }] } }, torus), 'e1>');
  assert.equal(entryLabel({ state: dummy, action: { type: 'place', at: { x: 2, y: 2 }, kind: 'F' }, label: 'Conflict' }, settings), 'c3 (conflict)');
  assert.equal(entryLabel({ state: dummy, label: 'Conflict' }, settings), 'Conflict');
  assert.equal(entryLabel({ state: dummy, action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 2 }] }, label: 'Spread stopped' }, settings), '2a1> (spread stopped)');
  assert.equal(entryLabel({ state: dummy }, settings), 'Hidden move');
});
