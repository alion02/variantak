import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../server.js';
import { defaultSettings, settleFlights } from '../rules.js';
import type { Action, Color, FlightView, Settings, State } from '../rules.js';

function settings(overrides: Partial<Settings> = {}): Settings {
  const out = defaultSettings(5);
  for (const side of Object.values(out.sides)) {
    side.base = 0; side.road = 'off'; side.fill = side.flatOut = false;
  }
  return { ...out, opening: 'none', ...overrides };
}
async function fixture(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'variantak-'));
  const file = join(path, 'store.sqlite');
  let server: ReturnType<typeof createApp> | undefined;
  let origin: string;
  async function stop() {
    if (server) await new Promise<void>((done, fail) => server!.close(error => error ? fail(error) : done()));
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
  t.after(async () => { await stop(); await rm(path, { recursive: true, force: true }); });
  function browser() {
    let cookie: string | undefined;
    return async function req<T>(path: string, method = 'GET', payload?: object, expected = 200): Promise<T> {
      const res = await fetch(`${origin}${path}`, { method, headers: { ...(cookie ? { Cookie: cookie } : {}),
        ...(payload ? { 'Content-Type': 'application/json' } : {}) }, body: payload ? JSON.stringify(payload) : undefined });
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      const body = await res.json();
      assert.equal(res.status, expected, JSON.stringify(body));
      if (expected >= 400) assert.equal(typeof body.error, 'string');
      return body as T;
    };
  }
  return { file, browser, restart: async () => { await stop(); await start(); }, origin: () => origin };
}
type Account = { name: string; prefs: Record<string, unknown>; presets: { name: string }[]; transfer?: { code: string; claimed: boolean } };
type Bootstrap = { account: Account; open: { id: string; settings: Settings }[]; active: { id: string; mine: boolean }[]; finished: { id: string }[] };
type View = { role: string; historyKey?: string; historyFrom?: number; actor?: Color; ready: boolean; submitted: boolean; status: string; settings: Settings; state: State;
  running: Color[]; banned?: Action[]; visible?: string[]; runtime?: { startAt: number; flights: FlightView[] };
  history: { action?: Action; spread?: { id: number; from: { x: number; y: number }; drops: { at: { x: number; y: number }; count: number }[]; to?: { x: number; y: number }; carry: number }; actor?: Color; label?: string; state: State; visible?: string[]; at?: number; flights?: FlightView[] }[] };
const flat = (x: number, y = 0): Action => ({ type: 'place', at: { x, y }, kind: 'F' });

test('ping replies without a cacheable body or an account session', async t => {
  const f = await fixture(t);
  const res = await fetch(`${f.origin()}/api/ping`);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.has('set-cookie'), false);
  assert.equal(await res.text(), '');
});

test('private challenge, account confirmation, persistence, and archive position', async t => {
  const f = await fixture(t);
  const a = f.browser(), b = f.browser(), stranger = f.browser();
  await a('/api/account', 'PATCH', { name: 'Alice', prefs: { coords: false }, presets: [{ name: 'Classic', settings: settings() }] });
  await a('/api/account', 'PATCH', { prefs: { networkStats: true } });
  await b('/api/account', 'PATCH', { name: 'Bob' });
  await stranger('/api/account', 'PATCH', { name: 'ALICE' }, 409);
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: settings(), opponent: 'Bob', color: 'W' }, 201);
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
  const fork = await a<{ id: string }>('/api/games', 'POST', { settings: settings(), source: { id, index: 1 }, local: true }, 201);
  assert.equal((await a<View>(`/api/games/${fork.id}`)).state.board['0,0'][0].color, 'W');
});

test('a named challenge is private until accepted, then respects Allow spectators', async t => {
  const f = await fixture(t);
  const a = f.browser(), b = f.browser(), observer = f.browser();
  await b('/api/account', 'PATCH', { name: 'Bob' });
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: settings(), opponent: 'Bob', color: 'W', spectators: true }, 201);
  const room = `/api/games/${id}`;
  assert.deepEqual((await observer<Bootstrap>('/api/bootstrap')).open, []);
  await observer(room, 'GET', undefined, 404);
  await observer(`${room}/join`, 'POST', {}, 404);
  await b(`${room}/join`, 'POST', {});
  const lobby = await observer<Bootstrap>('/api/bootstrap');
  assert.deepEqual(lobby.open, []);
  assert.deepEqual(lobby.active.map(g => [g.id, g.mine]), [[id, false]]);
  const watching = await observer<View>(room);
  assert.equal(watching.role, 'spectator');
  assert.equal(watching.ready, false);
  await observer(`${room}/action`, 'POST', { action: flat(0) }, 403);
  await a(`${room}/action`, 'POST', { action: flat(0) });
  assert.deepEqual((await observer<View>(room)).state.board['0,0'], [{ color: 'W', kind: 'F' }]);
  await b(`${room}/resign`, 'POST', {});
  const history = await observer<Bootstrap>('/api/bootstrap');
  assert.deepEqual(history.active, []);
  assert.deepEqual(history.finished.map(g => g.id), [id]);
  assert.equal((await observer<View>(room)).status, 'finished');
});

test('a public room can be joined even if the game will not allow spectators', async t => {
  const f = await fixture(t);
  const a = f.browser(), b = f.browser(), observer = f.browser();
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: settings(), spectators: false }, 201);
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
});

test('a local game stays private even if spectators are requested', async t => {
  const f = await fixture(t);
  const a = f.browser(), observer = f.browser();
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: settings(), local: true, spectators: true }, 201);
  assert.equal((await a<View>(`/api/games/${id}`)).role, 'local');
  assert.deepEqual((await observer<Bootstrap>('/api/bootstrap')).active, []);
  await observer(`/api/games/${id}`, 'GET', undefined, 404);
});

test('fog strips the start TPS, hidden stack, history move, and spectator state', async t => {
  const f = await fixture(t);
  const a = f.browser(), b = f.browser(), observer = f.browser();
  const s = settings({ tps: '2,x4/x5/x5/x5/x5 1 2' });
  s.sides.W.fog = s.sides.B.fog = true;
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
  assert.deepEqual((await observer<View>(game)).state.board, {});
  await a('/api/games', 'POST', { settings: s, source: { id, index: 0 } }, 400);
  await a(`${game}/resign`, 'POST', {});
  assert.equal((await observer<View>(game)).settings.tps, s.tps);
  assert.equal(Object.keys((await observer<View>(game)).state.board).length, 2);
});

test('fog reveals the full board, history, and road result when a game ends by road', async t => {
  const f = await fixture(t);
  const a = f.browser(), b = f.browser(), observer = f.browser();
  const s = settings({ size: 3 });
  s.sides.W.fog = s.sides.B.fog = true;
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
    assert.deepEqual(end.state.result, { winner: 'W', reason: 'road' });
    assert.equal(end.visible, undefined);
    assert.deepEqual(Object.keys(end.state.board).sort(), ['0,0', '1,0', '2,0', '2,1', '2,2']);
    assert.equal(end.history.slice(1).every(entry => entry.action !== undefined), true);
  }
});

test('fog hides failed opponent blind probes onto your piece or duck in history', async t => {
  const f = await fixture(t);
  const a = f.browser(), b = f.browser(), observer = f.browser();
  const s = settings();
  s.sides.W.fog = s.sides.B.fog = true;
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  await a(`${game}/action`, 'POST', { action: flat(0, 0) });
  // Black blindly places a wall onto White's stone on a1: forfeit turn.
  const failedProbe: Action = { type: 'place', at: { x: 0, y: 0 }, kind: 'S' };
  await b(`${game}/action`, 'POST', { action: failedProbe });
  // White and spectators must not see Black's failed probe on the sidebar.
  assert.equal((await a<View>(game)).history.at(-1)?.action, undefined);
  assert.equal((await observer<View>(game)).history.at(-1)?.action, undefined);
  // Black still sees their own attempted move.
  assert.deepEqual((await b<View>(game)).history.at(-1)?.action, failedProbe);
  // Also check simultak: Black fails onto White's piece while White places elsewhere.
  const sim = settings({ order: 'simultak', tps: 'x5/x5/x5/x5/1,x4 1 2' });
  sim.sides.W.fog = sim.sides.B.fog = true;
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
  for (const side of Object.values(duckS.sides)) side.fog = side.duck = true;
  const { id: duckId } = await a<{ id: string }>('/api/games', 'POST', { settings: duckS, color: 'W' }, 201);
  const duckGame = `/api/games/${duckId}`;
  await b(`${duckGame}/join`, 'POST', {});
  await a(`${duckGame}/action`, 'POST', { action: { ...flat(0, 0), duck: { x: 4, y: 4 } } });
  await b(`${duckGame}/action`, 'POST', { action: { ...flat(1, 0), duck: { x: 0, y: 0 } } });
  assert.equal((await a<View>(duckGame)).history.at(-1)?.action, undefined);
});

test('fog sends each history position\'s own visibility while live and clears it when finished', async t => {
  const f = await fixture(t);
  const a = f.browser(), b = f.browser(), observer = f.browser();
  const s = settings();
  s.sides.W.fog = s.sides.B.fog = true;
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  await a(`${game}/action`, 'POST', { action: flat(0, 0) });
  await b(`${game}/action`, 'POST', { action: flat(1, 0) });
  // White spreads off a1 to a2, changing White's visible squares.
  await a(`${game}/action`, 'POST', { action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 0, y: 1 }, count: 1 }] } });
  const white = await a<View>(game);
  assert.deepEqual(white.history[0].visible, []);
  assert.deepEqual([...white.history[1].visible!].sort(), ['0,0', '0,1', '1,0']);
  assert.deepEqual([...white.history[2].visible!].sort(), ['0,0', '0,1', '1,0']);
  assert.deepEqual([...white.history[3].visible!].sort(), ['0,0', '0,1', '0,2', '1,1']);
  assert.deepEqual([...white.visible!].sort(), ['0,0', '0,1', '0,2', '1,1']);
  const spec = await observer<View>(game);
  assert.deepEqual(spec.history[0].visible, []);
  assert.deepEqual(spec.history[1].visible, []);
  assert.deepEqual([...spec.history[2].visible!].sort(), ['0,0', '1,0']);
  assert.deepEqual([...spec.history[3].visible!].sort(), ['0,0', '1,1']);
  await a(`${game}/resign`, 'POST', {});
  const done = await a<View>(game);
  assert.equal(done.visible, undefined);
  assert.equal(done.history.every(entry => entry.visible === undefined), true);
});

test('fog rejects spreading into fogged squares instead of forfeiting the turn', async t => {
  const f = await fixture(t);
  const a = f.browser(), b = f.browser();
  // White has a 2-stack on a1; Black has a wall on b1 (so b1 is in White's fog).
  const s = settings({ tps: 'x5/x5/x5/x5/11,2S,x3 1 2' });
  s.sides.W.fog = s.sides.B.fog = true;
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  const before = await a<View>(game);
  assert.equal(before.visible?.includes('1,0'), false);
  // Attempting to spread into fogged b1 is rejected with 400 and keeps White's turn.
  await a(`${game}/action`, 'POST', {
    action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 1 }] },
  }, 400);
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
  const a = f.browser(), b = f.browser();
  const s = settings({ order: 'simultak', opening: 'swap', tps: 'x5/x5/x2,1,x2/x5/x5 1 1' });
  s.sides.W.fog = s.sides.B.fog = true;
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
  await b(`${game}/action`, 'POST', { action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 0, y: 1 }, count: 1 }] } }, 400);
  await a(`${game}/action`, 'POST', { action: { type: 'place', at: { x: 1, y: 1 }, kind: 'S' } });
  await b(`${game}/action`, 'POST', { action: flat(4, 4) });
  const after = await a<View>(game);
  assert.equal(after.state.swap, undefined);
  assert.deepEqual(after.state.board['4,4'], [{ color: 'W', kind: 'F' }]);
  assert.deepEqual(after.state.board['1,1'], [{ color: 'W', kind: 'S' }]);
});

test('fog hides the duck from players who neither see it nor moved it', async t => {
  const f = await fixture(t);
  const a = f.browser(), b = f.browser(), observer = f.browser();
  const s = settings({ tps: 'x5/x5/x5/x5/1,x3,D 1 1' });
  for (const side of Object.values(s.sides)) side.fog = side.duck = true;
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
  assert.equal((await observer<View>(game)).state.duck, undefined);
  await a(`${game}/action`, 'POST', { action: { ...flat(0, 1), duck: { x: 4, y: 4 } } });
  assert.deepEqual((await a<View>(game)).state.duck, { x: 4, y: 4 });
  assert.equal((await b<View>(game)).state.duck, undefined);
  assert.equal((await observer<View>(game)).state.duck, undefined);
  await a(`${game}/resign`, 'POST', {});
  assert.deepEqual((await observer<View>(game)).state.duck, { x: 4, y: 4 });
});

test('local simultak alternates secret submissions, then bans and clears collisions', async t => {
  const f = await fixture(t);
  const a = f.browser();
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: settings({ order: 'simultak' }), local: true }, 201);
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
  const a = f.browser(), b = f.browser();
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
    assert.deepEqual([...log.matchAll(/^data: (.+)$/gm)].map(m => JSON.parse(m[1])), [
      {}, { games: [publicGame.id], lists: false }, { games: [publicGame.id] }, {},
    ]);
  } finally { await reader.cancel(); }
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
    await a(`${game}/action`, 'POST', { actor: 'W', action: { type: 'spread', from: { x: i % 2, y: 0 },
      drops: [{ at: { x: 1 - i % 2, y: 0 }, count: 1 }] } });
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

test('serves all browser modules and resolves clocks without a client move', async t => {
  const f = await fixture(t);
  const a = f.browser(), b = f.browser();
  for (const path of ['/game/example', '/dist/client.js', '/dist/clock.js', '/dist/rules.js', '/dist/refresh.js', '/dist/timeline.js', '/dist/network.js']) {
    const res = await fetch(`${f.origin()}${path}`);
    await res.arrayBuffer();
    assert.equal(res.status, 200, path);
  }
  assert.equal((await fetch(`${f.origin()}/dist/server.js`)).status, 404);
  const api = await fetch(`${f.origin()}/api/bootstrap`);
  assert.match(api.headers.get('server-timing') ?? '', /^app;dur=\d+\.\d$/);
  await api.json();
  const s = settings();
  s.sides.W.base = 0.25;
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  assert.deepEqual((await a<View>(game)).running, ['W']);
  await delay(320);
  // The autonomous timer persists the result, even without a read to trigger catch-up.
  const db = new DatabaseSync(f.file, { readOnly: true });
  try { assert.equal(db.prepare('SELECT status FROM games WHERE id = ?').get(id)?.status, 'finished'); }
  finally { db.close(); }
  const ended = await a<View>(game);
  assert.deepEqual(ended.state.result, { winner: 'B', reason: 'time' });
  assert.equal(ended.status, 'finished');
});

test('remembers the last setup per account and marks a player\'s own and invited games', async t => {
  const f = await fixture(t);
  const a = f.browser(), b = f.browser(), c = f.browser();
  await a('/api/account', 'PATCH', { name: 'Alice' });
  await b('/api/account', 'PATCH', { name: 'Bob' });
  type Setup = { settings: Settings; color: string; spectators: boolean; local: boolean };
  type Lists = { account: { setup?: Setup }; open: { id: string; mine: boolean; invited: boolean }[]; active: { id: string; mine: boolean }[] };
  assert.equal((await a<Lists>('/api/bootstrap')).account.setup, undefined);
  await a('/api/account', 'PATCH', { setup: { settings: { ...settings(), order: 'kung-fu', opening: 'double' }, color: 'W' } }, 400);
  assert.equal((await a<Lists>('/api/bootstrap')).account.setup, undefined);
  const chosen = settings({ size: 6, komi: 2, order: 'kung-fu', opening: 'swap', tps: 'x6/x6/x6/x6/x6/x6 1 1' });
  await a('/api/account', 'PATCH', { setup: { settings: chosen, color: 'B', spectators: false, local: false } });
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: chosen, opponent: 'Bob', color: 'B', spectators: false }, 201);
  await f.restart();
  const mine = await a<Lists>('/api/bootstrap');
  assert.deepEqual(mine.account.setup, { settings: (await a<View>(`/api/games/${id}`)).settings, color: 'B', spectators: false, local: false });
  assert.equal(mine.account.setup?.settings.size, 6);
  assert.equal(mine.account.setup?.settings.tps, chosen.tps);
  assert.deepEqual(mine.open.map(g => [g.id, g.mine, g.invited]), [[id, true, false]]);
  assert.deepEqual((await b<Lists>('/api/bootstrap')).open.map(g => [g.id, g.mine, g.invited]), [[id, false, true]]);
  assert.equal((await b<Lists>('/api/bootstrap')).account.setup, undefined);
  await b(`/api/games/${id}/join`, 'POST', {});
  assert.deepEqual((await b<Lists>('/api/bootstrap')).active.map(g => [g.id, g.mine]), [[id, true]]);
  assert.deepEqual((await c<Lists>('/api/bootstrap')).active, []);
  await c(`/api/games/${id}`, 'GET', undefined, 404);
  assert.deepEqual((await b<View>(`/api/games/${id}`)).state.swap, ['W', 'B']);
  // Creating a game does not touch the remembered setup; the next edit replaces it.
  await a('/api/games', 'POST', { settings: settings(), local: true }, 201);
  assert.equal((await a<Lists>('/api/bootstrap')).account.setup?.settings.size, 6);
  await a('/api/account', 'PATCH', { setup: { settings: settings(), color: 'random', spectators: true, local: true } });
  const next = (await a<Lists>('/api/bootstrap')).account.setup;
  assert.deepEqual([next?.settings.size, next?.color, next?.local, next?.spectators], [5, 'random', true, false]);
});

test('a creator can remove an open room, but not a started one', async t => {
  const f = await fixture(t);
  const a = f.browser(), b = f.browser();
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: settings(), color: 'W' }, 201);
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
  const a = f.browser(), b = f.browser();
  const s = settings({ order: 'simultak' });
  s.sides.W.fog = s.sides.B.fog = true;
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
  const a = f.browser(), b = f.browser();
  const ks = settings({ order: 'kung-fu', tps: 'x5/x5/x5/x5/111C,x4 1 2' });
  for (const side of Object.values(ks.sides)) {
    side.fog = true;
    side.placementMs = 40;
    side.movementMs = 40;
    side.travelMs = 280;
  }
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: ks, color: 'W' }, 201);
  const game = `/api/games/${id}`;
  await b(`${game}/join`, 'POST', {});
  await delay(3050); // wait out 3s pre-game countdown

  // White launches 3a1>111 across rank 1 (legs at +280ms, +560ms, +840ms), unseen by Black on an empty fog board.
  await a(`${game}/action`, 'POST', {
    action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 1 }, { at: { x: 2, y: 0 }, count: 1 }, { at: { x: 3, y: 0 }, count: 1 }] },
  });
  await delay(380); // Leg 1 landed on b1; [WF, WC] is mid-air between b1 and c1!
  // Black places a flat far away on e5 while White is in flight.
  await b(`${game}/action`, 'POST', { action: flat(4, 4) });
  const blackMid = await b<View>(game);
  // Black cannot see rank 1 while live, so White's silent takeoff/leg frames and flights stay hidden from Black.
  assert.equal(blackMid.history.every(h => !h.flights?.length && !h.spread), true);
  const whiteMid = await a<View>(game);
  assert.equal(whiteMid.history.some(h => h.flights?.length === 1), true);
  assert.deepEqual(whiteMid.history[1].spread, {
    id: 1, from: { x: 0, y: 0 }, drops: [], to: { x: 1, y: 0 }, carry: 3,
  });
  assert.deepEqual(whiteMid.history[2].spread, {
    id: 1, from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 1 }], to: { x: 2, y: 0 }, carry: 3,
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
    const whiteStones = Object.values(settled.board).flat().filter(p => p.color === 'W' && p.kind !== 'C').length + settled.reserves.W.stones;
    const whiteCaps = Object.values(settled.board).flat().filter(p => p.color === 'W' && p.kind === 'C').length + settled.reserves.W.caps;
    assert.equal(whiteStones, 21);
    assert.equal(whiteCaps, 1);
  }

  // Starting a new game from the mid-flight history entry settles [WF, WC] onto c1 without losing pieces.
  const { id: forkId } = await a<{ id: string }>('/api/games', 'POST', {
    settings: { ...ks, tps: '' }, source: { id, index: midPlaceIdx }, local: true,
  }, 201);
  const forked = await a<View>(`/api/games/${forkId}`);
  const forkStones = Object.values(forked.state.board).flat().filter(p => p.color === 'W' && p.kind !== 'C').length + forked.state.reserves.W.stones;
  const forkCaps = Object.values(forked.state.board).flat().filter(p => p.color === 'W' && p.kind === 'C').length + forked.state.reserves.W.caps;
  assert.equal(forkStones, 21);
  assert.equal(forkCaps, 1);
  assert.deepEqual(forked.state.board['2,0'], [{ color: 'W', kind: 'F' }, { color: 'W', kind: 'C' }]);
});

test('kung-fu refresh cursors count visible replay entries and reset on role, finish or restart', async t => {
  const f = await fixture(t);
  const white = f.browser(), black = f.browser(), spectator = f.browser();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const s = settings({ order: 'kung-fu', tps: 'x5/x5/x5/x5/11,x4 1 2' });
  // White gets the unmasked fast path; Black and spectators cannot see the takeoff.
  s.sides.B.fog = true; s.sides.W.travelMs = 100;
  const { id } = await white<{ id: string }>('/api/games', 'POST', { settings: s, color: 'W' }, 201);
  const room = `/api/games/${id}`;
  await black(`${room}/join`, 'POST', {});
  const cursor = (v: View, from = v.history.length) => `${room}?historyKey=${v.historyKey}&historyFrom=${from}`;
  const clients = [white, black, spectator];
  const starts = await Promise.all(clients.map(c => c<View>(room)));
  now += 3001;
  await white(`${room}/action`, 'POST', { action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 2 }] } });
  now++;
  const launches = await Promise.all(clients.map((c, i) => c<View>(cursor(starts[i]))));
  assert.deepEqual(launches.map(v => v.historyFrom), [1, 1, 1]);
  assert.deepEqual(launches.map(v => v.history.length), [1, 0, 0]);
  assert.deepEqual(launches.map(v => v.runtime?.flights.length), [1, 0, 0]);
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
  const a = f.browser(), b = f.browser();
  const split = settings({ order: 'simultak', size: 3, tps: 'x3/2,x2/x3 1 2' });
  Object.assign(split.sides.W, { torus: true, placementMs: 250, movementMs: 400, travelMs: 60 });
  Object.assign(split.sides.B, { torus: false, void: 'remove', placementMs: 750, movementMs: 900, travelMs: 180 });
  await a('/api/account', 'PATCH', {
    presets: [{ name: 'Split', settings: split }, { name: 'Legacy', settings: { size: 3, torus: true, placementMs: 333 } }],
  });
  const saved = await a<{ account: { presets: { name: string; settings: Settings }[] } }>('/api/bootstrap');
  assert.deepEqual([saved.account.presets[0].settings.sides.W.torus, saved.account.presets[0].settings.sides.B.torus], [true, false]);
  assert.deepEqual([saved.account.presets[0].settings.sides.W.placementMs, saved.account.presets[0].settings.sides.B.placementMs], [250, 750]);
  assert.deepEqual([saved.account.presets[1].settings.sides.W.torus, saved.account.presets[1].settings.sides.B.torus], [true, true]);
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
  await b(`${game}/action`, 'POST', { action: { type: 'spread', from: { x: 0, y: 1 }, drops: [{ at: { x: -1, y: 1 }, count: 1 }] } });
  const resolved = await a<View>(game);
  assert.deepEqual(resolved.state.board['2,1'], [{ color: 'W', kind: 'F' }]);
  assert.equal(resolved.state.board['0,1'], undefined);
});

test('server ends a kung-fu game immediately when a partially completed spread forms a road', async t => {
  const f = await fixture(t);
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
    action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 1 }, { at: { x: 2, y: 0 }, count: 1 }] },
  });
  await delay(3320);
  const finished = await a<View>(game);
  assert.equal(finished.status, 'finished');
  assert.deepEqual(finished.state.result, { winner: 'W', reason: 'road' });
  const last = finished.history.at(-1)!;
  assert.deepEqual(last.spread, {
    id: 1, from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 1 }], to: { x: 2, y: 0 }, carry: 2,
  });
  assert.equal(last.flights?.length, 1);
  // Settled game.state put the remaining airborne stone down on c1 and cleared active flights.
  assert.deepEqual(finished.state.board['1,0'], [{ color: 'W', kind: 'F' }]);
  assert.deepEqual(finished.state.board['2,0'], [{ color: 'W', kind: 'F' }]);
  assert.deepEqual(finished.runtime?.flights, []);
});

test('fog kung-fu shows visible spread takeoff then hides unseen legs without duplicating sidebar rows', async t => {
  const f = await fixture(t);
  const a = f.browser(), b = f.browser();
  // Black on a2 and b2 (height 1) sees a1 and b1, but not c1 or d1.
  const ks = settings({ order: 'kung-fu', tps: 'x5/x5/x5/2,2,x3/111,x4 1 2' });
  for (const side of Object.values(ks.sides)) {
    side.fog = true;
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
    action: { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 1 }, { at: { x: 2, y: 0 }, count: 1 }, { at: { x: 3, y: 0 }, count: 1 }] },
  });

  await delay(3100); // Leg 1 airborne from a1 -> b1 (both visible to Black)
  const blackLeg1 = await b<View>(cursor(start, start.history.length));
  assert.deepEqual(blackLeg1.history.at(-1)?.spread, {
    id: 1, from: { x: 0, y: 0 }, drops: [], to: { x: 1, y: 0 }, carry: 3,
  });

  await delay(260); // Leg 2 airborne from b1 -> c1 (c1 is in fog for Black)
  const known2 = start.history.length + blackLeg1.history.length;
  const blackLeg2 = await b<View>(cursor(start, known2));
  assert.equal(blackLeg2.historyFrom, known2);
  assert.equal(blackLeg2.history.at(-1)?.spread, undefined);

  await delay(550); // Leg 3 finished on d1 in fog; Black keeps only the seen takeoff prefix on the final entry
  const known3 = known2 + blackLeg2.history.length;
  const blackAfter = await b<View>(cursor(start, known3));
  assert.equal(blackAfter.historyFrom, known3);
  assert.equal(blackAfter.history.at(-1)?.action, undefined);
  assert.deepEqual(blackAfter.history.at(-1)?.spread, {
    id: 1, from: { x: 0, y: 0 }, drops: [], to: { x: 1, y: 0 }, carry: 3,
  });
  // Incremental pages must match a full scan, including the remembered takeoff prefix.
  const paged = start.history.concat(blackLeg1.history, blackLeg2.history, blackAfter.history);
  assert.equal(paged.filter(h => h.spread?.id === 1).length, 2);
  assert.deepEqual(paged, (await b<View>(game)).history);
});
