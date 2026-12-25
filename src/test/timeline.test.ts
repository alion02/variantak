import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createKungFu, kungFuAt, runKungFu, submitKungFu } from '../kungfu.js';
import {
  type Action,
  applyAction,
  type Color,
  defaultSettings,
  initialState,
  type Settings,
  type State,
  settleFlights,
} from '../rules.js';
import {
  type Entry,
  entryLabel,
  type KungFuCooldowns,
  KungFuReplay,
  moveRows,
  notation,
  openingDemo,
  ownReserves,
  sandboxSettings as settings,
  Timeline,
} from '../timeline.js';

const entryAt = (timeline: Timeline, x: number, y: number) => {
  const old = timeline.current.state;
  const action = { type: 'place', kind: 'F', at: { x, y } } as const;
  return { state: applyAction(old, settings, action), actor: old.turn, action };
};

test('review reuses its step index until a move, takeback or replacement history changes it', () => {
  const start = { state: initialState(settings) };
  const timeline = new Timeline([start]);
  timeline.append(entryAt(timeline, 0, 0), 'a1', true);
  const steps = timeline.stepIndices;
  timeline.move(0);
  assert.equal(timeline.stepIndices, steps);
  timeline.stepBy(1);
  timeline.undo(true);
  assert.deepEqual(timeline.stepIndices, [0]);
  timeline.append(entryAt(timeline, 1, 0), 'b1', true);
  assert.deepEqual(timeline.stepIndices, [0, 1]);
  timeline.syncMain([start, { state: start.state }]); // Same length, but the second frame is not a move.
  assert.deepEqual(timeline.stepIndices, [0]);
});

test('sandbox forks on rewind and retains the entire main line', () => {
  const timeline = new Timeline(openingDemo());
  assert.equal(timeline.cursor, 14);
  timeline.move(11);
  const entry = entryAt(timeline, 0, 1);
  timeline.append(entry, notation(entry.action, settings), true);
  assert.equal(timeline.cursor, 12);
  assert.equal(timeline.main.length, 15);
  assert.deepEqual(timeline.branches, [{ id: 1, parentId: 0, forkIndex: 11, head: '6… a2' }]);
  const branch = timeline.selected;
  timeline.choose(0);
  assert.equal(timeline.cursor, 14);
  const mainBoard = timeline.current.state.board;
  assert.equal(mainBoard['0,1'], undefined);
  timeline.choose(branch);
  const branchBoard = timeline.current.state.board;
  assert.equal(branchBoard['0,1'][0].color, 'B');
});

test('a takeback keeps earlier review positions and returns a removed cursor to live play', () => {
  const timeline = new Timeline(openingDemo());
  timeline.move(11);
  timeline.syncMain(timeline.main.slice(0, 14));
  assert.equal(timeline.cursor, 11);
  assert.equal(timeline.atLive, false);
  timeline.syncMain(timeline.main.slice(0, 10));
  assert.equal(timeline.cursor, 9);
  assert.equal(timeline.atLive, true);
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

test('undo at the sandbox tip rolls back added and demo moves, but never the starting position', () => {
  const demo = openingDemo();
  const timeline = new Timeline([...demo]);
  timeline.move(11);
  assert.equal(timeline.canUndo(true), false);
  timeline.undo(true);
  assert.deepEqual(timeline.main, demo);
  assert.equal(timeline.cursor, 11);

  timeline.move(14);
  timeline.append(entryAt(timeline, 0, 1), 'a2', true);
  for (let i = demo.length - 1; i >= 0; i--) {
    assert.equal(timeline.canUndo(true), true);
    timeline.undo(true);
    assert.equal(timeline.current, demo[i]);
    assert.equal(timeline.atLive, true);
  }
  assert.equal(timeline.canUndo(true), false);
  timeline.undo(true);
  assert.deepEqual(timeline.main, [demo[0]]);
});

test('archived main is read-only; undoing the first analysis move returns to its fork', () => {
  const demo = openingDemo();
  const timeline = new Timeline([...demo]);
  assert.equal(timeline.canUndo(false), false);
  timeline.undo(false);
  timeline.move(11);
  timeline.append(entryAt(timeline, 0, 1), 'a2');
  const first = timeline.current;
  timeline.append(entryAt(timeline, 0, 2), 'a3');
  timeline.move(12);
  assert.equal(timeline.canUndo(false), false);
  timeline.undo(false);
  assert.equal(timeline.entries.length, 14);

  timeline.move(13);
  assert.equal(timeline.canUndo(false), true);
  timeline.undo(false);
  assert.equal(timeline.current, first);
  assert.equal(timeline.selected, 1);
  timeline.undo(false);
  assert.equal(timeline.selected, 0);
  assert.equal(timeline.cursor, 11);
  assert.deepEqual(timeline.branches, []);
  assert.deepEqual(timeline.main, demo);
});

test('undoing a sandbox move keeps earlier forks and prunes variations that inherit the move', () => {
  const timeline = new Timeline(openingDemo());
  timeline.move(11);
  timeline.append(entryAt(timeline, 0, 1), 'a2', true);
  const earlier = timeline.selected;
  const earlierTip = timeline.current;
  timeline.choose(0);
  timeline.move(13);
  timeline.append(entryAt(timeline, 0, 2), 'a3', true);
  timeline.choose(0);
  timeline.undo(true); // position 13 (the later fork) still exists
  assert.equal(timeline.branches.length, 2);
  timeline.undo(true);
  assert.deepEqual(
    timeline.branches.map(b => b.id),
    [earlier],
  );
  timeline.choose(earlier);
  assert.equal(timeline.current, earlierTip);
});

test('undo removes dependent descendants but reparents variations made in the shared prefix', () => {
  const timeline = new Timeline(openingDemo());
  timeline.move(11);
  timeline.append(entryAt(timeline, 0, 1), 'a2'); // first move of the branch being undone
  const parent = timeline.selected;
  timeline.append(entryAt(timeline, 0, 2), 'a3');
  timeline.move(12);
  timeline.append(entryAt(timeline, 1, 0), 'b1'); // child depends on a2
  timeline.append(entryAt(timeline, 0, 4), 'a5');
  timeline.move(13);
  timeline.append(entryAt(timeline, 0, 2), 'a3'); // grandchild also depends on a2
  timeline.move(0);
  timeline.append(entryAt(timeline, 1, 0), 'b1'); // does not depend on a2
  const survivor = timeline.selected;
  const tip = timeline.current;

  timeline.choose(parent);
  timeline.undo(false);
  assert.equal(timeline.branches.length, 4);
  timeline.undo(false);
  assert.equal(timeline.selected, 0);
  assert.equal(timeline.cursor, 11);
  assert.deepEqual(timeline.branches, [{ id: survivor, parentId: 0, forkIndex: 0, head: '1. b1' }]);
  timeline.choose(survivor);
  assert.equal(timeline.current, tip);
});

test('branching off a branch beyond main.length preserves every intermediate move', () => {
  const timeline = new Timeline(openingDemo()); // main length 15 (indices 0..14)
  timeline.move(13);
  for (const [x, y, name] of [
    [0, 1, 'a2'],
    [0, 2, 'a3'],
    [0, 4, 'a5'],
    [1, 0, 'b1'],
  ] as const) {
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

test('branch indents follow the branching depth, not the number of branches made', () => {
  const timeline = new Timeline(openingDemo());
  const heads = () => timeline.branches.map(b => b.head);
  timeline.move(11);
  timeline.append(entryAt(timeline, 0, 1), 'a2');
  // Stepping back out of a branch and trying other moves makes siblings, not children.
  timeline.stepBy(-1);
  timeline.append(entryAt(timeline, 0, 2), 'a3');
  timeline.stepBy(-1);
  timeline.append(entryAt(timeline, 0, 4), 'a5');
  assert.deepEqual(heads(), ['6… a2', '6… a3', '6… a5']);
  // So does forking from an even earlier inherited position.
  timeline.move(0);
  timeline.append(entryAt(timeline, 1, 0), 'b1');
  assert.equal(heads()[3], '1. b1');

  // Alternatives to a branch's later moves are one level deeper, and siblings of each other.
  timeline.choose(1);
  timeline.move(12);
  timeline.append(entryAt(timeline, 0, 2), 'a3');
  timeline.move(12);
  timeline.append(entryAt(timeline, 0, 4), 'a5');
  timeline.move(12);
  timeline.append(entryAt(timeline, 1, 0), 'b1');
  assert.deepEqual(
    timeline.branches.slice(4).map(b => [b.parentId, b.head]),
    [
      [1, '> 7. a5'],
      [1, '> 7. b1'],
    ],
  );
  timeline.append(entryAt(timeline, 0, 4), 'a5');
  timeline.move(13);
  timeline.append(entryAt(timeline, 0, 2), 'a3');
  assert.equal(heads().at(-1), '> > 7… a3');

  // From a nested branch, an existing sibling or the recorded move is selected rather than duplicated.
  const count = timeline.branches.length;
  timeline.move(11);
  timeline.append(entryAt(timeline, 0, 2), 'a3');
  assert.equal(timeline.selected, 2);
  timeline.move(11);
  timeline.append(timeline.main[12], 'main');
  assert.equal(timeline.selected, 0);
  assert.equal(timeline.cursor, 12);
  assert.equal(timeline.branches.length, count);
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
  const flight1 = {
    actor: 'W' as const,
    from: { x: 0, y: 0 },
    to: { x: 1, y: 0 },
    depart: 4000,
    arrive: 4400,
    pieces: [
      { color: 'W' as const, kind: 'F' as const },
      { color: 'W' as const, kind: 'C' as const },
    ],
  };
  const s1 = { ...s0, board: {}, last: [{ x: 0, y: 0 }] };
  const flight2 = {
    actor: 'W' as const,
    from: { x: 1, y: 0 },
    to: { x: 2, y: 0 },
    depart: 4400,
    arrive: 4800,
    pieces: [{ color: 'W' as const, kind: 'C' as const }],
  };
  const s2 = {
    ...s0,
    board: { '1,0': [{ color: 'W' as const, kind: 'F' as const }] },
    last: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
    ],
  };
  const placeB = { type: 'place' as const, at: { x: 4, y: 4 }, kind: 'F' as const };
  const s3 = applyAction(s2, ks, placeB, 'B', { ignoreTurn: true });
  const spreadW = {
    type: 'spread' as const,
    from: { x: 0, y: 0 },
    drops: [
      { at: { x: 1, y: 0 }, count: 1 },
      { at: { x: 2, y: 0 }, count: 1 },
    ],
  };
  const s4 = {
    ...s3,
    ply: s3.ply + 1,
    board: { ...s3.board, '2,0': [{ color: 'W' as const, kind: 'C' as const }] },
    last: [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 2, y: 0 },
    ],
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

  // The synthetic landing is not a branch move, so an alternative played from it is a sibling.
  timeline.stepBy(-1);
  assert.equal(timeline.current.label, 'Flights land');
  const other = { type: 'place' as const, at: { x: 0, y: 3 }, kind: 'F' as const };
  const otherState = applyAction(timeline.current.state, ks, other, 'W', { ignoreTurn: true });
  timeline.append({ state: otherState, action: other, actor: 'W' }, 'a4', false, ks);
  assert.deepEqual(
    timeline.branches.map(b => [b.parentId, b.forkIndex]),
    [
      [0, 3],
      [0, 3],
    ],
  );
  assert.equal(timeline.entries.length, 6);
  assert.equal(timeline.entries[4].label, 'Flights land');
  timeline.remove(2);
  timeline.choose(1);
  timeline.stepBy(Infinity);

  timeline.undo(false);
  assert.deepEqual(timeline.branches, []);
  assert.equal(timeline.current, frames[3]); // undo discards the synthetic landing as well
  assert.equal(timeline.time, 4550);
  timeline.seekTime(4900, 5000);
  assert.equal(timeline.cursor, frames.length - 1);
  assert.equal(timeline.canUndo(true), false); // last frame but still scrubbing
});

test('notation and entryLabel show snak paths without repeating unchanged directions, wrapping, duck targets, and annotations', () => {
  const torus = structuredClone(settings);
  torus.sides.W.torus = true;
  torus.sides.B.void = 'remove';
  assert.equal(
    notation(
      {
        type: 'spread',
        from: { x: 4, y: 0 },
        drops: [
          { at: { x: 0, y: 0 }, count: 1 },
          { at: { x: 0, y: 1 }, count: 1 },
        ],
        duck: { x: 1, y: 1 },
      },
      torus,
      'W',
    ),
    '2e1>1+1@b2',
  );
  assert.equal(
    notation({ type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: -1, y: 0 }, count: 1 }] }, torus, 'B'),
    'a1<',
  );
  const six = defaultSettings(6);
  assert.equal(
    notation(
      {
        type: 'spread',
        from: { x: 1, y: 0 },
        drops: [
          { at: { x: 0, y: 0 }, count: 1 },
          { at: { x: 0, y: 1 }, count: 1 },
          { at: { x: 0, y: 2 }, count: 1 },
          { at: { x: 0, y: 3 }, count: 1 },
          { at: { x: 0, y: 4 }, count: 1 },
          { at: { x: 0, y: 5 }, count: 1 },
        ],
      },
      six,
      'W',
    ),
    '6b1<1+11111',
  );
  assert.equal(
    notation(
      {
        type: 'spread',
        from: { x: 1, y: 2 },
        drops: [
          { at: { x: 2, y: 2 }, count: 2 },
          { at: { x: 2, y: 1 }, count: 1 },
          { at: { x: 2, y: 0 }, count: 2 },
        ],
      },
      settings,
      'W',
    ),
    '5b3>2-12',
  );
  assert.equal(
    notation(
      {
        type: 'spread',
        from: { x: 0, y: 0 },
        drops: [
          { at: { x: 1, y: 0 }, count: 1 },
          { at: { x: 0, y: 0 }, count: 1 },
          { at: { x: 1, y: 0 }, count: 1 },
        ],
      },
      settings,
      'W',
    ),
    '3a1>1<1>1',
  );
  const dummy = initialState(settings);
  assert.equal(
    entryLabel(
      {
        state: dummy,
        actor: 'W',
        action: { type: 'spread', from: { x: 4, y: 0 }, drops: [{ at: { x: 0, y: 0 }, count: 1 }] },
      },
      torus,
    ),
    'e1>',
  );
  assert.equal(
    entryLabel({ state: dummy, action: { type: 'place', at: { x: 2, y: 2 }, kind: 'F' }, label: 'Conflict' }, settings),
    'c3#',
  );
  assert.equal(entryLabel({ state: dummy, label: 'Conflict' }, settings), 'Conflict');
  assert.equal(
    entryLabel(
      {
        state: dummy,
        action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 2 }] },
        label: 'Spread stopped',
      },
      settings,
    ),
    '2a1>',
  );
  assert.equal(entryLabel({ state: dummy }, settings), 'Hidden move');
});

test('doubled and Thue-Morse pair each turn without holes regardless of White/Black order', () => {
  const expected = {
    doubled: [
      { moveNum: 1, W: 1, B: 2 },
      { moveNum: 2, W: 4, B: 3 },
      { moveNum: 3, W: 5, B: 6 },
      { moveNum: 4, W: 8, B: 7 },
    ],
    'thue-morse': [
      { moveNum: 1, W: 1, B: 2 },
      { moveNum: 2, W: 4, B: 3 },
      { moveNum: 3, W: 6, B: 5 },
      { moveNum: 4, W: 7, B: 8 },
    ],
  };
  for (const order of ['doubled', 'thue-morse'] as const) {
    const s = { ...settings, order };
    const entries: Entry[] = [{ state: initialState(s) }];
    for (let i = 0; i < 8; i++) {
      const state = entries[i].state;
      const action = { type: 'place', kind: 'F', at: { x: i % 4, y: Math.floor(i / 4) } } as const;
      entries.push({ action, actor: state.turn, state: applyAction(state, s, action) });
    }
    assert.deepEqual(moveRows(entries, order), expected[order]);

    const timeline = new Timeline(entries);
    timeline.move(2);
    const firstState = timeline.current.state;
    const firstAction = { type: 'place', kind: 'F', at: { x: 4, y: 0 } } as const;
    timeline.append(
      { action: firstAction, actor: firstState.turn, state: applyAction(firstState, s, firstAction) },
      'e1',
      false,
      s,
    );
    assert.equal(timeline.branches[0].head, '2… e1');
    assert.deepEqual(moveRows(timeline.entries, order).at(-1), { moveNum: 2, B: 3 });

    const secondState = timeline.current.state;
    const secondAction = { type: 'place', kind: 'F', at: { x: 4, y: 1 } } as const;
    timeline.append(
      { action: secondAction, actor: secondState.turn, state: applyAction(secondState, s, secondAction) },
      'e2',
      false,
      s,
    );
    assert.deepEqual(moveRows(timeline.entries, order).at(-1), { moveNum: 2, W: 4, B: 3 });
  }
});

test('alternating odd-ply TPS and kung-fu separate turns, while simultak keeps rounds together', () => {
  const base = initialState(settings);
  const entries: Entry[] = [
    { state: base },
    ...(['W', 'W', 'B'] as const).map((actor, i) => ({
      state: { ...base, ply: i + 1 },
      actor,
    })),
  ];
  assert.deepEqual(moveRows(entries, 'kung-fu'), [
    { moveNum: 1, W: 1 },
    { moveNum: 1, W: 2 },
    { moveNum: 2, B: 3 },
  ]);
  // As if starting from a Black-to-move TPS (odd ply), then resolving a W/B round.
  assert.deepEqual(moveRows(entries.slice(1), 'simultak'), [{ moveNum: 1, W: 1, B: 2 }]);
  // In alternating from a Black-to-move TPS (ply 1), Black finishes turn 1 and White starts turn 2.
  const oddAlt: Entry[] = [
    { state: { ...base, ply: 1, turn: 'B' } },
    { state: { ...base, ply: 2, turn: 'W' }, actor: 'B' },
    { state: { ...base, ply: 3, turn: 'B' }, actor: 'W' },
    { state: { ...base, ply: 4, turn: 'W' }, actor: 'B' },
  ];
  assert.deepEqual(moveRows(oddAlt, 'alternating'), [
    { moveNum: 1, B: 1 },
    { moveNum: 2, W: 2, B: 3 },
  ]);
});

test('kung-fu spread resolves in place in sidebar move rows from takeoff through each drop', () => {
  const s = defaultSettings(5);
  s.order = 'kung-fu';
  s.opening = 'none';
  const base = initialState(s);
  const b3 = { x: 1, y: 2 },
    c3 = { x: 2, y: 2 },
    c2 = { x: 2, y: 1 },
    c1 = { x: 2, y: 0 };

  const e0: Entry = { state: base, label: 'Start', at: 4000 };
  const e1: Entry = {
    state: base,
    actor: 'W',
    at: 4000,
    spread: { id: 1, from: b3, drops: [], to: c3, carry: 5 },
  };
  const e2: Entry = {
    state: { ...base, ply: 1 },
    actor: 'B',
    at: 4200,
    action: { type: 'place', at: { x: 4, y: 4 }, kind: 'F' },
  };
  const e3: Entry = {
    state: { ...base, ply: 2 },
    actor: 'W',
    at: 4400,
    action: { type: 'place', at: { x: 0, y: 0 }, kind: 'F' },
  };
  const e4: Entry = {
    state: { ...base, ply: 2 },
    actor: 'W',
    at: 5000,
    spread: { id: 1, from: b3, drops: [{ at: c3, count: 2 }], to: c2, carry: 5 },
  };
  const e5: Entry = {
    state: { ...base, ply: 2 },
    actor: 'W',
    at: 6000,
    spread: {
      id: 1,
      from: b3,
      drops: [
        { at: c3, count: 2 },
        { at: c2, count: 1 },
      ],
      to: c1,
      carry: 5,
    },
  };
  const e6: Entry = {
    state: { ...base, ply: 3 },
    actor: 'W',
    at: 7000,
    action: {
      type: 'spread',
      from: b3,
      drops: [
        { at: c3, count: 2 },
        { at: c2, count: 1 },
        { at: c1, count: 2 },
      ],
    },
    spread: {
      id: 1,
      from: b3,
      drops: [
        { at: c3, count: 2 },
        { at: c2, count: 1 },
        { at: c1, count: 2 },
      ],
      carry: 5,
    },
  };
  const e7: Entry = {
    state: { ...base, ply: 4 },
    actor: 'B',
    at: 7500,
    action: { type: 'place', at: { x: 3, y: 4 }, kind: 'F' },
  };
  const e8: Entry = {
    state: { ...base, ply: 5 },
    actor: 'W',
    at: 8000,
    action: { type: 'place', at: { x: 0, y: 1 }, kind: 'F' },
  };

  assert.equal(entryLabel(e1, s), '5b3>…');
  assert.equal(entryLabel(e4, s), '5b3>2-…');
  assert.equal(entryLabel(e5, s), '5b3>2-1…');
  assert.equal(entryLabel(e6, s), '5b3>2-12');

  // Single-piece and straight multi-drop in-flight labels
  assert.equal(
    entryLabel({ state: base, actor: 'W', spread: { id: 2, from: b3, drops: [], to: c3, carry: 1 } }, s),
    'b3>…',
  );
  assert.equal(
    entryLabel(
      {
        state: base,
        actor: 'W',
        spread: { id: 3, from: b3, drops: [{ at: c3, count: 1 }], to: { x: 3, y: 2 }, carry: 3 },
      },
      s,
    ),
    '3b3>1…',
  );

  // Live resolution updates Row 1 White in place without shifting later moves or duplicating move numbers
  assert.deepEqual(moveRows([e0, e1], s.order), [{ moveNum: 1, W: 1 }]);
  assert.deepEqual(moveRows([e0, e1, e2, e3], s.order), [
    { moveNum: 1, W: 1, B: 2 },
    { moveNum: 2, W: 3 },
  ]);
  assert.deepEqual(moveRows([e0, e1, e2, e3, e4], s.order), [
    { moveNum: 1, W: 4, B: 2 },
    { moveNum: 2, W: 3 },
  ]);
  assert.deepEqual(moveRows([e0, e1, e2, e3, e4, e5], s.order), [
    { moveNum: 1, W: 5, B: 2 },
    { moveNum: 2, W: 3 },
  ]);
  assert.deepEqual(moveRows([e0, e1, e2, e3, e4, e5, e6, e7, e8], s.order), [
    { moveNum: 1, W: 6, B: 2 },
    { moveNum: 2, W: 3, B: 7 },
    { moveNum: 3, W: 8 },
  ]);

  const tl = new Timeline([e0, e1, e2, e3, e4, e5]);
  assert.deepEqual(tl.stepIndices, [0, 2, 3, 5]);
  tl.syncMain([e0, e1, e2, e3, e4, e5, e6, e7, e8]);
  assert.deepEqual(tl.stepIndices, [0, 2, 3, 6, 7, 8]);
});

test('own reserve counts follow the viewer placements, including the colours an opening borrows', () => {
  const s = defaultSettings(5); // The swap opening: each side places the opponent's flat.
  const start = initialState(s);
  const place = (state: State, actor: Color, x: number): Entry => {
    const action = { type: 'place' as const, kind: 'F' as const, at: { x, y: 0 } };
    return { state: applyAction(state, s, action, actor), actor, action };
  };
  const white = place(start, 'W', 0);
  const black = place(white.state, 'B', 1);
  const entries: Entry[] = [{ state: start }, white, black];

  assert.deepEqual(ownReserves(s, entries, 0, 'W'), { stones: 21, caps: 1 });
  assert.deepEqual(ownReserves(s, entries, 1, 'W'), { stones: 21, caps: 1 }); // White's own flat was Black's
  assert.deepEqual(ownReserves(s, entries, 1, 'B'), { stones: 20, caps: 1 });
  assert.deepEqual(ownReserves(s, entries, 2, 'W'), { stones: 20, caps: 1 }); // Black placed White's flat
  assert.deepEqual(ownReserves(s, entries, 2, 'B'), { stones: 20, caps: 1 });

  // A void spread can hand back pieces the viewer never saw leave.
  const returned = { ...s, sides: { ...s.sides, W: { ...s.sides.W, void: 'return' as const } } };
  assert.equal(ownReserves(returned, entries, 2, 'W'), undefined);
});

test('own reserve counts ignore failed fog probes and Simultak conflicts', () => {
  const s = defaultSettings(5);
  s.opening = 'none';
  s.sides.W.fog = 'on';
  const start: State = {
    ...initialState(s),
    board: { '0,0': [{ color: 'W', kind: 'F' }], '4,4': [{ color: 'B', kind: 'S' }] },
  };
  // White's capstone probe hits Black's hidden wall on e5 and comes back to the reserve.
  const cap = { type: 'place' as const, at: { x: 4, y: 4 }, kind: 'C' as const };
  const failed = applyAction(start, s, cap, 'W');
  assert.deepEqual(failed.reserves, start.reserves);
  const probe: Entry = { state: failed, actor: 'W', action: cap };
  const entries: Entry[] = [{ state: start }, probe];
  assert.deepEqual(ownReserves(s, entries, 1, 'W'), { stones: 21, caps: 1 });

  // A real visible placement does spend its piece.
  const flat = { type: 'place' as const, at: { x: 1, y: 0 }, kind: 'F' as const };
  const placed = applyAction(failed, s, flat, 'B');
  const move: Entry = { state: placed, actor: 'B', action: flat };
  entries.push(move);
  assert.deepEqual(ownReserves(s, entries, 2, 'B'), { stones: 20, caps: 1 });

  // A Simultak conflict is recorded with the attempted action but never applied.
  const conflict: Entry = { state: placed, actor: 'W', action: cap, label: 'Conflict' };
  entries.push(conflict);
  assert.deepEqual(ownReserves(s, entries, 3, 'W'), { stones: 21, caps: 1 });
});

test('review clocks step through recorded entries, interpolate kung-fu time, and handle branches and legacy games', () => {
  const s = defaultSettings(5);
  const s0 = initialState(s);
  const a1 = { type: 'place' as const, kind: 'F' as const, at: { x: 0, y: 0 } };
  const b1 = { type: 'place' as const, kind: 'F' as const, at: { x: 1, y: 0 } };
  const s1 = applyAction(s0, s, a1);
  const s2 = applyAction(s1, s, b1);
  const recorded: Entry[] = [
    { state: s0, label: 'Start', clocks: { W: 60_000, B: 60_000 } },
    { state: s1, actor: 'W', action: a1, clocks: { W: 61_500, B: 60_000 } },
    { state: s2, actor: 'B', action: b1, clocks: { W: 61_500, B: 58_200 } },
  ];
  const timeline = new Timeline(recorded);
  assert.deepEqual(timeline.clocks(s, { W: 0, B: 0 }), { W: 61_500, B: 58_200 });
  timeline.move(0);
  assert.deepEqual(timeline.clocks(s, { W: 0, B: 0 }), { W: 60_000, B: 60_000 });
  timeline.stepBy(1);
  assert.deepEqual(timeline.clocks(s, { W: 0, B: 0 }), { W: 61_500, B: 60_000 });

  // Forking an analysis branch keeps recorded clocks in the shared prefix and omits unrecorded branch moves.
  const alt = { type: 'place' as const, kind: 'F' as const, at: { x: 2, y: 2 } };
  timeline.append({ state: applyAction(s1, s, alt), actor: 'B', action: alt }, 'c3', false, s);
  assert.equal(timeline.selected, 1);
  assert.equal(timeline.clocks(s, { W: 61_500, B: 58_200 }), undefined);
  timeline.stepBy(-1);
  assert.deepEqual(timeline.clocks(s), { W: 61_500, B: 60_000 });
  timeline.choose(0);
  assert.deepEqual(timeline.clocks(s), { W: 61_500, B: 60_000 });

  // Legacy games without per-entry clocks use the final balance only at the tip, not on earlier moves.
  const legacy = new Timeline(recorded.map(({ clocks: _, ...entry }) => entry));
  assert.deepEqual(legacy.clocks(s, { W: 12_000, B: 0 }), { W: 12_000, B: 0 });
  legacy.move(1);
  assert.equal(legacy.clocks(s, { W: 12_000, B: 0 }), undefined);

  // Kung-fu continuous scrubbing interpolates timed sides between events and freezes once finished.
  const ks = defaultSettings(5);
  ks.order = 'kung-fu';
  ks.opening = 'none';
  ks.sides.W.base = 30;
  ks.sides.B.base = 0; // Asymmetric: White timed, Black untimed.
  const kf0 = initialState(ks);
  const kf1 = applyAction(kf0, ks, a1, 'W', { ignoreTurn: true });
  const kfEnd: State = { ...kf1, result: { winner: 'B', reason: 'time' } };
  const kf = new Timeline([
    { state: kf0, label: 'Start', at: 4000, clocks: { W: 30_000, B: 0 } },
    { state: kf1, actor: 'W', action: a1, at: 6500, clocks: { W: 29_500, B: 0 } },
    { state: kfEnd, actor: 'W', label: 'Time', at: 36_000, clocks: { W: 0, B: 0 } },
  ]);
  assert.deepEqual(kf.clocks(ks), { W: 0, B: 0 });
  assert.deepEqual(kf.clocks(ks, undefined, 40_000), { W: 0, B: 0 }); // Terminal result freezes clocks.
  kf.seekTime(5200);
  assert.deepEqual(kf.clocks(ks), { W: 28_800, B: 0 });
  kf.seekTime(6500);
  assert.deepEqual(kf.clocks(ks), { W: 29_500, B: 0 });
  kf.seekTime(10_000);
  assert.deepEqual(kf.clocks(ks), { W: 26_000, B: 0 });

  // Live kung-fu scrubbing into an active flight past the latest entry still interpolates.
  const liveKf = new Timeline([{ state: kf0, label: 'Start', at: 4000, clocks: { W: 30_000, B: 20_000 } }]);
  ks.sides.B.base = 20;
  liveKf.seekTime(4750, 5000);
  assert.deepEqual(liveKf.clocks(ks, undefined, 5000), { W: 29_250, B: 19_250 });
});

function kungFuSettings(): Settings {
  const s = defaultSettings(5);
  s.order = 'kung-fu';
  s.opening = 'none';
  for (const side of Object.values(s.sides)) {
    side.travelMs = 100;
    side.placementMs = 350;
    side.movementMs = 200;
    side.fill = side.flatOut = false;
    side.road = 'off';
  }
  return s;
}
const place = (x: number, y = 0, kind: 'F' | 'S' | 'C' = 'F'): Action => ({ type: 'place', at: { x, y }, kind });
const spreadFrom = (from: { x: number; y: number }, ...to: number[]): Action => ({
  type: 'spread',
  from,
  drops: to.map(x => ({ at: { x, y: from.y }, count: 1 })),
});

test('review cooldowns replay to exactly what the server charged at every recorded event', () => {
  const s = kungFuSettings();
  s.sides.B.duck = true;
  const run = createKungFu(1000);
  let state = initialState(s);
  state.board['0,0'] = [
    { color: 'B', kind: 'F' },
    { color: 'W', kind: 'F' },
    { color: 'W', kind: 'F' },
  ];
  state.board['1,0'] = [{ color: 'B', kind: 'F' }];
  const entries: Entry[] = [{ state, at: run.startAt }];
  const charged: KungFuCooldowns[] = [{ placements: {}, squares: {} }];
  const settled: number[] = [0];
  const drain = () => {
    for (;;) {
      const at = kungFuAt(run);
      if (!Number.isFinite(at)) return;
      const changes = runKungFu(run, state, s, at);
      if (!changes.length) return; // A blocked premove waits for a later submission.
      for (const { state: next, flights, ...entry } of changes) {
        state = next;
        entries.push({ ...entry, state, at, ...(flights.length ? { flights } : {}) });
        charged.push({ placements: { ...run.placements }, squares: { ...run.squares } });
      }
      // Only the last event of a timestamp has an engine state to compare against.
      settled.push(entries.length - 1);
    }
  };
  const send = (actor: Color, action: Action, at: number) => {
    submitKungFu(run, state, s, action, actor, at);
    drain();
  };

  send('W', place(2), 4000); // a plain placement
  send('B', { ...place(3), duck: { x: 4, y: 0 } }, 4010); // a placement that also moves the duck
  send('W', spreadFrom({ x: 0, y: 0 }, 1, 2, 3), 4100); // three legs, emptying the origin
  send('B', { ...place(1, 1, 'S'), duck: { x: 0, y: 1 } }, 4500); // a wall that moves the duck again
  send('B', spreadFrom({ x: 1, y: 0 }, 2, 3), 4600); // a spread that empties its own origin
  send('W', place(0), 4800); // a placement onto the emptied origin
  send('B', place(0, 2, 'C'), 4800); // a premove that is illegal at takeoff: no cooldown
  send('W', place(1, 3), 5000);

  assert.ok(entries.length > 8, `expected a busy replay, got ${entries.length} entries`);
  const replay = new KungFuReplay();
  for (const i of settled) assert.deepEqual(replay.at(entries, i, s), charged[i], `entry ${i}`);
  // Scrubbing back replays from the start; a replaced history is not reused.
  assert.deepEqual(replay.at(entries, 0, s), charged[0]);
  for (const i of settled) assert.deepEqual(replay.at(entries, i, s), charged[i], `replayed entry ${i}`);
  const replaced = entries.map((entry, i) => (i ? { ...entry } : entry));
  assert.deepEqual(replay.at(replaced, settled.at(-1)!, s), charged[settled.at(-1)!]);
});

test('a masked replay charges nothing, and untimed entries charge nothing either', () => {
  const s = kungFuSettings();
  const start = initialState(s);
  start.board['0,0'] = [{ color: 'W', kind: 'F' }];
  const own: Entry = {
    state: applyAction(start, s, place(1), 'W', { ignoreTurn: true }),
    actor: 'W',
    action: place(1),
    at: 4000,
    visible: ['0,0', '1,0'],
  };
  const hidden: Entry = {
    state: applyAction(own.state, s, place(3), 'B', { ignoreTurn: true }),
    actor: 'B',
    action: place(3),
    at: 4100,
    visible: ['0,0', '1,0'],
  };
  const seen: Entry = {
    state: applyAction(hidden.state, s, place(2), 'W', { ignoreTurn: true }),
    actor: 'W',
    action: place(2),
    at: 4200,
    visible: ['0,0', '1,0', '2,0', '3,0'],
  };
  const entries = [{ state: start, at: 3000, visible: ['0,0'] }, own, hidden, seen];
  // A fogged viewer never receives the changes it could not see, so its replay cannot date the
  // cooldowns of the squares it can; nothing is invented for it.
  const replay = new KungFuReplay();
  for (const i of [0, 1, 2, 3])
    assert.deepEqual(replay.at(entries, i, s), { placements: {}, squares: {} }, `masked entry ${i}`);

  // The same positions, once the archive is revealed, charge both movers and every changed square.
  const open = entries.map(({ visible: _visible, ...entry }) => entry);
  assert.deepEqual(new KungFuReplay().at(open, 3, s), {
    placements: { W: 4550, B: 4450 },
    squares: { '1,0': 4200, '2,0': 4400, '3,0': 4300 },
  });
  assert.deepEqual(new KungFuReplay().at(open, 1, s), { placements: { W: 4350 }, squares: { '1,0': 4200 } });

  // Analysis branches and the start position carry no timestamp, so they charge nothing.
  const untimed: Entry[] = [
    open[0],
    { ...open[1], at: undefined },
    { state: seen.state, actor: 'W', action: place(2) },
  ];
  assert.deepEqual(new KungFuReplay().at(untimed, 2, s), { placements: {}, squares: {} });
  assert.deepEqual(new KungFuReplay().at([], 0, s), { placements: {}, squares: {} });
});

test('simultak steps and highlights paired rounds, conflicts, adjudications, and analysis branches', () => {
  const s = { ...defaultSettings(5), order: 'simultak' as const };
  const s0 = initialState(s);
  const w1 = applyAction(s0, s, place(0, 0), 'W', { ignoreTurn: true, deferTurn: true });
  const r1 = applyAction(w1, s, place(1, 0), 'B', { ignoreTurn: true, deferTurn: true });
  const w2 = applyAction(r1, s, place(2, 2), 'W', { ignoreTurn: true, deferTurn: true });
  const r2 = applyAction(w2, s, place(3, 3), 'B', { ignoreTurn: true, deferTurn: true });
  const resigned: State = { ...r2, result: { winner: 'B', reason: 'resign' } };
  const entries: Entry[] = [
    { state: s0, label: 'Start' },
    { state: w1, actor: 'W', action: place(0, 0) },
    { state: r1, actor: 'B', action: place(1, 0) },
    { state: r1, actor: 'W', action: place(2, 2), label: 'Conflict' },
    { state: r1, actor: 'B', action: place(2, 2), label: 'Conflict' },
    { state: w2, actor: 'W', action: place(2, 2) },
    { state: r2, actor: 'B', action: place(3, 3) },
    { state: resigned, actor: 'W', label: 'Resignation' },
  ];

  const tl = new Timeline(entries, 'simultak');
  assert.deepEqual(tl.stepIndices, [0, 2, 4, 6, 7]);
  assert.equal(tl.cursor, 7);
  assert.deepEqual(tl.activeEntries, [7]);

  // Stepping back skips intermediate White-only states and lands on paired rounds.
  tl.stepBy(-1);
  assert.equal(tl.cursor, 6);
  assert.deepEqual(tl.activeEntries, [5, 6]);
  tl.stepBy(-1);
  assert.equal(tl.cursor, 4);
  assert.deepEqual(tl.activeEntries, [3, 4]);
  tl.stepBy(-1);
  assert.equal(tl.cursor, 2);
  assert.deepEqual(tl.activeEntries, [1, 2]);
  tl.stepBy(-1);
  assert.equal(tl.cursor, 0);
  assert.deepEqual(tl.activeEntries, []);

  // Stepping forward also advances by pairs.
  tl.stepBy(1);
  assert.equal(tl.cursor, 2);
  assert.deepEqual(tl.activeEntries, [1, 2]);
  tl.stepBy(1);
  assert.equal(tl.cursor, 4);
  assert.deepEqual(tl.activeEntries, [3, 4]);
  tl.stepBy(1);
  assert.equal(tl.cursor, 6);
  assert.deepEqual(tl.activeEntries, [5, 6]);
  tl.stepBy(1);
  assert.equal(tl.cursor, 7);
  assert.equal(tl.atLive, true);

  // Spanning adjudication (e.g. No legal actions) is its own unpaired step.
  const noLegal = new Timeline([...entries.slice(0, 3), { state: r1, label: 'No legal actions' }], 'simultak');
  assert.deepEqual(noLegal.stepIndices, [0, 2, 3]);
  assert.deepEqual(noLegal.activeEntries, [3]);
  noLegal.stepBy(-1);
  assert.equal(noLegal.cursor, 2);
  assert.deepEqual(noLegal.activeEntries, [1, 2]);

  // Replaying White's recorded move from Round 2 lands on the intermediate entry, highlights only it,
  // and Prev/Next snap cleanly back to Round 2 or forward to Round 3.
  tl.move(4);
  tl.append({ state: w2, actor: 'W', action: place(2, 2) }, 'c3', false, s);
  assert.equal(tl.selected, 0);
  assert.equal(tl.cursor, 5);
  assert.deepEqual(tl.activeEntries, [5]);
  tl.stepBy(-1);
  assert.equal(tl.cursor, 4);
  assert.deepEqual(tl.activeEntries, [3, 4]);
  tl.move(5);
  tl.stepBy(1);
  assert.equal(tl.cursor, 6);
  assert.deepEqual(tl.activeEntries, [5, 6]);

  // Analysis branch: single move highlights alone, completing the pair (even Black-first) pairs both,
  // and undoing reverts back to the single move.
  tl.move(2);
  const altB = applyAction(r1, s, place(4, 4), 'B', { ignoreTurn: true, deferTurn: true });
  tl.append({ state: altB, actor: 'B', action: place(4, 4) }, 'e5', false, s);
  assert.deepEqual(tl.stepIndices, [0, 2, 3]);
  assert.deepEqual(tl.activeEntries, [3]);
  const altW = applyAction(altB, s, place(4, 3), 'W', { ignoreTurn: true, deferTurn: true });
  tl.append({ state: altW, actor: 'W', action: place(4, 3) }, 'e4', false, s);
  assert.deepEqual(tl.stepIndices, [0, 2, 4]);
  assert.deepEqual(tl.activeEntries, [3, 4]);
  tl.stepBy(-1);
  assert.equal(tl.cursor, 2);
  assert.deepEqual(tl.activeEntries, [1, 2]);
  tl.stepBy(1);
  assert.equal(tl.cursor, 4);
  assert.deepEqual(tl.activeEntries, [3, 4]);
  tl.undo(false);
  assert.deepEqual(tl.stepIndices, [0, 2, 3]);
  assert.deepEqual(tl.activeEntries, [3]);

  // Non-simultak timelines keep single-move steps and single-move highlights.
  const alt = new Timeline(entries.slice(0, 3), 'alternating');
  assert.deepEqual(alt.stepIndices, [0, 1, 2]);
  assert.deepEqual(alt.activeEntries, [2]);
  alt.stepBy(-1);
  assert.equal(alt.cursor, 1);
  assert.deepEqual(alt.activeEntries, [1]);
});
