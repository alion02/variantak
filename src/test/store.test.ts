import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TestContext } from 'node:test';
import { test } from 'node:test';
import { createKungFu, runKungFu, submitKungFu } from '../kungfu.js';
import type { Action, Color, Settings, State } from '../rules.js';
import { defaultSettings, initialState } from '../rules.js';
import { createApp } from '../server.js';
import { type Game, type GameVisibility, type History, type Setup, Store } from '../store.js';

function testSettings(overrides: Partial<Settings> = {}): Settings {
  const out = defaultSettings(5);
  for (const side of Object.values(out.sides)) {
    side.base = 0;
    side.road = 'off';
    side.fill = side.flatOut = false;
  }
  return { ...out, opening: 'none', ...overrides };
}

async function startFixture(t: TestContext, setup?: (dir: string, file: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'variantak-store-'));
  const file = join(dir, 'store.json');
  if (setup) await setup(dir, file);
  let server: ReturnType<typeof createApp> | undefined;
  let origin = '';
  async function stop() {
    if (server) await new Promise<void>((done, fail) => server!.close(err => (err ? fail(err) : done())));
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
    await rm(dir, { recursive: true, force: true });
  });
  function browser(initialCookie?: string) {
    let cookie = initialCookie;
    return async function req<T>(path: string, method = 'GET', payload?: object, expected = 200): Promise<T> {
      const res = await fetch(`${origin}${path}`, {
        method,
        headers: {
          ...(cookie ? { Cookie: cookie } : {}),
          ...(payload ? { 'Content-Type': 'application/json' } : {}),
        },
        body: payload ? JSON.stringify(payload) : undefined,
      });
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      const body = await res.json();
      assert.equal(res.status, expected, JSON.stringify(body));
      return body as T;
    };
  }
  return {
    dir,
    file,
    browser,
    restart: async () => {
      await stop();
      await start();
    },
    stop,
    start,
  };
}

const flat = (x: number, y = 0): Action => ({ type: 'place', at: { x, y }, kind: 'F' });

test('migrates a legacy store.json once into SQLite and preserves subsequent updates across restarts', async t => {
  const s = testSettings();
  const st0 = initialState(s);
  const st1: State = {
    ...st0,
    board: { '0,0': [{ color: 'W', kind: 'F' }] },
    reserves: { W: { stones: 20, caps: 1 }, B: { stones: 21, caps: 1 } },
    turn: 'B',
    ply: 1,
    last: [{ x: 0, y: 0 }],
  };
  const aliceId = 'AAAAAAAAAAAAAAAAAAAAAAAA';
  const bobId = 'BBBBBBBBBBBBBBBBBBBBBBBB';
  const aliceToken = '111111111111111111111111';
  const bobToken = '222222222222222222222222';
  const liveId = 'LLLLLLLLLLLLLLLLLLLLLLLL';
  const finishedId = 'FFFFFFFFFFFFFFFFFFFFFFFF';

  const oldSettings = {
    ...s,
    sides: {
      W: { ...s.sides.W, placeOnOwnStacks: true },
      B: { ...s.sides.B, placeOnOwnStacks: false },
    },
  };
  const legacy = {
    accounts: {
      [aliceId]: {
        id: aliceId,
        name: 'Alice',
        prefs: { flip: true },
        presets: [{ name: 'P1', settings: s }],
        setup: { settings: s, color: 'W', local: false, spectators: false },
      },
      [bobId]: { id: bobId, name: 'Bob', prefs: {}, presets: [] },
    },
    sessions: { [aliceToken]: aliceId, [bobToken]: bobId },
    transfers: {
      ABCD: { owner: aliceId, starter: aliceToken, expires: Date.now() + 60_000 },
    },
    games: {
      [liveId]: {
        id: liveId,
        seats: { W: aliceId, B: bobId },
        settings: oldSettings,
        status: 'live',
        created: 1000,
        local: false,
        spectators: true,
        state: st1,
        history: [
          { state: st0, label: 'Start' },
          { state: st1, action: flat(0, 0), actor: 'W' },
        ],
      },
      [finishedId]: {
        id: finishedId,
        seats: { W: aliceId, B: bobId },
        settings: oldSettings,
        status: 'finished',
        created: 900,
        local: false,
        spectators: false,
        state: { ...st1, result: { winner: 'W', reason: 'resignation' } },
        history: [
          { state: st0, label: 'Start' },
          { state: st1, action: flat(0, 0), actor: 'W' },
          { state: { ...st1, result: { winner: 'W', reason: 'resignation' } }, actor: 'B', label: 'Resignation' },
        ],
      },
    },
  };

  const f = await startFixture(t, async (_dir, file) => {
    await writeFile(file, JSON.stringify(legacy), 'utf8');
  });

  const alice = f.browser(`variantak=${aliceToken}`);
  const bob = f.browser(`variantak=${bobToken}`);

  type Summary = { id: string; settings: Settings };
  type Boot = {
    account: { name: string; prefs: Record<string, unknown>; setup?: Setup; transfer?: { code: string } };
    active: Summary[];
    finished: Summary[];
  };
  const boot = await alice<Boot>('/api/bootstrap');
  assert.equal(boot.account.name, 'Alice');
  assert.deepEqual(boot.account.prefs, { flip: true });
  assert.deepEqual(boot.account.setup, { settings: s, color: 'W', local: false, visibility: 'review' });
  assert.equal(boot.account.transfer?.code, 'ABCD');
  const stranger = f.browser();
  assert.equal((await stranger<{ visibility: GameVisibility }>(`/api/games/${liveId}`)).visibility, 'full');
  assert.equal((await stranger<{ visibility: GameVisibility }>(`/api/games/${finishedId}`)).visibility, 'review');
  assert.deepEqual(
    boot.active.map(g => g.id),
    [liveId],
  );
  assert.deepEqual(
    boot.finished.map(g => g.id),
    [finishedId],
  );
  const room = await alice<Summary>(`/api/games/${liveId}`);
  for (const { settings } of [room, boot.active[0], boot.finished[0]]) {
    assert.equal(settings.sides.W.placeOnOwnStacks, 'any');
    assert.equal(settings.sides.B.placeOnOwnStacks, 'off');
  }

  // Play a move in the migrated live game and rename Bob, then restart.
  await bob(`/api/games/${liveId}/action`, 'POST', { action: flat(1, 0) });
  await bob('/api/account', 'PATCH', { name: 'Robert' });
  await f.restart();

  const afterLive = await alice<{ state: State; history: unknown[]; players: Partial<Record<Color, string>> }>(
    `/api/games/${liveId}`,
  );
  assert.equal(afterLive.history.length, 3);
  assert.deepEqual(afterLive.state.board['1,0'], [{ color: 'B', kind: 'F' }]);
  assert.equal(afterLive.players.B, 'Robert');
});

test('a migrated in-flight spread resumes with viewer-specific history deltas after a SQLite restart', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const settings = testSettings({ order: 'kung-fu', tps: 'x5/x5/x5/2,2,x3/111,x4 1 2' });
  settings.sides.W.travelMs = 100;
  settings.sides.B.fog = 'on'; // Black sees a1 and b1, but not c1 or d1.
  const start = initialState(settings),
    runtime = createKungFu(now - 3000);
  const action: Action = {
    type: 'spread',
    from: { x: 0, y: 0 },
    drops: [1, 2, 3].map(x => ({ at: { x, y: 0 }, count: 1 })),
  };
  submitKungFu(runtime, start, settings, action, 'W', now);
  const [launch] = runKungFu(runtime, start, settings, now);
  const id = 'G'.repeat(24),
    W = 'W'.repeat(24),
    B = 'B'.repeat(24);
  const game = {
    id,
    seats: { W, B },
    settings,
    status: 'live',
    local: false,
    spectators: true,
    created: now - 3000,
    state: launch.state,
    runtime,
    history: [
      { state: start, label: 'Start', at: now },
      { ...launch, at: now },
    ],
  };
  const token = 'T'.repeat(24);
  const f = await startFixture(t, async (_, file) => {
    const account = (id: string) => ({ id, name: id, prefs: {}, presets: [] });
    await writeFile(
      file,
      JSON.stringify({
        accounts: { [W]: account(W), [B]: account(B) },
        sessions: { [token]: B },
        transfers: {},
        games: { [id]: game },
      }),
    );
  });
  const black = f.browser(`variantak=${token}`),
    room = `/api/games/${id}`;
  type Page = { history: History[]; historyKey: string; historyFrom?: number };
  const delta = (p: Page) =>
    black<Page>(`${room}?historyKey=${encodeURIComponent(p.historyKey)}&historyFrom=${p.history.length}`);
  const imported = await black<Page>(room);
  const visibleLaunch = { id: 1, from: action.from, drops: [], to: action.drops[0].at, carry: 3 };
  assert.deepEqual(imported.history[1].spread, visibleLaunch);

  now += 101; // b1 landing is visible, but the leg to c1 is not.
  const first = await delta(imported);
  assert.equal(first.historyFrom, 2);
  assert.equal(first.history.length, 1);
  assert.equal(first.history[0].spread, undefined);
  await f.restart();
  const reset = await delta(imported);
  assert.notEqual(reset.historyKey, imported.historyKey);
  assert.equal(reset.historyFrom, undefined);
  assert.deepEqual(reset.history, [...imported.history, ...first.history]);

  now += 200; // Both remaining legs land after restart. Only the seen prefix may be repeated.
  const last = await delta(reset);
  assert.equal(last.historyFrom, reset.history.length);
  assert.deepEqual(last.history.at(-1)?.spread, visibleLaunch);
  assert.equal(last.history.at(-1)?.action, undefined);
  assert.deepEqual([...reset.history, ...last.history], (await black<Page>(room)).history);
  await black(`${room}/resign`, 'POST', {});
  await f.restart();
  const archive = await delta(reset);
  assert.equal(archive.historyFrom, undefined);
  const frames = archive.history.slice(1, -1);
  assert.deepEqual(
    frames.map(h => [h.spread?.id, h.spread?.drops.length]),
    [
      [1, 0],
      [1, 1],
      [1, 2],
      [1, 3],
    ],
  );
  assert.deepEqual(frames.at(-1)?.action, action);
});

test('SQLite upgrades spectator flags without exposing local games or re-migrating new private games', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'variantak-visibility-'));
  const file = join(dir, 'store.sqlite');
  const settings = testSettings(),
    state = initialState(settings);
  const game: Game = {
    id: 'review',
    seats: { W: 'alice' },
    settings,
    state,
    history: [{ state }],
    status: 'finished',
    created: 0,
    local: false,
    visibility: 'review',
  };
  let store = new Store(file);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  store.createGuest({ id: 'alice', name: 'Alice', prefs: {}, presets: [] }, 'token');
  store.insertGame(game);
  store.insertGame({ ...game, id: 'full', visibility: 'full', status: 'live' });
  store.insertGame({ ...game, id: 'local', visibility: 'private', local: true });
  store.close();

  // Restore the old SQLite schema and a remembered setup written by the old server.
  const oldDb = new DatabaseSync(file);
  try {
    oldDb.exec(`
      ALTER TABLE games ADD COLUMN spectators INTEGER NOT NULL DEFAULT 0;
      UPDATE games SET spectators = 1 WHERE id = 'full';
      ALTER TABLE games DROP COLUMN visibility;
    `);
    oldDb
      .prepare('UPDATE accounts SET data = ? WHERE id = ?')
      .run(JSON.stringify({ setup: { settings, color: 'W', local: false, spectators: false } }), 'alice');
  } finally {
    oldDb.close();
  }

  store = new Store(file);
  assert.deepEqual(store.accountBySession('token')?.setup, {
    settings,
    color: 'W',
    local: false,
    visibility: 'review',
  });
  for (const [id, visibility] of [
    ['review', 'review'],
    ['full', 'full'],
    ['local', 'private'],
  ]) {
    assert.equal(store.getGame(id)?.visibility, visibility);
    assert.deepEqual(store.getHistoryEntry(id, 0), { state });
  }
  assert.deepEqual(
    store.listLive('stranger').map(g => g.id),
    ['full'],
  );
  assert.deepEqual(
    store.listFinished('stranger').map(g => g.id),
    ['review'],
  );
  store.insertGame({ ...game, id: 'private', visibility: 'private' });
  store.close();
  store = new Store(file);
  assert.equal(store.getGame('private')?.visibility, 'private');
  assert.deepEqual(
    store.listFinished('stranger').map(g => g.id),
    ['review'],
  );
});

test('an existing SQLite store upgrades in place and persists undo requests and snapshots', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'variantak-upgrade-'));
  const file = join(dir, 'store.sqlite');
  const settings = testSettings(),
    state = initialState(settings);
  const game: Game = {
    id: 'old',
    seats: {},
    settings,
    status: 'live',
    created: 0,
    local: true,
    visibility: 'private',
    state,
    history: [{ state, label: 'Start' }],
  };
  let store = new Store(file);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  store.insertGame(game);
  store.close();
  // Recreate the pre-undo schema with an existing game and initialized meta row.
  const oldDb = new DatabaseSync(file);
  try {
    oldDb.exec('ALTER TABLE games DROP COLUMN undo_request');
  } finally {
    oldDb.close();
  }
  store = new Store(file);
  assert.deepEqual(store.loadLiveGames(), [game]);

  const undo = { token: 'turn', clocks: { W: 1000, B: 0 } };
  game.history.push({ state, actor: 'W', undo });
  store.updateGame({ game, prevHistoryLen: 1, prevStartAt: undefined });
  game.undoRequest = { by: 'W', id: 'request' };
  store.updateGame({ game, prevHistoryLen: 2, prevStartAt: undefined });
  store.close();
  store = new Store(file);
  assert.deepEqual(store.loadLiveGames(), [game]);
  assert.deepEqual(store.getGameMeta(game.id)?.game.undoRequest, game.undoRequest);
  assert.deepEqual(store.getHistoryEntry(game.id, 1)?.undo, undo);
});

test('rewinding a round atomically removes the stored tail and invalidates archived views', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'variantak-rewind-'));
  const file = join(dir, 'store.sqlite');
  const settings = testSettings({ order: 'simultak' }),
    start = initialState(settings);
  const end: State = { ...start, ply: 2, result: { winner: 'W', reason: 'road' } };
  const archive: Game = {
    id: 'round',
    seats: {},
    settings,
    status: 'finished',
    created: 0,
    local: true,
    visibility: 'private',
    state: end,
    history: [
      { state: start, label: 'Start' },
      { state: { ...start, ply: 1 }, actor: 'W' },
      { state: end, actor: 'B', undo: { token: 'old-round' } },
    ],
    undoRequest: { by: 'B', id: 'request' },
  };
  let store = new Store(file);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  store.insertGame(archive);
  const rewind: Game = { ...archive, status: 'live', state: start, history: archive.history.slice(0, 1) };
  delete rewind.undoRequest;
  const update = { game: rewind, prevHistoryLen: 3, prevStartAt: undefined };

  // The second update violates the history FK; neither the game nor its tail deletion may commit.
  assert.throws(
    () => store.updateGamesBatch([update, { ...update, game: { ...rewind, id: 'missing' }, prevHistoryLen: 0 }]),
    /FOREIGN KEY/,
  );
  assert.deepEqual(store.getGame(archive.id), archive); // Repopulates finished cache after rollback.
  store.updateGame(update);
  assert.equal(store.getGameMeta(archive.id)?.historyLength, 1);
  assert.equal(store.getHistoryEntry(archive.id, 2), undefined);
  assert.deepEqual(store.getGame(archive.id), rewind);

  // Reuse the removed sequence numbers without colliding with (or resurrecting) the old round.
  rewind.history.push({ state: start, actor: 'W' }, { state: start, actor: 'B', undo: { token: 'new-round' } });
  store.updateGame({ game: rewind, prevHistoryLen: 1, prevStartAt: undefined });
  store.close();
  store = new Store(file);
  assert.deepEqual(store.getGame(archive.id), rewind);
});

test('compact history rows round-trip, support random access and migrate legacy JSON in place', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'variantak-compact-'));
  const file = join(dir, 'store.sqlite');
  const settings = testSettings({ size: 9 });
  const start = initialState(settings);
  let state = start;
  const history: History[] = [{ state: start, label: 'Start', at: 1000 }];
  for (let i = 1; i <= 140; i++) {
    const at = { x: i % 9, y: Math.floor(i / 9) % 9 };
    const k = `${at.x},${at.y}`;
    const color: Color = i % 2 ? 'W' : 'B';
    const kind = i % 3 === 0 ? 'S' : i % 5 === 0 ? 'C' : 'F';
    const reserves = { W: { ...state.reserves!.W }, B: { ...state.reserves!.B } };
    reserves[color][kind === 'C' ? 'caps' : 'stones'] = Math.max(
      0,
      reserves[color][kind === 'C' ? 'caps' : 'stones'] - 1,
    );
    state = {
      ...state,
      board: { ...state.board, [k]: [...(state.board[k] ?? []), { color, kind }] },
      reserves,
      ply: i,
      turn: color,
      last: [at],
    };
    history.push({
      state,
      actor: color,
      action: { type: 'place', at, kind },
      at: 1000 + i,
      ...(i % 2 === 0 ? { clocks: { W: 60_000 - i * 100, B: 60_000 - i * 50 } } : {}),
      ...(i % 13 === 0 ? { actor: undefined, spread: undefined } : {}),
      ...(i % 7 === 0
        ? {
            flights: [
              {
                actor: color,
                from: { x: 0, y: 0 },
                to: at,
                depart: 1000 + i,
                arrive: 2000 + i,
                pieces: [{ color, kind }],
              },
            ],
          }
        : {}),
      ...(i % 11 === 0 ? { undo: { token: `turn-${i}`, clocks: { W: 1000, B: 2000 } } } : {}),
    });
  }
  const game: Game = {
    id: 'compact',
    seats: {},
    settings,
    status: 'finished',
    created: 0,
    local: true,
    visibility: 'private',
    state: { ...state, result: { winner: 'W', reason: 'road' } },
    history,
  };
  const rawBytes = history.reduce((n, entry) => n + JSON.stringify(entry).length, 0);

  let store = new Store(file);
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  store.insertGame(game);
  store.close();

  // The encoded rows already decode to the same JSON shape as the old plain rows.
  store = new Store(file);
  assert.deepEqual(store.getGame(game.id), JSON.parse(JSON.stringify(game)));
  store.close();

  const db = new DatabaseSync(file);
  const types = (
    db.prepare('SELECT typeof(entry) AS type, COUNT(*) AS count FROM game_history GROUP BY type').all() as {
      type: string;
      count: number;
    }[]
  ).map(row => ({ type: row.type, count: row.count }));
  const storedBytes = (db.prepare('SELECT SUM(length(entry)) AS bytes FROM game_history').get() as { bytes: number })
    .bytes;
  assert.deepEqual(types, [{ type: 'blob', count: history.length }]);
  assert.ok(storedBytes < rawBytes * 0.4, `stored ${storedBytes} of ${rawBytes} bytes`);

  // Turn every row back into a legacy plain-JSON row and let the next open compact it.
  const toText = db.prepare('UPDATE game_history SET entry = ? WHERE game_id = ? AND seq = ?');
  db.exec('BEGIN');
  for (let i = 0; i < history.length; i++) toText.run(JSON.stringify(history[i]), game.id, i);
  db.prepare("DELETE FROM meta WHERE key = 'history_codec'").run();
  db.exec('COMMIT');
  db.close();

  store = new Store(file);
  const restored = store.getGame(game.id)!;
  const expected = JSON.parse(JSON.stringify(game)) as Game;
  assert.deepEqual(restored, expected);
  for (const index of [0, 1, 63, 64, 65, 100, history.length - 1]) {
    assert.deepEqual(store.getHistoryEntry(game.id, index), expected.history[index]);
  }
  const compacted = new DatabaseSync(file);
  try {
    const compactedTypes = (
      compacted.prepare('SELECT typeof(entry) AS type, COUNT(*) AS count FROM game_history GROUP BY type').all() as {
        type: string;
        count: number;
      }[]
    ).map(row => ({ type: row.type, count: row.count }));
    assert.deepEqual(compactedTypes, [{ type: 'blob', count: history.length }]);
    assert.ok(
      (compacted.prepare("SELECT 1 AS found FROM meta WHERE key = 'history_codec'").get() as { found: number }).found,
    );
  } finally {
    compacted.close();
  }
});

test('a malformed legacy snapshot neither commits partial rows nor prevents a repaired import', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'variantak-corrupt-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const file = join(dir, 'store.json');
  const account = { id: 'a', name: 'Alice', prefs: {}, presets: [] };
  const source = { accounts: { a: account }, sessions: { token: 'a' }, transfers: {}, games: {} };
  const open = () => new Store(file).close();
  for (const malformed of ['{not-json', 'null', JSON.stringify({ ...source, games: [] })]) {
    await writeFile(file, malformed);
    assert.throws(open);
  }
  // Fail after a successful account insert, during the same import transaction.
  await writeFile(file, JSON.stringify({ ...source, games: { invalid: {} } }));
  assert.throws(open);
  await writeFile(file, JSON.stringify(source));
  const store = new Store(file);
  try {
    assert.deepEqual(store.accountBySession('token'), account);
  } finally {
    store.close();
  }
});

test('paginates and filters /api/history and omits finished games on /api/bootstrap?finished=0', async t => {
  const f = await startFixture(t);
  const alice = f.browser(),
    bob = f.browser(),
    stranger = f.browser();
  await alice('/api/account', 'PATCH', { name: 'Alice' });
  await bob('/api/account', 'PATCH', { name: 'Bob' });

  // The rows can share a creation timestamp; both pages must use the same stable tie-breaker.
  const created = Date.now();
  t.mock.method(Date, 'now', () => created);
  const finishedIds: string[] = [];
  for (let i = 0; i < 4; i++) {
    const { id } = await alice<{ id: string }>(
      '/api/games',
      'POST',
      { settings: testSettings(), color: 'W', visibility: i % 2 === 0 ? 'full' : 'review' },
      201,
    );
    await bob(`/api/games/${id}/join`, 'POST', {});
    await bob(`/api/games/${id}/resign`, 'POST', {});
    finishedIds.push(id);
  }
  // One private finished game and one local finished game.
  const priv = await alice<{ id: string }>(
    '/api/games',
    'POST',
    { settings: testSettings(), color: 'W', visibility: 'private' },
    201,
  );
  await bob(`/api/games/${priv.id}/join`, 'POST', {});
  await bob(`/api/games/${priv.id}/resign`, 'POST', {});

  const loc = await alice<{ id: string }>('/api/games', 'POST', { settings: testSettings(), local: true }, 201);
  await alice(`/api/games/${loc.id}/resign`, 'POST', { actor: 'W' });

  // bootstrap?finished=0 skips finished games.
  const compact = await alice<{ finished: unknown[] }>('/api/bootstrap?finished=0');
  assert.deepEqual(compact.finished, []);

  // Stranger only sees the 4 public finished games, paginated.
  type Hist = { games: { id: string }[]; total: number; hasMore: boolean };
  const p1 = await stranger<Hist>('/api/history?limit=2&offset=0');
  assert.equal(p1.total, 4);
  assert.equal(p1.games.length, 2);
  assert.equal(p1.hasMore, true);
  const p2 = await stranger<Hist>('/api/history?limit=2&offset=2');
  assert.equal(p2.total, 4);
  assert.equal(p2.games.length, 2);
  assert.equal(p2.hasMore, false);
  assert.deepEqual(
    [...p1.games, ...p2.games].map(g => g.id),
    finishedIds,
  );

  // Alice sees all 6 (4 public + 1 private + 1 local); mine=1 also returns all 6; query='bob' excludes local.
  const aliceAll = await alice<Hist>('/api/history?limit=10&offset=0&mine=1');
  assert.equal(aliceAll.total, 6);
  const aliceBob = await alice<Hist>('/api/history?limit=10&offset=0&q=BOB');
  assert.equal(aliceBob.total, 5);
  assert.equal(
    aliceBob.games.some(g => g.id === loc.id),
    false,
  );
  const strangerMine = await stranger<Hist>('/api/history?limit=10&offset=0&mine=1');
  assert.equal(strangerMine.total, 0);
});

test('pie swap and early kung-fu history[0].at updates persist cleanly across restart', async t => {
  const f = await startFixture(t);
  const a = f.browser(),
    b = f.browser();
  const pieS = testSettings({ opening: 'pie' });
  pieS.sides.W.base = 60;
  pieS.sides.B.base = 30;
  const { id } = await a<{ id: string }>('/api/games', 'POST', { settings: pieS, color: 'W' }, 201);
  await b(`/api/games/${id}/join`, 'POST', {});
  await a(`/api/games/${id}/action`, 'POST', { action: flat(0, 0) });
  await b(`/api/games/${id}/action`, 'POST', { action: { type: 'pie' } });
  const beforePieRestart = await a<{ history: { clocks?: Record<Color, number> }[] }>(`/api/games/${id}`);
  await f.restart();
  const viewA = await a<{ role: string; state: State; history: { clocks?: Record<Color, number> }[] }>(
    `/api/games/${id}`,
  );
  const viewB = await b<{ role: string; state: State }>(`/api/games/${id}`);
  assert.equal(viewA.role, 'B');
  assert.equal(viewB.role, 'W');
  assert.deepEqual(viewA.history[0].clocks, { W: 60_000, B: 30_000 });
  assert.deepEqual(
    viewA.history.map(h => h.clocks),
    beforePieRestart.history.map(h => h.clocks),
  );

  // Early resignation during 3s kung-fu countdown updates history[0].at and persists it.
  const kfS = testSettings({ order: 'kung-fu' });
  const kf = await a<{ id: string }>('/api/games', 'POST', { settings: kfS, local: true }, 201);
  await a(`/api/games/${kf.id}/resign`, 'POST', { actor: 'W' });
  const beforeRestart = await a<{ history: { at?: number }[] }>(`/api/games/${kf.id}`);
  await f.restart();
  const afterRestart = await a<{ history: { at?: number }[] }>(`/api/games/${kf.id}`);
  assert.deepEqual(
    afterRestart.history.map(h => h.at),
    beforeRestart.history.map(h => h.at),
  );
  assert.equal(afterRestart.history[0].at, afterRestart.history[1].at);
});

test('hot paths remain fast with hundreds of large finished games and 1,000 accounts', async t => {
  const f = await startFixture(t);
  const alice = f.browser(),
    bob = f.browser();
  await alice('/api/account', 'PATCH', { name: 'Alice' });
  await bob('/api/account', 'PATCH', { name: 'Bob' });

  // Create one live game before seeding the archive.
  const live = await alice<{ id: string }>('/api/games', 'POST', { settings: testSettings(), color: 'W' }, 201);
  await bob(`/api/games/${live.id}/join`, 'POST', {});

  // Stop server, bulk-seed 1,000 accounts and 250 large finished games (25,000 history rows) directly into SQLite.
  await f.stop();
  const dbPath = join(f.dir, 'store.sqlite');
  const db = new DatabaseSync(dbPath);
  const s = testSettings({ size: 8 });
  const sJson = JSON.stringify(s);
  const board: State['board'] = Object.fromEntries(
    Array.from({ length: 24 }, (_, i) => [
      `${i % 8},${Math.floor(i / 8)}`,
      [{ color: (i % 2 ? 'B' : 'W') as Color, kind: 'F' as const }],
    ]),
  );
  const st: State = {
    board,
    turn: 'W',
    ply: 50,
    reserves: { W: { stones: 38, caps: 2 }, B: { stones: 38, caps: 2 } },
    last: [{ x: 0, y: 0 }],
  };
  const finSt: State = { ...st, result: { winner: 'W', reason: 'road' } };
  const entryJson = JSON.stringify({ state: st, action: flat(0, 0), actor: 'W' });
  const finStJson = JSON.stringify(finSt);
  const resultJson = JSON.stringify(finSt.result);

  db.exec('BEGIN');
  const insAcc = db.prepare('INSERT INTO accounts (id, name, name_key, data) VALUES (?, ?, ?, ?)');
  const insGame = db.prepare(`
    INSERT INTO games (id, status, created, local, visibility, invite, seat_w, seat_b, pie_at, result, settings, state)
    VALUES (?, 'finished', ?, 0, 'full', NULL, ?, ?, NULL, ?, ?, ?)
  `);
  const insHist = db.prepare('INSERT INTO game_history (game_id, seq, entry) VALUES (?, ?, ?)');
  for (let i = 0; i < 1000; i++) {
    const aid = `ACCT${String(i).padStart(20, '0')}`;
    insAcc.run(aid, `Player${i}`, `player${i}`, '{"prefs":{},"presets":[]}');
  }
  const sampleArchiveId = 'ARCH00000000000000000000';
  for (let g = 0; g < 250; g++) {
    const gid = `ARCH${String(g).padStart(20, '0')}`;
    const w = `ACCT${String(g % 1000).padStart(20, '0')}`;
    const b = `ACCT${String((g + 1) % 1000).padStart(20, '0')}`;
    insGame.run(gid, 1_000_000 + g, w, b, resultJson, sJson, finStJson);
    for (let h = 0; h < 100; h++) insHist.run(gid, h, entryJson);
  }
  db.exec('COMMIT');
  db.close();

  // Restart on the large store and measure hot-path operations.
  const tStart = performance.now();
  await f.start();
  const startMs = performance.now() - tStart;

  const tMoves = performance.now();
  for (let i = 0; i < 10; i++) {
    const player = i % 2 === 0 ? alice : bob;
    await player(`/api/games/${live.id}/action`, 'POST', { action: flat(i % 5, Math.floor(i / 5)) });
    await player(`/api/games/${live.id}`);
    await player('/api/bootstrap?finished=0');
  }
  const movesMs = performance.now() - tMoves;

  const tHist = performance.now();
  const hist = await alice<{ games: { id: string }[]; total: number; hasMore: boolean }>(
    '/api/history?limit=20&offset=0',
  );
  const histMs = performance.now() - tHist;
  assert.equal(hist.total, 250);
  assert.equal(hist.games.length, 20);
  assert.equal(hist.hasMore, true);

  // Forking a single position from an archived game reads only that history entry.
  const tFork = performance.now();
  const forked = await alice<{ id: string }>(
    '/api/games',
    'POST',
    {
      settings: s,
      source: { id: sampleArchiveId, index: 50 },
      local: true,
    },
    201,
  );
  const forkMs = performance.now() - tFork;
  assert.ok(forked.id);

  // Generous upper bounds that catch any O(store_size) regression while avoiding CI flakiness.
  assert.ok(startMs < 2000, `startup took ${startMs.toFixed(1)}ms`);
  assert.ok(movesMs < 3000, `10 moves + views + bootstraps took ${movesMs.toFixed(1)}ms`);
  assert.ok(histMs < 1000, `paginated history took ${histMs.toFixed(1)}ms`);
  assert.ok(forkMs < 1000, `archive fork took ${forkMs.toFixed(1)}ms`);
});
