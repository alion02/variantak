import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coalesceRefresh } from '../refresh.js';

test('lobby refresh applies each response even when more updates arrive in flight', async () => {
  const requests: (() => void)[] = [];
  const applied: number[] = [];
  const refresh = coalesceRefresh(async () => {
    await new Promise<void>(resolve => { requests.push(resolve); });
    applied.push(applied.length + 1);
  });
  const first = refresh();
  await Promise.resolve();
  assert.equal(requests.length, 1);
  const second = refresh();
  assert.equal(refresh(), second);
  assert.equal(refresh(), second);
  assert.equal(requests.length, 1);
  requests[0]();
  await first;
  assert.deepEqual(applied, [1]);
  assert.equal(requests.length, 2);
  const third = refresh();
  assert.equal(refresh(), third);
  assert.equal(requests.length, 2);
  requests[1]();
  await second;
  assert.deepEqual(applied, [1, 2]);
  assert.equal(requests.length, 3);
  requests[2]();
  await third;
  assert.deepEqual(applied, [1, 2, 3]);
});

test('a failed refresh does not block the queued refresh', async () => {
  let requests = 0;
  const refresh = coalesceRefresh(async () => {
    if (++requests === 1) throw new Error('offline');
  });
  const first = refresh();
  await Promise.resolve();
  const second = refresh();
  await assert.rejects(first, /offline/);
  await second;
  assert.equal(requests, 2);
});
