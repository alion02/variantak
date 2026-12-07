import { randomBytes, randomInt } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { KungFu } from './kungfu.js';
import { cancelKungFu, createKungFu, filterFlights, kungFuAt, kungFuView, runKungFu, settleKungFu, submitKungFu } from './kungfu.js';
import type { Action, Color, FlightView, Pos, Settings, SpreadView, State } from './rules.js';
import {
  actionId, applyAction, finish, flatCount, hasLegalAction, impacted, initialState, key,
  normalizeSettings, opposite, settleFlights, visibleSquares, withOpeningDebt, duckKnown,
} from './rules.js';

const colors = ['W', 'B'] as const;
const root = fileURLToPath(new URL('..', import.meta.url));
const cookieName = 'variantak';
const maxBody = 128 * 1024;
const transferLife = 5 * 60_000;
type Input = Record<string, unknown>;
type Preset = { name: string; settings: Settings };
type Setup = { settings: Settings; color: Color | 'random'; spectators: boolean; local: boolean };
type Account = { id: string; name: string; prefs: Input; presets: Preset[]; setup?: Setup };
type Transfer = { owner: string; starter: string; claimant?: string; expires: number };
type History = { action?: Action; spread?: SpreadView; state: State; actor?: Color; label?: string; at?: number; flights?: FlightView[] };
type Game = {
  id: string; seats: Partial<Record<Color, string>>; settings: Settings; status: 'open' | 'live' | 'finished';
  created: number; local: boolean; spectators: boolean; invite?: string; pieAt?: number;
  state: State; history: History[]; clocks?: Record<Color, number>; clockAt?: number;
  choices?: Partial<Record<Color, Action>>; bans?: Record<Color, Action[]>; runtime?: KungFu;
};
type Data = { accounts: Record<string, Account>; sessions: Record<string, string>; transfers: Record<string, Transfer>; games: Record<string, Game> };
type Access = Color | 'spectator' | 'local';

class RequestError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}
const invalid = (message: string): never => { throw new RequestError(message); };
const id = () => randomBytes(18).toString('base64url');
const byName = (name: string) => name.normalize('NFKC').toLowerCase();
const isColor = (v: unknown): v is Color => v === 'W' || v === 'B';
const isFog = (s: Settings) => s.sides.W.fog || s.sides.B.fog;

function object(value: unknown, field = 'request'): Input {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid(`Invalid ${field}`);
  return value as Input;
}
function text(value: unknown, limit: number, field: string): string {
  if (typeof value !== 'string') return invalid(`Invalid ${field}`);
  const str = value.trim();
  if (!str || str.length > limit || /[\p{C}]/u.test(str)) return invalid(`Invalid ${field}`);
  return str;
}
function yesNo(value: unknown, fallback: boolean, field: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') return invalid(`Invalid ${field}`);
  return value;
}
function inputPos(value: unknown): Pos {
  const { x, y } = object(value, 'square');
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isSafeInteger(x) || !Number.isSafeInteger(y) ||
    Math.abs(x) > 100 || Math.abs(y) > 100) return invalid('Invalid square');
  return { x, y };
}
function inputAction(value: unknown): Action {
  const raw = object(value, 'action');
  const duck = raw.duck === undefined ? {} : { duck: inputPos(raw.duck) };
  if (raw.type === 'place') {
    if (raw.kind !== 'F' && raw.kind !== 'S' && raw.kind !== 'C') return invalid('Invalid piece');
    return { type: 'place', at: inputPos(raw.at), kind: raw.kind, ...duck };
  }
  if (raw.type === 'spread') {
    if (!Array.isArray(raw.drops) || !raw.drops.length || raw.drops.length > 9) return invalid('Invalid spread');
    const drops = raw.drops.map(value => {
      const { at, count } = object(value, 'drop');
      if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 9) return invalid('Invalid drop');
      return { at: inputPos(at), count };
    });
    return { type: 'spread', from: inputPos(raw.from), drops, ...duck };
  }
  if ((raw.type === 'pie' || raw.type === 'pass') && raw.duck === undefined) return { type: raw.type };
  return invalid('Invalid action');
}
/** The New page's choices, remembered per account so every device starts from the latest edit. */
function inputSetup(value: unknown): Setup {
  const raw = object(value, 'setup');
  if (raw.color !== 'random' && !isColor(raw.color)) return invalid('Invalid color');
  const local = yesNo(raw.local, false, 'local play');
  return { settings: normalizeSettings(raw.settings), color: raw.color, spectators: !local && yesNo(raw.spectators, true, 'spectators'), local };
}
async function body(req: IncomingMessage): Promise<Input> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBody) {
      // Drain instead of destroying the connection, so the caller gets JSON.
      req.resume();
      throw new RequestError('Request too large', 413);
    }
    chunks.push(chunk);
  }
  if (!size) return {};
  let data: unknown;
  try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { return invalid('Invalid JSON'); }
  return object(data);
}
function checkOrigin(req: IncomingMessage): void {
  if (req.headers['sec-fetch-site'] === 'cross-site') throw new RequestError('Cross-site requests are blocked', 403);
  if (!req.headers.origin) return;
  let origin: URL;
  try { origin = new URL(req.headers.origin); }
  catch { throw new RequestError('Invalid request origin', 403); }
  if (origin.host !== req.headers.host || !['https:', 'http:'].includes(origin.protocol)) {
    throw new RequestError('Cross-site requests are blocked', 403);
  }
}

function localActor(game: Game): Color | undefined {
  if (game.status !== 'live') return;
  if (game.settings.order === 'simultak') return colors.find(color => !game.choices?.[color]);
  if (game.settings.order !== 'kung-fu') return game.state.turn;
}
function running(game: Game): Color[] {
  if (!game.clocks || game.status !== 'live') return [];
  const active = game.settings.order === 'simultak' ? (game.local ? [localActor(game)] : colors.filter(c => !game.choices?.[c]))
    : game.settings.order === 'kung-fu' ? colors : [game.state.turn];
  return active.filter((c): c is Color => c !== undefined && game.settings.sides[c].base > 0);
}
function clockExpiry(game: Game): number {
  if (!game.clocks || game.clockAt === undefined) return Infinity;
  return Math.min(Infinity, ...running(game).map(c => game.clockAt! + game.clocks![c]));
}
function updateClock(game: Game, time: number): void {
  if (!game.clocks || game.clockAt === undefined || time < game.clockAt) return;
  const elapsed = time - game.clockAt;
  for (const color of running(game)) game.clocks[color] = Math.max(0, game.clocks[color] - elapsed);
  game.clockAt = time;
}
function increment(game: Game, actor: Color): void {
  const side = game.settings.sides[actor];
  if (game.clocks && side.base > 0) game.clocks[actor] = Math.min(Number.MAX_SAFE_INTEGER, game.clocks[actor] + Math.round(side.increment * 1000));
}
function endGame(game: Game): void {
  if (!game.state.result) return;
  game.status = 'finished';
  if (game.runtime) game.state = settleKungFu(game.runtime, game.state, game.settings);
  game.choices = undefined;
}
function record(game: Game, entry: Omit<History, 'state'> = {}): void {
  game.history.push({ ...entry, state: game.state });
}
function adjudicate(game: Game, winner: Color | null, reason: string, time: number): void {
  updateClock(game, time);
  const flights = game.runtime ? kungFuView(game.runtime).flights : undefined;
  if (game.history[0]?.at !== undefined && time < game.history[0].at) game.history[0].at = time;
  game.state = { ...game.state, result: { winner, reason } };
  record(game, {
    label: reason === 'time' ? 'Time' : 'Resignation',
    actor: winner ? opposite(winner) : undefined,
    ...(game.runtime ? { at: time, ...(flights?.length ? { flights } : {}) } : {}),
  });
  endGame(game);
}

/** Squares a player (or, without one, both players) can see, including the duck's square if they know it. */
function publicSquares(state: State, settings: Settings, actor?: Color): Set<string> {
  const W = visibleSquares(state, settings, actor ?? 'W');
  const black = actor ? undefined : visibleSquares(state, settings, 'B');
  const out = black ? new Set([...W].filter(k => black.has(k))) : new Set(W);
  const known = actor ? duckKnown(state, settings, actor, W) : duckKnown(state, settings, 'W', W) && duckKnown(state, settings, 'B', black);
  if (state.duck && known) out.add(key(state.duck));
  return out;
}
function maskState(state: State, settings: Settings, visible: Set<string>, actor?: Color, flights?: readonly FlightView[]): State {
  const board = Object.fromEntries(Object.entries(state.board).filter(([k]) => visible.has(k)));
  const reserves = {
    W: { stones: settings.sides.W.stones, caps: settings.sides.W.caps },
    B: { stones: settings.sides.B.stones, caps: settings.sides.B.caps }
  };
  for (const stack of Object.values(board)) for (const { color, kind } of stack) reserves[color][kind === 'C' ? 'caps' : 'stones']--;
  if (flights) for (const flight of flights) for (const { color, kind } of flight.pieces) reserves[color][kind === 'C' ? 'caps' : 'stones']--;
  if (actor) reserves[actor] = state.reserves[actor];
  // Fog hides the duck too: placing onto it unseen is a blind probe.
  const duck = state.duck && visible.has(key(state.duck)) ? state.duck : undefined;
  return { ...state, board, reserves, duck, duckBy: duck && state.duckBy, last: state.last.filter(p => visible.has(key(p))) };
}

/** Do not turn hidden duck targets or hidden blockers into a server error oracle. */
function validateMove(state: State, settings: Settings, action: Action, actor: Color, simultaneous = false): State {
  const options = simultaneous ? { ignoreTurn: true, deferTurn: true, deferEnd: true } : {};
  if (!settings.sides[actor].fog || (action.type !== 'place' && action.type !== 'spread')) {
    return applyAction(state, settings, action, actor, options);
  }
  const squares = publicSquares(state, settings, actor);
  const apparent = maskState(state, settings, squares, actor);
  apparent.reserves = state.reserves; // Openings may consume the opponent's reserves.
  // Spreading into fog is always illegal (known information), while blind placements and blind ducks forfeit the turn.
  const candidate = applyAction(apparent, settings, action, actor, { ...options, visible: squares });
  try { return applyAction(state, settings, action, actor, options); }
  catch {
    // Consume the turn just like a placement into an occupied fog square.
    return { ...state, ply: candidate.ply, turn: candidate.turn, last: [] };
  }
}

function prepareRound(game: Game): void {
  game.choices = {};
  game.bans ??= { W: [], B: [] };
  for (const c of colors) {
    if (!hasLegalAction(game.state, game.settings, c, game.bans[c])) game.choices[c] = { type: 'pass' };
  }
  if (colors.every(c => game.choices?.[c]?.type === 'pass')) {
    const { W, B } = flatCount(game.state, game.settings);
    game.state = { ...game.state, result: { winner: W > B ? 'W' : B > W ? 'B' : null, reason: 'no-legal-actions' } };
    endGame(game);
    record(game, { label: 'No legal actions' });
  }
}
function resolveRound(game: Game): void {
  const W = game.choices?.W, B = game.choices?.B;
  if (!W || !B) return;
  const snapshot = game.state;
  const black = new Set(impacted(B, game.settings, 'B'));
  if (impacted(W, game.settings, 'W').some(k => black.has(k))) {
    game.bans!.W.push(W);
    game.bans!.B.push(B);
    record(game, { action: W, actor: 'W', label: 'Conflict' });
    record(game, { action: B, actor: 'B', label: 'Conflict' });
    prepareRound(game);
    return;
  }
  // Validate both from the same start, then merge the non-overlapping pieces.
  // In particular, a newly visible square must not retroactively change whether
  // a blind placement from this round was allowed.
  const white = validateMove(snapshot, game.settings, W, 'W', true);
  const blackState = validateMove(snapshot, game.settings, B, 'B', true);
  const board = { ...snapshot.board };
  for (const [actor, action, next] of [['W', W, white], ['B', B, blackState]] as const) {
    for (const square of impacted(action, game.settings, actor)) {
      if (next.board[square]) board[square] = next.board[square];
      else delete board[square];
    }
  }
  const reserves = { W: { ...snapshot.reserves.W }, B: { ...snapshot.reserves.B } };
  for (const c of colors) for (const k of ['stones', 'caps'] as const) {
    reserves[c][k] = white.reserves[c][k] + blackState.reserves[c][k] - snapshot.reserves[c][k];
  }
  const last = [...white.last, ...blackState.last];
  const moved = white.duck !== snapshot.duck ? white : blackState;
  const swap = snapshot.swap?.filter(c => (c === 'W' ? white : blackState).swap?.includes(c));
  const { swap: _, ...base } = snapshot;
  game.state = { ...base, ...(swap?.length ? { swap } : {}), board, reserves, duck: moved.duck, duckBy: moved.duckBy, last, ply: snapshot.ply + 2 };
  const firstActor = W.type === 'pass' ? 'B' : 'W';
  const secondActor = opposite(firstActor);
  game.state = finish(finish(game.state, game.settings, firstActor), game.settings, secondActor);
  if (W.type !== 'pass') increment(game, 'W');
  if (B.type !== 'pass') increment(game, 'B');
  game.bans = { W: [], B: [] };
  endGame(game);
  game.history.push({ action: W, actor: 'W', state: white });
  record(game, { action: B, actor: 'B' });
  if (game.status === 'live') prepareRound(game);
}

function startGame(game: Game, now: number): void {
  game.status = 'live';
  if (game.settings.order === 'kung-fu') {
    game.runtime = createKungFu(now);
    if (game.history[0]) game.history[0].at = game.runtime.startAt;
  }
  if (colors.some(c => game.settings.sides[c].base > 0)) {
    const { W, B } = game.settings.sides;
    game.clocks = { W: Math.round(W.base * 1000), B: Math.round(B.base * 1000) };
    game.clockAt = game.runtime?.startAt ?? now;
  }
  if (game.settings.order === 'simultak') prepareRound(game);
}

function gameTick(game: Game, until: number, inclusive: boolean): boolean {
  let dirty = false;
  while (game.status === 'live') {
    const clock = clockExpiry(game);
    const event = game.runtime ? kungFuAt(game.runtime) : Infinity;
    const at = Math.min(clock, event);
    if (!Number.isFinite(at) || at > until || (!inclusive && at === until)) break;
    dirty = true;
    if (clock <= event) {
      const expired = running(game).filter(c => game.clockAt! + game.clocks![c] <= at);
      adjudicate(game, expired.length === 1 ? opposite(expired[0]) : null, 'time', at);
      break;
    }
    updateClock(game, at);
    for (const change of runKungFu(game.runtime!, game.state, game.settings, at)) {
      const { state, flights, ...entry } = change;
      game.state = state;
      if (entry.action) increment(game, entry.actor);
      record(game, { ...entry, at, ...(flights.length ? { flights } : {}) });
      endGame(game);
    }
  }
  return dirty;
}

function gameRole(game: Game, account: Account): Access {
  if (game.local && game.seats.W === account.id) return 'local';
  return colors.find(c => game.seats[c] === account.id) ?? 'spectator';
}
function isPublic(game: Game): boolean {
  // A named challenge reserves the open seat, not the audience after the game starts.
  return !game.local && (game.status === 'open' ? !game.invite : game.spectators);
}
function canView(game: Game, account: Account): boolean {
  return isPublic(game) || gameRole(game, account) !== 'spectator' ||
    (game.status === 'open' && game.invite === account.id);
}

function initialFrom(game: Game, settings: Settings, index: number): State {
  if (!Number.isInteger(index) || index < 0 || index >= game.history.length) return invalid('Unknown history position');
  if (game.settings.size !== settings.size) return invalid('Starting position requires the same board size');
  const entry = game.history[index];
  const snapshot = settleFlights(entry.state, game.settings, entry.flights);
  if ([...Object.keys(snapshot.board), ...(snapshot.duck ? [key(snapshot.duck)] : [])].some(k => settings.holes.includes(k))) {
    return invalid('A starting piece or duck is on a hole');
  }
  const reserves = { W: { ...snapshot.reserves.W }, B: { ...snapshot.reserves.B } };
  for (const c of colors) for (const k of ['stones', 'caps'] as const) {
    reserves[c][k] += settings.sides[c][k] - game.settings.sides[c][k];
    if (reserves[c][k] < 0) return invalid('Starting position exceeds the reserves');
  }
  const base: State = { board: snapshot.board, duck: snapshot.duck, turn: snapshot.turn, ply: snapshot.ply, reserves, last: [] };
  if (settings.opening === game.settings.opening && snapshot.ply <= 1) {
    return snapshot.swap?.length ? { ...base, swap: [...snapshot.swap] } : base;
  }
  return withOpeningDebt(base, settings);
}

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webp': 'image/webp'
};
function staticFile(req: IncomingMessage, res: ServerResponse, pathname: string): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new RequestError('Not found', 404);
  const built = pathname.startsWith('/dist/');
  const fileRoot = resolve(root, built ? 'dist' : 'public');
  const path = resolve(fileRoot, `.${built ? pathname.slice(5) : pathname}`);
  if (path !== fileRoot && !path.startsWith(fileRoot + sep)) throw new RequestError('Not found', 404);
  if (built && (!/^\/dist\/(client|board|clock|rules|ui|create|refresh|timeline|themes)\.js$/.test(pathname))) throw new RequestError('Not found', 404);
  const ext = extname(path);
  let content: Buffer;
  let type = mime[ext];
  try { content = readFileSync(path); }
  catch {
    if (built || (ext && !pathname.startsWith('/game/') && !pathname.startsWith('/games/'))) throw new RequestError('Not found', 404);
    content = readFileSync(resolve(fileRoot, 'index.html'));
    type = mime['.html'];
  }
  res.writeHead(200, { 'Content-Type': type || 'application/octet-stream', 'Cache-Control': 'no-cache', 'Content-Length': content.length });
  res.end(req.method === 'HEAD' ? undefined : content);
}

export function createApp(dataFile = resolve(process.env.DATA_DIR || resolve(root, 'data'), 'store.json')) {
  let data: Data;
  try { data = JSON.parse(readFileSync(dataFile, 'utf8')) as Data; }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    data = { accounts: {}, sessions: {}, transfers: {}, games: {} };
  }
  mkdirSync(dirname(dataFile), { recursive: true, mode: 0o700 });
  const listeners = new Map<ServerResponse, string>();
  const rate = new Map<string, { count: number; until: number }>();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  // The store remains one atomically replaced JSON document. On a busy table, most
  // of the cost of producing it is repeatedly serializing old boards and flights.
  // Archive frames after Start are immutable. Keep a serialized prefix only for
  // long live real-time games, releasing it as soon as the game is archived.
  const encodedHistory = new WeakMap<History[], { next: number; tail: string }>();
  function encodeGame(game: Game): string {
    if (game.status !== 'live' || !game.runtime || game.history.length < 32) {
      encodedHistory.delete(game.history);
      return JSON.stringify(game);
    }
    const { history, ...fields } = game;
    const prefix = encodedHistory.get(history) ?? { next: 1, tail: '' };
    for (; prefix.next < history.length; prefix.next++) prefix.tail += ',' + JSON.stringify(history[prefix.next]);
    encodedHistory.set(history, prefix);
    // Start can be retimed (join or an early resignation); never cache it.
    return `${JSON.stringify(fields).slice(0, -1)},"history":[${JSON.stringify(history[0])}${prefix.tail}]}`;
  }
  function save(): void {
    const pending = `${dataFile}.tmp`;
    const { games, ...metadata } = data;
    const rooms = Object.entries(games).map(([id, game]) => `${JSON.stringify(id)}:${encodeGame(game)}`);
    const snapshot = `${JSON.stringify(metadata).slice(0, -1)},"games":{${rooms.join(',')}}}`;
    writeFileSync(pending, snapshot, { mode: 0o600 });
    renameSync(pending, dataFile);
  }
  /** Room-only updates don't invalidate the lobby or archive summaries. */
  function notify(recipients?: Set<string>, games?: string[], roomOnly = false): void {
    const message = `event: update\ndata: ${JSON.stringify({ games, ...(roomOnly ? { lists: false } : {}) })}\n\n`;
    for (const [res, token] of listeners) {
      if (recipients && !recipients.has(data.sessions[token])) continue;
      if (!res.writableEnded && res.writableLength < 8192) res.write(message);
    }
  }
  function gameAudience(game: Game): Set<string> | undefined {
    return isPublic(game) ? undefined : new Set([
      ...Object.values(game.seats), ...(game.status === 'open' && game.invite ? [game.invite] : [])
    ]);
  }
  // No timer work for archived rooms or live games without a clock, queue or flight.
  // Reads only compare against the earliest deadline; they don't rebuild the timer.
  const deadlines = new Map<Game, number>();
  let nextAt = Infinity;
  function track(game: Game): boolean {
    const at = game.status === 'live' ? Math.min(clockExpiry(game), game.runtime ? kungFuAt(game.runtime) : Infinity) : Infinity;
    if (at === (deadlines.get(game) ?? Infinity)) return false;
    if (Number.isFinite(at)) deadlines.set(game, at);
    else deadlines.delete(game);
    return true;
  }
  function schedule(): void {
    if (closed) return;
    let event = Infinity;
    for (const at of deadlines.values()) event = Math.min(event, at);
    if (event === nextAt && (timer || event === Infinity)) return;
    clearTimeout(timer);
    nextAt = event;
    if (event === Infinity) { timer = undefined; return; }
    timer = setTimeout(() => {
      timer = undefined;
      try { tick(Date.now()); }
      catch (err) { console.error('Could not persist game events:', err); }
      if (!timer && nextAt !== Infinity) schedule(); // Very distant deadlines hit the timer delay limit.
    }, Math.min(2_147_483_647, Math.max(1, event + 1 - Date.now())));
    timer.unref();
  }
  function reschedule(game: Game): void {
    if (track(game)) schedule();
  }
  function tick(now: number): void {
    if (now <= nextAt) return; // Leave exactly-equal submissions to player priority.
    // Batch only rooms with the same audience, never union private IDs into a public broadcast.
    const batches = new Map<string, { recipients?: Set<string>; games: string[]; roomOnly: boolean }>();
    let dirty = false;
    for (const [game, at] of deadlines) {
      if (at >= now) continue;
      const historyLength = game.history.length;
      const queued = listeners.size && game.runtime?.pending.length ? game.runtime.pending.slice() : undefined;
      if (!gameTick(game, now, false)) continue;
      dirty = true;
      track(game);
      if (!listeners.size) continue;
      let recipients = gameAudience(game);
      if (queued && game.history.length === historyLength) {
        // Only a premove expired (no board/flight/result change). As at submit/cancel,
        // only its owner needs a refresh; don't announce an opponent's failed queue.
        const remaining = new Set(game.runtime!.pending);
        recipients = new Set(queued.filter(cmd => !remaining.has(cmd)).map(cmd => game.seats[cmd.actor]!));
      }
      const k = recipients ? [...recipients].sort().join(',') : '*';
      const batch = batches.get(k) ?? { recipients, games: [], roomOnly: true };
      batch.games.push(game.id);
      if (game.status === 'finished') batch.roomOnly = false;
      batches.set(k, batch);
    }
    schedule();
    if (dirty) save();
    for (const b of batches.values()) notify(b.recipients, b.games, b.roomOnly);
  }
  function accountFor(req: IncomingMessage, res: ServerResponse): { account: Account; token: string } {
    const cookie = req.headers.cookie?.split(';').map(v => v.trim()).find(v => v.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1);
    const previous = cookie && /^[A-Za-z0-9_-]{24}$/.test(cookie) && data.accounts[data.sessions[cookie]];
    if (cookie && previous) return { account: previous, token: cookie };
    const token = id();
    let name: string;
    do { name = `Guest-${randomBytes(4).toString('hex')}`; }
    while (Object.values(data.accounts).some(a => byName(a.name) === byName(name)));
    const account = { id: id(), name, prefs: {}, presets: [] };
    data.accounts[account.id] = account;
    data.sessions[token] = account.id;
    const secure = req.headers['x-forwarded-proto']?.toString().split(',')[0].trim() === 'https' || 'encrypted' in req.socket;
    res.setHeader('Set-Cookie', `${cookieName}=${token}; Max-Age=31536000; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`);
    save();
    return { account, token };
  }
  function accountView(account: Account, token: string) {
    const transfer = Object.entries(data.transfers).find(([, t]) => t.starter === token && t.expires > Date.now());
    return {
      name: account.name, prefs: account.prefs, presets: account.presets, setup: account.setup,
      transfer: transfer ? { code: transfer[0], claimed: !!transfer[1].claimant } : undefined
    };
  }
  function summary(game: Game, account?: Account) {
    const players: Partial<Record<Color, string>> = {};
    for (const c of colors) {
      const seat = game.seats[c];
      if (seat && data.accounts[seat]) players[c] = data.accounts[seat].name;
    }
    const settings = game.status !== 'finished' && isFog(game.settings) ? { ...game.settings, tps: '' } : game.settings;
    return {
      id: game.id, players, settings, status: game.status, result: game.state.result, created: game.created, local: game.local,
      mine: !!account && gameRole(game, account) !== 'spectator', invited: !!account && game.invite === account.id
    };
  }
  // A cursor counts entries that this viewer was actually sent, never hidden flight frames.
  // Keep only raw indices (not copies of positions) to seek into a masked live replay.
  const historyEpoch = id();
  type FogIndex = { scanned: number; visible: number[]; spreads: Map<number, SpreadView> };
  const fogIndices = new WeakMap<Game, Partial<Record<Access, FogIndex>>>();
  function view(game: Game, account: Account, query: URLSearchParams) {
    const role = gameRole(game, account);
    const actor = role === 'local' ? localActor(game) : isColor(role) ? role : undefined;
    const masked = game.status !== 'finished' && isFog(game.settings) &&
      (actor ? game.settings.sides[actor].fog : role !== 'local');
    const visible = masked ? publicSquares(game.state, game.settings, actor) : undefined;
    const runtime = game.runtime && kungFuView(game.runtime, visible, actor, role === 'local' ? colors : isColor(role) ? [role] : []);
    const state = visible ? maskState(game.state, game.settings, visible, actor, runtime?.flights) : game.state;
    // Kung-fu history is append-only within a role and status. Finishing a fog game
    // must replace the masked prefix with the revealed archive, not just append to it.
    const historyKey = game.runtime ? `${historyEpoch}.${game.id}.${role}.${game.status}` : undefined;
    if (game.status === 'finished') fogIndices.delete(game);
    let fogIndex: FogIndex | undefined;
    if (historyKey && masked) {
      const indices = fogIndices.get(game) ?? {};
      fogIndex = indices[role] ??= { scanned: 0, visible: [], spreads: new Map() };
      fogIndices.set(game, indices);
    }
    let historyFrom: number | undefined;
    const from = query.get('historyFrom');
    if (historyKey && query.get('historyKey') === historyKey && from && /^\d+$/.test(from)) {
      const index = Number(from);
      if (index <= (fogIndex?.visible.length ?? game.history.length)) historyFrom = index;
    }
    const rawFrom = historyFrom === undefined ? 0 : fogIndex
      ? (fogIndex.visible[historyFrom] ?? fogIndex.scanned) : historyFrom;
    const suffix = rawFrom ? game.history.slice(rawFrom) : game.history;
    // Remember the last spread frame each viewer saw across pages, so a final entry
    // that finished in fog still resolves in place when only a suffix is scanned.
    const knownSpreads = fogIndex?.spreads ?? new Map<number, SpreadView>();
    const history = masked ? suffix.flatMap(({ state, action, spread, actor: moved, label, at, flights }, offset) => {
      const index = rawFrom + offset;
      const seat = actor && game.pieAt !== undefined && index < game.pieAt ? opposite(actor) : actor;
      const seen = publicSquares(state, game.settings, seat);
      const before = index > 0 ? publicSquares(game.history[index - 1].state, game.settings, seat) : seen;
      const paired = game.settings.order === 'simultak' && moved === 'W' && !label && game.history[index + 1]?.actor === 'B'
        ? game.history[index + 1] : undefined;
      const after = paired ? publicSquares(paired.state, game.settings, seat) : undefined;
      const shownFlights = flights ? filterFlights(flights, seen, seat) : undefined;
      if (index > 0 && !action && !label && moved !== seat && !shownFlights?.length &&
          !state.last.some(p => seen.has(key(p)) || before.has(key(p)))) {
        return [];
      }
      // Where an unseen duck went stays hidden even when the rest of the move was seen.
      const mover = moved ?? 'W';
      const duck = action?.duck && impacted({ type: 'pass', duck: action.duck }, game.settings, mover)[0];
      const shown = action && moved !== seat && duck && !seen.has(duck) && !after?.has(duck) ? { ...action, duck: undefined } : action;
      const primary = shown?.type === 'place' ? impacted({ ...shown, duck: undefined }, game.settings, mover)[0]
        : shown?.type === 'spread' ? impacted({ type: 'place', at: shown.from, kind: 'F' }, game.settings, mover)[0] : undefined;
      // A failed blind probe leaves the board untouched, so only its mover knows what was attempted.
      const applied = !primary || state.last.some(p => key(p) === primary);
      const known = shown && (moved === seat || (applied && impacted(shown, game.settings, mover).every(k => seen.has(k) || before.has(k) || !!after?.has(k))));
      const spreadSquares = spread && [spread.from, ...spread.drops.map(d => d.at), ...(spread.to ? [spread.to] : [])];
      const spreadKnown = !!(spread && (moved === seat || spreadSquares!.every(p => seen.has(key(p)) || before.has(key(p)))));
      if (spread && spreadKnown) knownSpreads.set(spread.id, spread);
      const shownSpread = spreadKnown ? spread : (spread && !spread.to ? knownSpreads.get(spread.id) : undefined);
      if (fogIndex && index >= fogIndex.scanned) fogIndex.visible.push(index);
      return [{
        state: maskState(state, game.settings, seen, seat, shownFlights),
        action: known ? shown : undefined,
        ...(shownSpread ? { spread: shownSpread } : {}),
        actor: moved,
        label: label === 'Spread stopped' && !known ? undefined : label,
        ...(at !== undefined ? { at } : {}),
        ...(shownFlights?.length ? { flights: shownFlights } : {}),
        visible: [...seen],
      }];
    }) : suffix;
    if (fogIndex) fogIndex.scanned = game.history.length;
    const submitted = !!actor && !!game.choices?.[actor];
    return {
      ...summary(game, account), state, role, history, historyKey, historyFrom, clocks: game.clocks, clockAt: game.clockAt,
      running: running(game), actor, ready: game.status === 'live' && role !== 'spectator' && !submitted,
      submitted, banned: actor && game.bans?.[actor], visible: visible && [...visible],
      runtime, spectators: game.spectators,
      // Real time animations run on the server clock; the browser estimates its offset from this.
      now: Date.now()
    };
  }
  function gameFor(gameId: string, account: Account): Game {
    const game = /^[A-Za-z0-9_-]{24}$/.test(gameId) && data.games[gameId];
    if (!game || !canView(game, account)) throw new RequestError('Game not found', 404);
    return game;
  }
  function create(input: Input, account: Account, now: number): Game {
    const settings = normalizeSettings(input.settings);
    const local = yesNo(input.local, false, 'local play');
    const spectators = !local && yesNo(input.spectators, true, 'spectators');
    let invite: string | undefined;
    if (input.opponent !== undefined && input.opponent !== '') {
      if (local) return invalid('Local games do not have invitations');
      const name = byName(text(input.opponent, 24, 'opponent name'));
      invite = Object.values(data.accounts).find(a => byName(a.name) === name)?.id;
      if (!invite) throw new RequestError('Opponent not found', 404);
      if (invite === account.id) return invalid('Choose another account or local play');
    }
    if (input.color !== undefined && input.color !== 'random' && !isColor(input.color)) return invalid('Invalid color');
    const color = isColor(input.color) ? input.color : colors[randomInt(2)];
    let state = initialState(settings);
    if (input.source !== undefined) {
      if (settings.tps) return invalid('Choose either a source game or TPS');
      const source = object(input.source, 'source');
      const game = gameFor(String(source.id), account);
      if (game.status !== 'finished' && (isFog(game.settings) || game.runtime)) return invalid('This position is available after the game ends');
      if (typeof source.index !== 'number') return invalid('Invalid history position');
      state = initialFrom(game, settings, source.index);
    }
    const game: Game = {
      id: id(), seats: local ? { W: account.id, B: account.id } : { [color]: account.id },
      settings, status: 'open', spectators, local, invite, state, history: [{ state, label: 'Start' }], created: now
    };
    if (local) startGame(game, now);
    return game;
  }
  function useActor(game: Game, account: Account, input: Input): Color {
    const role = gameRole(game, account);
    if (role === 'spectator') throw new RequestError('You are not playing in this game', 403);
    if (input.actor !== undefined && !isColor(input.actor)) return invalid('Invalid color');
    const actor = role === 'local' ? (input.actor ?? localActor(game) ?? game.state.turn) : role;
    if (input.actor !== undefined && input.actor !== actor) throw new RequestError('Cannot act for the other player', 403);
    return actor;
  }
  function transfer(operation: string, input: Input, token: string, account: Account, req: IncomingMessage, now: number): unknown {
    for (const [code, t] of Object.entries(data.transfers)) if (t.expires <= now) delete data.transfers[code];
    if (operation === 'start') {
      for (const [code, t] of Object.entries(data.transfers)) if (t.starter === token) delete data.transfers[code];
      const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      let code: string;
      do { code = Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join(''); } while (data.transfers[code]);
      data.transfers[code] = { owner: account.id, starter: token, expires: now + transferLife };
      save(); notify(new Set([account.id]));
      return { code };
    }
    const code = text(input.code, 4, 'transfer code').toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(code)) return invalid('Invalid transfer code');
    if (operation === 'claim') {
      const peer = (req.headers['cf-connecting-ip'] as string | undefined)?.split(',')[0]?.trim() ?? req.socket.remoteAddress ?? token;
      for (const [ip, entry] of rate) if (entry.until <= now) rate.delete(ip);
      const entry = rate.get(peer) ?? { count: 0, until: now + 60_000 };
      if (++entry.count > 30) throw new RequestError('Too many attempts; try again later', 429);
      rate.set(peer, entry);
    }
    const t = data.transfers[code];
    if (!t) throw new RequestError('Unknown or expired transfer code', 404);
    if (operation === 'claim') {
      if (t.owner === account.id) return invalid('Open the claim on another device or browser');
      if (t.claimant && t.claimant !== token) throw new RequestError('This code has already been claimed', 409);
      t.claimant = token;
      save(); notify(new Set([t.owner]));
      return { ok: true };
    }
    if (t.starter !== token || t.owner !== account.id) throw new RequestError('Confirm the claim on the device that created the code', 403);
    if (!t.claimant) return invalid('No claim to confirm');
    data.sessions[t.claimant] = account.id;
    delete data.transfers[code];
    save(); notify(new Set([account.id]));
    return { ok: true };
  }

  const server = createServer(async (req, res) => {
    const started = performance.now();
    function json(data: unknown, status = 200): void {
      const payload = JSON.stringify(data);
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'Server-Timing': `app;dur=${(performance.now() - started).toFixed(1)}` });
      res.end(payload);
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    try {
      let url: URL, path: string;
      try { url = new URL(req.url ?? '/', 'http://localhost'); path = decodeURIComponent(url.pathname); }
      catch { return invalid('Invalid request path'); }
      if (!path.startsWith('/api/')) { staticFile(req, res, path); return; }
      const method = req.method;
      if (method !== 'GET') checkOrigin(req);
      const input = method === 'POST' || method === 'PATCH' ? await body(req) : {};
      const now = Date.now();
      tick(now);
      const { account, token } = accountFor(req, res);
      if (method === 'GET' && path === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no', Connection: 'keep-alive'
        });
        res.write('retry: 1000\n\nevent: update\ndata: {}\n\n');
        listeners.set(res, token);
        const heartbeat = setInterval(() => { if (res.writableLength < 8192) res.write(': ping\n\n'); }, 15000);
        heartbeat.unref();
        res.on('close', () => { clearInterval(heartbeat); listeners.delete(res); });
        return;
      }
      if (method === 'GET' && path === '/api/bootstrap') {
        const games = Object.values(data.games).filter(g => canView(g, account)).sort((a, b) => b.created - a.created);
        const list = (status: Game['status']) => games.filter(g => g.status === status).map(g => summary(g, account));
        json({ account: accountView(account, token), open: list('open'), active: list('live'), finished: list('finished') });
        return;
      }
      if (method === 'PATCH' && path === '/api/account') {
        const name = input.name === undefined ? account.name : text(input.name, 24, 'name');
        if (Object.values(data.accounts).some(a => a.id !== account.id && byName(a.name) === byName(name))) {
          throw new RequestError('This name is taken', 409);
        }
        const prefs = input.prefs === undefined ? account.prefs : { ...account.prefs, ...object(input.prefs, 'preferences') };
        let presets = account.presets;
        if (input.presets !== undefined) {
          if (!Array.isArray(input.presets) || input.presets.length > 50) return invalid('Invalid presets');
          presets = input.presets.map(value => {
            const p = object(value, 'preset');
            return { name: text(p.name, 40, 'preset name'), settings: normalizeSettings(p.settings) };
          });
          if (new Set(presets.map(p => byName(p.name))).size !== presets.length) return invalid('Preset names must be unique');
        }
        const renamed = name !== account.name;
        const setup = input.setup === undefined ? account.setup : inputSetup(input.setup);
        Object.assign(account, { name, prefs, presets, setup });
        save(); notify(renamed ? undefined : new Set([account.id]));
        json(accountView(account, token));
        return;
      }
      const transferPath = /^\/api\/transfer\/(start|claim|confirm)$/.exec(path);
      if (method === 'POST' && transferPath) { json(transfer(transferPath[1], input, token, account, req, now)); return; }
      if (method === 'POST' && path === '/api/games') {
        const game = create(input, account, now);
        data.games[game.id] = game;
        reschedule(game);
        save(); notify(gameAudience(game));
        json({ id: game.id }, 201);
        return;
      }
      const gamePath = /^\/api\/games\/([^/]+)(?:\/(join|action|cancel|resign))?$/.exec(path);
      if (gamePath) {
        const game = gameFor(gamePath[1], account);
        const actionPath = gamePath[2];
        if (method === 'GET' && !actionPath) { json(view(game, account, url.searchParams)); return; }
        if (method === 'DELETE' && !actionPath) {
          // An open room can be withdrawn by its creator until somebody joins.
          if (gameRole(game, account) === 'spectator') throw new RequestError('Only the creator can remove this room', 403);
          if (game.status !== 'open') throw new RequestError('Only open rooms can be removed', 409);
          const audience = gameAudience(game);
          delete data.games[game.id];
          save(); notify(audience, [game.id]);
          json({ ok: true });
          return;
        }
        if (method === 'POST' && actionPath) {
          if (actionPath === 'join') {
            if (gameRole(game, account) !== 'spectator') { json({ id: game.id }); return; }
            if (game.status !== 'open') throw new RequestError('Game is not open', 409);
            const seat = colors.find(c => !game.seats[c]);
            if (!seat) throw new RequestError('Room is full', 409);
            const wasPublic = isPublic(game);
            game.seats[seat] = account.id;
            startGame(game, now);
            reschedule(game);
            // Everyone who could see the open room needs to remove it from the lobby.
            save(); notify(wasPublic ? undefined : gameAudience(game), [game.id]);
            json({ id: game.id });
            return;
          }
          if (game.status !== 'live') throw new RequestError('Game is not live', 409);
          // At a clock deadline, the clock is authoritative even before the timer callback.
          if (clockExpiry(game) <= now) {
            gameTick(game, now, true);
            reschedule(game);
            save(); notify(gameAudience(game), [game.id]);
            throw new RequestError('Time has expired', 409);
          }
          const actor = useActor(game, account, input);
          const pieAt = game.pieAt;
          let audience = gameAudience(game);
          if (actionPath === 'resign') adjudicate(game, opposite(actor), 'resignation', now);
          else if (actionPath === 'cancel') {
            if (!game.runtime) return invalid('Only queued real time moves can be canceled');
            // A move that already started cannot be taken back; then there is nothing to do.
            if (!cancelKungFu(game.runtime, game.settings, inputAction(input.action), actor)) { json({ id: game.id }); return; }
            audience = new Set([account.id]);
          } else {
            const action = inputAction(input.action);
            if (game.runtime) {
              submitKungFu(game.runtime, game.state, game.settings, action, actor, now);
              audience = new Set([account.id]);
            } else if (game.choices) {
              if (game.local && actor !== localActor(game)) return invalid('Choose the next local player');
              if (game.choices[actor]) throw new RequestError('Action already submitted for this round', 409);
              if (action.type === 'pass') return invalid('Passing is automatic when no action is available');
              if (game.bans![actor].some(a => actionId(a, game.settings, actor) === actionId(action, game.settings, actor))) return invalid('Action was banned by a conflict');
              validateMove(game.state, game.settings, action, actor, true);
              updateClock(game, now);
              game.choices[actor] = action;
              if (game.choices.W && game.choices.B) resolveRound(game);
              else audience = new Set([account.id]);
            } else {
              const next = validateMove(game.state, game.settings, action, actor);
              updateClock(game, now);
              game.state = next;
              if (action.type === 'pie') {
                [game.seats.W, game.seats.B] = [game.seats.B, game.seats.W];
                game.pieAt = game.history.length;
                if (game.clocks) [game.clocks.W, game.clocks.B] = [game.clocks.B, game.clocks.W];
              } else increment(game, actor);
              endGame(game);
              record(game, { action, actor });
            }
          }
          reschedule(game);
          save(); notify(audience, [game.id], game.status === 'live' && game.pieAt === pieAt);
          json({ id: game.id });
          return;
        }
      }
      throw new RequestError('Not found', 404);
    } catch (error) {
      if (res.headersSent) { res.end(); return; }
      if (error instanceof RequestError) json({ error: error.message }, error.status);
      else if (error instanceof Error && !('code' in error)) json({ error: error.message }, 400);
      else { console.error(error); json({ error: 'Server error' }, 500); }
    }
  });
  server.requestTimeout = 30_000;
  server.on('close', () => { closed = true; clearTimeout(timer); });
  for (const game of Object.values(data.games)) track(game);
  schedule();
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? process.env.PASEO_PORT ?? 3000);
  const host = process.env.HOST || '127.0.0.1';
  const server = createApp();
  server.listen(port, host, () => {
    const address = server.address();
    console.log(`Variantak listening on ${host}:${typeof address === 'object' ? address?.port : address}`);
  });
}
