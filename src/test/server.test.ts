import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Action, Color, FlightView, Settings, State } from '../rules.js';
import { defaultSettings, settleFlights } from '../rules.js';
import { createApp } from '../server.js';
import type { GameVisibility, Setup } from '../store.js';

function settings(overrides: Partial<Settings> = {}): Settings {
  const out = defaultSettings(5);
  for (const side of Object.values(out.sides)) {
    side.base = 0;
    side.road = 'off';
    side.fill = side.flatOut = false;
  }
  return { ...out, opening: 'none', ...overrides };
}
async function fixture(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'variantak-'));
  const file = join(path, 'store.sqlite');
  let server: ReturnType<typeof createApp> | undefined;
  let origin: string;
  async function stop() {
    if (server) await new Promise<void>((done, fail) => server!.close(error => (error ? fail(error) : done())));
    server = undefined;
  }
  async function start() {
    server = createApp(file);
    await new Promise<void>((done, fail) => server!.listen(0, '127.0.0.1', done).once('error', fail));
    const address = server.address();
    assert(address && typeof address !== 'string');
    origin = `http://127.0.0.1:${address.port}`;
  }
  await start();
  t.after(async () => {
    await stop();
    await rm(path, { recursive: true, force: true });
  });
  function browser() {
    let cookie: string | undefined;
    return async function req<T>(path: string, method = 'GET', payload?: object, expected = 200): Promise<T> {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: { ...(cookie ? { Cookie: cookie } : {}), ...(payload ? { 'Content-Type': 'application/json' } : {}) },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      const body = await res.json();
      assert.equal(res.status, expected, JSON.stringify(body));
      if (expected >= 400) assert.equal(typeof body.error, 'string');
      return body as T;
    };
  }
  return {
    file,
    browser,
    restart: async () => {
      await stop();
      await start();
    },
    origin: () => origin,
  };
}
type Account = {
  name: string;
  prefs: Record<string, unknown>;
  presets: { name: string }[];
  transfer?: { code: string; claimed: boolean };
};
type Bootstrap = {
  account: Account;
  open: { id: string; settings: Settings }[];
  active: { id: string; mine: boolean }[];
  finished: { id: string }[];
};
type View = {
  role: string;
  visibility: GameVisibility;
  historyKey?: string;
  historyFrom?: number;
  actor?: Color;
  ready: boolean;
  submitted: boolean;
  status: string;
  settings: Settings;
  state: State;
  clocks?: Record<Color, number>;
  clockAt?: number;
  undo?: { token: string; request?: { by: Color; id: string } };
  running: Color[];
  banned?: Action[];
  visible?: string[];
  fog?: Color;
  runtime?: { startAt: number; flights: FlightView[] };
  history: {
    action?: Action;
    spread?: {
      id: number;
      from: { x: number; y: number };
      drops: { at: { x: number; y: number }; count: number }[];
      to?: { x: number; y: number };
      carry: number;
    };
    actor?: Color;
    label?: string;
    state: State;
    visible?: string[];
    at?: number;
    flights?: FlightView[];
    clocks?: Record<Color, number>;
  }[];
};
const flat = (x: number, y = 0): Action => ({ type: 'place', at: { x, y }, kind: 'F' });

type Fixture = Awaited<ReturnType<typeof fixture>>;
function target(view: View) {
  assert.ok(view.undo, 'Expected an undoable move');
  assert.equal(typeof view.undo.token, 'string');
  assert.ok(view.undo.token.length > 0);
  return { token: view.undo.token };
}
function pending(view: View, by: Color) {
  const { token } = target(view);
  const requestId = view.undo?.request?.id;
  assert.ok(typeof requestId === 'string' && requestId.length > 0, 'Expected a pending undo request');
  assert.deepEqual(view.undo, { token, request: { by, id: requestId } });
  return { token, requestId };
}
async function undoRoom(f: Fixture, setup: Settings, local = false) {
  const a = f.browser(),
    b = f.browser();
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: setup, color: 'W', local }, 201);
  const game = `/api/games/${id}`;
  if (!local) await b(`${game}/join`, 'POST', {});
  function client(req: ReturnType<Fixture['browser']>) {
    const view = () => req<View>(game);
    const post = (operation: string, args: object, status = 200) =>
      req(`${game}/undo`, 'POST', { operation, ...args }, status);
    return {
      view,
      post,
      request: async () => post('request', target(await view())),
      move: (action: Action, status = 200) => req(`${game}/action`, 'POST', { action }, status),
    };
  }
  return { white: client(a), black: client(b), spectator: client(f.browser()) };
}

test('local undo truncates one move at a time, survives restart, and rejects a replayed token at the same ply', async t => {
  const f = await fixture(t);
  const { white, spectator } = await undoRoom(f, settings({ order: 'doubled' }), true);
  const start = await white.view();
  assert.equal(start.undo, undefined);
  await white.post('undo', { token: 'no-moves' }, 409);
  await white.move(flat(0));
  const first = await white.view();
  await white.post('request', target(first), 400);
  await white.move(flat(1));
  const second = await white.view();
  assert.equal(second.actor, 'B'); // Doubled order: Black may still be the mover after undo.
  await white.move(flat(2));
  const third = target(await white.view());
  await spectator.post('undo', third, 404);
  await white.post('undo', target(second), 409);
  await white.post('undo', third);
  const rewound = await white.view();
  assert.deepEqual(rewound.state, second.state);
  assert.deepEqual(rewound.history, second.history);
  await white.move(flat(2)); // Identical board, history length and move, but a new undo target.
  await white.post('undo', third, 409);
  await f.restart();
  for (const prior of [second, first, start]) {
    await white.post('undo', target(await white.view()));
    const view = await white.view();
    assert.deepEqual(view.state, prior.state);
    assert.deepEqual(view.history, prior.history);
    assert.equal(view.actor, prior.actor);
  }
  await f.restart();
  assert.deepEqual((await white.view()).history, start.history);
  assert.equal((await white.view()).undo, undefined);
});

test('online undo needs the opposite seat and the current request ID; neither spectators nor replay expose the capability', async t => {
  const f = await fixture(t);
  const { white, black, spectator } = await undoRoom(f, settings());
  const start = await black.view();
  await white.move(flat(0));
  const moved = await black.view();
  await black.post('request', {}, 409);
  await black.post('undo', target(moved), 400);
  await black.request(); // It need not be the mover who asks.
  const first = pending(await white.view(), 'B');
  const watching = await spectator.view();
  assert.equal(watching.undo, undefined);
  assert.ok(!JSON.stringify(watching).includes(first.token));
  assert.ok(!JSON.stringify(watching).includes(first.requestId));
  assert.ok(!JSON.stringify(moved.history).includes(target(moved).token));
  await spectator.post('accept', first, 403);
  await spectator.post('request', target(moved), 403);
  await white.post('request', target(moved), 409); // A new requester cannot replace an outstanding request.
  await black.post('accept', first, 403);
  await black.post('decline', first, 403);
  await white.post('cancel', first, 403);
  for (const [seat, op] of [
    [white, 'accept'],
    [white, 'decline'],
    [black, 'cancel'],
  ] as const) {
    await seat.post(op, { token: first.token }, 409);
    await seat.post(op, { ...first, requestId: 'wrong' }, 409);
  }
  await white.post('decline', first);
  assert.equal((await black.view()).undo?.request, undefined);
  await black.request();
  const second = pending(await black.view(), 'B');
  assert.notEqual(second.requestId, first.requestId);
  await white.post('accept', { ...second, requestId: first.requestId }, 409);
  await black.post('cancel', second);
  assert.equal((await white.view()).undo?.request, undefined);
  assert.deepEqual((await white.view()).history, moved.history);

  await white.request();
  const old = pending(await black.view(), 'W');
  await black.move(flat(0), 400); // Illegal moves do not expire consent.
  assert.deepEqual(pending(await black.view(), 'W'), old);
  await black.move(flat(1));
  const next = await white.view();
  assert.equal(next.undo?.request, undefined);
  await black.post('accept', old, 409);
  await white.post('request', { token: old.token }, 409);
  await white.request();
  const latest = pending(await black.view(), 'W');
  await f.restart();
  assert.deepEqual(pending(await black.view(), 'W'), latest);
  await black.post('accept', latest);
  await black.post('accept', latest, 409);
  assert.deepEqual((await black.view()).history, moved.history);
  await black.request();
  await white.post('accept', pending(await white.view(), 'B'));
  assert.deepEqual((await white.view()).state, start.state);
  assert.equal((await black.view()).undo, undefined);
});

test('undoing pie restores seats, masked history, the opening offer, and pre-increment clocks', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const s = settings({ opening: 'pie' });
  Object.assign(s.sides.W, { base: 60, increment: 3, fog: 'on' });
  Object.assign(s.sides.B, { base: 30, increment: 7, fog: 'on' });
  const { white, black } = await undoRoom(f, s);
  const start = await white.view();
  now += 1000;
  await white.move(flat(4, 4));
  const before = await Promise.all([white.view(), black.view()]);
  assert.deepEqual(before[0].clocks, { W: 62_000, B: 30_000 });
  assert.equal(before[1].history.at(-1)?.action, undefined);
  now += 500;
  await black.move({ type: 'pie' });
  assert.deepEqual((await white.view()).clocks, { W: 29_500, B: 62_000 });
  assert.equal((await black.view()).role, 'W');
  await black.request();
  now += 700;
  await white.post('accept', pending(await white.view(), 'W'));
  await f.restart();
  for (const [i, seat] of [white, black].entries()) {
    const restored = await seat.view();
    assert.equal(restored.role, before[i].role);
    assert.deepEqual(restored.state, before[i].state);
    assert.deepEqual(restored.history, before[i].history);
    assert.deepEqual(restored.clocks, { W: 62_000, B: 29_500 });
    assert.equal(restored.clockAt, now);
    assert.deepEqual(restored.running, ['B']);
  }
  // The same account can invoke pie again; undo through it and then undo the placement.
  await black.move({ type: 'pie' });
  await white.request();
  await black.post('accept', pending(await black.view(), 'B'));
  await black.request();
  now += 300;
  await white.post('accept', pending(await white.view(), 'B'));
  const rewound = await white.view();
  assert.deepEqual(rewound.state, start.state);
  assert.deepEqual(rewound.clocks, { W: 59_000, B: 30_000 });
  assert.equal(rewound.clockAt, now);
  assert.deepEqual(rewound.running, ['W']);
});

test('online Simultak undo is unchanged by a private submission; acceptance discards it, resolution expires consent', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const s = settings({ order: 'simultak' });
  Object.assign(s.sides.W, { base: 60, increment: 2 });
  Object.assign(s.sides.B, { base: 30, increment: 3 });
  const { white, black } = await undoRoom(f, s);
  const start = await black.view();
  now += 200;
  await white.move(flat(0));
  assert.equal((await black.view()).undo, undefined);
  now += 500;
  await black.move(flat(1));
  const round = await black.view();
  assert.equal(round.history.length, 3);
  assert.deepEqual(round.clocks, { W: 61_800, B: 32_300 });
  await black.request();
  const offer = pending(await black.view(), 'B');
  await white.move(flat(4, 4)); // Black must not learn of White's choice from an undo refresh.
  const stillPending = await black.view();
  assert.deepEqual(pending(stillPending, 'B'), offer);
  assert.deepEqual(stillPending.history, round.history);
  assert.deepEqual(stillPending.state, round.state);
  now += 1400;
  await white.post('accept', pending(await white.view(), 'B'));
  for (const seat of [white, black]) {
    const reset = await seat.view();
    assert.deepEqual(reset.state, start.state);
    assert.deepEqual(reset.history, start.history);
    assert.equal(reset.submitted, false);
    assert.equal(reset.ready, true);
    assert.equal(reset.undo, undefined);
    assert.deepEqual(reset.clocks, { W: 59_800, B: 29_300 });
    assert.equal(reset.clockAt, now);
    assert.deepEqual(reset.running, ['W', 'B']);
  }
  await black.move(flat(3));
  assert.deepEqual((await black.view()).history, start.history); // The discarded secret wasn't paired with this move.
  await white.move(flat(0));
  const replay = await white.view();
  await black.move(flat(1));
  assert.deepEqual((await white.view()).undo, replay.undo);
  await white.request(); // Request is also possible *after* an opponent privately submitted.
  const stale = pending(await black.view(), 'W');
  await white.move(flat(2));
  assert.equal((await white.view()).undo?.request, undefined);
  await black.post('accept', stale, 409);
  await white.request();
  await black.post('accept', pending(await black.view(), 'W'));
  assert.deepEqual((await white.view()).state, replay.state);
  assert.deepEqual((await white.view()).history, replay.history);
});

test('local Simultak undoes whole conflicts and resolutions, including bans, but not private submissions', async t => {
  const f = await fixture(t);
  const { white: local } = await undoRoom(f, settings({ order: 'simultak' }), true);
  const start = await local.view();
  const wall: Action = { type: 'place', kind: 'S', at: { x: 0, y: 0 } };
  await local.move(flat(4));
  await local.move(flat(4));
  const earlier = await local.view();
  await local.move(flat(0));
  await local.move(wall);
  const conflict = await local.view();
  assert.deepEqual(conflict.banned, [flat(4), flat(0)]);
  await local.move(flat(1));
  const mid = await local.view();
  assert.equal(mid.undo, undefined);
  assert.deepEqual(mid.banned, [flat(4), wall]);
  await local.post('undo', target(conflict), 409);
  await local.move(flat(2));
  const resolved = await local.view();
  assert.equal(resolved.history.length, conflict.history.length + 2);
  assert.deepEqual(resolved.banned, []);
  await f.restart();
  await local.post('undo', target(await local.view()));
  const retry = await local.view();
  assert.deepEqual(retry.state, conflict.state);
  assert.deepEqual(retry.history, conflict.history);
  assert.deepEqual(retry.banned, conflict.banned);
  await local.move(flat(4), 400);
  await local.move(flat(0), 400);
  await local.move(flat(1));
  assert.deepEqual((await local.view()).banned, mid.banned);
  await local.move(wall, 400);
  await local.move(flat(3));
  await local.post('undo', target(await local.view()));
  await local.post('undo', target(await local.view()));
  const oneConflict = await local.view();
  assert.deepEqual(oneConflict.history, earlier.history);
  assert.deepEqual(oneConflict.banned, [flat(4)]);
  await local.post('undo', target(oneConflict));
  const clear = await local.view();
  assert.deepEqual(clear.history, start.history);
  assert.deepEqual(clear.banned, []);
  assert.equal(clear.undo, undefined);
  await local.move(flat(4));
  await local.move(flat(4));
  assert.deepEqual((await local.view()).history, earlier.history);
});

test('automatic Simultak passes are not private submissions and are restored on undo', async t => {
  const f = await fixture(t);
  const s = settings({ order: 'simultak' });
  Object.assign(s.sides.W, { stones: 0, caps: 0 });
  const { white: local } = await undoRoom(f, s, true);
  const start = await local.view();
  assert.equal(start.actor, 'B');
  await local.move(flat(0));
  const round = await local.view();
  assert.deepEqual(
    round.history.slice(1).map(h => h.action),
    [{ type: 'pass' }, flat(0)],
  );
  await local.post('undo', target(round));
  const restored = await local.view();
  assert.equal(restored.actor, 'B');
  assert.deepEqual(restored.history, start.history);
  await local.move(flat(1));
  assert.deepEqual(
    (await local.view()).history.slice(1).map(h => h.action),
    [{ type: 'pass' }, flat(1)],
  );
});

test('undo cannot revive a timed-out game or take back a real-time action', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const s = settings();
  s.sides.B.base = 5;
  const { white, black } = await undoRoom(f, s);
  await white.move(flat(0));
  await white.request();
  const offer = pending(await black.view(), 'W');
  now += 5000; // Exactly at the deadline: consent does not pause a clock or defeat flag fall.
  await black.post('accept', offer, 409);
  const finished = await black.view();
  assert.equal(finished.status, 'finished');
  assert.deepEqual(finished.state.result, { winner: 'W', reason: 'time' });
  assert.equal(finished.undo, undefined);
  await white.post('request', { token: offer.token }, 409);

  const { white: realtime } = await undoRoom(f, settings({ order: 'kung-fu' }), true);
  await realtime.move(flat(0));
  now += 3100;
  const live = await realtime.view();
  assert.equal(live.status, 'live');
  assert.equal(live.state.board['0,0'][0].kind, 'F');
  assert.equal(live.undo, undefined);
  await realtime.post('undo', { token: 'not-a-turn' }, 409);
  assert.deepEqual((await realtime.view()).history, live.history);
});

test('ping replies without a cacheable body or an account session', async t => {
  const f = await fixture(t);
  const res = await fetch(`${f.origin()}/api/ping`);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.has('set-cookie'), false);
  assert.equal(await res.text(), '');
});

test('authenticated requests reissue the session cookie to slide its expiry', async t => {
  const f = await fixture(t);
  const first = await fetch(`${f.origin()}/api/bootstrap`);
  const issued = first.headers.get('set-cookie');
  assert.ok(issued);
  assert.match(issued, /Max-Age=31536000/);
  const session = issued.split(';')[0];
  const { account } = (await first.json()) as Bootstrap;

  const again = await fetch(`${f.origin()}/api/bootstrap`, { headers: { Cookie: session } });
  assert.equal(again.headers.get('set-cookie'), issued);
  assert.equal(((await again.json()) as Bootstrap).account.name, account.name);

  const secure = await fetch(`${f.origin()}/api/bootstrap`, {
    headers: { Cookie: session, 'X-Forwarded-Proto': 'https' },
  });
  assert.match(secure.headers.get('set-cookie') ?? '', /; Secure$/);
});

test('private challenge, account confirmation, persistence, and archive position', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser(),
    stranger = f.browser();
  await a('/api/account', 'PATCH', {
    name: 'Alice',
    prefs: { coords: false },
    presets: [{ name: 'Classic', settings: settings() }],
  });
  await a('/api/account', 'PATCH', { prefs: { networkStats: true } });
  await b('/api/account', 'PATCH', { name: 'Bob' });
  await stranger('/api/account', 'PATCH', { name: 'ALICE' }, 409);
  const { id } = await a<{ id: string }>(
    '/api/games',
    'POST',
    { settings: settings(), opponent: 'Bob', color: 'W' },
    201,
  );
  const game = `/api/games/${id}`;
  assert.equal((await b<Bootstrap>('/api/bootstrap')).open[0].id, id);
  assert.equal((await stranger<Bootstrap>('/api/bootstrap')).open.length, 0);
  await stranger(game, 'GET', undefined, 404);
  await b(`${game}/join`, 'POST', {});
  await a(`${game}/action`, 'POST', { actor: 'B', action: flat(0) }, 403);
  await a(`${game}/action`, 'POST', { action: flat(0) });
  const { code } = await a<{ code: string }>('/api/transfer/start', 'POST', {});
  assert.match(code, /^[0-9A-Z]{4}$/);
  await stranger('/api/transfer/claim', 'POST', { code });
  assert.notEqual((await stranger<Bootstrap>('/api/bootstrap')).account.name, 'Alice');
  assert.deepEqual((await a<Bootstrap>('/api/bootstrap')).account.transfer, { code, claimed: true });
  await stranger('/api/transfer/confirm', 'POST', { code }, 403);
  await a('/api/transfer/confirm', 'POST', { code });
  await f.restart();
  assert.equal((await stranger<Bootstrap>('/api/bootstrap')).account.name, 'Alice');
  assert.deepEqual((await stranger<Bootstrap>('/api/bootstrap')).account.prefs, { coords: false, networkStats: true });
  assert.equal((await stranger<View>(game)).role, 'W');
  await b(`${game}/resign`, 'POST', {});
  assert.equal((await a<View>(game)).state.result?.winner, 'W');
  const fork = await a<{ id: string }>(
    '/api/games',
    'POST',
    { settings: settings(), source: { id, index: 1 }, local: true },
    201,
  );
  assert.equal((await a<View>(`/api/games/${fork.id}`)).state.board['0,0'][0].color, 'W');
});

test('a named challenge is private until accepted, then defaults to full visibility', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();
  await b('/api/account', 'PATCH', { name: 'Bob' });
  const { id } = await a<{ id: string }>(
    '/api/games',
    'POST',
    { settings: settings(), opponent: 'Bob', color: 'W' },
    201,
  );
  const room = `/api/games/${id}`;
  assert.deepEqual((await observer<Bootstrap>('/api/bootstrap')).open, []);
  await observer(room, 'GET', undefined, 404);
  await observer(`${room}/join`, 'POST', {}, 404);
  await b(`${room}/join`, 'POST', {});
  const lobby = await observer<Bootstrap>('/api/bootstrap');
  assert.deepEqual(lobby.open, []);
  assert.deepEqual(
    lobby.active.map(g => [g.id, g.mine]),
    [[id, false]],
  );
  const watching = await observer<View>(room);
  assert.equal(watching.role, 'spectator');
  assert.equal(watching.visibility, 'full');
  assert.equal(watching.ready, false);
  await observer(`${room}/action`, 'POST', { action: flat(0) }, 403);
  await a(`${room}/action`, 'POST', { action: flat(0) });
  assert.deepEqual((await observer<View>(room)).state.board['0,0'], [{ color: 'W', kind: 'F' }]);
  await b(`${room}/resign`, 'POST', {});
  const history = await observer<Bootstrap>('/api/bootstrap');
  assert.deepEqual(history.active, []);
  assert.deepEqual(
    history.finished.map(g => g.id),
    [id],
  );
  assert.equal((await observer<View>(room)).status, 'finished');
});

test('a private game is joinable while open, then only the players can see it', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: settings(), visibility: 'private' }, 201);
  const room = `/api/games/${id}`;
  assert.equal((await observer<Bootstrap>('/api/bootstrap')).open[0].id, id);
  assert.equal((await observer<View>(room)).status, 'open');
  await b(`${room}/join`, 'POST', {});
  const lobby = await observer<Bootstrap>('/api/bootstrap');
  assert.deepEqual(lobby.open, []);
  assert.deepEqual(lobby.active, []);
  await observer(room, 'GET', undefined, 404);
  assert.equal((await b<View>(room)).status, 'live');
  await a(`${room}/resign`, 'POST', {});
  assert.deepEqual((await observer<Bootstrap>('/api/bootstrap')).finished, []);
  await observer(room, 'GET', undefined, 404);
  await observer('/api/games', 'POST', { settings: settings(), source: { id, index: 0 } }, 404);
  assert.equal((await b<View>(room)).status, 'finished');
});

test('review visibility hides a live game, then publishes the replay and a History update', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();
  await b('/api/account', 'PATCH', { name: 'Bob' });
  const options = { settings: settings(), color: 'W', opponent: 'Bob', visibility: 'review' };
  const { id } = await a<{ id: string }>('/api/games', 'POST', options, 201);
  const room = `/api/games/${id}`;
  await observer(room, 'GET', undefined, 404);
  await b(`${room}/join`, 'POST', {});
  await f.restart();
  assert.equal((await b<View>(room)).visibility, 'review');
  assert.deepEqual((await observer<Bootstrap>('/api/bootstrap')).active, []);
  await observer(room, 'GET', undefined, 404);
  await observer('/api/games', 'POST', { settings: settings(), source: { id, index: 0 } }, 404);
  const history = () => observer<{ games: { id: string }[]; total: number }>('/api/history?q=bob');
  assert.equal((await history()).total, 0);

  const res = await fetch(`${f.origin()}/api/events`, { signal: AbortSignal.timeout(5000) });
  const reader = res.body!.getReader();
  try {
    await a(`${room}/action`, 'POST', { action: flat(0) });
    await b(`${room}/resign`, 'POST', {});
    await a('/api/account', 'PATCH', { name: 'Alice' }); // Public list update delimits the stream.
    let log = '';
    const decoder = new TextDecoder();
    while (log.split('data: {}\n\n').length < 3) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      log += decoder.decode(value, { stream: true });
    }
    assert.deepEqual(
      [...log.matchAll(/^data: (.+)$/gm)].map(m => JSON.parse(m[1])),
      [{}, { games: [id] }, {}],
    );
  } finally {
    await reader.cancel();
  }

  await f.restart();
  const archive = await history();
  assert.equal(archive.total, 1);
  assert.deepEqual(
    archive.games.map(g => g.id),
    [id],
  );
  assert.deepEqual(
    (await observer<Bootstrap>('/api/bootstrap')).finished.map(g => g.id),
    [id],
  );
  const replay = await observer<View>(room);
  assert.equal(replay.status, 'finished');
  assert.equal(replay.role, 'spectator');
  assert.equal(replay.visibility, 'review');
  assert.deepEqual(replay.history[1].action, flat(0));
  await observer('/api/games', 'POST', { settings: settings(), source: { id, index: 1 }, local: true }, 201);
});

test('local games stay private even if full visibility is requested', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    observer = f.browser();
  const { id } = await a<{ id: string }>(
    '/api/games',
    'POST',
    { settings: settings(), local: true, visibility: 'full' },
    201,
  );
  const room = `/api/games/${id}`;
  const view = await a<View>(room);
  assert.equal(view.role, 'local');
  assert.equal(view.visibility, 'private');
  assert.deepEqual((await observer<Bootstrap>('/api/bootstrap')).active, []);
  await observer(room, 'GET', undefined, 404);
  await a(`${room}/resign`, 'POST', {});
  assert.deepEqual((await observer<Bootstrap>('/api/bootstrap')).finished, []);
  await observer(room, 'GET', undefined, 404);
});

test('fog strips the start TPS, hidden stack and history move from players, but not from spectators', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();
  const s = settings({ tps: '2,x4/x5/x5/x5/x5 1 2' });
  s.sides.W.fog = s.sides.B.fog = 'on';
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  assert.equal((await observer<Bootstrap>('/api/bootstrap')).open[0].settings.tps, '');
  await b(`${game}/join`, 'POST', {});
  const white = await a<View>(game);
  assert.equal(white.settings.tps, '');
  assert.deepEqual(white.state.board, {});
  await a(`${game}/action`, 'POST', { action: flat(0, 4) });
  assert.equal((await a<View>(game)).state.turn, 'B');
  await b(`${game}/action`, 'POST', { action: flat(1, 4) });
  assert.equal((await a<View>(game)).history.at(-1)?.action, undefined);
  // A spectator is not fogged: both stacks, the counts and the move White could not see are all there.
  const watching = await observer<View>(game);
  assert.equal(watching.role, 'spectator');
  assert.equal(watching.visible, undefined);
  assert.deepEqual(Object.keys(watching.state.board).sort(), ['0,4', '1,4']);
  assert.ok(watching.state.reserves);
  assert.deepEqual(watching.history.at(-1)?.action, flat(1, 4));
  assert.equal(
    watching.history.every(entry => entry.visible === undefined && entry.state.reserves),
    true,
  );
  await a('/api/games', 'POST', { settings: s, source: { id, index: 0 } }, 400);
  await a(`${game}/resign`, 'POST', {});
  assert.equal((await observer<View>(game)).settings.tps, s.tps);
  assert.equal(Object.keys((await observer<View>(game)).state.board).length, 2);
});

test("a spectator can watch a live fog game through either side's fog", async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();
  const s = settings({ tps: 'x4,2/x5/x5/x5/1,x4 1 1' });
  s.sides.W.fog = s.sides.B.fog = 'on';
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  const clear = await observer<View>(game);
  assert.equal(clear.role, 'spectator');
  assert.equal(clear.fog, undefined);
  assert.equal(clear.visible, undefined);
  assert.deepEqual(Object.keys(clear.state.board).sort(), ['0,0', '4,4']);
  assert.ok(clear.state.reserves);
  const whiteFog = await observer<View>(`${game}?fog=W`);
  assert.equal(whiteFog.role, 'spectator');
  assert.equal(whiteFog.actor, undefined);
  assert.equal(whiteFog.fog, 'W');
  assert.deepEqual(Object.keys(whiteFog.state.board), ['0,0']);
  assert.equal(whiteFog.state.reserves, undefined);
  assert.equal(whiteFog.visible!.includes('0,0'), true);
  assert.equal(whiteFog.visible!.includes('4,4'), false);
  assert.deepEqual(Object.keys(whiteFog.history[0].state.board), ['0,0']);
  assert.equal(whiteFog.history[0].visible!.includes('4,4'), false);
  const blackFog = await observer<View>(`${game}?fog=B`);
  assert.equal(blackFog.fog, 'B');
  assert.deepEqual(Object.keys(blackFog.state.board), ['4,4']);
  assert.deepEqual(Object.keys(blackFog.history[0].state.board), ['4,4']);
  // Players cannot change their own live view with the query parameter.
  assert.deepEqual(Object.keys((await a<View>(`${game}?fog=B`)).state.board), ['0,0']);
  await a(`${game}/resign`, 'POST', {});
  // A finished game keeps the chosen fog view for review, history included, until asked otherwise.
  const done = await observer<View>(`${game}?fog=W`);
  assert.equal(done.fog, 'W');
  assert.deepEqual(Object.keys(done.state.board), ['0,0']);
  assert.equal(done.state.reserves, undefined);
  assert.deepEqual(Object.keys(done.history[0].state.board), ['0,0']);
  assert.equal(done.history[0].visible!.includes('4,4'), false);
  const revealed = await observer<View>(game);
  assert.equal(revealed.fog, undefined);
  assert.deepEqual(Object.keys(revealed.state.board).sort(), ['0,0', '4,4']);
  // Players reviewing a finished game can also choose either colour's view.
  const whiteReview = await a<View>(`${game}?fog=B`);
  assert.equal(whiteReview.role, 'W');
  assert.equal(whiteReview.fog, 'B');
  assert.deepEqual(Object.keys(whiteReview.state.board), ['4,4']);
  assert.equal(whiteReview.state.reserves, undefined);
  const blackReview = await b<View>(`${game}?fog=W`);
  assert.equal(blackReview.fog, 'W');
  assert.deepEqual(Object.keys(blackReview.state.board), ['0,0']);
  assert.deepEqual(Object.keys(blackReview.history[0].state.board), ['0,0']);
});

test('finished fog review follows the chosen colour across a pie swap and ignores fog-off sides', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();
  const s = settings({ opening: 'pie' });
  s.sides.W.fog = s.sides.B.fog = 'on';
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  await a(`${game}/action`, 'POST', { action: flat(0, 0) });
  // Black swaps colours: White's stone is now viewed from the other seat.
  await b(`${game}/action`, 'POST', { action: { type: 'pie' } });
  await a(`${game}/resign`, 'POST', {});
  // White's fog colour stays fixed through the whole archive, including before the swap.
  const white = await observer<View>(`${game}?fog=W`);
  assert.equal(white.fog, 'W');
  assert.ok(white.state.board['0,0']);
  assert.ok(white.history[1].state.board['0,0']);
  assert.equal(white.history[1].visible!.includes('0,0'), true);
  // Black's fixed view never inherits White's stone, before or after the swap.
  const black = await observer<View>(`${game}?fog=B`);
  assert.equal(black.fog, 'B');
  assert.deepEqual(black.state.board, {});
  assert.equal(black.history[1].state.board['0,0'], undefined);
  assert.equal(
    black.history.every(entry => !entry.visible?.includes('0,0')),
    true,
  );

  // A colour with fog turned off cannot be selected as a fog view.
  const single = settings();
  single.sides.W.fog = 'on';
  const { id: singleId } = await a<{ id: string }>('/api/games', 'POST', { settings: single, color: 'W' }, 201);
  const singleGame = `/api/games/${singleId}`;
  await b(`${singleGame}/join`, 'POST', {});
  await a(`${singleGame}/resign`, 'POST', {});
  const noBlackFog = await observer<View>(`${singleGame}?fog=B`);
  assert.equal(noBlackFog.fog, undefined);
  assert.equal(noBlackFog.visible, undefined);
  assert.equal((await observer<View>(`${singleGame}?fog=W`)).fog, 'W');
});

test('finished kung-fu fog review masks every view and never reuses another fog history key', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();
  const ks = settings({ order: 'kung-fu' });
  for (const side of Object.values(ks.sides)) {
    side.fog = 'on';
    side.placementMs = 40;
    side.movementMs = 40;
    side.travelMs = 100;
  }
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: ks, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  now += 3001;
  await a(`${game}/action`, 'POST', { action: flat(0, 0) });
  now += 100;
  await observer<View>(game);
  await b(`${game}/action`, 'POST', { action: flat(4, 4) });
  now += 100;
  await observer<View>(game);
  await a(`${game}/resign`, 'POST', {});

  const white = await observer<View>(`${game}?fog=W`);
  assert.equal(white.status, 'finished');
  assert.equal(white.fog, 'W');
  assert.ok(white.state.board['0,0']);
  assert.equal(white.state.board['4,4'], undefined);
  assert.equal(white.state.reserves, undefined);
  assert.equal(
    white.history.every(entry => entry.visible && !entry.visible.includes('4,4')),
    true,
  );
  assert.equal(
    white.history.some(entry => entry.visible?.includes('0,0')),
    true,
  );

  const black = await observer<View>(`${game}?fog=B`);
  assert.equal(black.fog, 'B');
  assert.ok(black.state.board['4,4']);
  assert.equal(black.state.board['0,0'], undefined);
  assert.equal(
    black.history.every(entry => entry.visible && !entry.visible.includes('0,0')),
    true,
  );

  // A clear read after masked views still has the whole archive, with no hidden-state leftovers.
  const clear = await observer<View>(game);
  assert.equal(clear.fog, undefined);
  assert.ok(clear.state.board['0,0']);
  assert.ok(clear.state.board['4,4']);
  assert.equal(
    clear.history.every(entry => entry.visible === undefined),
    true,
  );
  assert.equal(
    clear.history.some(entry => entry.action?.type === 'place' && entry.action.at.x === 4),
    true,
  );

  // Each fog view has its own history key; an incremental request from another view resets cleanly.
  assert.notEqual(white.historyKey, black.historyKey);
  assert.notEqual(white.historyKey, clear.historyKey);
  const crossed = await observer<View>(
    `${game}?fog=B&historyKey=${encodeURIComponent(white.historyKey!)}&historyFrom=${white.history.length}`,
  );
  assert.equal(crossed.fog, 'B');
  assert.equal(crossed.historyFrom, undefined);
  assert.deepEqual(crossed.history, black.history);
});

test('fog withholds reserve counts and wastes the turn an empty reserve cannot pay for', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser();
  const s = settings({ size: 3 });
  s.sides.W.fog = s.sides.B.fog = 'on';
  s.sides.W.stones = 1;
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  await a(`${game}/action`, 'POST', { action: flat(0, 0) });
  await b(`${game}/action`, 'POST', { action: flat(2, 2) });
  assert.equal((await a<View>(game)).state.reserves, undefined); // the counts never leave the server

  // White's one stone went to a1, so this placement is accepted and wastes the turn like a blind probe.
  await a(`${game}/action`, 'POST', { action: flat(1, 0) });
  const white = await a<View>(game),
    black = await b<View>(game);
  assert.equal(white.state.turn, 'B'); // the turn was consumed
  assert.equal(white.state.board['1,0'], undefined); // and no piece was placed
  assert.ok(black.state.board['2,2']); // Black's own flat is on the board, just outside White's view
});

test('fog reveals the full board, history, and road result when a game ends by road', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();
  const s = settings({ size: 3 });
  s.sides.W.fog = s.sides.B.fog = 'on';
  s.sides.W.road = s.sides.B.road = 'on';
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  await a(`${game}/action`, 'POST', { action: flat(0, 0) });
  await b(`${game}/action`, 'POST', { action: flat(2, 2) });
  await a(`${game}/action`, 'POST', { action: flat(1, 0) });
  await b(`${game}/action`, 'POST', { action: flat(2, 1) });
  // Before the winning road, Black does not see White's stones on rank 1.
  const mid = await b<View>(game);
  assert.equal(mid.state.board['0,0'], undefined);
  assert.ok(Array.isArray(mid.visible));
  // White completes a road across rank 1.
  await a(`${game}/action`, 'POST', { action: flat(2, 0) });
  for (const viewer of [a, b, observer]) {
    const end = await viewer<View>(game);
    assert.equal(end.status, 'finished');
    assert.equal(end.undo, undefined);
    assert.deepEqual(end.state.result, { winner: 'W', reason: 'road' });
    assert.equal(end.visible, undefined);
    assert.deepEqual(Object.keys(end.state.board).sort(), ['0,0', '1,0', '2,0', '2,1', '2,2']);
    assert.equal(
      end.history.slice(1).every(entry => entry.action !== undefined),
      true,
    );
  }
});

test('fog hides failed opponent blind probes onto your piece or duck in history', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();
  const s = settings();
  s.sides.W.fog = s.sides.B.fog = 'on';
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  await a(`${game}/action`, 'POST', { action: flat(0, 0) });
  // Black blindly places a wall onto White's stone on a1: forfeit turn.
  const failedProbe: Action = { type: 'place', at: { x: 0, y: 0 }, kind: 'S' };
  await b(`${game}/action`, 'POST', { action: failedProbe });
  // White must not see Black's failed probe on the sidebar.
  assert.equal((await a<View>(game)).history.at(-1)?.action, undefined);
  // Black still sees their own attempted move, and so does a spectator.
  assert.deepEqual((await b<View>(game)).history.at(-1)?.action, failedProbe);
  assert.deepEqual((await observer<View>(game)).history.at(-1)?.action, failedProbe);
  // Also check simultak: Black fails onto White's piece while White places elsewhere.
  const sim = settings({ order: 'simultak', tps: 'x5/x5/x5/x5/1,x4 1 2' });
  sim.sides.W.fog = sim.sides.B.fog = 'on';
  const { id: simId } = await a<{ id: string }>('/api/games', 'POST', { settings: sim, color: 'W' }, 201);
  const simGame = `/api/games/${simId}`;
  await b(`${simGame}/join`, 'POST', {});
  await a(`${simGame}/action`, 'POST', { action: flat(4, 4) });
  await b(`${simGame}/action`, 'POST', { action: failedProbe });
  const simWhite = await a<View>(simGame);
  assert.deepEqual(simWhite.history.at(-2)?.action, flat(4, 4));
  assert.equal(simWhite.history.at(-1)?.action, undefined);
  assert.deepEqual((await b<View>(simGame)).history.at(-1)?.action, failedProbe);
  // Also check duck: Black places on a square White sees, with a duck onto White's hidden stone.
  const duckS = settings();
  for (const side of Object.values(duckS.sides)) {
    side.fog = 'on';
    side.duck = true;
  }
  const { id: duckId } = await a<{ id: string }>('/api/games', 'POST', { settings: duckS, color: 'W' }, 201);
  const duckGame = `/api/games/${duckId}`;
  await b(`${duckGame}/join`, 'POST', {});
  await a(`${duckGame}/action`, 'POST', { action: { ...flat(0, 0), duck: { x: 4, y: 4 } } });
  await b(`${duckGame}/action`, 'POST', { action: { ...flat(1, 0), duck: { x: 0, y: 0 } } });
  assert.equal((await a<View>(duckGame)).history.at(-1)?.action, undefined);
});

test("fog sends each history position's own visibility while live and clears it when finished", async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();
  const s = settings();
  s.sides.W.fog = s.sides.B.fog = 'on';
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  await a(`${game}/action`, 'POST', { action: flat(0, 0) });
  await b(`${game}/action`, 'POST', { action: flat(1, 0) });
  // White spreads off a1 to a2, changing White's visible squares.
  await a(`${game}/action`, 'POST', {
    action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 0, y: 1 }, count: 1 }] },
  });
  const white = await a<View>(game);
  assert.deepEqual(white.history[0].visible, []);
  assert.deepEqual([...white.history[1].visible!].sort(), ['0,0', '0,1', '1,0']);
  assert.deepEqual([...white.history[2].visible!].sort(), ['0,0', '0,1', '1,0']);
  assert.deepEqual([...white.history[3].visible!].sort(), ['0,0', '0,1', '0,2', '1,1']);
  assert.deepEqual([...white.visible!].sort(), ['0,0', '0,1', '0,2', '1,1']);
  // Fog covers nothing for a spectator, at the live position or any earlier one.
  const spec = await observer<View>(game);
  assert.equal(spec.visible, undefined);
  assert.equal(
    spec.history.every(entry => entry.visible === undefined),
    true,
  );
  assert.deepEqual(Object.keys(spec.state.board).sort(), ['0,1', '1,0']);
  await a(`${game}/resign`, 'POST', {});
  const done = await a<View>(game);
  assert.equal(done.visible, undefined);
  assert.equal(
    done.history.every(entry => entry.visible === undefined),
    true,
  );
});

test('fog rejects spreading into fogged squares instead of forfeiting the turn', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser();
  // White has a 2-stack on a1; Black has a wall on b1 (so b1 is in White's fog).
  const s = settings({ tps: 'x5/x5/x5/x5/11,2S,x3 1 2' });
  s.sides.W.fog = s.sides.B.fog = 'on';
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  const before = await a<View>(game);
  assert.equal(before.visible?.includes('1,0'), false);
  // Attempting to spread into fogged b1 is rejected with 400 and keeps White's turn.
  await a(
    `${game}/action`,
    'POST',
    {
      action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 1 }] },
    },
    400,
  );
  const after = await a<View>(game);
  assert.equal(after.state.turn, 'W');
  assert.equal(after.history.length, before.history.length);
  // Spreading to visible a2 still succeeds.
  await a(`${game}/action`, 'POST', {
    action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 0, y: 1 }, count: 1 }] },
  });
  assert.equal((await a<View>(game)).state.turn, 'B');
});

test('simultak fog blind probes do not dodge the swap opening', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser();
  const s = settings({ order: 'simultak', opening: 'swap', tps: 'x5/x5/x2,1,x2/x5/x5 1 1' });
  s.sides.W.fog = s.sides.B.fog = 'on';
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  // Round 1: White succeeds on a1 (places Black flat); Black blindly probes White's hidden stone on c3.
  await a(`${game}/action`, 'POST', { action: flat(0, 0) });
  await b(`${game}/action`, 'POST', { action: flat(2, 2) });
  // Round 2: White has settled swap and may place a wall; Black still owes White's opening flat.
  const blackView = await b<View>(game);
  assert.deepEqual(blackView.state.swap, ['B']);
  await b(`${game}/action`, 'POST', { action: { type: 'place', at: { x: 4, y: 4 }, kind: 'S' } }, 400);
  await b(
    `${game}/action`,
    'POST',
    { action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 0, y: 1 }, count: 1 }] } },
    400,
  );
  await a(`${game}/action`, 'POST', { action: { type: 'place', at: { x: 1, y: 1 }, kind: 'S' } });
  await b(`${game}/action`, 'POST', { action: flat(4, 4) });
  const after = await a<View>(game);
  assert.equal(after.state.swap, undefined);
  assert.deepEqual(after.state.board['4,4'], [{ color: 'W', kind: 'F' }]);
  assert.deepEqual(after.state.board['1,1'], [{ color: 'W', kind: 'S' }]);
});

test('fogged doubled actions spend a blind probe without moving or revealing the duck', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser();
  const s = settings({ order: 'doubled' });
  for (const side of Object.values(s.sides)) {
    side.fog = 'on';
    side.duck = true;
  }
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  const duck = { x: 4, y: 4 };
  await a(`${game}/action`, 'POST', { action: { ...flat(0), duck } });
  // An early relocation is illegal regardless of whether the placement would hit the hidden duck.
  await b(`${game}/action`, 'POST', { action: { ...flat(4, 4), duck: { x: 3, y: 3 } } }, 400);
  await b(`${game}/action`, 'POST', { action: flat(4, 4) });
  const probed = (await b<View>(game)).state;
  assert.equal(probed.ply, 2);
  assert.equal(probed.turn, 'B');
  assert.equal(probed.duck, undefined);
  assert.deepEqual(probed.board, {});
  // Black now owes the duck. Choosing White's hidden stone forfeits the whole action.
  await b(`${game}/action`, 'POST', { action: flat(2, 2) }, 400);
  await b(`${game}/action`, 'POST', { action: { ...flat(2, 2), duck: { x: 0, y: 0 } } });
  const after = (await a<View>(game)).state;
  assert.equal(after.turn, 'W');
  assert.deepEqual(after.duck, duck);
  assert.equal(after.duckBy, 'W');
  assert.deepEqual((await b<View>(game)).state.board, {});
});

test('free fog probing rejects hidden failures without turn, history, clock or reserve changes', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();
  const s = settings({ tps: 'x4,2/x5/x5/x5/1,x4 1 1' });
  s.sides.W.fog = 'free';
  Object.assign(s.sides.W, { base: 60, increment: 5 });
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  now += 1000;
  const before = await a<View>(game);
  const cap: Action = { type: 'place', at: { x: 4, y: 4 }, kind: 'C' };
  const hiddenStack = await a<{ error: string }>(`${game}/action`, 'POST', { action: cap }, 400);
  assert.equal(hiddenStack.error, 'Square is occupied');
  const after = await a<View>(game);
  assert.equal(after.state.turn, 'W');
  assert.equal(after.history.length, before.history.length);
  assert.deepEqual(after.state.board, before.state.board);
  assert.deepEqual(after.clocks, before.clocks);
  assert.equal((await observer<View>(game)).state.reserves!.W.caps, 1);

  // A visible empty placement is still a normal move, clock increment included.
  now += 1000;
  await a(`${game}/action`, 'POST', { action: flat(1) });
  const moved = await a<View>(game);
  assert.equal(moved.state.turn, 'B');
  assert.equal(moved.history.length, before.history.length + 1);
  assert.deepEqual(moved.state.board['1,0'], [{ color: 'W', kind: 'F' }]);
  assert.equal(moved.clocks!.W, before.clocks!.W - 2000 + 5000);

  // A hidden duck refuses with the same message as a hidden stack.
  const duckS = settings({ tps: 'x5/x5/x5/x5/1,x3,D 1 1' });
  for (const side of Object.values(duckS.sides)) {
    side.fog = 'free';
    side.duck = true;
  }
  const { id: duckId } = await a<{ id: string }>('/api/games', 'POST', { settings: duckS, color: 'W' }, 201);
  const duckGame = `/api/games/${duckId}`;
  await b(`${duckGame}/join`, 'POST', {});
  const hiddenDuck = await a<{ error: string }>(
    `${duckGame}/action`,
    'POST',
    { action: { ...flat(4), duck: { x: 3, y: 3 } } },
    400,
  );
  assert.equal(hiddenDuck.error, hiddenStack.error);
});

test('simultak free fog probing does not lock in a failed blind probe', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser();
  const s = settings({ order: 'simultak', tps: 'x4,2/x5/x5/x5/1,x4 1 1' });
  s.sides.W.fog = 'free';
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  await a(`${game}/action`, 'POST', { action: { type: 'place', at: { x: 4, y: 4 }, kind: 'C' } }, 400);
  const rejected = await a<View>(game);
  assert.equal(rejected.submitted, false);
  assert.equal(rejected.history.length, 1);
  // The player can still choose another action for the same round.
  await a(`${game}/action`, 'POST', { action: flat(1) });
  const picked = await a<View>(game);
  assert.equal(picked.submitted, true);
  assert.equal(picked.history.length, 1);
});

test('kung-fu free fog probing fails free while a real placement still lands', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();
  const s = settings({ order: 'kung-fu', tps: 'x4,2/x5/x5/x5/1,x4 1 1' });
  s.sides.W.fog = 'free';
  for (const side of Object.values(s.sides)) {
    side.placementMs = 40;
    side.movementMs = 40;
    side.travelMs = 100;
  }
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  now += 3001;
  const before = await observer<View>(game);
  await a(`${game}/action`, 'POST', { action: { type: 'place', at: { x: 4, y: 4 }, kind: 'C' } });
  now += 1;
  const failed = await observer<View>(game);
  assert.equal(failed.history.length, before.history.length);
  assert.equal(failed.state.reserves!.W.caps, 1);
  // No placement cooldown was charged: the next placement is not held back.
  await a(`${game}/action`, 'POST', { action: flat(1) });
  now += 1;
  const placed = await observer<View>(game);
  assert.equal(placed.history.length, before.history.length + 1);
  assert.deepEqual(placed.state.board['1,0'], [{ color: 'W', kind: 'F' }]);
});

test('fog hides the duck from players who neither see it nor moved it', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();
  const s = settings({ tps: 'x5/x5/x5/x5/1,x3,D 1 1' });
  for (const side of Object.values(s.sides)) {
    side.fog = 'on';
    side.duck = true;
  }
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  assert.equal((await a<View>(game)).state.duck, undefined);
  // White places blindly onto the duck: the turn is spent, as with a hidden stone.
  await a(`${game}/action`, 'POST', { action: { ...flat(4), duck: { x: 3, y: 3 } } });
  const probed = await a<View>(game);
  assert.equal(probed.state.turn, 'B');
  assert.deepEqual(Object.keys(probed.state.board), ['0,0']);
  // Black's stone lands in White's sight; where Black put the duck does not.
  await b(`${game}/action`, 'POST', { action: { ...flat(1), duck: { x: 3, y: 3 } } });
  assert.deepEqual((await b<View>(game)).state.duck, { x: 3, y: 3 });
  const white = await a<View>(game);
  assert.equal(white.state.duck, undefined);
  assert.deepEqual(white.history.at(-1)?.action, flat(1));
  assert.deepEqual((await observer<View>(game)).state.duck, { x: 3, y: 3 }); // spectators always see it
  await a(`${game}/action`, 'POST', { action: { ...flat(0, 1), duck: { x: 4, y: 4 } } });
  assert.deepEqual((await a<View>(game)).state.duck, { x: 4, y: 4 });
  assert.equal((await b<View>(game)).state.duck, undefined);
  assert.deepEqual((await observer<View>(game)).state.duck, { x: 4, y: 4 });
  await a(`${game}/resign`, 'POST', {});
  assert.deepEqual((await b<View>(game)).state.duck, { x: 4, y: 4 });
});

test('local simultak alternates secret submissions, then bans and clears collisions', async t => {
  const f = await fixture(t);
  const a = f.browser();
  const { id } = await a<{ id: string }>(
    '/api/games',
    'POST',
    { settings: settings({ order: 'simultak' }), local: true },
    201,
  );
  const game = `/api/games/${id}`;
  assert.equal((await a<View>(game)).actor, 'W');
  await a(`${game}/action`, 'POST', { action: flat(0), actor: 'W' });
  const black = await a<View>(game);
  assert.equal(black.actor, 'B');
  assert.equal(black.ready, true);
  assert.equal(black.submitted, false);
  assert.equal(black.history.length, 1);
  assert.deepEqual(black.state.board, {});
  await a(`${game}/action`, 'POST', { action: flat(0), actor: 'B' });
  const conflict = await a<View>(game);
  assert.equal(conflict.actor, 'W');
  assert.deepEqual(conflict.banned, [flat(0)]);
  assert.deepEqual(conflict.state.board, {});
  await a(`${game}/action`, 'POST', { action: flat(0), actor: 'W' }, 400);
  await a(`${game}/action`, 'POST', { action: flat(1), actor: 'W' });
  await a(`${game}/action`, 'POST', { action: flat(2), actor: 'B' });
  const resolved = await a<View>(game);
  assert.deepEqual(resolved.banned, []);
  assert.equal(resolved.state.board['1,0'][0].color, 'W');
  assert.equal(resolved.state.board['2,0'][0].color, 'B');
});

test('a mixed tick names only visible rooms; move updates skip lists but finishes invalidate them', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const a = f.browser(),
    b = f.browser();
  const s = settings({ order: 'kung-fu' });
  const publicGame = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  await b(`/api/games/${publicGame.id}/join`, 'POST', {});
  const privateGame = await a<{ id: string }>('/api/games', 'POST', { settings: s, local: true }, 201);

  const res = await fetch(`${f.origin()}/api/events`, { signal: AbortSignal.timeout(5000) });
  const reader = res.body!.getReader();
  try {
    for (const { id } of [publicGame, privateGame]) await a(`/api/games/${id}/action`, 'POST', { action: flat(0) });
    now += 3001;
    await a('/api/bootstrap'); // Advance both due placements together.
    // Black's queued placement expires on an occupied square without a public change.
    await b(`/api/games/${publicGame.id}/action`, 'POST', { action: flat(0) });
    now++;
    await a(`/api/games/${publicGame.id}/resign`, 'POST', {});
    // Send a final public list invalidation as a delimiter rather than sleeping to test silence.
    await a('/api/account', 'PATCH', { name: 'Renamed' });
    let log = '';
    const decoder = new TextDecoder();
    while (log.split('data: {}\n\n').length < 3) {
      const { done, value } = await reader.read();
      assert.equal(done, false);
      log += decoder.decode(value, { stream: true });
    }
    assert.deepEqual(
      [...log.matchAll(/^data: (.+)$/gm)].map(m => JSON.parse(m[1])),
      [{}, { games: [publicGame.id], lists: false }, { games: [publicGame.id] }, {}],
    );
  } finally {
    await reader.cancel();
  }
});

test('long live kung-fu history, queue and in-flight position survive incremental saves and restart', async t => {
  const f = await fixture(t);
  const a = f.browser();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const s = settings({ order: 'kung-fu', tps: 'x5/x5/x5/x5/1,x4 1 2' });
  s.sides.W.travelMs = s.sides.W.movementMs = 100;
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, local: true }, 201);
  const game = `/api/games/${id}`;
  for (let i = 0; i <= 16; i++) {
    now += 5000;
    await a(`${game}/action`, 'POST', {
      actor: 'W',
      action: { type: 'spread', from: { x: i % 2, y: 0 }, drops: [{ at: { x: 1 - (i % 2), y: 0 }, count: 1 }] },
    });
  }
  const queued = await a<View>(game);
  assert.equal(queued.history.length, 33);
  await f.restart();
  const restoredQueue = await a<View>(game);
  assert.deepEqual(restoredQueue.runtime, queued.runtime);
  assert.deepEqual(restoredQueue.history, queued.history);
  now += 1;
  const airborne = await a<View>(game);
  assert.equal(airborne.runtime?.flights.length, 1);
  assert.equal(airborne.history.length, 34);
  await f.restart();
  const restoredFlight = await a<View>(game);
  assert.deepEqual(restoredFlight.runtime, airborne.runtime);
  assert.deepEqual(restoredFlight.history, airborne.history);
  now += 100;
  const landed = await a<View>(game);
  assert.deepEqual(landed.state.board, { '1,0': [{ color: 'W', kind: 'F' }] });
  assert.deepEqual(landed.history.slice(0, -1), airborne.history);
  assert.equal(landed.history.length, 35);
});

test('the built page references only current hashed assets and keeps the template and server files private', async t => {
  const f = await fixture(t);
  const request = (path: string, method = 'GET') => fetch(f.origin() + path, { method, redirect: 'manual' });
  const page = await request('/game/example');
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();
  assert.match(html, /<title>Variantak<\/title>/);
  assert.doesNotMatch(html, /<!-- head -->|\/dist\/|\/src\//);
  const paths = [...html.matchAll(/(?:src|href)="(\/assets\/[^" ]+)"/g)].map(m => m[1]);
  const pathFor = (ext: string) => paths.find(path => path.endsWith(ext))!;
  async function asset(path: string, mime: string) {
    assert.match(path, /^\/assets\/[\w-]+-[\w-]{8}\.\w+$/);
    const res = await request(path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('content-type')?.split(';')[0], mime);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(res.headers.get('set-cookie'), null);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.ok(bytes.length);
    return bytes;
  }
  await asset(pathFor('.js'), 'text/javascript');
  await asset(pathFor('.svg'), 'image/svg+xml');
  assert.match((await asset(pathFor('.txt'), 'text/plain')).toString(), /SIL OPEN FONT LICENSE/);
  const css = (await asset(pathFor('.css'), 'text/css')).toString();
  assert.match(css, /IBM Plex Mono/);
  assert.match(css, /\.tak-board/);
  const fonts = [...css.matchAll(/\/assets\/[\w-]+\.woff2/g)];
  assert.equal(fonts.length, 3);
  for (const [path] of fonts) assert.equal((await asset(path, 'font/woff2')).toString('ascii', 0, 4), 'wOF2');
  const head = await request(pathFor('.js'), 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  const legacy = await request('/dist/client.js');
  assert.equal(legacy.headers.get('location'), pathFor('.js'));
  assert.equal(legacy.headers.get('cache-control'), 'no-store');
  for (const path of [
    '/assets/missing.js',
    '/assets/missing',
    '/dist/server.js',
    '/dist/rules.js',
    '/src/client.ts',
    '/styles.css',
    '/manifest.json',
    '/embed-font.json',
    '/server.js',
    '/assets/..%2fserver.js',
  ]) {
    assert.equal((await request(path)).status, 404, path);
  }
  const api = await request('/api');
  assert.equal(api.status, 404);
  assert.match(api.headers.get('content-type') ?? '', /^application\/json\b/);
  assert.deepEqual(await api.json(), { error: 'Not found' });
});

test('resolves clocks without a client move', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser();
  const api = await fetch(`${f.origin()}/api/bootstrap`);
  assert.match(api.headers.get('server-timing') ?? '', /^app;dur=\d+\.\d$/);
  await api.json();
  const s = settings();
  s.sides.W.base = 0.25;
  await a('/api/games', 'POST', { settings: s, visibility: 'public' }, 400);
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W', visibility: 'review' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  assert.deepEqual((await a<View>(game)).running, ['W']);
  await delay(320);
  // The autonomous timer persists the result, even without a read to trigger catch-up.
  const db = new DatabaseSync(f.file, { readOnly: true });
  try {
    assert.equal(db.prepare('SELECT status FROM games WHERE id = ?').get(id)?.status, 'finished');
  } finally {
    db.close();
  }
  const ended = await f.browser()<View>(game); // Review-only replay is public after a timeout.
  assert.deepEqual(ended.state.result, { winner: 'B', reason: 'time' });
  assert.equal(ended.status, 'finished');
});

test('link embeds describe public games and show their board without leaking private ones', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser();
  await a('/api/account', 'PATCH', { name: 'Ann "<b>" $&' });
  await b('/api/account', 'PATCH', { name: 'Bob' });
  async function embed(path: string) {
    const res = await fetch(`${f.origin()}${path}`, { headers: { 'X-Forwarded-Proto': 'https' } });
    assert.equal(res.headers.get('set-cookie'), null);
    const html = await res.text();
    const tag = (name: string) => new RegExp(`"${name}" content="([^"]*)"`).exec(html)?.[1] ?? '';
    const image = new URL(tag('og:image'));
    assert.equal(image.origin, f.origin().replace('http:', 'https:'));
    const png = await fetch(`${f.origin()}${image.pathname}${image.search}`);
    assert.equal(png.headers.get('content-type'), 'image/png');
    const bytes = Buffer.from(await png.arrayBuffer());
    assert.deepEqual(
      [bytes.toString('latin1', 1, 4), bytes.readUInt32BE(16), bytes.readUInt32BE(20)],
      ['PNG', 1200, 1200],
    );
    return { title: tag('og:title'), description: tag('og:description'), image: image.pathname + image.search };
  }
  async function room(setup: Settings, options: object = {}) {
    const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: setup, color: 'W', ...options }, 201);
    return { id, page: `/game/${id}`, game: `/api/games/${id}` };
  }

  const site = await embed('/');
  assert.equal(site.title, 'Variantak');
  assert.notEqual((await embed('/new')).title, 'Variantak');

  const open = await room(settings({ opening: 'swap' }));
  const waiting = await embed(open.page);
  assert.equal(waiting.title, 'Ann &#34;&#60;b&#62;&#34; $&#38; is looking for an opponent');
  assert.equal(waiting.description, 'Join as Black for a game of 5x5 Tak with no road wins. No clock.');
  await b(`${open.game}/join`, 'POST', {});
  const live = await embed(open.page);
  assert.match(live.title, / vs Bob$/);
  await a(`${open.game}/action`, 'POST', { action: flat(0) });
  assert.notEqual((await embed(open.page)).image, live.image);
  await a(`${open.game}/resign`, 'POST', {});
  assert.match((await embed(open.page)).description, /^Bob wins by resignation. /);

  const foggy = settings();
  foggy.sides.W.fog = foggy.sides.B.fog = 'on';
  const fog = await room(foggy);
  await b(`${fog.game}/join`, 'POST', {});
  // Fog is not hidden in the picture: a public fog game is shown whole, as a spectator sees it.
  const hidden = await embed(fog.page);
  assert.match(hidden.description, /fog of war/);
  await a(`${fog.game}/action`, 'POST', { action: flat(0) });
  const shown = await embed(fog.page);
  assert.match(shown.description, /fog of war/);
  assert.notEqual(shown.image, hidden.image);
  await a(`${fog.game}/resign`, 'POST', {});
  assert.notEqual((await embed(fog.page)).image, shown.image);

  const review = await room(settings(), { visibility: 'review' });
  await b(`${review.game}/join`, 'POST', {});
  const invite = await room(settings(), { opponent: 'Bob' });
  const local = await room(settings(), { local: true });
  for (const { id, page } of [review, invite, local, { id: 'A'.repeat(24), page: `/game/${'A'.repeat(24)}` }]) {
    assert.deepEqual(await embed(page), site);
    assert.equal((await fetch(`${f.origin()}/embed/${id}.png`)).status, 404);
  }
});

test('crawlers are not given accounts', async t => {
  const f = await fixture(t);
  const { id } = await f.browser()<{ id: string }>('/api/games', 'POST', { settings: settings(), color: 'W' }, 201);
  const accounts = () => {
    const db = new DatabaseSync(f.file, { readOnly: true });
    try {
      return Number(db.prepare('SELECT count(*) AS n FROM accounts').get()?.n);
    } finally {
      db.close();
    }
  };
  // Accounts are made only for the API that the page's own script calls, never for what a crawler reads.
  const before = accounts();
  const visits = [
    ['GET', '/'],
    ['HEAD', '/'],
    ['GET', '/new'],
    ['GET', `/game/${id}`],
    ['HEAD', `/game/${id}`],
    ['GET', '/nope'],
    ['GET', '/robots.txt'],
    ['GET', '/favicon.ico'],
    ['GET', '/embed.png'],
    ['HEAD', '/embed.png'],
    ['GET', `/embed/${id}.png`],
    ['GET', `/embed/${'A'.repeat(24)}.png`],
    ['GET', '/api/ping'],
  ] as const;
  for (const [method, path] of visits) {
    const res = await fetch(`${f.origin()}${path}`, { method, headers: { 'User-Agent': 'crawler' } });
    await res.arrayBuffer();
    assert.equal(res.headers.get('set-cookie'), null, path);
    assert.equal(accounts(), before, path);
  }
});

test("remembers the last setup per account and marks a player's own and invited games", async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser(),
    c = f.browser();
  await a('/api/account', 'PATCH', { name: 'Alice' });
  await b('/api/account', 'PATCH', { name: 'Bob' });
  type Lists = {
    account: { setup?: Setup };
    open: { id: string; mine: boolean; invited: boolean }[];
    active: { id: string; mine: boolean }[];
  };
  assert.equal((await a<Lists>('/api/bootstrap')).account.setup, undefined);
  await a(
    '/api/account',
    'PATCH',
    { setup: { settings: { ...settings(), order: 'kung-fu', opening: 'double' }, color: 'W' } },
    400,
  );
  assert.equal((await a<Lists>('/api/bootstrap')).account.setup, undefined);
  const chosen = settings({ size: 6, komi: 2, order: 'kung-fu', opening: 'swap', tps: 'x6/x6/x6/x6/x6/x6 1 1' });
  await a('/api/account', 'PATCH', { setup: { settings: chosen, color: 'B', visibility: null } }, 400);
  await a('/api/account', 'PATCH', { setup: { settings: chosen, color: 'B', visibility: 'review', local: false } });
  const { id } = await a<{ id: string }>(
    '/api/games',
    'POST',
    { settings: chosen, opponent: 'Bob', color: 'B', visibility: 'review' },
    201,
  );
  await f.restart();
  const mine = await a<Lists>('/api/bootstrap');
  assert.deepEqual(mine.account.setup, {
    settings: (await a<View>(`/api/games/${id}`)).settings,
    color: 'B',
    visibility: 'review',
    local: false,
  });
  assert.equal(mine.account.setup?.settings.size, 6);
  assert.equal(mine.account.setup?.settings.tps, chosen.tps);
  assert.deepEqual(
    mine.open.map(g => [g.id, g.mine, g.invited]),
    [[id, true, false]],
  );
  assert.deepEqual(
    (await b<Lists>('/api/bootstrap')).open.map(g => [g.id, g.mine, g.invited]),
    [[id, false, true]],
  );
  assert.equal((await b<Lists>('/api/bootstrap')).account.setup, undefined);
  await b(`/api/games/${id}/join`, 'POST', {});
  assert.deepEqual(
    (await b<Lists>('/api/bootstrap')).active.map(g => [g.id, g.mine]),
    [[id, true]],
  );
  assert.deepEqual((await c<Lists>('/api/bootstrap')).active, []);
  await c(`/api/games/${id}`, 'GET', undefined, 404);
  assert.deepEqual((await b<View>(`/api/games/${id}`)).state.swap, ['W', 'B']);
  // Creating a game does not touch the remembered setup; the next edit replaces it.
  await a('/api/games', 'POST', { settings: settings(), local: true }, 201);
  assert.equal((await a<Lists>('/api/bootstrap')).account.setup?.settings.size, 6);
  await a('/api/account', 'PATCH', {
    setup: { settings: settings(), color: 'random', visibility: 'full', local: true },
  });
  const next = (await a<Lists>('/api/bootstrap')).account.setup;
  assert.deepEqual([next?.settings.size, next?.color, next?.local, next?.visibility], [5, 'random', true, 'private']);
});

test('a creator can remove an open room, but not a started one', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser();
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: settings(), color: 'W' }, 201);
  assert.equal((await a<View>(`/api/games/${id}`)).undo, undefined);
  await a(`/api/games/${id}/undo`, 'POST', { operation: 'request', token: 'not-started' }, 409);
  await b(`/api/games/${id}`, 'DELETE', undefined, 403);
  await a(`/api/games/${id}`, 'DELETE');
  await a(`/api/games/${id}`, 'GET', undefined, 404);
  assert.deepEqual((await b<Bootstrap>('/api/bootstrap')).open, []);
  const live = await a<{ id: string }>('/api/games', 'POST', { settings: settings(), color: 'W' }, 201);
  await b(`/api/games/${live.id}/join`, 'POST', {});
  await a(`/api/games/${live.id}`, 'DELETE', undefined, 409);
});

test('simultak records single-move intermediate history and reveals adjacent simultaneous fog moves', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser();
  const s = settings({ order: 'simultak' });
  s.sides.W.fog = s.sides.B.fog = 'on';
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  await a(`${game}/action`, 'POST', { action: flat(0, 0) });
  await b(`${game}/action`, 'POST', { action: flat(1, 0) });
  // Both players placed adjacent stones in the same round, so Black knows White's move even though White's entry is pre-Black.
  const blackLive = await b<View>(game);
  assert.deepEqual(blackLive.history[1].action, flat(0, 0));
  await a(`${game}/resign`, 'POST', {});
  const done = await a<View>(game);
  assert.equal(done.history[1].actor, 'W');
  assert.equal(done.history[1].state.ply, 1);
  assert.deepEqual(Object.keys(done.history[1].state.board), ['0,0']);
  assert.equal(done.history[2].actor, 'B');
  assert.equal(done.history[2].state.ply, 2);
  assert.deepEqual(Object.keys(done.history[2].state.board).sort(), ['0,0', '1,0']);
});

test('kung-fu history records timestamped flights, filters hidden takeoffs while live, and settles flights on fork', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const a = f.browser(),
    b = f.browser();
  const ks = settings({ order: 'kung-fu', tps: 'x5/x5/x5/x5/111C,x4 1 2' });
  for (const side of Object.values(ks.sides)) {
    side.fog = 'on';
    side.placementMs = 40;
    side.movementMs = 40;
    side.travelMs = 280;
  }
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: ks, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  now += 3050; // wait out 3s pre-game countdown

  // White launches 3a1>111 across rank 1 (legs at +280ms, +560ms, +840ms), unseen by Black on an empty fog board.
  await a(`${game}/action`, 'POST', {
    action: {
      type: 'spread',
      from: { x: 0, y: 0 },
      drops: [
        { at: { x: 1, y: 0 }, count: 1 },
        { at: { x: 2, y: 0 }, count: 1 },
        { at: { x: 3, y: 0 }, count: 1 },
      ],
    },
  });
  now += 380; // Leg 1 landed on b1; [WF, WC] is mid-air between b1 and c1!
  // Black places a flat far away on e5 while White is in flight.
  await b(`${game}/action`, 'POST', { action: flat(4, 4) });
  now++; // Flush Black's placement at its submitted time; leg 2 does not land until +560.
  const blackMid = await b<View>(game);
  // Black cannot see rank 1 while live, so White's silent takeoff/leg frames and flights stay hidden from Black.
  assert.equal(
    blackMid.history.every(h => !h.flights?.length && !h.spread),
    true,
  );
  const whiteMid = await a<View>(game);
  assert.equal(
    whiteMid.history.some(h => h.flights?.length === 1),
    true,
  );
  assert.deepEqual(whiteMid.history[1].spread, {
    id: 1,
    from: { x: 0, y: 0 },
    drops: [],
    to: { x: 1, y: 0 },
    carry: 3,
  });
  assert.deepEqual(whiteMid.history[2].spread, {
    id: 1,
    from: { x: 0, y: 0 },
    drops: [{ at: { x: 1, y: 0 }, count: 1 }],
    to: { x: 2, y: 0 },
    carry: 3,
  });

  // Resign while [WF, WC] is still airborne (before +560ms).
  await b(`${game}/resign`, 'POST', {});
  const finished = await b<View>(game);
  assert.equal(finished.status, 'finished');
  // Unmasked finished history exposes takeoff, leg 1, Black's placement (with White's flight!), and resignation.
  const midPlaceIdx = finished.history.findIndex(h => h.actor === 'B' && h.action?.type === 'place');
  assert.ok(midPlaceIdx > 0);
  assert.equal(finished.history[midPlaceIdx].flights?.length, 1);

  for (const h of finished.history) {
    assert.equal(typeof h.at, 'number');
    const settled = settleFlights(h.state, ks, h.flights);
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

  // Starting a new game from the mid-flight history entry settles [WF, WC] onto c1 without losing pieces.
  const { id: forkId } = await a<{ id: string }>(
    '/api/games',
    'POST',
    {
      settings: { ...ks, tps: '' },
      source: { id, index: midPlaceIdx },
      local: true,
    },
    201,
  );
  const forked = await a<View>(`/api/games/${forkId}`);
  const forkStones =
    Object.values(forked.state.board)
      .flat()
      .filter(p => p.color === 'W' && p.kind !== 'C').length + forked.state.reserves!.W.stones;
  const forkCaps =
    Object.values(forked.state.board)
      .flat()
      .filter(p => p.color === 'W' && p.kind === 'C').length + forked.state.reserves!.W.caps;
  assert.equal(forkStones, 21);
  assert.equal(forkCaps, 1);
  assert.deepEqual(forked.state.board['2,0'], [
    { color: 'W', kind: 'F' },
    { color: 'W', kind: 'C' },
  ]);
});

test('kung-fu refresh cursors count visible replay entries and reset on role, finish or restart', async t => {
  const f = await fixture(t);
  const white = f.browser(),
    black = f.browser(),
    spectator = f.browser();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const s = settings({ order: 'kung-fu', tps: 'x5/x5/x5/x5/11,x4 1 2' });
  // White and the spectator get the unmasked fast path; fogged Black cannot see the takeoff.
  s.sides.B.fog = 'on';
  s.sides.W.travelMs = 100;
  const { id } = await white<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const room = `/api/games/${id}`;
  await black(`${room}/join`, 'POST', {});
  const cursor = (v: View, from = v.history.length) => `${room}?historyKey=${v.historyKey}&historyFrom=${from}`;
  const clients = [white, black, spectator];
  const starts = await Promise.all(clients.map(c => c<View>(room)));
  now += 3001;
  await white(`${room}/action`, 'POST', {
    action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 2 }] },
  });
  now++;
  const launches = await Promise.all(clients.map((c, i) => c<View>(cursor(starts[i]))));
  assert.deepEqual(
    launches.map(v => v.historyFrom),
    [1, 1, 1],
  );
  assert.deepEqual(
    launches.map(v => v.history.length),
    [1, 0, 1],
  );
  assert.deepEqual(
    launches.map(v => v.runtime?.flights.length),
    [1, 0, 1],
  );
  assert.equal((await black<View>(cursor(starts[0]))).historyFrom, undefined); // wrong role: full, still masked
  now += 101;
  for (const [i, client] of clients.entries()) {
    const known = starts[i].history.concat(launches[i].history);
    const landed = await client<View>(cursor(starts[i], known.length));
    const full = await client<View>(room);
    assert.equal(landed.historyFrom, known.length);
    assert.deepEqual(known.concat(landed.history), full.history);
    assert.deepEqual((await client<View>(cursor(starts[i]))).history, full.history.slice(1)); // lagging reader
    assert.deepEqual((await client<View>(cursor(full))).history, []);
    const invalid = await client<View>(cursor(full, full.history.length + 100));
    assert.equal(invalid.historyFrom, undefined);
    assert.deepEqual(invalid.history, full.history);
  }
  await f.restart();
  const reset = await black<View>(cursor(starts[1]));
  assert.equal(reset.historyFrom, undefined);
  await black(`${room}/resign`, 'POST', {});
  const archive = await black<View>(cursor(reset));
  assert.equal(archive.historyFrom, undefined);
  assert.equal(archive.status, 'finished');
  assert.deepEqual(archive.history, (await white<View>(room)).history);
});

test('simultak and presets support split torus and split kung-fu timing', async t => {
  const f = await fixture(t);
  const a = f.browser(),
    b = f.browser();
  const split = settings({ order: 'simultak', size: 3, tps: 'x3/2,x2/x3 1 2' });
  Object.assign(split.sides.W, { torus: true, placementMs: 250, movementMs: 400, travelMs: 60 });
  Object.assign(split.sides.B, { torus: false, void: 'remove', placementMs: 750, movementMs: 900, travelMs: 180 });
  await a('/api/account', 'PATCH', {
    presets: [
      { name: 'Split', settings: split },
      { name: 'Legacy', settings: { size: 3, torus: true, placementMs: 333 } },
    ],
  });
  const saved = await a<{ account: { presets: { name: string; settings: Settings }[] } }>('/api/bootstrap');
  assert.deepEqual(
    [saved.account.presets[0].settings.sides.W.torus, saved.account.presets[0].settings.sides.B.torus],
    [true, false],
  );
  assert.deepEqual(
    [saved.account.presets[0].settings.sides.W.placementMs, saved.account.presets[0].settings.sides.B.placementMs],
    [250, 750],
  );
  assert.deepEqual(
    [saved.account.presets[1].settings.sides.W.torus, saved.account.presets[1].settings.sides.B.torus],
    [true, true],
  );
  assert.equal(saved.account.presets[1].settings.sides.W.placementMs, 333);

  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: split, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});

  // W wraps (5,0)->(2,0) while B places at (2,0): conflict bans W from (2,0) under any wrapped representation.
  await a(`${game}/action`, 'POST', { action: flat(5, 0) });
  await b(`${game}/action`, 'POST', { action: flat(2, 0) });
  await a(`${game}/action`, 'POST', { action: flat(2, 0) }, 400);

  // Next attempt: B spreads off-board from (0,1)->(-1,1) (void) while W places on (2,1): no torus collision!
  await a(`${game}/action`, 'POST', { action: flat(5, 1) }); // wraps to (2,1) for W
  await b(`${game}/action`, 'POST', {
    action: { type: 'spread', from: { x: 0, y: 1 }, drops: [{ at: { x: -1, y: 1 }, count: 1 }] },
  });
  const resolved = await a<View>(game);
  assert.deepEqual(resolved.state.board['2,1'], [{ color: 'W', kind: 'F' }]);
  assert.equal(resolved.state.board['0,1'], undefined);
});

test('server ends a kung-fu game immediately when a partially completed spread forms a road', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const a = f.browser();
  const ks = settings({ order: 'kung-fu', size: 3, tps: 'x,1,x/x,1,x/11,x2 1 2' });
  for (const side of Object.values(ks.sides)) {
    side.road = 'on';
    side.placementMs = 40;
    side.movementMs = 40;
    side.travelMs = 250;
  }
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: ks, local: true }, 201);
  const game = `/api/games/${id}`;
  // Queue 2a1>11 during countdown; leg 1 arrives at b1 at startAt + 250ms and completes the b-file road before leg 2 (+500ms).
  await a(`${game}/action`, 'POST', {
    actor: 'W',
    action: {
      type: 'spread',
      from: { x: 0, y: 0 },
      drops: [
        { at: { x: 1, y: 0 }, count: 1 },
        { at: { x: 2, y: 0 }, count: 1 },
      ],
    },
  });
  now += 3320;
  const finished = await a<View>(game);
  assert.equal(finished.status, 'finished');
  assert.deepEqual(finished.state.result, { winner: 'W', reason: 'road' });
  const last = finished.history.at(-1)!;
  assert.deepEqual(last.spread, {
    id: 1,
    from: { x: 0, y: 0 },
    drops: [{ at: { x: 1, y: 0 }, count: 1 }],
    to: { x: 2, y: 0 },
    carry: 2,
  });
  assert.equal(last.flights?.length, 1);
  // Settled game.state put the remaining airborne stone down on c1 and cleared active flights.
  assert.deepEqual(finished.state.board['1,0'], [{ color: 'W', kind: 'F' }]);
  assert.deepEqual(finished.state.board['2,0'], [{ color: 'W', kind: 'F' }]);
  assert.deepEqual(finished.runtime?.flights, []);
});

test('fog kung-fu shows visible spread takeoff then hides unseen legs without duplicating sidebar rows', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const a = f.browser(),
    b = f.browser();
  // Black on a2 and b2 (height 1) sees a1 and b1, but not c1 or d1.
  const ks = settings({ order: 'kung-fu', tps: 'x5/x5/x5/2,2,x3/111,x4 1 2' });
  for (const side of Object.values(ks.sides)) {
    side.fog = 'on';
    side.road = 'off';
    side.placementMs = 40;
    side.movementMs = 40;
    side.travelMs = 250;
  }
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: ks, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  const cursor = (v: View, from: number) => `${game}?historyKey=${v.historyKey}&historyFrom=${from}`;
  const start = await b<View>(game);
  await a(`${game}/action`, 'POST', {
    action: {
      type: 'spread',
      from: { x: 0, y: 0 },
      drops: [
        { at: { x: 1, y: 0 }, count: 1 },
        { at: { x: 2, y: 0 }, count: 1 },
        { at: { x: 3, y: 0 }, count: 1 },
      ],
    },
  });

  now += 3100; // Leg 1 airborne from a1 -> b1 (both visible to Black)
  const blackLeg1 = await b<View>(cursor(start, start.history.length));
  assert.deepEqual(blackLeg1.history.at(-1)?.spread, {
    id: 1,
    from: { x: 0, y: 0 },
    drops: [],
    to: { x: 1, y: 0 },
    carry: 3,
  });

  now += 260; // Leg 2 airborne from b1 -> c1 (c1 is in fog for Black)
  const known2 = start.history.length + blackLeg1.history.length;
  const blackLeg2 = await b<View>(cursor(start, known2));
  assert.equal(blackLeg2.historyFrom, known2);
  assert.equal(blackLeg2.history.at(-1)?.spread, undefined);

  now += 550; // Leg 3 finished on d1 in fog; Black keeps only the seen takeoff prefix on the final entry
  const known3 = known2 + blackLeg2.history.length;
  const blackAfter = await b<View>(cursor(start, known3));
  assert.equal(blackAfter.historyFrom, known3);
  assert.equal(blackAfter.history.at(-1)?.action, undefined);
  assert.deepEqual(blackAfter.history.at(-1)?.spread, {
    id: 1,
    from: { x: 0, y: 0 },
    drops: [],
    to: { x: 1, y: 0 },
    carry: 3,
  });
  // Incremental pages must match a full scan, including the remembered takeoff prefix.
  const paged = start.history.concat(blackLeg1.history, blackLeg2.history, blackAfter.history);
  assert.equal(paged.filter(h => h.spread?.id === 1).length, 2);
  assert.deepEqual(paged, (await b<View>(game)).history);
});

test('fog kung-fu shows opponent legs entering or leaving sight and follows changes in vision', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const a = f.browser(),
    b = f.browser();
  // Black's flat on c2 sees c1 but not a1, b1 or d1.
  const ks = settings({ order: 'kung-fu', tps: 'x5/x5/x5/x2,2,x2/111,x4 1 2' });
  ks.sides.B.fog = 'on';
  for (const side of Object.values(ks.sides)) {
    side.placementMs = 40;
    side.movementMs = 40;
    side.travelMs = 250;
  }
  ks.sides.B.travelMs = 100;
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: ks, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  const t0 = now + 3000;
  const sq = (x: number, y: number) => ({ x, y });
  const legs = (v: View) => v.runtime!.flights.map(fl => `${fl.actor}:${fl.from.x},${fl.from.y}>${fl.to.x},${fl.to.y}`);
  const at = async (time: number) => {
    now = time;
    return b<View>(game);
  };
  await a(`${game}/action`, 'POST', {
    action: {
      type: 'spread',
      from: sq(0, 0),
      drops: [
        { at: sq(1, 0), count: 1 },
        { at: sq(2, 0), count: 1 },
        { at: sq(3, 0), count: 1 },
      ],
    },
  });

  assert.deepEqual(legs(await at(t0 + 10)), []); // a1 -> b1, both unseen
  await b(`${game}/action`, 'POST', { action: flat(1, 1) });
  const revealed = await at(t0 + 11); // b2 reveals b1: the leg entering it shows up
  assert.deepEqual(legs(revealed), ['W:0,0>1,0']);
  assert.deepEqual(revealed.runtime!.flights[0].pieces, [
    { color: 'W', kind: 'F' },
    { color: 'W', kind: 'F' },
    { color: 'W', kind: 'F' },
  ]);
  // White's unseen takeoff is not replayed; Black's placement carries the newly seen leg.
  assert.deepEqual(
    revealed.history.slice(1).map(h => [h.actor, h.flights?.length ?? 0]),
    [['B', 1]],
  );

  now = t0 + 100;
  await b(`${game}/action`, 'POST', {
    action: { type: 'spread', from: sq(1, 1), drops: [{ at: sq(1, 2), count: 1 }] },
  });
  const lost = await at(t0 + 101); // b2 left: b1 is out of sight again, Black's own hand stays
  assert.deepEqual(legs(lost), ['B:1,1>1,2']);
  assert.deepEqual(
    lost.history.at(-1)?.flights?.map(fl => fl.actor),
    ['B'],
  );

  assert.deepEqual(legs(await at(t0 + 210)), []); // Black landed on b3; a1 -> b1 is still unseen
  assert.deepEqual(legs(await at(t0 + 260)), ['W:1,0>2,0']); // entering c1
  assert.deepEqual(legs(await at(t0 + 510)), ['W:2,0>3,0']); // leaving c1 for fogged d1
  const done = await at(t0 + 760);
  assert.deepEqual(legs(done), []);
  assert.equal(done.state.board['3,0'], undefined);
  // Every replayed frame shows exactly the legs Black could see at that moment.
  assert.deepEqual(
    done.history
      .slice(1)
      .map(h => (h.flights ?? []).map(fl => `${fl.actor}:${fl.from.x},${fl.from.y}>${fl.to.x},${fl.to.y}`)),
    [['W:0,0>1,0'], ['B:1,1>1,2'], [], ['W:1,0>2,0'], ['W:2,0>3,0'], []],
  );
});

test('records per-entry clocks across turn-based play, pie swap, fog, simultak, kung-fu, and adjudications', async t => {
  const f = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const a = f.browser(),
    b = f.browser(),
    observer = f.browser();

  // Untimed games omit clocks on every history entry.
  const untimed = await a<{ id: string }>('/api/games', 'POST', { settings: settings(), local: true }, 201);
  await a(`/api/games/${untimed.id}/action`, 'POST', { action: flat(0, 0), actor: 'W' });
  const untimedView = await a<View>(`/api/games/${untimed.id}`);
  assert.equal(
    untimedView.history.every(h => h.clocks === undefined),
    true,
  );

  // Online timed game with pie and fog: Start clocks appear on join, survive pie swap and restart.
  const pie = settings({ opening: 'pie' });
  Object.assign(pie.sides.W, { base: 60, increment: 3, fog: 'on' });
  Object.assign(pie.sides.B, { base: 30, increment: 7, fog: 'on' });
  const { id: pieId } = await a<{ id: string }>('/api/games', 'POST', { settings: pie, color: 'W' }, 201);
  const pieRoom = `/api/games/${pieId}`;
  assert.equal((await a<View>(pieRoom)).history[0].clocks, undefined);
  await b(`${pieRoom}/join`, 'POST', {});
  now += 1500;
  await a(`${pieRoom}/action`, 'POST', { action: flat(0, 0) });
  // Fogged opponent also receives recorded clocks on history entries while live.
  assert.deepEqual(
    (await b<View>(pieRoom)).history.map(h => h.clocks),
    [
      { W: 60_000, B: 30_000 },
      { W: 61_500, B: 30_000 },
    ],
  );
  now += 2000;
  await b(`${pieRoom}/action`, 'POST', { action: { type: 'pie' } });
  now += 4000;
  await a(`${pieRoom}/action`, 'POST', { action: flat(1, 0) }); // a is now Black (+7s increment)
  now += 2500;
  await b(`${pieRoom}/resign`, 'POST', {}); // b is now White, resigns on White's turn
  await f.restart();
  const pieExpected = [
    { W: 60_000, B: 30_000 },
    { W: 61_500, B: 30_000 },
    { W: 28_000, B: 61_500 },
    { W: 28_000, B: 64_500 },
    { W: 25_500, B: 64_500 },
  ];
  assert.deepEqual(
    (await observer<View>(pieRoom)).history.map(h => h.clocks),
    pieExpected,
  );

  // Local timed undo preserves earlier recorded clocks and records post-undo replacement clocks accurately.
  const localTimed = settings();
  Object.assign(localTimed.sides.W, { base: 60, increment: 3 });
  Object.assign(localTimed.sides.B, { base: 60, increment: 3 });
  const { id: localId } = await a<{ id: string }>('/api/games', 'POST', { settings: localTimed, local: true }, 201);
  const localRoom = `/api/games/${localId}`;
  now += 2000;
  await a(`${localRoom}/action`, 'POST', { action: flat(0, 0), actor: 'W' });
  now += 5000;
  await a(`${localRoom}/action`, 'POST', { action: flat(1, 0), actor: 'B' });
  const beforeUndo = await a<View>(localRoom);
  now += 1000;
  await a(`${localRoom}/undo`, 'POST', { operation: 'undo', token: beforeUndo.undo!.token });
  now += 3000;
  await a(`${localRoom}/action`, 'POST', { action: flat(2, 0), actor: 'B' });
  assert.deepEqual(
    (await a<View>(localRoom)).history.map(h => h.clocks),
    [
      { W: 60_000, B: 60_000 },
      { W: 61_000, B: 60_000 },
      { W: 61_000, B: 55_000 },
    ],
  );

  // Timed Simultak: conflicts deduct thinking time without increment; resolved rounds add increments; timeout hits 0.
  const sim = settings({ order: 'simultak' });
  Object.assign(sim.sides.W, { base: 60, increment: 2 });
  Object.assign(sim.sides.B, { base: 40, increment: 3 });
  const { id: simId } = await a<{ id: string }>('/api/games', 'POST', { settings: sim, color: 'W' }, 201);
  const simRoom = `/api/games/${simId}`;
  await b(`${simRoom}/join`, 'POST', {});
  now += 1000;
  await a(`${simRoom}/action`, 'POST', { action: flat(2, 2) });
  now += 2500;
  await b(`${simRoom}/action`, 'POST', { action: flat(2, 2) }); // conflict
  now += 500;
  await a(`${simRoom}/action`, 'POST', { action: flat(0, 0) });
  now += 1500;
  await b(`${simRoom}/action`, 'POST', { action: flat(1, 0) }); // resolved
  now += 37_501; // Black flags at +37,500 while both clocks run
  const simDone = await observer<View>(simRoom);
  assert.equal(simDone.status, 'finished');
  assert.deepEqual(
    simDone.history.map(h => h.clocks),
    [
      { W: 60_000, B: 40_000 },
      { W: 59_000, B: 36_500 },
      { W: 59_000, B: 36_500 },
      { W: 60_500, B: 37_500 },
      { W: 60_500, B: 37_500 },
      { W: 23_000, B: 0 },
    ],
  );

  // Timed Kung-fu: intermediate flight legs record running clocks without premature increment; final landing increments.
  const kf = settings({ order: 'kung-fu', tps: 'x5/x5/x5/x5/11,x4 1 2' });
  Object.assign(kf.sides.W, { base: 20, increment: 3, placementMs: 40, movementMs: 40, travelMs: 200 });
  Object.assign(kf.sides.B, { base: 15, increment: 2, placementMs: 40, movementMs: 40, travelMs: 200 });
  const { id: kfId } = await a<{ id: string }>('/api/games', 'POST', { settings: kf, color: 'W' }, 201);
  const kfRoom = `/api/games/${kfId}`;
  await b(`${kfRoom}/join`, 'POST', {});
  now += 3000; // countdown ends at startAt
  now += 1000;
  await a(`${kfRoom}/action`, 'POST', {
    action: {
      type: 'spread',
      from: { x: 0, y: 0 },
      drops: [
        { at: { x: 1, y: 0 }, count: 1 },
        { at: { x: 2, y: 0 }, count: 1 },
      ],
    },
  });
  now += 100;
  await b(`${kfRoom}/action`, 'POST', { action: flat(4, 4) });
  now += 400; // advance past +1100 placement, +1200 leg 1, and +1400 leg 2
  await a(kfRoom);
  now += 15_500; // Black's remaining 15,600ms at +1400 expires at +17,000 (now is +17,000, need > deadline for tick)
  now += 1;
  const kfDone = await observer<View>(kfRoom);
  assert.equal(kfDone.status, 'finished');
  assert.deepEqual(
    kfDone.history.map(h => h.clocks),
    [
      { W: 20_000, B: 15_000 }, // Start at startAt
      { W: 19_000, B: 14_000 }, // W spread takeoff (+1000, no increment)
      { W: 18_900, B: 15_900 }, // B placement (+1100, +2s increment)
      { W: 18_800, B: 15_800 }, // W spread leg 1 (+1200, no increment)
      { W: 21_600, B: 15_600 }, // W spread leg 2 (+1400, +3s increment)
      { W: 6_000, B: 0 }, // B timeout (+17000)
    ],
  );
});
