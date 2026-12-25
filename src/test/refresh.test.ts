import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coalesceRefresh, type HistoryPage, readRoom, refreshTargets } from '../refresh.js';

test('lobby refresh applies each response even when more updates arrive in flight', async () => {
  const requests: (() => void)[] = [];
  const applied: number[] = [];
  const refresh = coalesceRefresh(async () => {
    await new Promise<void>(resolve => {
      requests.push(resolve);
    });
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

test('room reads append only a matching replay suffix and keep the new live state', async () => {
  const previous = { historyKey: 'room.W.live', history: ['start', 'move'], state: 'before' };
  const next = await readRoom(async query => {
    assert.equal(query, '?historyKey=room.W.live&historyFrom=2');
    return { ...previous, historyFrom: 2, history: ['leg'], state: 'after' };
  }, previous);
  assert.deepEqual(next.history, ['start', 'move', 'leg']);
  assert.equal(next.state, 'after');
  assert.deepEqual(previous.history, ['start', 'move']);
  // A queue/cooldown can change without a replay frame.
  const same = await readRoom(async () => ({ ...next, state: 'queued', historyFrom: 3, history: [] }), next);
  assert.equal(same.history, next.history);
  assert.equal(same.state, 'queued');
});

test('reset responses replace history; an unexpected suffix triggers a clean room read', async () => {
  const previous: HistoryPage<string> = { history: ['masked'], historyKey: 'live' };
  const archive: HistoryPage<string> = { history: ['start', 'takeoff', 'land'], historyKey: 'finished' };
  assert.equal(await readRoom(async () => archive, previous), archive);
  const queries: string[] = [];
  assert.equal(
    await readRoom(async query => {
      queries.push(query);
      return query ? { ...previous, historyFrom: 2, history: [] } : archive;
    }, previous),
    archive,
  );
  assert.deepEqual(queries, ['?historyKey=live&historyFrom=1', '']);
});

test('room-only notifications skip unrelated rooms and the lobby; generic updates resync both', () => {
  assert.deepEqual(refreshTargets({ games: ['a'], lists: false }, 'a'), { room: true, lists: false });
  assert.deepEqual(refreshTargets({ games: ['a'], lists: false }, 'b'), { room: false, lists: false });
  assert.deepEqual(refreshTargets({ games: ['a'], lists: false }), { room: false, lists: false });
  assert.deepEqual(refreshTargets({ games: ['a'] }, 'b'), { room: false, lists: true });
  assert.deepEqual(refreshTargets({}, 'b'), { room: true, lists: true });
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
