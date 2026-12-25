export type Color = 'W' | 'B';
export type Kind = 'F' | 'S' | 'C';
export type FogMode = 'off' | 'on' | 'free';
export type Piece = { color: Color; kind: Kind };
export type Pos = { x: number; y: number };
export type Side = {
  stones: number;
  caps: number;
  base: number;
  increment: number;
  placementMs: number;
  movementMs: number;
  travelMs: number;
  carry: number;
  walls: boolean;
  placeOnOwnStacks: 'off' | 'any' | 'flat-or-cap' | 'flat';
  road: 'on' | 'crossroads' | 'off';
  fill: boolean;
  flatOut: boolean;
  torus: boolean;
  snak: 'off' | 'full' | 'snake' | 'unique' | 'stutterstep';
  duck: boolean;
  void: 'off' | 'return' | 'remove';
  voidCaps: boolean;
  fog: FogMode;
};
export type Settings = {
  size: number;
  holes: string[];
  komi: number;
  opening: 'swap' | 'none' | 'double' | 'danish' | 'noedge' | 'pie';
  sides: Record<Color, Side>;
  order: 'alternating' | 'doubled' | 'thue-morse' | 'simultak' | 'kung-fu';
  tps: string;
};
export type Drop = { at: Pos; count: number };
export type Action = (
  | { type: 'place'; at: Pos; kind: Kind }
  | { type: 'spread'; from: Pos; drops: Drop[] }
  | { type: 'pie' }
  | { type: 'pass' }
) & { duck?: Pos };
export type Reserves = Record<Color, { stones: number; caps: number }>;
export type State = {
  board: Record<string, Piece[]>;
  /** Absent while fog withholds the counts from this viewer; nothing may assume a number. */
  reserves?: Reserves;
  ply: number;
  turn: Color;
  duck?: Pos;
  /** Who moved the duck last; in fog they still know where it is. */
  duckBy?: Color;
  result?: { winner: Color | null; reason: string };
  last: Pos[];
  /** Players who still owe their opening placement. */
  swap?: Color[];
};
export type FlightView = {
  actor: Color;
  from: Pos;
  to: Pos;
  depart: number;
  arrive: number;
  pieces: Piece[];
};
export type SpreadView = {
  id: number;
  from: Pos;
  drops: Drop[];
  to?: Pos;
  carry: number;
};
export type ApplyOptions = {
  ignoreTurn?: boolean;
  deferEnd?: boolean;
  deferTurn?: boolean;
  skipDuck?: boolean;
  strictFog?: boolean;
  /** Visible squares for fogged spreads: any playable square outside it is known to be blocked. */
  visible?: Set<string>;
};

const COLORS = ['W', 'B'] as const;
const DIRS = [
  { x: 1, y: 0 },
  { x: -1, y: 0 },
  { x: 0, y: 1 },
  { x: 0, y: -1 },
];

export const key = (p: Pos): string => `${p.x},${p.y}`;
export const coord = (p: Pos): string => `${String.fromCharCode(97 + p.x)}${p.y + 1}`;
export const opposite = (color: Color): Color => (color === 'W' ? 'B' : 'W');

function fromKey(k: string): Pos {
  const [x, y] = k.split(',').map(Number);
  return { x, y };
}

function onBoard(p: Pos, size: number): boolean {
  return p.x >= 0 && p.x < size && p.y >= 0 && p.y < size;
}

/** The void is one square deep: a spread may leave the board, but not travel away from it. */
export function inVoidRing(p: Pos, size: number): boolean {
  return p.x >= -1 && p.x <= size && p.y >= -1 && p.y <= size;
}

function wrap(p: Pos, size: number): Pos {
  const mod = (n: number) => ((n % size) + size) % size;
  return { x: mod(p.x), y: mod(p.y) };
}

function at(p: Pos, settings: Settings, actor: Color): Pos {
  if (!p || !Number.isSafeInteger(p.x) || !Number.isSafeInteger(p.y)) {
    throw new Error('Invalid square');
  }
  return settings.sides[actor].torus ? wrap(p, settings.size) : { x: p.x, y: p.y };
}

function playable(p: Pos, settings: Settings): boolean {
  return onBoard(p, settings.size) && !settings.holes.includes(key(p));
}

function* squares(settings: Settings): Generator<Pos> {
  for (let y = 0; y < settings.size; y++) {
    for (let x = 0; x < settings.size; x++) {
      const p = { x, y };
      if (!settings.holes.includes(key(p))) yield p;
    }
  }
}

function top(stack: Piece[] | undefined): Piece | undefined {
  return stack?.[stack.length - 1];
}

/** Control and placement permissions follow the actor, even in swap. */
export function canPlaceOnStack(top: Piece, kind: Kind, actor: Color, settings: Settings): boolean {
  const mode = settings.sides[actor].placeOnOwnStacks;
  if (mode === 'off' || (mode === 'flat' && kind !== 'F') || (mode === 'flat-or-cap' && kind === 'S')) return false;
  return top.color === actor && (top.kind === 'F' || (top.kind === 'S' && kind === 'C'));
}

/** Append a legal hand, flattening the wall it covers without mutating the original stack. */
function coverStack(stack: Piece[], pieces: Piece[]): Piece[] {
  const target = top(stack);
  return target?.kind === 'S' ? [...stack.slice(0, -1), { ...target, kind: 'F' }, ...pieces] : [...stack, ...pieces];
}

export function defaultSettings(size = 5): Settings {
  if (!Number.isInteger(size) || size < 3 || size > 9) throw new Error('Invalid board size');
  const side: Side = {
    stones: [10, 15, 21, 30, 40, 50, 60][size - 3],
    caps: size < 5 ? 0 : size < 7 ? 1 : size < 9 ? 2 : 3,
    base: 300,
    increment: 5,
    placementMs: 8000,
    movementMs: 12000,
    travelMs: 1000,
    carry: size,
    walls: true,
    placeOnOwnStacks: 'off',
    road: 'on',
    fill: true,
    flatOut: true,
    torus: false,
    snak: 'off',
    duck: false,
    void: 'off',
    voidCaps: false,
    fog: 'off',
  };
  return {
    size,
    holes: [],
    komi: 0,
    opening: 'swap',
    sides: { W: { ...side }, B: { ...side } },
    order: 'alternating',
    tps: '',
  };
}

function obj(value: unknown, field: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${field}`);
  }
  return value as Record<string, unknown>;
}

function num(value: unknown, fallback: number, field: string, min: number, max: number, integer = true): number {
  if (value === undefined) return fallback;
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < min ||
    value > max ||
    (integer && !Number.isSafeInteger(value))
  )
    throw new Error(`Invalid ${field}`);
  return value;
}

function bool(value: unknown, fallback: boolean, field: string): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw new Error(`Invalid ${field}`);
  return value;
}

function choice<T extends string>(value: unknown, fallback: T, values: readonly T[], field: string): T {
  if (value === undefined) return fallback;
  if (!values.some(candidate => candidate === value)) throw new Error(`Invalid ${field}`);
  return value as T;
}

/** Saved games and presets may still have the original checkbox value. */
export function normalizeStackPlacement(value: unknown): Side['placeOnOwnStacks'] {
  if (typeof value === 'boolean') return value ? 'any' : 'off';
  return choice(value, 'off', ['off', 'any', 'flat-or-cap', 'flat'], 'place on own stacks');
}

/** Saved games and presets may still have the original fog checkbox value. */
export function normalizeFog(value: unknown, fallback: FogMode = 'off'): FogMode {
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  return choice(value, fallback, ['off', 'on', 'free'], 'fog');
}

export function normalizeSettings(input: unknown): Settings {
  const raw = obj(input, 'settings');
  const settings = defaultSettings(num(raw.size, 5, 'size', 3, 9));
  const max = Number.MAX_SAFE_INTEGER;
  settings.komi = num(raw.komi, 0, 'komi', -max / 2, max / 2, false);
  if (!Number.isSafeInteger(2 * settings.komi)) throw new Error('Komi must be an integer or half-integer');
  const torus = bool(raw.torus, false, 'torus');
  const placementMs = num(raw.placementMs, settings.sides.W.placementMs, 'placement cooldown', 0, max);
  const movementMs = num(raw.movementMs, settings.sides.W.movementMs, 'movement cooldown', 0, max);
  const travelMs = num(raw.travelMs, settings.sides.W.travelMs, 'travel time', 1, max);
  settings.order = choice(
    raw.order,
    settings.order,
    ['alternating', 'doubled', 'thue-morse', 'simultak', 'kung-fu'],
    'order',
  );
  const turnless = settings.order === 'simultak' || settings.order === 'kung-fu';
  settings.opening = choice(
    raw.opening,
    turnless ? 'none' : settings.opening,
    ['swap', 'none', 'double', 'danish', 'noedge', 'pie'],
    'opening',
  );
  if (turnless && settings.opening !== 'none' && settings.opening !== 'swap') {
    throw new Error('This turn order allows only the swap opening or none');
  }

  if (raw.holes !== undefined) {
    if (!Array.isArray(raw.holes)) throw new Error('Invalid holes');
    const holes = new Set<string>();
    for (const hole of raw.holes) {
      if (typeof hole !== 'string') throw new Error('Invalid hole');
      const name = hole.trim().toLowerCase();
      const p = /^[a-i][1-9]$/.test(name)
        ? { x: name.charCodeAt(0) - 97, y: Number(name[1]) - 1 }
        : /^\d+,\d+$/.test(name)
          ? fromKey(name)
          : undefined;
      if (!p || !onBoard(p, settings.size)) throw new Error(`Invalid hole: ${hole}`);
      holes.add(key(p));
    }
    if (holes.size === settings.size ** 2) throw new Error('The board must have a playable square');
    settings.holes = [...holes];
  }

  const sides = obj(raw.sides, 'sides');
  for (const color of COLORS) {
    const s = settings.sides[color];
    const given = obj(sides[color], `${color} side`);
    s.stones = num(given.stones, s.stones, 'stones', 0, max);
    s.caps = num(given.caps, s.caps, 'caps', 0, max);
    s.base = num(given.base, s.base, 'base time', 0, max / 1000, false);
    s.increment = num(given.increment, s.increment, 'increment', 0, max / 1000, false);
    s.placementMs = num(given.placementMs, placementMs, 'placement cooldown', 0, max);
    s.movementMs = num(given.movementMs, movementMs, 'movement cooldown', 0, max);
    s.travelMs = num(given.travelMs, travelMs, 'travel time', 1, max);
    s.carry = num(given.carry, s.carry, 'carry limit', 1, 9);
    s.walls = bool(given.walls, s.walls, 'walls');
    s.placeOnOwnStacks = normalizeStackPlacement(given.placeOnOwnStacks);
    s.road = choice(given.road, s.road, ['on', 'crossroads', 'off'], 'roads');
    s.fill = bool(given.fill, s.fill, 'board fill');
    s.flatOut = bool(given.flatOut, s.flatOut, 'flat out');
    s.torus = bool(given.torus, torus, 'torus');
    s.snak = choice(given.snak, s.snak, ['off', 'full', 'snake', 'unique', 'stutterstep'], 'snak');
    s.duck = bool(given.duck, s.duck, 'duck');
    s.void = choice(given.void, s.void, ['off', 'return', 'remove'], 'void');
    s.voidCaps = bool(given.voidCaps, s.voidCaps, 'void caps');
    s.fog = normalizeFog(given.fog, s.fog);
  }

  if (raw.tps !== undefined) {
    if (typeof raw.tps !== 'string') throw new Error('Invalid TPS');
    settings.tps = raw.tps.trim();
    if (settings.tps) parseTPS(settings.tps, settings);
  }
  return settings;
}

function emptyState(settings: Settings): State {
  const { W, B } = settings.sides;
  return {
    board: {},
    reserves: { W: { stones: W.stones, caps: W.caps }, B: { stones: B.stones, caps: B.caps } },
    ply: 0,
    turn: 'W',
    last: [],
  };
}

function tpsBody(tps: string): string {
  return tps
    .trim()
    .replace(/^\[TPS\s+"([^"]*)"\s*\]$/i, '$1')
    .trim();
}

/** Width of one TPS cell: an empty run, a stack, or the duck. */
function tpsCellSpan(cell: string): number | undefined {
  const value = cell.toUpperCase();
  if (/^X(?:[1-9])?$/.test(value)) return value.length === 1 ? 1 : Number(value[1]);
  if (value === 'D' || /^[12]+[SC]?$/.test(value)) return 1;
  return undefined;
}

/** Square board size implied by a TPS diagram, from 3 to 9. Incomplete or non-square text has none. */
export function tpsBoardSize(tps: string): number | undefined {
  const diagram = tpsBody(tps).split(/\s+/)[0] ?? '';
  if (!diagram) return undefined;
  const rows = diagram.split('/');
  const size = rows.length;
  if (size < 3 || size > 9) return undefined;
  for (const row of rows) {
    let width = 0;
    for (const cell of row.split(',')) {
      const span = tpsCellSpan(cell);
      if (span === undefined) return undefined;
      width += span;
      if (width > size) return undefined;
    }
    if (width !== size) return undefined;
  }
  return size;
}

export function parseTPS(tps: string, settings: Settings): State {
  const text = tpsBody(tps);
  const [diagram, player, move, ...extra] = text.split(/\s+/);
  const moveNumber = Number(move);
  if (
    extra.length ||
    (player !== '1' && player !== '2') ||
    !/^\d+$/.test(move ?? '') ||
    moveNumber < 1 ||
    moveNumber > Number.MAX_SAFE_INTEGER / 2
  )
    throw new Error('Invalid TPS turn');
  const rows = diagram.split('/');
  if (rows.length !== settings.size) throw new Error('TPS does not match the board size');
  const state = emptyState(settings);
  const reserves = state.reserves!;
  state.turn = player === '1' ? 'W' : 'B';
  state.ply = 2 * (moveNumber - 1) + (player === '2' ? 1 : 0);
  for (const [rowIndex, row] of rows.entries()) {
    let x = 0;
    const y = settings.size - 1 - rowIndex;
    for (const rawCell of row.split(',')) {
      const cell = rawCell.toUpperCase();
      if (/^X(?:[1-9])?$/.test(cell)) {
        x += cell.length === 1 ? 1 : Number(cell[1]);
        if (x > settings.size) throw new Error('Invalid TPS row width');
        continue;
      }
      const p = { x, y };
      if (!playable(p, settings)) throw new Error('TPS piece or duck on an invalid square');
      if (cell === 'D') {
        if (state.duck) throw new Error('TPS contains more than one duck');
        state.duck = p;
      } else {
        if (!/^[12]+[SC]?$/.test(cell)) throw new Error('Invalid TPS stack');
        const suffix = cell[cell.length - 1];
        const kind = suffix === 'S' || suffix === 'C' ? suffix : 'F';
        const digits = kind === 'F' ? cell : cell.slice(0, -1);
        const stack: Piece[] = [];
        for (let i = 0; i < digits.length; i++) {
          const piece: Piece = { color: digits[i] === '1' ? 'W' : 'B', kind: i === digits.length - 1 ? kind : 'F' };
          const stock = piece.kind === 'C' ? 'caps' : 'stones';
          if (--reserves[piece.color][stock] < 0) throw new Error('TPS exceeds the starting reserves');
          stack.push(piece);
        }
        state.board[key(p)] = stack;
      }
      x++;
    }
    if (x !== settings.size) throw new Error('Invalid TPS row width');
  }
  return state;
}

/** Put airborne kung-fu stacks down on their reserved squares in arrival and priority order. */
export function settleFlights(
  state: State,
  settings: Settings,
  flights: readonly Pick<FlightView, 'actor' | 'to' | 'arrive' | 'pieces'>[] = [],
): State {
  if (!flights.length) return state;
  const ordered = [...flights].sort(
    (a, b) => a.arrive - b.arrive || (a.actor === b.actor ? 0 : a.actor === 'W' ? -1 : 1),
  );
  let next = state;
  for (const flight of ordered) {
    const k = key(flight.to);
    if (!playable(flight.to, settings)) {
      // A fogged view carries no counts for the returning pieces to go back into.
      if (settings.sides[flight.actor].void !== 'return' || !next.reserves) continue;
      const reserves = { W: { ...next.reserves.W }, B: { ...next.reserves.B } };
      for (const piece of flight.pieces) reserves[piece.color][piece.kind === 'C' ? 'caps' : 'stones']++;
      next = { ...next, reserves };
      continue;
    }
    next = { ...next, board: { ...next.board, [k]: coverStack(next.board[k] ?? [], flight.pieces) } };
  }
  return next;
}

export function formatTPS(state: State, settings: Settings, flights?: readonly FlightView[]): string {
  const settled = flights?.length ? settleFlights(state, settings, flights) : state;
  const rows: string[] = [];
  for (let y = settings.size - 1; y >= 0; y--) {
    const cells: string[] = [];
    let empty = 0;
    const flush = () => {
      if (!empty) return;
      cells.push(empty === 1 ? 'x' : `x${empty}`);
      empty = 0;
    };
    for (let x = 0; x < settings.size; x++) {
      const k = `${x},${y}`;
      if (settled.duck && settled.duck.x === x && settled.duck.y === y) {
        flush();
        cells.push('D');
      } else if (settled.board[k]?.length) {
        flush();
        const stack = settled.board[k];
        const head = stack[stack.length - 1].kind;
        cells.push(stack.map(p => (p.color === 'W' ? '1' : '2')).join('') + (head === 'F' ? '' : head));
      } else {
        empty++;
      }
    }
    flush();
    rows.push(cells.join(','));
  }
  const turnless = settings.order === 'simultak' || settings.order === 'kung-fu';
  const turn: Color =
    turnless && settled.ply === 1 && settled.swap?.length === 1 && settled.swap[0] === 'B' ? 'B' : settled.turn;
  let move = Math.max(1, Math.floor(settled.ply / 2) + 1);
  if (move === 1) {
    if (turn === 'W' && settled.ply > 0 && !settled.swap?.includes('W')) move = 2;
    else if (
      turn === 'B' &&
      !settled.swap?.includes('B') &&
      (settings.opening === 'swap' || settings.opening === 'double' || settings.opening === 'noedge')
    )
      move = 2;
  }
  return `${rows.join('/')} ${turn === 'W' ? 1 : 2} ${move}`;
}

export function initialState(settings: Settings): State {
  return withOpeningDebt(settings.tps.trim() ? parseTPS(settings.tps, settings) : emptyState(settings), settings);
}

/** Opening placements are tracked per player so failed fog probes cannot skip them. */
export function withOpeningDebt(state: State, settings: Settings): State {
  const { swap: _, ...rest } = state;
  if (state.ply > 1) return rest;
  if (settings.opening === 'danish') return state.ply === 0 ? { ...rest, swap: ['W'] } : rest;
  if (settings.opening === 'swap' || settings.opening === 'double' || settings.opening === 'noedge') {
    return { ...rest, swap: state.ply ? ['B'] : ['W', 'B'] };
  }
  return rest;
}

export function settleSwap(state: State, actor: Color): State {
  if (!state.swap?.includes(actor)) return state;
  const { swap, ...rest } = state;
  const owed = swap.filter(color => color !== actor);
  return owed.length ? { ...rest, swap: owed } : rest;
}

/** Whether this player's next placement is the opening flat of the opponent's color. */
export function swapPending(state: State, settings: Settings, actor: Color): boolean {
  const { opening, order } = settings;
  if (opening !== 'swap' && opening !== 'double' && opening !== 'noedge') return false;
  if (state.swap !== undefined) {
    if (!state.swap.includes(actor)) return false;
    // Without stones to hand over (e.g. opponent spent theirs in kung-fu or after a failed probe), start with your own.
    const need = opening === 'double' && actor === 'W' ? 2 : 1;
    // A fogged view carries no counts, so the opening is still offered; the real state refuses an empty reserve.
    const stock = state.reserves?.[opposite(actor)];
    if ((order === 'kung-fu' || !state.swap.includes(opposite(actor))) && stock && stock.stones < need) return false;
    return true;
  }
  if (order === 'kung-fu') return false;
  if (order === 'simultak') return state.ply === 0 || (state.ply === 1 && actor === 'B');
  return state.ply < 2;
}

type ScheduledOrder = Exclude<Settings['order'], 'simultak' | 'kung-fu'>;

function orderedColor(ply: number, order: ScheduledOrder): Color {
  if (order === 'doubled') return ply % 4 === 1 || ply % 4 === 2 ? 'B' : 'W';
  if (order === 'thue-morse') {
    let odd = false;
    for (let n = ply; n > 0; n = Math.floor(n / 2)) if (n % 2) odd = !odd;
    return odd ? 'B' : 'W';
  }
  return ply % 2 ? 'B' : 'W';
}

/** The actor at a scheduled offset, relative to the actual turn (a TPS can invert the colors). */
export function scheduledTurn(ply: number, actor: Color, order: ScheduledOrder, offset: number): Color {
  return orderedColor(ply, order) === orderedColor(ply + offset, order) ? actor : opposite(actor);
}

function nextTurn(state: State, settings: Settings, actor: Color, options: ApplyOptions): Color {
  const { order } = settings;
  if (options.deferTurn || order === 'simultak' || order === 'kung-fu') return state.turn;
  return scheduledTurn(state.ply, actor, order, 1);
}

function sandwich(state: State, settings: Settings, actor: Color): boolean {
  if (settings.opening !== 'danish' || actor !== 'W') return false;
  return state.swap !== undefined ? state.swap.includes('W') : state.ply === 0;
}

/** Whether this player's next action has to be the placement of a flat. */
export function forcedPlacement(state: State, settings: Settings, actor: Color): boolean {
  return swapPending(state, settings, actor) || sandwich(state, settings, actor);
}

function canPie(state: State, settings: Settings, actor: Color): boolean {
  return settings.opening === 'pie' && state.ply === 1 && actor === 'B' && state.turn === 'B' && state.last.length > 0;
}

function copyReserves(reserves: Reserves): Reserves {
  return { W: { ...reserves.W }, B: { ...reserves.B } };
}

function duckAt(state: State, p: Pos): boolean {
  return state.duck !== undefined && key(state.duck) === key(p);
}

/** Whether a player knows where the duck is: in fog only if they see its square or put it there. */
export function duckKnown(
  state: State,
  settings: Settings,
  color: Color,
  visible = visibleSquares(state, settings, color),
): boolean {
  return !!state.duck && (visible.has(key(state.duck)) || state.duckBy === color);
}

export function needsDuck(state: State, settings: Settings, actor: Color, type: Action['type']): boolean {
  const { order } = settings;
  if (!settings.sides[actor].duck) return false;
  // Use the scheduled handoff even in previews, where turn advancement is deferred.
  if ((order === 'doubled' || order === 'thue-morse') && scheduledTurn(state.ply, actor, order, 1) === actor)
    return false;
  return type === 'place' || (type === 'spread' && order !== 'kung-fu');
}

function* duckTargets(state: State, settings: Settings): Generator<Pos> {
  for (const p of squares(settings)) {
    if (!duckAt(state, p) && !state.board[key(p)]?.length) yield p;
  }
}

/** The pieces one placement puts down, including the colours an opening borrows. */
export function placementPieces(state: State, settings: Settings, actor: Color, kind: Kind): Piece[] {
  const whiteOpening = actor === 'W' && swapPending(state, settings, 'W');
  const color = swapPending(state, settings, actor) ? opposite(actor) : actor;
  const piece = { color, kind };
  return sandwich(state, settings, actor)
    ? [{ color: 'B', kind: 'F' }, piece]
    : whiteOpening && settings.opening === 'double'
      ? [piece, piece]
      : [piece];
}

function placePieces(state: State, settings: Settings, actor: Color, p: Pos, kind: Kind, hiddenDuck = false): Piece[] {
  if (!playable(p, settings) || (!hiddenDuck && duckAt(state, p))) throw new Error('Cannot place on this square');
  if (kind !== 'F' && kind !== 'S' && kind !== 'C') throw new Error('Invalid piece kind');
  if (forcedPlacement(state, settings, actor) && kind !== 'F') throw new Error('The opening requires a flat');
  if (kind === 'S' && !settings.sides[actor].walls) throw new Error('Walls are disabled');
  const whiteOpening = actor === 'W' && swapPending(state, settings, 'W');
  if (
    whiteOpening &&
    settings.opening === 'noedge' &&
    (p.x === 0 || p.y === 0 || p.x === settings.size - 1 || p.y === settings.size - 1)
  ) {
    throw new Error('Opening placement cannot be on an edge');
  }
  const pieces = placementPieces(state, settings, actor, kind);
  // Without counts the placement passes here, so the real state is what wastes the turn.
  const stock = state.reserves && copyReserves(state.reserves);
  if (stock)
    for (const placed of pieces) {
      if (--stock[placed.color][placed.kind === 'C' ? 'caps' : 'stones'] < 0)
        throw new Error('Not enough pieces in reserve');
    }
  return pieces;
}

// The cursor contains only the movable, not-yet-dropped pieces, bottom first.
type Cursor = {
  at: Pos;
  board: State['board'];
  remaining: Piece[];
  lost: Piece[];
  direction: number;
  visited: string[];
};

type SpreadContext = { settings: Settings; side: Side; state: State; visible?: Set<string> };

function startSpread(ctx: SpreadContext, actor: Color, from: Pos, carry: number): Cursor {
  if (forcedPlacement(ctx.state, ctx.settings, actor)) throw new Error('The opening requires placement');
  const k = key(from);
  const stack = ctx.state.board[k];
  if (!playable(from, ctx.settings) || duckAt(ctx.state, from) || !stack || top(stack)?.color !== actor) {
    throw new Error('You do not control the starting stack');
  }
  if (!Number.isSafeInteger(carry) || carry < 1 || carry > ctx.side.carry || carry > stack.length) {
    throw new Error('Invalid carry count');
  }
  const board = { ...ctx.state.board };
  if (carry === stack.length) delete board[k];
  else board[k] = stack.slice(0, -carry);
  return { at: from, board, remaining: stack.slice(-carry), lost: [], direction: -1, visited: [k] };
}

function neighbor(p: Pos, direction: number, size: number, torus: boolean): Pos {
  const dir = DIRS[direction];
  const next = { x: p.x + dir.x, y: p.y + dir.y };
  return torus ? wrap(next, size) : next;
}

function step(ctx: SpreadContext, cursor: Cursor, p: Pos, count: number): Cursor | undefined {
  const { settings, side, state } = ctx;
  if (!Number.isSafeInteger(count) || count < 1 || count > cursor.remaining.length) return;
  const k = key(p);
  const direction = DIRS.findIndex((_, i) => key(neighbor(cursor.at, i, settings.size, side.torus)) === k);
  if (direction < 0 || duckAt(state, p)) return;
  if (side.snak === 'unique' && cursor.visited.includes(k)) return;
  if (cursor.direction >= 0) {
    if (side.snak === 'off' && direction !== cursor.direction) return;
    if (side.snak === 'snake' && direction === (cursor.direction ^ 1)) return;
    if (side.snak === 'stutterstep' && direction >> 1 !== cursor.direction >> 1) return;
  }

  const dropped = cursor.remaining.slice(0, count);
  const remaining = cursor.remaining.slice(count);
  let { board, lost } = cursor;
  if (!playable(p, settings)) {
    if (
      side.void === 'off' ||
      !inVoidRing(p, settings.size) ||
      (!side.voidCaps && dropped.some(piece => piece.kind === 'C'))
    )
      return;
    if (side.void === 'return') lost = [...lost, ...dropped];
  } else {
    if (ctx.visible && !ctx.visible.has(k)) return;
    const stack = board[k] ?? [];
    const target = top(stack);
    if (target?.kind === 'C') return;
    if (target?.kind === 'S' && (count !== 1 || remaining.length !== 0 || dropped[0].kind !== 'C')) return;
    board = { ...board, [k]: coverStack(stack, dropped) };
  }
  return { at: p, board, remaining, lost, direction, visited: [...cursor.visited, k] };
}

function* continuations(ctx: SpreadContext, cursor: Cursor): Generator<{ drop: Drop; next: Cursor }> {
  for (let d = 0; d < DIRS.length; d++) {
    const p = neighbor(cursor.at, d, ctx.settings.size, ctx.side.torus);
    for (let count = 1; count <= cursor.remaining.length; count++) {
      const next = step(ctx, cursor, p, count);
      if (next) yield { drop: { at: p, count }, next };
    }
  }
}

function canComplete(ctx: SpreadContext, cursor: Cursor): boolean {
  if (!cursor.remaining.length) return true;
  for (const { next } of continuations(ctx, cursor)) if (canComplete(ctx, next)) return true;
  return false;
}

function spreadCursor(ctx: SpreadContext, from: Pos, carry: number, drops: Drop[], actor: Color): Cursor {
  let cursor = startSpread(ctx, actor, at(from, ctx.settings, actor), carry);
  for (const drop of drops) {
    const next = step(ctx, cursor, at(drop.at, ctx.settings, actor), drop.count);
    if (!next) throw new Error('Illegal spread drop');
    cursor = next;
  }
  return cursor;
}

/** Validate the pickup and entered drops without requiring a next step. */
export function isLegalSpreadPrefix(
  state: State,
  settings: Settings,
  from: Pos,
  carry: number,
  drops: Drop[],
  actor: Color,
  visible?: Set<string>,
): boolean {
  if (state.result) return false;
  try {
    spreadCursor({ state, settings, side: settings.sides[actor], visible }, from, carry, drops, actor);
    return true;
  } catch {
    return false;
  }
}

/** Drop candidates for an exact pickup and prefix. The duck choice is a separate stage. */
export function legalSpreadSteps(
  state: State,
  settings: Settings,
  from: Pos,
  carry: number,
  drops: Drop[] = [],
  actor: Color = state.turn,
  visible?: Set<string>,
): Drop[] {
  if (state.result) return [];
  const ctx = { state, settings, side: settings.sides[actor], visible };
  try {
    const cursor = spreadCursor(ctx, from, carry, drops, actor);
    return [...continuations(ctx, cursor)].filter(({ next }) => canComplete(ctx, next)).map(({ drop }) => drop);
  } catch {
    return [];
  }
}

export function applyAction(
  state: State,
  settings: Settings,
  action: Action,
  actor: Color = state.turn,
  options: ApplyOptions = {},
): State {
  if (state.result) throw new Error('Game has ended');
  if (actor !== 'W' && actor !== 'B') throw new Error('Invalid player color');
  if (!options.ignoreTurn && settings.order !== 'simultak' && settings.order !== 'kung-fu' && actor !== state.turn) {
    throw new Error('Not your turn');
  }
  if (!action || typeof action !== 'object') throw new Error('Invalid action');
  const turn = nextTurn(state, settings, actor, options);
  let next: State = { ...state, ply: state.ply + 1, turn, last: [] };
  if (action.type === 'pie') {
    if (!canPie(state, settings, actor) || action.duck !== undefined) throw new Error('Cannot invoke pie now');
    // The caller swaps seats. Consuming the offer does not consume Black's board move.
    return { ...state, last: [] };
  }
  const moveDuck = needsDuck(state, settings, actor, action.type);
  // This restriction is public even when a blind placement would forfeit the action.
  if (!options.skipDuck && !moveDuck && action.duck !== undefined)
    throw new Error('Cannot move the duck on this action');
  if (action.type === 'pass') {
    // Exhaustion depends on the round's conflict bans, which are owned by the caller.
    if (settings.order !== 'simultak') throw new Error('Cannot pass');
  } else if (action.type === 'place') {
    const p = at(action.at, settings, actor);
    const k = key(p);
    const fog = settings.sides[actor].fog;
    const hiddenDuck = duckAt(state, p) && fog !== 'off' && !duckKnown(state, settings, actor);
    // Public placement rules fail the same way for a hidden duck and a hidden stack; only once
    // they pass does the blind square reveal that it is occupied.
    const pieces = placePieces(state, settings, actor, p, action.kind, hiddenDuck);
    if (hiddenDuck) {
      if (fog === 'free' || options.strictFog) throw new Error('Square is occupied');
      return next; // A blind probe into the hidden duck, like one into a hidden stack.
    }
    const stack = state.board[k] ?? [];
    const target = top(stack);
    if (target && !canPlaceOnStack(target, action.kind, actor, settings)) {
      if (fog !== 'off' && !visibleSquares(state, settings, actor).has(k)) {
        if (options.strictFog || fog === 'free') throw new Error('Square is occupied');
        return next; // A blind probe lost its turn, but its piece and duck stay where they were.
      }
      throw new Error('Square is occupied');
    }
    next = settleSwap(next, actor);
    next.board = { ...state.board, [k]: coverStack(stack, pieces) };
    if (state.reserves) {
      const reserves = copyReserves(state.reserves);
      for (const piece of pieces) reserves[piece.color][piece.kind === 'C' ? 'caps' : 'stones']--;
      next.reserves = reserves;
    }
  } else if (action.type === 'spread') {
    if (
      !Array.isArray(action.drops) ||
      !action.drops.length ||
      action.drops.length > 9 ||
      !action.drops.every(drop => drop && Number.isSafeInteger(drop.count) && drop.count > 0 && drop.count <= 9)
    ) {
      throw new Error('A spread requires positive drops within the carry limit');
    }
    const carry = action.drops.reduce((sum, drop) => sum + drop.count, 0);
    const ctx = { state, settings, side: settings.sides[actor], visible: options.visible };
    const cursor = spreadCursor(ctx, action.from, carry, action.drops, actor);
    next.board = cursor.board;
    if (cursor.lost.length && state.reserves) {
      const reserves = copyReserves(state.reserves);
      for (const piece of cursor.lost) reserves[piece.color][piece.kind === 'C' ? 'caps' : 'stones']++;
      next.reserves = reserves;
    }
  } else {
    throw new Error('Invalid action');
  }

  if (!options.skipDuck && moveDuck) {
    if (action.duck === undefined) {
      // If the action fills the last playable square, there is nowhere to move the duck.
      if (!duckTargets(next, settings).next().done || !finish(next, settings, actor).result)
        throw new Error('Choose an empty square for the duck');
    } else {
      const p = at(action.duck, settings, actor);
      if (!playable(p, settings) || duckAt(state, p) || next.board[key(p)]?.length) {
        throw new Error('The duck needs a new empty square');
      }
      next.duck = p;
      next.duckBy = actor;
    }
  }
  const footprint = options.skipDuck && action.duck !== undefined ? { ...action, duck: undefined } : action;
  next.last = impacted(footprint, settings, actor)
    .filter(k => playable(fromKey(k), settings))
    .map(fromKey);
  return options.deferEnd ? next : finish(next, settings, actor);
}

export function impacted(action: Action, settings: Settings, actor: Color = 'W'): string[] {
  const positions =
    action.type === 'place'
      ? [action.at]
      : action.type === 'spread'
        ? [action.from, ...action.drops.map(drop => drop.at)]
        : [];
  if (action.duck !== undefined) positions.push(action.duck);
  return [...new Set(positions.map(p => key(at(p, settings, actor))))];
}

export function actionId(action: Action, settings?: Settings, actor: Color = 'W'): string {
  const id = (p: Pos) => key(settings ? at(p, settings, actor) : p);
  const parts: (string | number)[] = [action.type];
  if (action.type === 'place') parts.push(id(action.at), action.kind);
  if (action.type === 'spread') {
    parts.push(id(action.from));
    for (const drop of action.drops) parts.push(id(drop.at), drop.count);
  }
  if (action.duck !== undefined) parts.push('duck', id(action.duck));
  return JSON.stringify(parts);
}

export function flatCount(state: State, settings: Settings): Record<Color, number> {
  const count = { W: 0, B: settings.komi };
  for (const p of squares(settings)) {
    const piece = top(state.board[key(p)]);
    if (piece?.kind === 'F') count[piece.color]++;
  }
  return count;
}

/** Find a spanning component, or a cycle with nonzero translation on a torus. */
export function hasRoad(state: State, settings: Settings, color: Color): boolean {
  const { torus } = settings.sides[color];
  // The map stores a lift of each component into the unwrapped plane.
  const visited = new Map<string, Pos>();
  const roadPiece = (p: Pos) => {
    const piece = top(state.board[key(p)]);
    return piece?.color === color && piece.kind !== 'S';
  };
  for (const start of squares(settings)) {
    const startKey = key(start);
    if (visited.has(startKey) || !roadPiece(start)) continue;
    const queue = [start];
    visited.set(startKey, start);
    let left = false,
      right = false,
      bottom = false,
      topEdge = false;
    for (const p of queue) {
      const lift = visited.get(key(p))!;
      left ||= p.x === 0;
      right ||= p.x === settings.size - 1;
      bottom ||= p.y === 0;
      topEdge ||= p.y === settings.size - 1;
      if (!torus && ((left && right) || (bottom && topEdge))) return true;
      for (let d = 0; d < DIRS.length; d++) {
        const next = neighbor(p, d, settings.size, torus);
        if (!playable(next, settings) || !roadPiece(next)) continue;
        const k = key(next);
        const nextLift = { x: lift.x + DIRS[d].x, y: lift.y + DIRS[d].y };
        const previous = visited.get(k);
        if (!previous) {
          visited.set(k, nextLift);
          queue.push(next);
        } else if (torus && (previous.x !== nextLift.x || previous.y !== nextLift.y)) {
          return true;
        }
      }
    }
  }
  return false;
}

export function finish(state: State, settings: Settings, actor: Color): State {
  if (state.result) return state;
  const other = opposite(actor);
  const road = settings.sides[actor].road;
  if (
    (road !== 'off' && hasRoad(state, settings, actor)) ||
    (road === 'crossroads' && hasRoad(state, settings, other))
  ) {
    return { ...state, result: { winner: actor, reason: 'road' } };
  }
  if (settings.sides[other].road === 'on' && hasRoad(state, settings, other)) {
    return { ...state, result: { winner: other, reason: 'road' } };
  }
  // Fill is a privilege of the mover; exhaustion follows the owner of the reserve.
  // A duck blocks the last vacancy but does not score a flat.
  const full =
    settings.sides[actor].fill && [...squares(settings)].every(p => duckAt(state, p) || state.board[key(p)]?.length);
  const out = COLORS.some(
    color =>
      settings.sides[color].flatOut &&
      !!state.reserves &&
      state.reserves[color].stones === 0 &&
      state.reserves[color].caps === 0,
  );
  if (!full && !out) return state;
  const { W, B } = flatCount(state, settings);
  return { ...state, result: { winner: W > B ? 'W' : B > W ? 'B' : null, reason: full ? 'fill' : 'flat-out' } };
}

export function visibleSquares(state: State, settings: Settings, color: Color): Set<string> {
  const side = settings.sides[color];
  const all = [...squares(settings)];
  if (side.fog === 'off') return new Set(all.map(key));
  const seen = new Set<string>();
  for (const origin of all) {
    const originKey = key(origin);
    const stack = state.board[originKey];
    const head = top(stack);
    if (!stack || head?.color !== color) continue;
    seen.add(originKey);
    const limit = Math.min(stack.length, side.carry);
    if (!limit || forcedPlacement(state, settings, color)) continue;
    // For visibility the shortest route suffices. Before its final drop all
    // carried pieces dropped on that route can be flats (one per square).
    const free = side.snak !== 'off' && side.snak !== 'stutterstep';
    const visited = new Set([originKey]);
    const queue = [{ p: origin, n: 0, dir: -1 }];
    for (const { p, n, dir } of queue) {
      for (let d = 0; d < DIRS.length; d++) {
        if (!free && dir >= 0 && d !== dir) continue;
        const q = neighbor(p, d, settings.size, side.torus);
        const k = key(q);
        if (visited.has(k)) continue;
        if (duckAt(state, q)) {
          seen.add(k);
          continue;
        } // The duck is seen but blocks the way.
        if (playable(q, settings)) {
          const target = top(state.board[k]);
          if (target?.kind === 'C' || (target?.kind === 'S' && head.kind !== 'C')) continue;
          seen.add(k);
          if (target?.kind === 'S') continue; // A crush must be the last drop.
        } else if (side.void === 'off' || !inVoidRing(q, settings.size)) continue;
        visited.add(k);
        if (n + 1 < limit) queue.push({ p: q, n: n + 1, dir: d });
      }
    }
  }
  return seen;
}

function* completedSpreads(ctx: SpreadContext, cursor: Cursor, drops: Drop[] = []): Generator<Drop[]> {
  if (!cursor.remaining.length) {
    yield drops;
    return;
  }
  for (const { drop, next } of continuations(ctx, cursor)) yield* completedSpreads(ctx, next, [...drops, drop]);
}

export function hasLegalAction(state: State, settings: Settings, color: Color, banned: Action[] = []): boolean {
  if (state.result) return false;
  const ids = new Set(banned.map(action => actionId(action, settings, color)));
  const allowed = (action: Action) => !ids.has(actionId(action, settings, color));
  const options = { ignoreTurn: true, deferEnd: true, deferTurn: true, strictFog: true };
  const test = (action: Action): boolean => {
    try {
      if (!needsDuck(state, settings, color, action.type)) {
        if (!allowed(action)) return false;
        applyAction(state, settings, action, color, options);
        return true;
      }
      const moved = applyAction(state, settings, action, color, { ...options, skipDuck: true });
      let hasTarget = false;
      for (const duck of duckTargets(moved, settings)) {
        hasTarget = true;
        if (allowed({ ...action, duck })) return true;
      }
      return !hasTarget && allowed(action) && !!finish(moved, settings, color).result;
    } catch {
      return false;
    }
  };
  if (canPie(state, settings, color) && allowed({ type: 'pie' })) return true;
  for (const p of squares(settings)) {
    if (duckAt(state, p)) continue;
    const target = top(state.board[key(p)]);
    for (const kind of ['F', 'S', 'C'] as const) {
      if (target && !canPlaceOnStack(target, kind, color, settings)) continue;
      if (test({ type: 'place', at: p, kind })) return true;
    }
  }
  if (forcedPlacement(state, settings, color)) return false;
  const ctx = { state, settings, side: settings.sides[color] };
  for (const from of squares(settings)) {
    const stack = state.board[key(from)];
    if (!stack || top(stack)?.color !== color) continue;
    for (let n = 1; n <= Math.min(stack.length, ctx.side.carry); n++) {
      const cursor = startSpread(ctx, color, from, n);
      for (const drops of completedSpreads(ctx, cursor)) if (test({ type: 'spread', from, drops })) return true;
    }
  }
  return false;
}
