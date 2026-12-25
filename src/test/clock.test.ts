import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type ClockSample, clockDelay, clockDisplay, FlightClock, recordClockSample } from '../clock.js';

test('clockDisplay uses whole seconds down to 1:00, then switches to tenths below one minute', () => {
  const anchor = 63_432,
    clockAt = 10_000;
  const displayAt = (elapsed: number) => clockDisplay(anchor, clockAt, clockAt + elapsed, true);
  assert.deepEqual(displayAt(0), { secs: 64, nextIn: 432 });
  assert.deepEqual(displayAt(432), { secs: 63, nextIn: 1000 });
  assert.deepEqual(displayAt(3432), { secs: 60, nextIn: 1 });
  assert.deepEqual(displayAt(3433), { secs: 59, tenth: 9, nextIn: 100 });
  assert.deepEqual(displayAt(3533), { secs: 59, tenth: 8, nextIn: 100 });
});

test('the running clock heartbeats on whole seconds starting at ten remaining', () => {
  const clockAt = 10_000,
    display = (ms: number, counting = true, heartbeat = true) =>
      clockDisplay(ms, clockAt, clockAt, counting, heartbeat);
  assert.deepEqual(display(10_099), { secs: 10, tenth: 0, nextIn: 99 });
  assert.deepEqual(display(10_099, true, false), { secs: 10, tenth: 0, nextIn: 100 });
  assert.deepEqual(display(10_000), { secs: 10, tenth: 0, heartbeat: 0, nextIn: 1 });
  assert.deepEqual(display(9999), { secs: 9, tenth: 9, heartbeat: 1, nextIn: 100 });
  assert.deepEqual(display(9400), { secs: 9, tenth: 4, heartbeat: 600, nextIn: 1 });
  assert.deepEqual(display(9000), { secs: 9, tenth: 0, heartbeat: 0, nextIn: 1 });
  assert.deepEqual(display(8999), { secs: 8, tenth: 9, heartbeat: 1, nextIn: 100 });
  assert.equal(display(9400, false).heartbeat, undefined);
  assert.equal(display(9400, true, false).heartbeat, undefined);
  assert.equal(display(0).heartbeat, undefined);
});

test('the final tenth stays positive until expiry', () => {
  const anchor = 5000,
    clockAt = 10_000;
  const before = clockDisplay(anchor, clockAt, 14_990, true);
  assert.deepEqual(before, { secs: 0, tenth: 1, heartbeat: 990, nextIn: 10 });
  assert.deepEqual(clockDisplay(anchor, clockAt, 14_990 + clockDelay(before.nextIn), true), {
    secs: 0,
    tenth: 0,
    nextIn: Infinity,
  });
});

test('handles half-millisecond offsets, early wakeups, and slight clock underestimate', () => {
  const half = clockDisplay(5000, 10_000, 11_799.5, true);
  assert.deepEqual(half, { secs: 3, tenth: 2, heartbeat: 799.5, nextIn: 1 });
  assert.deepEqual(clockDisplay(5000, 10_000, 11_799.5 + clockDelay(half.nextIn), true), {
    secs: 3,
    tenth: 1,
    heartbeat: 800.5,
    nextIn: 100,
  });

  // Slight clock underestimate (now < clockAt) does not inflate the display or wake early.
  const early = clockDisplay(3432, 10_000, 9_990, true);
  assert.deepEqual(early, { secs: 3, tenth: 4, heartbeat: 568, nextIn: 43 });
  assert.deepEqual(clockDisplay(3432, 10_000, 9_990 + clockDelay(early.nextIn), true), {
    secs: 3,
    tenth: 3,
    heartbeat: 601,
    nextIn: 100,
  });

  // Stopped, missing anchor, or already zero clocks do not reschedule.
  assert.deepEqual(clockDisplay(3432, 10_000, 12_000, false), { secs: 3, tenth: 4, nextIn: Infinity });
  assert.deepEqual(clockDisplay(3432, undefined, 12_000, true), { secs: 3, tenth: 4, nextIn: Infinity });
  assert.deepEqual(clockDisplay(0, 10_000, 9_990, true), { secs: 0, tenth: 0, nextIn: Infinity });
});

test('live legs meet at receipt time with steady delivery lag, without a minimum buffer', () => {
  for (const lag of [0, 3, 80, 180]) {
    const clock = new FlightClock();
    for (const depart of [1000, 1300, 1600]) {
      const wall = depart + lag,
        local = wall - 500;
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
