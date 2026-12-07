import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizePings } from '../network.js';

test('ping stays unavailable until a probe succeeds and clears on failure', () => {
  assert.deepEqual(summarizePings([]), { ping: null, average: null, jitter: null, failed: 0, probes: 0 });
  assert.deepEqual(summarizePings([null]), { ping: null, average: null, jitter: null, failed: 1, probes: 1 });
  assert.deepEqual(summarizePings([8, null]), { ping: null, average: 8, jitter: null, failed: 1, probes: 2 });
  assert.deepEqual(summarizePings([null, 4]), { ping: 4, average: 4, jitter: null, failed: 1, probes: 2 });
});

test('ping statistics use the 12 latest probes and jitter skips failed pairs', () => {
  const samples = [999, null, 10, 15, null, 30, 20, 20, 20, 20, 20, 20, 20, 20];
  assert.deepEqual(summarizePings(samples), { ping: 20, average: 215 / 11, jitter: 15 / 9, failed: 1, probes: 12 });
});
