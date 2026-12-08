import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clockDelay, clockDisplay, FlightClock, recordClockSample, type ClockSample } from '../clock.js';

test('clockDisplay hits every second boundary exactly so the final second lasts a full 1000ms', () => {
  const clockAt = 10_000;
  const start = 3432;
  const expiry = clockAt + start;
  const transitions: { at: number; secs: number }[] = [];
  let now = clockAt;
  while (true) {
    const { secs, nextIn } = clockDisplay(start, clockAt, now, true);
    if (!transitions.length || transitions.at(-1)!.secs !== secs) transitions.push({ at: now, secs });
    if (!Number.isFinite(nextIn)) break;
    now += clockDelay(nextIn);
  }
  assert.deepEqual(transitions, [
    { at: 10_000, secs: 4 },
    { at: 10_432, secs: 3 },
    { at: 11_432, secs: 2 },
    { at: 12_432, secs: 1 },
    { at: 13_432, secs: 0 },
  ]);
  const last = transitions.find(t => t.secs === 1)!;
  assert.equal(expiry - last.at, 1000);
});

test('a mid-second refresh right before 1s still schedules the 0:01 transition on time', () => {
  const clockAt = 10_000;
  const remainingAtAnchor = 5000;
  // Refresh lands with 1010ms left: still 0:02, next update is in 10ms (not 250ms).
  const before = clockDisplay(remainingAtAnchor, clockAt, 13_990, true);
  assert.deepEqual(before, { secs: 2, nextIn: 10 });
  const atBoundary = clockDisplay(remainingAtAnchor, clockAt, 13_990 + clockDelay(before.nextIn), true);
  assert.deepEqual(atBoundary, { secs: 1, nextIn: 1000 });
  const atExpiry = clockDisplay(remainingAtAnchor, clockAt, 14_000 + clockDelay(atBoundary.nextIn), true);
  assert.deepEqual(atExpiry, { secs: 0, nextIn: Infinity });
});

test('handles half-millisecond offsets, early wakeups, and slight clock underestimate', () => {
  // Half-ms offset from (sent + received) / 2 right before a boundary.
  const half = clockDisplay(5000, 10_000, 13_999.5, true);
  assert.deepEqual(half, { secs: 2, nextIn: 0.5 });
  assert.equal(clockDelay(half.nextIn), 1);
  const afterHalf = clockDisplay(5000, 10_000, 14_000.5, true);
  assert.equal(afterHalf.secs, 1);
  assert.equal(clockDelay(afterHalf.nextIn), 1000);

  // Slight clock underestimate (now < clockAt) does not inflate display or wake early.
  const early = clockDisplay(3432, 10_000, 9_990, true);
  assert.deepEqual(early, { secs: 4, nextIn: 442 });
  assert.deepEqual(clockDisplay(3432, 10_000, 9_990 + clockDelay(early.nextIn), true), { secs: 3, nextIn: 1000 });

  // Stopped, missing anchor, or already zero clocks do not reschedule.
  assert.deepEqual(clockDisplay(3432, 10_000, 12_000, false), { secs: 4, nextIn: Infinity });
  assert.deepEqual(clockDisplay(3432, undefined, 12_000, true), { secs: 4, nextIn: Infinity });
  assert.deepEqual(clockDisplay(0, 10_000, 9_990, true), { secs: 0, nextIn: Infinity });
});

test('live legs meet at receipt time with steady delivery lag, without a minimum buffer', () => {
  for (const lag of [0, 3, 80, 180]) {
    const clock = new FlightClock();
    for (const depart of [1000, 1300, 1600]) {
      const wall = depart + lag, local = wall - 500;
      if (depart !== 1000) assert.equal(clock.time(local), depart); // previous hand just reached the square
      clock.observe([{ depart }], wall, depart + lag / 2, depart, local);
      assert.equal(clock.time(local), depart);
      assert.equal(clock.time(local + 150), depart + 150);
      // An unrelated poll mid-leg doesn't restart the animation or train it to use half an RTT.
      clock.observe([{ depart }], wall + 180, wall + 179, undefined, local + 180);
    }
    clock.observe([], 1900 + lag, 1900 + lag / 2, 1900, 1400 + lag);
    assert.equal(clock.time(1500 + lag), undefined);
  }
});

test('jitter leaves only residual waits; an early continuation moves immediately and lag changes do not rewind', () => {
  const clock = new FlightClock();
  let wait = 0;
  const lags = [80, 90, 75, 85, 78, 88];
  for (const [i, lag] of lags.entries()) {
    const depart = 1000 + 300 * i;
    const received = depart + lag;
    const before = clock.time(received);
    if (before !== undefined) wait += Math.max(0, before - depart);
    clock.observe([{ depart }], received, depart + lag / 2, depart, received);
    assert.ok(clock.time(received)! >= Math.max(depart, before ?? 0));
    assert.ok(clock.time(received + 1)! > clock.time(received)!);
  }
  // Previously every boundary stalled for its full delivery lag (416 ms here).
  assert.ok(wait < 50, `accumulated overrun at the leg boundaries: ${wait} ms`);
});

test('joining mid-flight, idle time, and late or batched updates do not build a backlog', () => {
  const clock = new FlightClock();
  clock.observe([{ depart: 1000 }], 1820, 1800, undefined, 0);
  assert.equal(clock.time(0), 1800); // full snapshot fallback, not the age of the flight
  clock.observe([], 1920, 1900, 1880, 100);
  clock.observe([{ depart: 20_000 }], 22_000, 21_990, 20_000, 20_180);
  assert.equal(clock.time(20_180), 21_750); // large outlier: bounded, no replay of missed legs
  clock.observe([], 22_010, 22_000, undefined, 20_190);
  clock.observe([{ depart: 40_000 }], 40_006, 40_004, 40_000, 38_186);
  assert.equal(clock.time(38_186), 40_000); // fresh fast connection after idle
});

test('recordClockSample picks the fastest sample, prefers newer ties, and ignores negative RTT', () => {
  let samples: ClockSample[] = [];
  let res = recordClockSample(samples, 1050, 1000, 1040); // rtt 40, offset +30
  samples = res.samples;
  assert.equal(res.offset, 30);

  res = recordClockSample(samples, 1020, 1000, 1010); // rtt 10, offset +15
  samples = res.samples;
  assert.equal(res.offset, 15);

  res = recordClockSample(samples, 1030, 1000, 1010); // tie rtt 10, newer offset +25
  samples = res.samples;
  assert.equal(res.offset, 25);

  res = recordClockSample(samples, 5000, 1050, 1000); // negative RTT from clock step
  assert.equal(res.offset, undefined);
  assert.equal(res.samples.length, 3);
});
