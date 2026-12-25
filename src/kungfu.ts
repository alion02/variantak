import type { Action, Color, FlightView, Piece, Pos, Settings, SpreadView, State } from './rules.js';
import {
  actionId,
  applyAction,
  duckKnown,
  finish,
  forcedPlacement,
  key,
  settleFlights,
  visibleSquares,
} from './rules.js';

type Play = Extract<Action, { type: 'place' | 'spread' }>;
type Spread = Extract<Action, { type: 'spread' }>;
/** A queued move; a spread keeps the origin stack it was planned for. */
type Pending = { actor: Color; action: Play; submitted: number; serial: number; stack?: Piece[] };
type Flight = {
  actor: Color;
  from: Pos;
  to: Pos;
  depart: number;
  arrive: number;
  pieces: Piece[];
  serial: number;
  action: Spread;
  landed: number;
};

export type KungFu = {
  startAt: number;
  placements: Partial<Record<Color, number>>;
  squares: Record<string, number>;
  flights: Flight[];
  pending: Pending[];
  serial: number;
};
export type KungFuChange = { state: State; actor: Color; action?: Action; spread?: SpreadView; flights: FlightView[] };
export type KungFuView = Pick<KungFu, 'startAt' | 'placements' | 'squares'> & {
  flights: FlightView[];
  /** The viewer's own queued moves. */
  pending: Pick<Pending, 'actor' | 'action'>[];
};

export function createKungFu(now: number): KungFu {
  return { startAt: now + 3000, placements: {}, squares: {}, flights: [], pending: [], serial: 0 };
}

const order = (a: { actor: Color; serial: number }, b: { actor: Color; serial: number }) =>
  a.actor === b.actor ? a.serial - b.serial : a.actor === 'W' ? -1 : 1;
const arrivalOrder = (a: Flight, b: Flight) => a.arrive - b.arrive || order(a, b);
const playable = (p: Pos, s: Settings) =>
  p.x >= 0 && p.x < s.size && p.y >= 0 && p.y < s.size && !s.holes.includes(key(p));
const normalize = (p: Pos, s: Settings, actor: Color): Pos =>
  s.sides[actor].torus
    ? {
        x: ((p.x % s.size) + s.size) % s.size,
        y: ((p.y % s.size) + s.size) % s.size,
      }
    : p;
const timeAdd = (time: number, delay: number) => Math.min(Number.MAX_SAFE_INTEGER, time + delay);
const options = { ignoreTurn: true, deferEnd: true };

function pendingTime(run: KungFu, cmd: Pending): number {
  const ready = cmd.action.type === 'place' ? run.placements[cmd.actor] : run.squares[key(cmd.action.from)];
  return Math.max(run.startAt, cmd.submitted, ready ?? 0);
}

export function kungFuAt(run: KungFu): number {
  let at = Infinity;
  for (const cmd of run.pending) at = Math.min(at, pendingTime(run, cmd));
  for (const flight of run.flights) at = Math.min(at, flight.arrive);
  return at;
}

function checkSpread(state: State, s: Settings, action: Spread, actor: Color): void {
  const stack = state.board[key(action.from)];
  if (!stack) throw new Error('You do not control the starting stack');
  // Geometry, pickup and void rules are immutable for a flight. The actual
  // board, duck and other reservations are checked separately at each leg.
  applyAction({ ...state, board: { [key(action.from)]: stack }, duck: undefined }, s, action, actor, options);
}

export function submitKungFu(
  run: KungFu,
  state: State,
  settings: Settings,
  input: Action,
  actor: Color,
  now: number,
): void {
  let action: Play;
  if (input.type === 'place') {
    action = {
      ...input,
      at: normalize(input.at, settings, actor),
      duck: input.duck && normalize(input.duck, settings, actor),
    };
    if (!playable(action.at, settings)) throw new Error('Cannot place on this square');
    if (action.kind === 'S' && !settings.sides[actor].walls) throw new Error('Walls are disabled');
    if (action.kind !== 'F' && forcedPlacement(state, settings, actor)) throw new Error('The opening requires a flat');
    if (
      action.duck &&
      (!settings.sides[actor].duck || !playable(action.duck, settings) || key(action.at) === key(action.duck))
    ) {
      throw new Error('The duck needs a new empty square');
    }
  } else if (input.type === 'spread') {
    action = {
      ...input,
      from: normalize(input.from, settings, actor),
      drops: input.drops.map(d => ({ ...d, at: normalize(d.at, settings, actor) })),
    };
    checkSpread(state, settings, action, actor);
  } else throw new Error('Choose a placement or spread');

  // A player may have one placement premove and one spread premove for each origin.
  run.pending = run.pending.filter(
    p =>
      p.actor !== actor ||
      p.action.type !== action.type ||
      (p.action.type === 'spread' && action.type === 'spread' && key(p.action.from) !== key(action.from)),
  );
  const stack = action.type === 'spread' ? state.board[key(action.from)] : undefined;
  run.pending.push({ actor, action, submitted: now, serial: ++run.serial, ...(stack ? { stack } : {}) });
}

const sameStack = (a: Piece[] = [], b: Piece[] = []) =>
  a === b || (a.length === b.length && a.every((piece, i) => piece.color === b[i].color && piece.kind === b[i].kind));

/** A queued spread is withdrawn once its origin stack changes: it was planned for other stones. */
function dropStale(run: KungFu, state: State): void {
  run.pending = run.pending.filter(
    p => p.action.type !== 'spread' || !p.stack || sameStack(p.stack, state.board[key(p.action.from)]),
  );
}

/** Withdraw a queued move that has not started yet. Returns whether one was found. */
export function cancelKungFu(run: KungFu, settings: Settings, action: Action, actor: Color): boolean {
  const id = actionId(action, settings, actor);
  const index = run.pending.findIndex(p => p.actor === actor && actionId(p.action, settings, actor) === id);
  if (index >= 0) run.pending.splice(index, 1);
  return index >= 0;
}

function planned(flight: Flight): Piece[] {
  return flight.pieces.slice(0, flight.action.drops[flight.landed].count);
}

function canDrop(top: Piece['kind'] | undefined, pieces: Piece[], final: boolean): boolean {
  return top !== 'C' && (top !== 'S' || (final && pieces.length === 1 && pieces[0].kind === 'C'));
}

function canReserve(run: KungFu, state: State, s: Settings, next: Flight): boolean {
  const k = key(next.to);
  if (!playable(next.to, s)) return true; // Void compatibility was checked for this exact drop at launch.
  if (state.duck && key(state.duck) === k) return false;
  const reservations = [...run.flights.filter(f => key(f.to) === k), next].sort(arrivalOrder);
  let heads = new Set([state.board[k]?.at(-1)?.kind]);
  for (const flight of reservations) {
    const drop = planned(flight);
    if (![...heads].every(head => canDrop(head, drop, flight.pieces.length === drop.length))) return false;
    // A flight may have to finish on this square if its next reservation fails.
    // Preserve every existing promise even if that fallback drops the whole hand.
    heads = new Set([drop.at(-1)!.kind, flight.pieces.at(-1)!.kind]);
  }
  return true;
}

/** A changed square cools down; an empty one has nothing to move, so it does not. */
function cooldown(run: KungFu, s: Settings, state: State, at: Pos, time: number): void {
  const k = key(at);
  const head = playable(at, s) ? state.board[k]?.at(-1) : undefined;
  if (head) run.squares[k] = timeAdd(time, s.sides[head.color].movementMs);
  else delete run.squares[k];
}

function land(state: State, s: Settings, actor: Color, at: Pos, pieces: Piece[]): State {
  const k = key(at);
  if (!playable(at, s)) {
    if (s.sides[actor].void !== 'return') return state;
    const stock = state.reserves!;
    const reserves = { W: { ...stock.W }, B: { ...stock.B } };
    for (const piece of pieces) reserves[piece.color][piece.kind === 'C' ? 'caps' : 'stones']++;
    return { ...state, reserves };
  }
  const target = state.board[k] ?? [];
  const top = target.at(-1);
  const base = top?.kind === 'S' ? [...target.slice(0, -1), { ...top, kind: 'F' as const }] : target;
  return { ...state, board: { ...state.board, [k]: [...base, ...pieces] } };
}

function flightViews(run: KungFu): FlightView[] {
  return [...run.flights]
    .sort(arrivalOrder)
    .map(({ actor, from, to, depart, arrive, pieces }) => ({ actor, from, to, depart, arrive, pieces }));
}

/**
 * A fogged viewer always sees its own hands, and any other leg that leaves or enters
 * one of its visible squares. Only the current leg is ever published, never the rest of the route.
 */
export function filterFlights(flights: readonly FlightView[], visible?: Set<string>, own?: Color): FlightView[] {
  if (!visible) return [...flights];
  return flights.filter(f => f.actor === own || visible.has(key(f.from)) || visible.has(key(f.to)));
}

/** Whether two published snapshots show the same legs (snapshots keep arrival order). */
export function sameFlights(a: readonly FlightView[] = [], b: readonly FlightView[] = []): boolean {
  return (
    a.length === b.length &&
    a.every(
      (f, i) =>
        f.actor === b[i].actor &&
        f.depart === b[i].depart &&
        f.arrive === b[i].arrive &&
        key(f.from) === key(b[i].from) &&
        key(f.to) === key(b[i].to),
    )
  );
}

function takeoff(
  run: KungFu,
  state: State,
  s: Settings,
  cmd: Pending,
  time: number,
): Omit<KungFuChange, 'flights'> | undefined {
  const { actor, action } = cmd;
  if (action.type === 'place') {
    const fog = s.sides[actor].fog;
    // Fog 'on' is the only mode that turns a hidden outcome into a charged probe.
    const probing = fog !== 'off' && fog !== 'free';
    let next: State;
    let apparent: State | undefined;
    let visible: Set<string> | undefined;
    if (fog === 'free') {
      // Free probing: a hidden failure throws like any illegal move, so the pending
      // command is dropped without charging the placement cooldown or recording an event.
      next = applyAction(state, s, action, actor, options);
    } else if (probing) {
      visible = visibleSquares(state, s, actor);
      const board = Object.fromEntries(Object.entries(state.board).filter(([k]) => visible!.has(k)));
      const duck = duckKnown(state, s, actor, visible) ? state.duck : undefined;
      // Validate public information first, even on an unsuccessful blind probe.
      apparent = applyAction({ ...state, board, duck }, s, action, actor, options);
      try {
        next = applyAction(state, s, action, actor, options);
      } catch {
        next = { ...state, ply: apparent.ply, last: [] };
      }
    } else next = applyAction(state, s, action, actor, options);
    const hit = key(action.at);
    if (next.board !== state.board) {
      const reserved = run.flights.filter(f => key(f.to) === hit);
      const blocked =
        reserved.length > 0 &&
        !canDrop(action.kind, planned(reserved.sort(arrivalOrder)[0]), reserved[0].pieces.length === 1);
      const duckBlocked =
        next.duck !== state.duck && !!next.duck && run.flights.some(f => key(f.to) === key(next.duck!));
      if (blocked || duckBlocked) {
        // Fog hides the reservation that refuses this move, so the attempt is blind:
        // record and charge it exactly like any other failed probe. A rejection on
        // information the player can see stays free, as it does without fog.
        const blind =
          !!apparent && ((blocked && !visible!.has(hit)) || (duckBlocked && !visible!.has(key(next.duck!))));
        if (!apparent || !blind) return;
        next = { ...state, ply: apparent.ply, last: [] };
      } else {
        cooldown(run, s, next, action.at, time);
        if (next.duck !== state.duck) {
          if (state.duck) cooldown(run, s, next, state.duck, time);
          if (next.duck) cooldown(run, s, next, next.duck, time);
        }
      }
    }
    run.placements[actor] = timeAdd(time, s.sides[actor].placementMs);
    return { state: finish(next, s, actor), actor, action };
  }

  const k = key(action.from);
  // Submission already simulated all drops against this exact immutable origin and
  // the game's fixed geometry. Opening debt can change as voided pieces return.
  // Restored premoves have no shared object identity: validate those normally.
  if (!cmd.stack || cmd.stack !== state.board[k] || forcedPlacement(state, s, actor))
    checkSpread(state, s, action, actor);
  const pieces = state.board[k].slice(-action.drops.reduce((n, drop) => n + drop.count, 0));
  const board = { ...state.board };
  const left = board[k].slice(0, -pieces.length);
  if (left.length) board[k] = left;
  else delete board[k];
  const next = { ...state, board, last: [action.from] };
  const to = action.drops[0].at;
  const flight: Flight = {
    actor,
    action,
    serial: cmd.serial,
    from: action.from,
    to,
    depart: time,
    arrive: timeAdd(time, s.sides[actor].travelMs),
    pieces,
    landed: 0,
  };
  if (!canReserve(run, next, s, flight)) return;
  cooldown(run, s, next, action.from, time);
  run.flights.push(flight);
  const ended = finish(next, s, actor);
  return {
    state: ended.result ? { ...ended, ply: state.ply + 1 } : next,
    actor,
    spread: { id: cmd.serial, from: action.from, drops: [], to, carry: pieces.length },
  };
}

function arrive(run: KungFu, state: State, s: Settings, flight: Flight, time: number): Omit<KungFuChange, 'flights'> {
  const { actor, action, to, landed, serial } = flight;
  const carry = action.drops.reduce((n, d) => n + d.count, 0);
  run.flights.splice(run.flights.indexOf(flight), 1);
  const drop = planned(flight);
  let next = land(state, s, actor, to, drop);
  const remaining = flight.pieces.slice(drop.length);
  const last = [action.from, ...action.drops.slice(0, landed + 1).map(d => d.at)].filter(p => playable(p, s));
  if (remaining.length) {
    const nextTo = action.drops[landed + 1].at;
    const leg: Flight = {
      ...flight,
      from: to,
      to: nextTo,
      depart: time,
      arrive: timeAdd(time, s.sides[actor].travelMs),
      pieces: remaining,
      landed: landed + 1,
    };
    if (canReserve(run, next, s, leg)) {
      cooldown(run, s, next, to, time);
      run.flights.push(leg);
      const drops = action.drops.slice(0, landed + 1);
      const ended = finish({ ...next, last }, s, actor);
      return {
        state: ended.result ? { ...ended, ply: state.ply + 1 } : { ...next, last },
        actor,
        spread: { id: serial, from: action.from, drops, to: nextTo, carry },
      };
    }
    next = land(next, s, actor, to, remaining);
  }
  cooldown(run, s, next, to, time);
  const drops = remaining.length
    ? action.drops.slice(0, landed).concat({ at: to, count: flight.pieces.length })
    : action.drops;
  const executed: Spread = remaining.length ? { ...action, drops } : action;
  return {
    state: finish({ ...next, ply: state.ply + 1, last }, s, actor),
    actor,
    action: executed,
    spread: { id: serial, from: action.from, drops, carry },
  };
}

/** Apply one timestamp's due work in player priority order, including arrivals. */
export function runKungFu(run: KungFu, state: State, settings: Settings, time: number): KungFuChange[] {
  const due = [
    ...run.pending
      .filter(cmd => pendingTime(run, cmd) <= time)
      .map(cmd => ({ cmd, actor: cmd.actor, serial: cmd.serial })),
    ...run.flights
      .filter(flight => flight.arrive <= time)
      .map(flight => ({ flight, actor: flight.actor, serial: flight.serial })),
  ].sort(order);
  const events: KungFuChange[] = [];
  const whitePlaced = new Set<string>();
  for (const item of due) {
    if (state.result) break;
    let changed: Omit<KungFuChange, 'flights'> | undefined;
    if ('cmd' in item) {
      const cmd = item.cmd;
      if (!run.pending.includes(cmd)) continue; // Withdrawn by a previous event.
      if (pendingTime(run, cmd) > time) continue; // A previous event reset the square cooldown.
      run.pending.splice(run.pending.indexOf(cmd), 1);
      // Fog normally charges a blind probe. White's higher-priority placement
      // at this same timestamp is an exception: Black never earns a cooldown.
      if (
        cmd.actor === 'B' &&
        cmd.action.type === 'place' &&
        (whitePlaced.has(key(cmd.action.at)) || (cmd.action.duck && whitePlaced.has(key(cmd.action.duck))))
      )
        continue;
      try {
        changed = takeoff(run, state, settings, cmd, time);
      } catch {
        /* An expired premove must not hold the queue or charge a cooldown. */
      }
      if (cmd.actor === 'W' && cmd.action.type === 'place' && changed && changed.state.board !== state.board) {
        whitePlaced.add(key(cmd.action.at));
        if (changed.state.duck && changed.state.duck !== state.duck) whitePlaced.add(key(changed.state.duck));
      }
    } else changed = arrive(run, state, settings, item.flight, time);
    if (changed) {
      state = changed.state;
      events.push({ ...changed, flights: flightViews(run) });
      dropStale(run, state);
    }
  }
  return events;
}

/** If the game ends during flights, put committed pieces down on their reserved squares. */
export function settleKungFu(run: KungFu, state: State, settings: Settings): State {
  state = settleFlights(state, settings, flightViews(run));
  run.flights = [];
  run.pending = [];
  return state;
}

export function kungFuView(
  run: KungFu,
  visible?: Set<string>,
  own?: Color,
  mine: readonly Color[] = own ? [own] : [],
): KungFuView {
  return {
    pending: run.pending.filter(p => mine.includes(p.actor)).map(({ actor, action }) => ({ actor, action })),
    startAt: run.startAt,
    placements: visible ? (own ? { [own]: run.placements[own] } : {}) : run.placements,
    squares: Object.fromEntries(Object.entries(run.squares).filter(([k]) => !visible || visible.has(k))),
    flights: filterFlights(flightViews(run), visible, own),
  };
}
