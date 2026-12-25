import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { extname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { boardImage, type Scene } from './board-image.js';
import { clockDisplay } from './clock.js';
import { embedTags, gameEmbed, pageEmbed, showcase } from './embed.js';
import {
  cancelKungFu,
  createKungFu,
  filterFlights,
  kungFuAt,
  kungFuView,
  runKungFu,
  sameFlights,
  settleKungFu,
  submitKungFu,
} from './kungfu.js';
import type { Action, Color, Pos, Settings, SpreadView, State } from './rules.js';
import {
  actionId,
  applyAction,
  duckKnown,
  finish,
  flatCount,
  hasLegalAction,
  impacted,
  initialState,
  key,
  normalizeSettings,
  opposite,
  settleFlights,
  visibleSquares,
  withOpeningDebt,
} from './rules.js';
import type { Account, Game, GameSummaryRow, GameUpdate, GameVisibility, History, Input, Setup } from './store.js';
import { legacyVisibility, normalizeName, Store } from './store.js';

const colors = ['W', 'B'] as const;
const root = fileURLToPath(new URL('..', import.meta.url));
const cookieName = 'variantak';
const maxBody = 128 * 1024;
const transferLife = 5 * 60_000;
type Access = Color | 'spectator' | 'local';
type GameAccess = Pick<Game, 'local' | 'seats' | 'status' | 'invite' | 'visibility'>;

class RequestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
const invalid = (message: string): never => {
  throw new RequestError(message);
};
const id = () => randomBytes(18).toString('base64url');
const byName = normalizeName;
const isGameId = (v: string) => /^[A-Za-z0-9_-]{24}$/.test(v);
const isSecure = (req: IncomingMessage) =>
  req.headers['x-forwarded-proto']?.toString().split(',')[0].trim() === 'https' || 'encrypted' in req.socket;
const isColor = (v: unknown): v is Color => v === 'W' || v === 'B';
const isFog = (s: Settings) => s.sides.W.fog !== 'off' || s.sides.B.fog !== 'off';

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
function inputVisibility(input: Input, local: boolean): GameVisibility {
  const { visibility } = input;
  if (visibility === undefined)
    return local ? 'private' : legacyVisibility(yesNo(input.spectators, true, 'spectators'));
  if (visibility !== 'full' && visibility !== 'review' && visibility !== 'private')
    return invalid('Invalid game visibility');
  return local ? 'private' : visibility;
}
function inputPos(value: unknown): Pos {
  const { x, y } = object(value, 'square');
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    Math.abs(x) > 100 ||
    Math.abs(y) > 100
  )
    return invalid('Invalid square');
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
      if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 9)
        return invalid('Invalid drop');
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
  return {
    settings: normalizeSettings(raw.settings),
    color: raw.color,
    visibility: inputVisibility(raw, local),
    local,
  };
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
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return invalid('Invalid JSON');
  }
  return object(data);
}
function checkOrigin(req: IncomingMessage): void {
  if (req.headers['sec-fetch-site'] === 'cross-site') throw new RequestError('Cross-site requests are blocked', 403);
  if (!req.headers.origin) return;
  let origin: URL;
  try {
    origin = new URL(req.headers.origin);
  } catch {
    throw new RequestError('Invalid request origin', 403);
  }
  if (origin.host !== req.headers.host || !['https:', 'http:'].includes(origin.protocol)) {
    throw new RequestError('Cross-site requests are blocked', 403);
  }
}

function localActor(game: Pick<Game, 'settings' | 'state' | 'status' | 'choices'>): Color | undefined {
  if (game.status !== 'live') return;
  if (game.settings.order === 'simultak') return colors.find(color => !game.choices?.[color]);
  if (game.settings.order !== 'kung-fu') return game.state.turn;
}
function running(game: Pick<Game, 'settings' | 'state' | 'status' | 'local' | 'choices' | 'clocks'>): Color[] {
  if (!game.clocks || game.status !== 'live') return [];
  const active =
    game.settings.order === 'simultak'
      ? game.local
        ? [localActor(game)]
        : colors.filter(c => !game.choices?.[c])
      : game.settings.order === 'kung-fu'
        ? colors
        : [game.state.turn];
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
  if (game.clocks && side.base > 0)
    game.clocks[actor] = Math.min(Number.MAX_SAFE_INTEGER, game.clocks[actor] + Math.round(side.increment * 1000));
}
function endGame(game: Game): void {
  if (!game.state.result) return;
  game.status = 'finished';
  delete game.undoRequest;
  if (game.runtime) game.state = settleKungFu(game.runtime, game.state, game.settings);
  game.choices = undefined;
}
function record(game: Game, entry: Omit<History, 'state'> & { state?: State } = {}): void {
  game.history.push({
    ...(game.clocks ? { clocks: { ...game.clocks } } : {}),
    state: game.state,
    ...entry,
  });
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

/** Squares a player can see, including the duck's square if they know it. */
function publicSquares(state: State, settings: Settings, actor: Color): Set<string> {
  const out = visibleSquares(state, settings, actor);
  if (state.duck && duckKnown(state, settings, actor, out)) out.add(key(state.duck));
  return out;
}
/** Fogged views carry the board only: the counts stay on the server and the viewer derives its own. */
function maskState(state: State, visible: Set<string>): State {
  const board = Object.fromEntries(Object.entries(state.board).filter(([k]) => visible.has(k)));
  // Fog hides the duck too: placing onto it unseen is a blind probe.
  const duck = state.duck && visible.has(key(state.duck)) ? state.duck : undefined;
  const { reserves: _, ...rest } = state;
  return { ...rest, board, duck, duckBy: duck && state.duckBy, last: state.last.filter(p => visible.has(key(p))) };
}

/** Do not turn hidden duck targets or hidden blockers into a server error oracle. */
function validateMove(state: State, settings: Settings, action: Action, actor: Color, simultaneous = false): State {
  const options = simultaneous ? { ignoreTurn: true, deferTurn: true, deferEnd: true } : {};
  const fog = settings.sides[actor].fog;
  if (fog === 'off' || (action.type !== 'place' && action.type !== 'spread')) {
    return applyAction(state, settings, action, actor, options);
  }
  const squares = publicSquares(state, settings, actor);
  if (fog === 'free') {
    // Free probing: a failed blind placement throws before mutating anything, so the
    // turn, clock, history and reserves stay untouched. A spread still may not enter fog.
    if (action.type === 'place') return applyAction(state, settings, action, actor, options);
    return applyAction(state, settings, action, actor, { ...options, visible: squares });
  }
  // The apparent state carries no counts, so paying for a placement is the real state's business:
  // an empty reserve wastes the turn like any other blind probe instead of being refused outright.
  const apparent = maskState(state, squares);
  // Spreading into fog is always illegal (known information), while blind placements and blind ducks forfeit the turn.
  const candidate = applyAction(apparent, settings, action, actor, { ...options, visible: squares });
  try {
    return applyAction(state, settings, action, actor, options);
  } catch {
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
// The history already has the complete previous position. Keep just the clock
// balances before increment/swap, plus an opaque identity for this particular move.
function checkpoint(game: Game): NonNullable<History['undo']> {
  return { token: id(), ...(game.clocks ? { clocks: { ...game.clocks } } : {}) };
}
function undoTarget(game: Game) {
  if (game.status !== 'live' || game.runtime) return;
  // Local players finish both halves of a round before rewinding. Online,
  // availability must not reveal whether the other player has locked in a choice.
  if (game.local && Object.values(game.choices ?? {}).some(a => a.type !== 'pass')) return;
  return game.history.at(-1)?.undo;
}
function rewind(game: Game, target: NonNullable<History['undo']>, now: number): void {
  const round = game.settings.order === 'simultak';
  const last = game.history.at(-1)!;
  game.history.length -= round ? 2 : 1;
  game.state = game.history.at(-1)!.state;
  if (last.action?.type === 'pie') {
    [game.seats.W, game.seats.B] = [game.seats.B, game.seats.W];
    delete game.pieAt;
  }
  if (target.clocks) {
    game.clocks = { ...target.clocks };
    game.clockAt = now;
  }
  delete game.undoRequest;
  if (round) {
    // Only conflicts since the most recent successful round are still banned.
    game.bans = { W: [], B: [] };
    for (let i = game.history.length - 1; i > 0 && game.history[i].label === 'Conflict'; i--) {
      const entry = game.history[i];
      game.bans[entry.actor!].push(entry.action!);
    }
    for (const color of colors) game.bans[color].reverse();
    prepareRound(game); // Discard private choices; recompute automatic passes.
  }
}
/** Returns true only if the position changed (requests are private to the seats). */
function handleUndo(game: Game, actor: Color, input: Input, now: number): boolean {
  const target = undoTarget(game);
  if (!target || target.token !== input.token) throw new RequestError('This move cannot be undone', 409);
  if (game.local) {
    if (input.operation !== 'undo') return invalid('Use Undo in a local game');
  } else {
    const request = game.undoRequest;
    if (input.operation === 'request') {
      if (request) throw new RequestError('An undo request is already pending', 409);
      game.undoRequest = { by: actor, id: id() };
      return false;
    }
    if (input.operation !== 'cancel' && input.operation !== 'accept' && input.operation !== 'decline')
      return invalid('Undo requires both players');
    if (!request || request.id !== input.requestId)
      throw new RequestError('This undo request is no longer pending', 409);
    if ((input.operation === 'cancel') !== (request.by === actor))
      throw new RequestError('Cannot respond for the other player', 403);
    if (input.operation !== 'accept') {
      delete game.undoRequest;
      return false;
    }
  }
  rewind(game, target, now);
  return true;
}
function resolveRound(game: Game): void {
  const W = game.choices?.W,
    B = game.choices?.B;
  if (!W || !B) return;
  delete game.undoRequest;
  const undo = checkpoint(game);
  const snapshot = game.state;
  const black = new Set(impacted(B, game.settings, 'B'));
  if (impacted(W, game.settings, 'W').some(k => black.has(k))) {
    game.bans!.W.push(W);
    game.bans!.B.push(B);
    record(game, { action: W, actor: 'W', label: 'Conflict' });
    record(game, { action: B, actor: 'B', label: 'Conflict', undo });
    prepareRound(game);
    return;
  }
  // Validate both from the same start, then merge the non-overlapping pieces.
  // In particular, a newly visible square must not retroactively change whether
  // a blind placement from this round was allowed.
  const white = validateMove(snapshot, game.settings, W, 'W', true);
  const blackState = validateMove(snapshot, game.settings, B, 'B', true);
  const board = { ...snapshot.board };
  for (const [actor, action, next] of [
    ['W', W, white],
    ['B', B, blackState],
  ] as const) {
    for (const square of impacted(action, game.settings, actor)) {
      if (next.board[square]) board[square] = next.board[square];
      else delete board[square];
    }
  }
  const stock = snapshot.reserves!;
  const reserves = { W: { ...stock.W }, B: { ...stock.B } };
  for (const c of colors)
    for (const k of ['stones', 'caps'] as const) {
      reserves[c][k] = white.reserves![c][k] + blackState.reserves![c][k] - stock[c][k];
    }
  const last = [...white.last, ...blackState.last];
  const moved = white.duck !== snapshot.duck ? white : blackState;
  const swap = snapshot.swap?.filter(c => (c === 'W' ? white : blackState).swap?.includes(c));
  const { swap: _, ...base } = snapshot;
  game.state = {
    ...base,
    ...(swap?.length ? { swap } : {}),
    board,
    reserves,
    duck: moved.duck,
    duckBy: moved.duckBy,
    last,
    ply: snapshot.ply + 2,
  };
  const firstActor = W.type === 'pass' ? 'B' : 'W';
  const secondActor = opposite(firstActor);
  game.state = finish(finish(game.state, game.settings, firstActor), game.settings, secondActor);
  if (W.type !== 'pass') increment(game, 'W');
  if (B.type !== 'pass') increment(game, 'B');
  game.bans = { W: [], B: [] };
  endGame(game);
  record(game, { action: W, actor: 'W', state: white });
  record(game, { action: B, actor: 'B', undo });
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
    if (game.history[0]) game.history[0].clocks = { ...game.clocks };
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

function gameRole(game: GameAccess, account: Account): Access {
  if (game.local && game.seats.W === account.id) return 'local';
  return colors.find(c => game.seats[c] === account.id) ?? 'spectator';
}
function isPublic(game: GameAccess): boolean {
  // A named challenge reserves the open seat, not the audience after the game starts.
  if (game.local) return false;
  if (game.status === 'open') return !game.invite;
  return game.visibility === 'full' || (game.visibility === 'review' && game.status === 'finished');
}
function canView(game: GameAccess, account: Account): boolean {
  return (
    isPublic(game) || gameRole(game, account) !== 'spectator' || (game.status === 'open' && game.invite === account.id)
  );
}

function initialFrom(game: Pick<Game, 'settings'>, entry: History | undefined, settings: Settings): State {
  if (!entry) return invalid('Unknown history position');
  if (game.settings.size !== settings.size) return invalid('Starting position requires the same board size');
  const snapshot = settleFlights(entry.state, game.settings, entry.flights);
  if (
    [...Object.keys(snapshot.board), ...(snapshot.duck ? [key(snapshot.duck)] : [])].some(k =>
      settings.holes.includes(k),
    )
  ) {
    return invalid('A starting piece or duck is on a hole');
  }
  const stock = snapshot.reserves!;
  const reserves = { W: { ...stock.W }, B: { ...stock.B } };
  for (const c of colors)
    for (const k of ['stones', 'caps'] as const) {
      reserves[c][k] += settings.sides[c][k] - game.settings.sides[c][k];
      if (reserves[c][k] < 0) return invalid('Starting position exceeds the reserves');
    }
  const base: State = {
    board: snapshot.board,
    duck: snapshot.duck,
    turn: snapshot.turn,
    ply: snapshot.ply,
    reserves,
    last: [],
  };
  if (settings.opening === game.settings.opening && snapshot.ply <= 1) {
    return snapshot.swap?.length ? { ...base, swap: [...snapshot.swap] } : base;
  }
  return withOpeningDebt(base, settings);
}

const mime: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};
// Load one complete release at startup. Only the assets named by Vite are public;
// never resolve a request against the directory containing server code and tests.
const template = readFileSync(new URL('./index.html', import.meta.url), 'utf8');
const manifest: Record<string, { file: string; css?: string[]; assets?: string[] }> = JSON.parse(
  readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'),
);
const assets = new Map<string, Buffer>();
for (const { file, css = [], assets: files = [] } of Object.values(manifest)) {
  for (const name of [file, ...css, ...files]) {
    if (name.startsWith('assets/') && !assets.has('/' + name))
      assets.set('/' + name, readFileSync(new URL(name, import.meta.url)));
  }
}

function staticFile(req: IncomingMessage, res: ServerResponse, pathname: string, head: () => string): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new RequestError('Not found', 404);
  // Older module URLs and the deployment smoke check still use this URL.
  if (pathname === '/dist/client.js') {
    res.writeHead(302, { Location: '/' + manifest['index.html'].file, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  const asset = assets.get(pathname);
  if (
    !asset &&
    (/^\/(assets|dist)(\/|$)/.test(pathname) ||
      (extname(pathname) && pathname !== '/index.html' && !/^\/games?\//.test(pathname)))
  )
    throw new RequestError('Not found', 404);
  const content = asset ?? Buffer.from(template.replace('<!-- head -->', head));
  res.writeHead(200, {
    'Content-Type': asset ? (mime[extname(pathname)] ?? 'application/octet-stream') : mime['.html'],
    'Cache-Control': asset ? 'public, max-age=31536000, immutable' : 'no-store',
    'Content-Length': content.length,
  });
  res.end(req.method === 'HEAD' ? undefined : content);
}

// A position may be unchanged across releases even when its artwork or font changed.
const artwork = createHash('sha256');
for (const file of ['board-image.js', 'font.js', 'embed-font.json', 'themes.js', 'rules.js', 'roads.js']) {
  artwork.update(readFileSync(new URL(file, import.meta.url)));
}
const sceneKey = (scene: Scene) => artwork.copy().update(JSON.stringify(scene)).digest('base64url').slice(0, 12);

export function createApp(dataFile = resolve(process.env.DATA_DIR || resolve(root, 'data'), 'store.json')) {
  const store = new Store(dataFile);
  const liveGames = new Map<string, Game>();
  const listeners = new Map<ServerResponse, { token: string; accountId: string }>();
  const rate = new Map<string, { count: number; until: number }>();
  let timer: NodeJS.Timeout | undefined;
  let closed = false;

  /** Room-only updates don't invalidate the lobby or archive summaries. */
  function notify(recipients?: Set<string>, games?: string[], roomOnly = false): void {
    const message = `event: update\ndata: ${JSON.stringify({ games, ...(roomOnly ? { lists: false } : {}) })}\n\n`;
    for (const [res, listener] of listeners) {
      if (recipients && !recipients.has(listener.accountId)) continue;
      if (!res.writableEnded && res.writableLength < 8192) res.write(message);
    }
  }
  function gameAudience(game: GameAccess): Set<string> | undefined {
    return isPublic(game)
      ? undefined
      : new Set([...Object.values(game.seats), ...(game.status === 'open' && game.invite ? [game.invite] : [])]);
  }
  // No timer work for archived rooms or live games without a clock, queue or flight.
  // Reads only compare against the earliest deadline; they don't rebuild the timer.
  const deadlines = new Map<Game, number>();
  let nextAt = Infinity;
  function track(game: Game): boolean {
    if (game.status === 'live') liveGames.set(game.id, game);
    else liveGames.delete(game.id);
    const at =
      game.status === 'live' ? Math.min(clockExpiry(game), game.runtime ? kungFuAt(game.runtime) : Infinity) : Infinity;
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
    if (event === Infinity) {
      timer = undefined;
      return;
    }
    timer = setTimeout(
      () => {
        timer = undefined;
        try {
          tick(Date.now());
        } catch (err) {
          console.error('Could not persist game events:', err);
        }
        if (!timer && nextAt !== Infinity) schedule(); // Very distant deadlines hit the timer delay limit.
      },
      Math.min(2_147_483_647, Math.max(1, event + 1 - Date.now())),
    );
    timer.unref();
  }
  function reschedule(game: Game): void {
    if (track(game)) schedule();
  }
  const beforeUpdate = (game: Game): GameUpdate => ({
    game,
    prevHistoryLen: game.history.length,
    prevStartAt: game.history[0]?.at,
    prevStartClocks: game.history[0]?.clocks,
  });
  function tick(now: number): void {
    if (now <= nextAt) return; // Leave exactly-equal submissions to player priority.
    // Batch only rooms with the same audience, never union private IDs into a public broadcast.
    const batches = new Map<string, { recipients?: Set<string>; games: string[]; roomOnly: boolean }>();
    const dirty: GameUpdate[] = [];
    for (const [game, at] of deadlines) {
      if (at >= now) continue;
      const update = beforeUpdate(game);
      const queued = listeners.size && game.runtime?.pending.length ? game.runtime.pending.slice() : undefined;
      if (!gameTick(game, now, false)) continue;
      dirty.push(update);
      track(game);
      if (!listeners.size) continue;
      let recipients = gameAudience(game);
      if (queued && game.status === 'live' && game.history.length === update.prevHistoryLen) {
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
    store.updateGamesBatch(dirty);
    for (const b of batches.values()) notify(b.recipients, b.games, b.roomOnly);
  }
  function accountFor(req: IncomingMessage, res: ServerResponse): { account: Account; token: string } {
    const cookie = req.headers.cookie
      ?.split(';')
      .map(v => v.trim())
      .find(v => v.startsWith(`${cookieName}=`))
      ?.slice(cookieName.length + 1);
    const previous = cookie && /^[A-Za-z0-9_-]{24}$/.test(cookie) ? store.accountBySession(cookie) : undefined;
    const secure = isSecure(req);
    // Reissue on every authenticated request so an active session slides its expiry forward.
    const setSession = (token: string): void => {
      res.setHeader(
        'Set-Cookie',
        `${cookieName}=${token}; Max-Age=31536000; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`,
      );
    };
    if (cookie && previous) {
      setSession(cookie);
      return { account: previous, token: cookie };
    }
    const token = id();
    let name: string;
    do {
      name = `Guest-${randomBytes(4).toString('hex')}`;
    } while (store.accountIdByName(byName(name)) !== undefined);
    const account: Account = { id: id(), name, prefs: {}, presets: [] };
    store.createGuest(account, token);
    setSession(token);
    return { account, token };
  }
  function accountView(account: Account, token: string) {
    const transfer = store.activeTransferForStarter(token, Date.now());
    return {
      name: account.name,
      prefs: account.prefs,
      presets: account.presets,
      setup: account.setup,
      transfer,
    };
  }
  function summaryFromRow(row: GameSummaryRow, account?: Account) {
    const settings = row.status !== 'finished' && isFog(row.settings) ? { ...row.settings, tps: '' } : row.settings;
    return {
      id: row.id,
      players: row.players,
      settings,
      status: row.status,
      result: row.result,
      created: row.created,
      local: row.local,
      mine: !!account && gameRole(row, account) !== 'spectator',
      invited: !!account && row.invite === account.id,
    };
  }
  function playersOf(game: Pick<Game, 'seats'>): Partial<Record<Color, string>> {
    const players: Partial<Record<Color, string>> = {};
    for (const c of colors) {
      const seat = game.seats[c];
      if (seat) {
        const name = store.accountName(seat);
        if (name !== undefined) players[c] = name;
      }
    }
    return players;
  }
  function summary(game: Omit<Game, 'history'>, account?: Account) {
    const settings = game.status !== 'finished' && isFog(game.settings) ? { ...game.settings, tps: '' } : game.settings;
    return {
      id: game.id,
      players: playersOf(game),
      settings,
      status: game.status,
      result: game.state.result,
      created: game.created,
      local: game.local,
      mine: !!account && gameRole(game, account) !== 'spectator',
      invited: !!account && game.invite === account.id,
    };
  }
  // A cursor counts entries that this viewer was actually sent, never hidden flight frames.
  // Keep only raw indices (not copies of positions) to seek into a masked live replay.
  const historyEpoch = id();
  type FogIndex = { scanned: number; visible: number[]; spreads: Map<number, SpreadView> };
  const fogIndices = new WeakMap<Game, Map<string, FogIndex>>();
  function view(game: Game, account: Account, query: URLSearchParams) {
    const role = gameRole(game, account);
    const actor = role === 'local' ? localActor(game) : isColor(role) ? role : undefined;
    // Fog covers a fogged seat while the game is live. A spectator watching live, and
    // anyone reviewing a finished game, can choose either colour's fog view (?fog=W or B).
    const finished = game.status === 'finished';
    const canChooseFog = role === 'spectator' || finished;
    const requestedFog = canChooseFog ? query.get('fog') : null;
    const chosenFog =
      isColor(requestedFog) && game.settings.sides[requestedFog].fog !== 'off' ? requestedFog : undefined;
    const seatFog = !finished && actor && game.settings.sides[actor].fog !== 'off' ? actor : undefined;
    const fogged = seatFog ?? (canChooseFog ? chosenFog : undefined);
    const visible = fogged && publicSquares(game.state, game.settings, fogged);
    const runtime =
      game.runtime &&
      kungFuView(game.runtime, visible, fogged ?? actor, role === 'local' ? colors : isColor(role) ? [role] : []);
    const state = visible ? maskState(game.state, visible) : game.state;
    // Kung-fu history is append-only within a role and status. Finishing a fog game
    // must replace the masked prefix with the revealed archive, not just append to it.
    const historyKey = game.runtime
      ? `${historyEpoch}.${game.id}.${role}.${game.status}${fogged && !seatFog ? `.fog.${fogged}` : ''}`
      : undefined;
    if (finished && !fogged) fogIndices.delete(game);
    let fogIndex: FogIndex | undefined;
    if (historyKey && fogged) {
      const indices = fogIndices.get(game) ?? new Map<string, FogIndex>();
      const indexKey = seatFog ? role : `${role}.fog.${fogged}`;
      fogIndex = indices.get(indexKey);
      if (!fogIndex) {
        fogIndex = { scanned: 0, visible: [], spreads: new Map() };
        indices.set(indexKey, fogIndex);
      }
      fogIndices.set(game, indices);
    }
    // A live player's seat can change with the pie rule; a chosen fog view is fixed to that colour.
    const pieAt = seatFog && game.pieAt !== undefined ? game.pieAt : undefined;
    let historyFrom: number | undefined;
    const from = query.get('historyFrom');
    if (historyKey && query.get('historyKey') === historyKey && from && /^\d+$/.test(from)) {
      const index = Number(from);
      if (index <= (fogIndex?.visible.length ?? game.history.length)) historyFrom = index;
    }
    const rawFrom =
      historyFrom === undefined ? 0 : fogIndex ? (fogIndex.visible[historyFrom] ?? fogIndex.scanned) : historyFrom;
    const suffix = rawFrom ? game.history.slice(rawFrom) : game.history;
    // Remember the last spread frame each viewer saw across pages, so a final entry
    // that finished in fog still resolves in place when only a suffix is scanned.
    const knownSpreads = fogIndex?.spreads ?? new Map<number, SpreadView>();
    const history = fogged
      ? suffix.flatMap(({ state, action, spread, actor: moved, label, at, flights, clocks }, offset) => {
          const index = rawFrom + offset;
          const seat = pieAt !== undefined && index < pieAt ? opposite(fogged) : fogged;
          const seen = publicSquares(state, game.settings, seat);
          const before = index > 0 ? publicSquares(game.history[index - 1].state, game.settings, seat) : seen;
          const paired =
            game.settings.order === 'simultak' && moved === 'W' && !label && game.history[index + 1]?.actor === 'B'
              ? game.history[index + 1]
              : undefined;
          const after = paired ? publicSquares(paired.state, game.settings, seat) : undefined;
          const shownFlights = flights ? filterFlights(flights, seen, seat) : undefined;
          // Legs entering or leaving sight come and go with the vision itself: an entry is
          // worth sending when the airborne hands this viewer can see differ from the last ones.
          const prev = index > 0 ? game.history[index - 1] : undefined;
          const prevSeat = pieAt !== undefined && index - 1 < pieAt ? opposite(fogged) : fogged;
          const shownBefore = prev?.flights
            ? filterFlights(
                prev.flights,
                prevSeat === seat ? before : publicSquares(prev.state, game.settings, prevSeat),
                prevSeat,
              )
            : undefined;
          if (
            index > 0 &&
            !action &&
            !label &&
            moved !== seat &&
            sameFlights(shownFlights, shownBefore) &&
            !state.last.some(p => seen.has(key(p)) || before.has(key(p)))
          ) {
            return [];
          }
          // Where an unseen duck went stays hidden even when the rest of the move was seen.
          const mover = moved ?? 'W';
          const duck = action?.duck && impacted({ type: 'pass', duck: action.duck }, game.settings, mover)[0];
          const shown =
            action && moved !== seat && duck && !seen.has(duck) && !after?.has(duck)
              ? { ...action, duck: undefined }
              : action;
          const primary =
            shown?.type === 'place'
              ? impacted({ ...shown, duck: undefined }, game.settings, mover)[0]
              : shown?.type === 'spread'
                ? impacted({ type: 'place', at: shown.from, kind: 'F' }, game.settings, mover)[0]
                : undefined;
          // A failed blind probe leaves the board untouched, so only its mover knows what was attempted.
          const applied = !primary || state.last.some(p => key(p) === primary);
          const known =
            shown &&
            (moved === seat ||
              (applied &&
                impacted(shown, game.settings, mover).every(k => seen.has(k) || before.has(k) || !!after?.has(k))));
          const spreadSquares = spread && [
            spread.from,
            ...spread.drops.map(d => d.at),
            ...(spread.to ? [spread.to] : []),
          ];
          const spreadKnown = !!(
            spread &&
            (moved === seat || spreadSquares!.every(p => seen.has(key(p)) || before.has(key(p))))
          );
          if (spread && spreadKnown) knownSpreads.set(spread.id, spread);
          const shownSpread = spreadKnown ? spread : spread && !spread.to ? knownSpreads.get(spread.id) : undefined;
          if (fogIndex && index >= fogIndex.scanned) fogIndex.visible.push(index);
          return [
            {
              state: maskState(state, seen),
              action: known ? shown : undefined,
              ...(shownSpread ? { spread: shownSpread } : {}),
              actor: moved,
              label: label === 'Spread stopped' && !known ? undefined : label,
              ...(at !== undefined ? { at } : {}),
              ...(shownFlights?.length ? { flights: shownFlights } : {}),
              ...(clocks ? { clocks } : {}),
              visible: [...seen],
            },
          ];
        })
      : game.runtime
        ? suffix
        : suffix.map(({ undo: _, ...entry }) => entry);
    if (fogIndex) fogIndex.scanned = game.history.length;
    const target = role !== 'spectator' && undoTarget(game);
    const submitted = !!actor && !!game.choices?.[actor];
    return {
      ...summary(game, account),
      state,
      role,
      history,
      historyKey,
      historyFrom,
      clocks: game.clocks,
      clockAt: game.clockAt,
      running: running(game),
      actor,
      ready: game.status === 'live' && role !== 'spectator' && !submitted,
      submitted,
      banned: actor && game.bans?.[actor],
      visible: visible && [...visible],
      fog: fogged,
      runtime,
      visibility: game.visibility,
      undo: target ? { token: target.token, request: game.undoRequest } : undefined,
      // Real time animations run on the server clock; the browser estimates its offset from this.
      now: Date.now(),
    };
  }
  function gameFor(gameId: string, account: Account): Game {
    const game = isGameId(gameId) ? (liveGames.get(gameId) ?? store.getGame(gameId)) : undefined;
    if (!game || !canView(game, account)) throw new RequestError('Game not found', 404);
    return game;
  }
  function gameMetaFor(
    gameId: string,
    account: Account,
  ): { game: Omit<Game, 'history'>; historyLength: number; live?: Game } {
    if (!isGameId(gameId)) throw new RequestError('Game not found', 404);
    const live = liveGames.get(gameId);
    if (live) {
      if (!canView(live, account)) throw new RequestError('Game not found', 404);
      return { game: live, historyLength: live.history.length, live };
    }
    const meta = store.getGameMeta(gameId);
    if (!meta || !canView(meta.game, account)) throw new RequestError('Game not found', 404);
    return meta;
  }
  /** Link embeds are for whoever has the link, so they show only games anyone may open. */
  function linkedGame(gameId: string): Omit<Game, 'history'> | undefined {
    const game = isGameId(gameId) ? (liveGames.get(gameId) ?? store.getGameMeta(gameId)?.game) : undefined;
    return game && isPublic(game) ? game : undefined;
  }
  /** The whole position, as a spectator sees it, with the clocks as they stand right now. */
  function embedScene(game: Omit<Game, 'history'>): Scene {
    const { settings, state, runtime, clocks, clockAt } = game;
    const now = Date.now(),
      busy = running(game);
    // Only visible digits belong in the image key, not heartbeat phase or time to the next tick.
    const display =
      clocks &&
      Object.fromEntries(
        colors.map(c => {
          const { secs, tenth } = clockDisplay(clocks[c], clockAt, now, busy.includes(c));
          return [c, { secs, tenth }];
        }),
      );
    return {
      settings,
      names: playersOf(game),
      state: runtime ? settleFlights(state, settings, kungFuView(runtime).flights) : state,
      clocks: display,
    };
  }
  const defaultScene = showcase();
  const defaultImage = `/embed.png?v=${sceneKey(defaultScene)}`;
  const images = new Map<string, Promise<Buffer>>();
  /** Drawing is quick but runs beside live games, so links that many people see are drawn once. */
  function embedImage(scene: Scene): Promise<Buffer> {
    const k = sceneKey(scene);
    const image = images.get(k) ?? boardImage(scene);
    images.delete(k);
    images.set(k, image);
    if (images.size > 64) images.delete(images.keys().next().value!);
    return image;
  }
  function pageHead(req: IncomingMessage, path: string): string {
    const gameId = /^\/game\/([^/]+)\/*$/.exec(path)?.[1];
    const game = gameId ? linkedGame(gameId) : undefined;
    const info = game && summary(game);
    // Sites keep the image they saw at an address, so each position gets its own.
    const image = info ? `/embed/${info.id}.png?v=${sceneKey(embedScene(game))}` : defaultImage;
    return embedTags(
      { imageAlt: 'A Tak board', ...(info ? gameEmbed(info) : pageEmbed(path.replace(/\/+$/, ''))), image },
      `${isSecure(req) ? 'https' : 'http'}://${req.headers.host ?? 'localhost'}`,
      path,
    );
  }
  function create(input: Input, account: Account, now: number): Game {
    const settings = normalizeSettings(input.settings);
    const local = yesNo(input.local, false, 'local play');
    const visibility = inputVisibility(input, local);
    let invite: string | undefined;
    if (input.opponent !== undefined && input.opponent !== '') {
      if (local) return invalid('Local games do not have invitations');
      const name = byName(text(input.opponent, 24, 'opponent name'));
      invite = store.accountIdByName(name);
      if (!invite) throw new RequestError('Opponent not found', 404);
      if (invite === account.id) return invalid('Choose another account or local play');
    }
    if (input.color !== undefined && input.color !== 'random' && !isColor(input.color)) return invalid('Invalid color');
    const color = isColor(input.color) ? input.color : colors[randomInt(2)];
    let state = initialState(settings);
    if (input.source !== undefined) {
      if (settings.tps) return invalid('Choose either a source game or TPS');
      const source = object(input.source, 'source');
      const meta = gameMetaFor(String(source.id), account);
      if (meta.game.status !== 'finished' && (isFog(meta.game.settings) || meta.game.runtime))
        return invalid('This position is available after the game ends');
      if (typeof source.index !== 'number') return invalid('Invalid history position');
      if (!Number.isInteger(source.index) || source.index < 0 || source.index >= meta.historyLength)
        return invalid('Unknown history position');
      const entry = meta.live ? meta.live.history[source.index] : store.getHistoryEntry(meta.game.id, source.index);
      state = initialFrom(meta.game, entry, settings);
    }
    const game: Game = {
      id: id(),
      seats: local ? { W: account.id, B: account.id } : { [color]: account.id },
      settings,
      status: 'open',
      visibility,
      local,
      invite,
      state,
      history: [{ state, label: 'Start' }],
      created: now,
    };
    if (local) startGame(game, now);
    return game;
  }
  function useActor(game: Game, account: Account, input: Input): Color {
    const role = gameRole(game, account);
    if (role === 'spectator') throw new RequestError('You are not playing in this game', 403);
    if (input.actor !== undefined && !isColor(input.actor)) return invalid('Invalid color');
    const actor = role === 'local' ? (input.actor ?? localActor(game) ?? game.state.turn) : role;
    if (input.actor !== undefined && input.actor !== actor)
      throw new RequestError('Cannot act for the other player', 403);
    return actor;
  }
  function transfer(
    operation: string,
    input: Input,
    token: string,
    account: Account,
    req: IncomingMessage,
    now: number,
  ): unknown {
    store.pruneTransfers(now);
    if (operation === 'start') {
      const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      let code: string;
      do {
        code = Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join('');
      } while (store.hasTransfer(code));
      store.replaceStarterTransfer(token, code, { owner: account.id, starter: token, expires: now + transferLife });
      notify(new Set([account.id]));
      return { code };
    }
    const code = text(input.code, 4, 'transfer code').toUpperCase();
    if (!/^[A-Z0-9]{4}$/.test(code)) return invalid('Invalid transfer code');
    if (operation === 'claim') {
      const peer =
        (req.headers['cf-connecting-ip'] as string | undefined)?.split(',')[0]?.trim() ??
        req.socket.remoteAddress ??
        token;
      for (const [ip, entry] of rate) if (entry.until <= now) rate.delete(ip);
      const entry = rate.get(peer) ?? { count: 0, until: now + 60_000 };
      if (++entry.count > 30) throw new RequestError('Too many attempts; try again later', 429);
      rate.set(peer, entry);
    }
    const t = store.getTransfer(code);
    if (!t) throw new RequestError('Unknown or expired transfer code', 404);
    if (operation === 'claim') {
      if (t.owner === account.id) return invalid('Open the claim on another device or browser');
      if (t.claimant && t.claimant !== token) throw new RequestError('This code has already been claimed', 409);
      store.claimTransfer(code, token);
      notify(new Set([t.owner]));
      return { ok: true };
    }
    if (t.starter !== token || t.owner !== account.id)
      throw new RequestError('Confirm the claim on the device that created the code', 403);
    if (!t.claimant) return invalid('No claim to confirm');
    store.confirmTransfer(code, t.claimant, account.id);
    for (const listener of listeners.values()) {
      if (listener.token === t.claimant) listener.accountId = account.id;
    }
    notify(new Set([account.id]));
    return { ok: true };
  }

  const server = createServer(async (req, res) => {
    const started = performance.now();
    function json(data: unknown, status = 200): void {
      const payload = JSON.stringify(data);
      res.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Server-Timing': `app;dur=${(performance.now() - started).toFixed(1)}`,
      });
      res.end(payload);
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    try {
      let url: URL, path: string;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
        path = decodeURIComponent(url.pathname);
      } catch {
        return invalid('Invalid request path');
      }
      const method = req.method;
      const imagePath = /^\/embed(?:\/([^/]+))?\.png$/.exec(path);
      if (imagePath && (method === 'GET' || method === 'HEAD')) {
        const game = imagePath[1] ? linkedGame(imagePath[1]) : undefined;
        if (imagePath[1] && !game) throw new RequestError('Not found', 404);
        const image = await embedImage(game ? embedScene(game) : defaultScene);
        res.writeHead(200, {
          'Content-Type': mime['.png'],
          'Cache-Control': 'public, max-age=300',
          'Content-Length': image.length,
        });
        res.end(method === 'HEAD' ? undefined : image);
        return;
      }
      if (path === '/api') throw new RequestError('Not found', 404);
      if (!path.startsWith('/api/')) {
        staticFile(req, res, path, () => pageHead(req, path));
        return;
      }
      // Keep latency probes independent of sessions, database reads and game ticks.
      if (method === 'GET' && path === '/api/ping') {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (method !== 'GET') checkOrigin(req);
      const input = method === 'POST' || method === 'PATCH' ? await body(req) : {};
      const now = Date.now();
      tick(now);
      const { account, token } = accountFor(req, res);
      if (method === 'GET' && path === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
          Connection: 'keep-alive',
        });
        res.write('retry: 1000\n\nevent: update\ndata: {}\n\n');
        listeners.set(res, { token, accountId: account.id });
        const heartbeat = setInterval(() => {
          if (res.writableLength < 8192) res.write(': ping\n\n');
        }, 15000);
        heartbeat.unref();
        res.on('close', () => {
          clearInterval(heartbeat);
          listeners.delete(res);
        });
        return;
      }
      if (method === 'GET' && path === '/api/bootstrap') {
        const includeFinished = url.searchParams.get('finished') !== '0';
        const open = store.listOpen(account.id).map(g => summaryFromRow(g, account));
        const active = store.listLive(account.id).map(g => summaryFromRow(g, account));
        const finished = includeFinished ? store.listFinished(account.id).map(g => summaryFromRow(g, account)) : [];
        json({ account: accountView(account, token), open, active, finished });
        return;
      }
      if (method === 'GET' && path === '/api/history') {
        const rawLimit = Number(url.searchParams.get('limit') ?? 50);
        const rawOffset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(200, rawLimit) : 50;
        const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0;
        const mine = url.searchParams.get('mine') === '1' || url.searchParams.get('mine') === 'true';
        const q = (url.searchParams.get('q') ?? '').slice(0, 64);
        const page = store.queryFinished(account.id, { limit, offset, mine, query: q });
        json({
          games: page.games.map(g => summaryFromRow(g, account)),
          total: page.total,
          hasMore: page.hasMore,
        });
        return;
      }
      if (method === 'PATCH' && path === '/api/account') {
        const name = input.name === undefined ? account.name : text(input.name, 24, 'name');
        if (byName(name) !== byName(account.name) && store.accountIdByName(byName(name), account.id) !== undefined) {
          throw new RequestError('This name is taken', 409);
        }
        const prefs =
          input.prefs === undefined ? account.prefs : { ...account.prefs, ...object(input.prefs, 'preferences') };
        let presets = account.presets;
        if (input.presets !== undefined) {
          if (!Array.isArray(input.presets) || input.presets.length > 50) return invalid('Invalid presets');
          presets = input.presets.map(value => {
            const p = object(value, 'preset');
            return { name: text(p.name, 40, 'preset name'), settings: normalizeSettings(p.settings) };
          });
          if (new Set(presets.map(p => byName(p.name))).size !== presets.length)
            return invalid('Preset names must be unique');
        }
        const renamed = name !== account.name;
        const setup = input.setup === undefined ? account.setup : inputSetup(input.setup);
        Object.assign(account, { name, prefs, presets, setup });
        store.updateAccount(account);
        notify(renamed ? undefined : new Set([account.id]));
        json(accountView(account, token));
        return;
      }
      const transferPath = /^\/api\/transfer\/(start|claim|confirm)$/.exec(path);
      if (method === 'POST' && transferPath) {
        json(transfer(transferPath[1], input, token, account, req, now));
        return;
      }
      if (method === 'POST' && path === '/api/games') {
        const game = create(input, account, now);
        store.insertGame(game);
        reschedule(game);
        notify(gameAudience(game));
        json({ id: game.id }, 201);
        return;
      }
      const gamePath = /^\/api\/games\/([^/]+)(?:\/(join|action|cancel|resign|undo))?$/.exec(path);
      if (gamePath) {
        const actionPath = gamePath[2];
        if (method === 'DELETE' && !actionPath) {
          const { game } = gameMetaFor(gamePath[1], account);
          // An open room can be withdrawn by its creator until somebody joins.
          if (gameRole(game, account) === 'spectator')
            throw new RequestError('Only the creator can remove this room', 403);
          if (game.status !== 'open') throw new RequestError('Only open rooms can be removed', 409);
          const audience = gameAudience(game);
          store.deleteGame(game.id);
          notify(audience, [game.id]);
          json({ ok: true });
          return;
        }
        const game = gameFor(gamePath[1], account);
        if (method === 'GET' && !actionPath) {
          json(view(game, account, url.searchParams));
          return;
        }
        if (method === 'POST' && actionPath) {
          if (actionPath === 'join') {
            if (gameRole(game, account) !== 'spectator') {
              json({ id: game.id });
              return;
            }
            if (game.status !== 'open') throw new RequestError('Game is not open', 409);
            const seat = colors.find(c => !game.seats[c]);
            if (!seat) throw new RequestError('Room is full', 409);
            const wasPublic = isPublic(game);
            const update = beforeUpdate(game);
            game.seats[seat] = account.id;
            startGame(game, now);
            store.updateGame(update);
            reschedule(game);
            // Everyone who could see the open room needs to remove it from the lobby.
            notify(wasPublic ? undefined : gameAudience(game), [game.id]);
            json({ id: game.id });
            return;
          }
          if (game.status !== 'live') throw new RequestError('Game is not live', 409);
          // At a clock deadline, the clock is authoritative even before the timer callback.
          if (clockExpiry(game) <= now) {
            const update = beforeUpdate(game);
            gameTick(game, now, true);
            store.updateGame(update);
            reschedule(game);
            notify(gameAudience(game), [game.id]);
            throw new RequestError('Time has expired', 409);
          }
          const actor = useActor(game, account, input);
          const pieAt = game.pieAt;
          let audience = gameAudience(game);
          const update = beforeUpdate(game);
          if (actionPath === 'resign') adjudicate(game, opposite(actor), 'resignation', now);
          else if (actionPath === 'undo') {
            if (!handleUndo(game, actor, input, now)) audience = new Set(Object.values(game.seats));
          } else if (actionPath === 'cancel') {
            if (!game.runtime) return invalid('Only queued real time moves can be canceled');
            // A move that already started cannot be taken back; then there is nothing to do.
            if (!cancelKungFu(game.runtime, game.settings, inputAction(input.action), actor)) {
              json({ id: game.id });
              return;
            }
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
              if (
                game.bans![actor].some(
                  a => actionId(a, game.settings, actor) === actionId(action, game.settings, actor),
                )
              )
                return invalid('Action was banned by a conflict');
              validateMove(game.state, game.settings, action, actor, true);
              updateClock(game, now);
              game.choices[actor] = action;
              if (game.choices.W && game.choices.B) resolveRound(game);
              else audience = new Set([account.id]);
            } else {
              const next = validateMove(game.state, game.settings, action, actor);
              updateClock(game, now);
              const undo = checkpoint(game);
              delete game.undoRequest;
              game.state = next;
              if (action.type === 'pie') {
                [game.seats.W, game.seats.B] = [game.seats.B, game.seats.W];
                game.pieAt = game.history.length;
                if (game.clocks) [game.clocks.W, game.clocks.B] = [game.clocks.B, game.clocks.W];
              } else increment(game, actor);
              endGame(game);
              record(game, { action, actor, undo });
            }
          }
          store.updateGame(update);
          reschedule(game);
          // Review games become public at finish, so use the new audience for that update.
          const stillLive = game.status === 'live';
          notify(stillLive ? audience : gameAudience(game), [game.id], stillLive && game.pieAt === pieAt);
          json({ id: game.id });
          return;
        }
      }
      throw new RequestError('Not found', 404);
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof RequestError) json({ error: error.message }, error.status);
      else if (error instanceof Error && !('code' in error)) json({ error: error.message }, 400);
      else {
        console.error(error);
        json({ error: 'Server error' }, 500);
      }
    }
  });
  server.requestTimeout = 30_000;
  server.on('close', () => {
    closed = true;
    clearTimeout(timer);
    store.close();
  });
  for (const game of store.loadLiveGames()) track(game);
  schedule();
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? process.env.PASEO_PORT ?? 7414);
  const host = process.env.HOST || '127.0.0.1';
  const server = createApp();
  server.listen(port, host, () => {
    const address = server.address();
    console.log(`Variantak listening on ${host}:${typeof address === 'object' ? address?.port : address}`);
  });
}
