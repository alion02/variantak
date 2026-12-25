import {
  type Action,
  actionId,
  applyAction,
  type Color,
  coord,
  type Drop,
  defaultSettings,
  type FlightView,
  initialState,
  key,
  type Piece,
  type Pos,
  placementPieces,
  type Settings,
  type SpreadView,
  type State,
  settleFlights,
} from './rules.js';

export type Entry = {
  action?: Action;
  spread?: SpreadView;
  state: State;
  actor?: Color;
  label?: string;
  visible?: string[];
  at?: number;
  flights?: FlightView[];
  clocks?: Record<Color, number>;
};

export type MoveRow = { moveNum: number; W?: number; B?: number; span?: number };

export type Branch = {
  id: number;
  parentId: number;
  forkIndex: number;
  moveIndex: number;
  head: string;
  entries: Entry[];
};

export type BranchSummary = Pick<Branch, 'id' | 'parentId' | 'forkIndex' | 'head'>;

function stepDir(from: Pos, to: Pos, size: number, torus: boolean): string {
  let x = to.x - from.x,
    y = to.y - from.y;
  if (torus) {
    if (Math.abs(x) === size - 1) x = -Math.sign(x);
    if (Math.abs(y) === size - 1) y = -Math.sign(y);
  }
  return x > 0 ? '>' : x < 0 ? '<' : y > 0 ? '+' : '-';
}

function formatSpread(
  from: Pos,
  drops: readonly Drop[],
  settings: Settings,
  actor?: Color,
  to?: Pos,
  carry?: number,
): string {
  const torus = actor ? settings.sides[actor].torus : settings.sides.W.torus || settings.sides.B.torus;
  const total = carry ?? drops.reduce((n, d) => n + d.count, 0);
  const prefix = (total > 1 ? total : '') + coord(from);
  if (!to && drops.length === 1) return prefix + stepDir(from, drops[0].at, settings.size, torus);
  let previous = from;
  let prevDir = '';
  let out = prefix;
  for (const d of drops) {
    const dir = stepDir(previous, d.at, settings.size, torus);
    out += (dir !== prevDir ? dir : '') + d.count;
    previous = d.at;
    prevDir = dir;
  }
  if (to) {
    const dir = stepDir(previous, to, settings.size, torus);
    out += (dir !== prevDir ? dir : '') + '…';
  }
  return out;
}

export function notation(action: Action | undefined, settings: Settings, actor?: Color): string {
  if (!action) return 'Start';
  let ptn: string;
  switch (action.type) {
    case 'place':
      ptn = (action.kind === 'F' ? '' : action.kind) + coord(action.at);
      break;
    case 'pie':
      ptn = 'Swap colors';
      break;
    case 'pass':
      ptn = 'Pass';
      break;
    case 'spread':
      ptn = formatSpread(action.from, action.drops, settings, actor);
      break;
  }
  return ptn + (action.duck ? `@${coord(action.duck)}` : '');
}

export function entryLabel(entry: Entry, settings: Settings): string {
  const move = entry.action
    ? notation(entry.action, settings, entry.actor)
    : entry.spread
      ? formatSpread(entry.spread.from, entry.spread.drops, settings, entry.actor, entry.spread.to, entry.spread.carry)
      : undefined;
  if (!move) return entry.label ?? 'Hidden move';
  return entry.label === 'Conflict' ? `${move}#` : move;
}

/**
 * A viewer's own reserve counts, derived from the placements it knows about. Undefined when a void
 * spread can hand pieces back that the viewer never saw leave, which would make it a guess.
 */
export function ownReserves(
  settings: Settings,
  entries: readonly Entry[],
  upto: number,
  viewer: Color,
): { stones: number; caps: number } | undefined {
  if (settings.sides.W.void === 'return' || settings.sides.B.void === 'return') return undefined;
  let stones = settings.sides[viewer].stones,
    caps = settings.sides[viewer].caps;
  for (let i = 0; i <= upto && i < entries.length; i++) {
    const entry = entries[i];
    if (entry.action?.type !== 'place' || !entry.actor) continue;
    const before = i ? entries[i - 1].state : initialState(settings);
    const pieces = placementPieces(before, settings, entry.actor, entry.action.kind);
    // A failed fog probe or a Simultak conflict records the attempt without placing
    // anything, so the piece came back to the reserve instead of being spent.
    const size = settings.size;
    const target = settings.sides[entry.actor].torus
      ? { x: ((entry.action.at.x % size) + size) % size, y: ((entry.action.at.y % size) + size) % size }
      : entry.action.at;
    const id = key(target);
    if ((entry.state.board[id]?.length ?? 0) !== (before.board[id]?.length ?? 0) + pieces.length) continue;
    for (const placed of pieces) {
      if (placed.color !== viewer) continue;
      if (placed.kind === 'C') caps--;
      else stones--;
    }
  }
  return { stones: Math.max(0, stones), caps: Math.max(0, caps) };
}

const samePieces = (a: readonly Piece[] | undefined, b: readonly Piece[] | undefined): boolean =>
  a === b ||
  (!!a &&
    !!b &&
    a.length === b.length &&
    a.every((piece, i) => piece.color === b[i].color && piece.kind === b[i].kind));
const timeAdd = (time: number, delay: number) => Math.min(Number.MAX_SAFE_INTEGER, time + delay);

export type KungFuCooldowns = { placements: Partial<Record<Color, number>>; squares: Record<string, number> };

/**
 * The cooldowns a recorded kung-fu game charged, replayed from its entries. No entry stores a
 * cooldown: a placement entry charges its mover, and every square whose stack or duck differs
 * from the previous entry charges the cooldown of the stone left on top of it, which is exactly
 * what the server did when it applied that event. Entries without a timestamp (the start
 * position, analysis branches) charge nothing, and neither does a masked replay: a fogged viewer
 * is not sent the hidden changes that charged the squares it can see, so nothing it holds says
 * when those cooldowns began.
 */
export class KungFuReplay {
  private entries: readonly Entry[] = [];
  private index = -1;
  private masked = false;
  private placements: Partial<Record<Color, number>> = {};
  private squares: Record<string, number> = {};

  /** Cooldowns after entry `upto`; empty while a fogged viewer reviews a live game. */
  at(entries: readonly Entry[], upto: number, settings: Settings): KungFuCooldowns {
    const target = entries.length ? Math.max(0, Math.min(upto, entries.length - 1)) : -1;
    if (target < this.index || !this.samePrefix(entries)) {
      this.index = -1;
      this.masked = false;
      this.placements = {};
      this.squares = {};
    }
    while (this.index < target) this.step(entries, ++this.index, settings);
    this.entries = entries;
    if (this.masked) return { placements: {}, squares: {} };
    return { placements: { ...this.placements }, squares: { ...this.squares } };
  }

  /** Refreshes only append to a replay, so the applied prefix is reused as long as it is unchanged. */
  private samePrefix(entries: readonly Entry[]): boolean {
    for (let i = 0; i <= this.index; i++) if (entries[i] !== this.entries[i]) return false;
    return true;
  }

  private step(entries: readonly Entry[], i: number, settings: Settings): void {
    const entry = entries[i];
    const before = i > 0 ? entries[i - 1] : undefined;
    if (entry.visible) {
      this.masked = true;
      return;
    }
    if (entry.at === undefined || !before) return;
    const time = entry.at;
    const charge = (k: string) => {
      const head = entry.state.board[k]?.at(-1);
      if (head) this.squares[k] = timeAdd(time, settings.sides[head.color].movementMs);
      else delete this.squares[k];
    };
    const board = entry.state.board;
    const previous = before.state.board;
    for (const k of Object.keys(board)) if (!samePieces(board[k], previous[k])) charge(k);
    for (const k of Object.keys(previous)) if (!Object.hasOwn(board, k)) charge(k);
    const from = before.state.duck ? key(before.state.duck) : undefined;
    const to = entry.state.duck ? key(entry.state.duck) : undefined;
    if (from !== to) {
      if (from) charge(from);
      if (to) charge(to);
    }
    if (entry.action?.type === 'place' && entry.actor) {
      this.placements[entry.actor] = timeAdd(time, settings.sides[entry.actor].placementMs);
    }
  }
}

/** Only the latest frame of each spread is a step. Batch callers track later ids in one reverse pass. */
export function isStepEntry(entries: readonly Entry[], index: number, laterSpreads?: ReadonlySet<number>): boolean {
  const entry = entries[index];
  if (!entry || index === 0) return !!entry;
  if (entry.spread) {
    if (laterSpreads) return !laterSpreads.has(entry.spread.id);
    for (let i = index + 1; i < entries.length; i++) if (entries[i].spread?.id === entry.spread.id) return false;
    return true;
  }
  return !!(entry.action || entry.label || entry.state.result || entry.state.ply !== entries[index - 1].state.ply);
}

export function moveRows(entries: readonly Entry[], order: Settings['order'] = 'alternating'): MoveRow[] {
  const firstBySpread = new Map<number, number>();
  const latestBySpread = new Map<number, number>();
  for (let i = 1; i < entries.length; i++) {
    const id = entries[i].spread?.id;
    if (id !== undefined) {
      if (!firstBySpread.has(id)) firstBySpread.set(id, i);
      latestBySpread.set(id, i);
    }
  }
  const rows: MoveRow[] = [];
  let row: { moveNum: number; W?: number; B?: number } | undefined;
  const activeSpreads = new Set<number>();
  for (let i = 1; i < entries.length; i++) {
    const entry = entries[i];
    const moveNum = Math.floor((entries[i - 1].state.ply + activeSpreads.size) / 2) + 1;
    let step: number | undefined;
    if (entry.spread) {
      const id = entry.spread.id;
      if (entry.state.ply !== entries[i - 1].state.ply) activeSpreads.delete(id);
      else activeSpreads.add(id);
      if (firstBySpread.get(id) !== i) continue;
      step = latestBySpread.get(id)!;
    } else {
      if (!isStepEntry(entries, i)) continue;
      step = i;
    }
    if (!entry.actor && entry.label) {
      if (row) {
        rows.push(row);
        row = undefined;
      }
      rows.push({ moveNum, span: step });
      continue;
    }
    const color = entry.actor ?? entries[i - 1].state.turn;
    // Pair White and Black within the same turn regardless of who acted first;
    // keep both actions of a Simultak round together even from an odd-ply TPS.
    if (row && (row[color] !== undefined || (order !== 'simultak' && row.moveNum !== moveNum))) {
      rows.push(row);
      row = undefined;
    }
    row ??= { moveNum };
    row[color] = step;
    if (row.W !== undefined && row.B !== undefined) {
      rows.push(row);
      row = undefined;
    }
  }
  if (row) rows.push(row);
  return rows;
}

const sameMove = (a: Entry | undefined, b: Entry): boolean =>
  !!a?.action && !!b.action && a.actor === b.actor && actionId(a.action) === actionId(b.action);
const sameSpread = (a: Entry | undefined, b: Entry): boolean =>
  !!a?.spread &&
  !!b.spread &&
  a.spread.id === b.spread.id &&
  a.spread.drops.length === b.spread.drops.length &&
  !a.spread.to === !b.spread.to;

const position = (s: string) => ({ x: s.charCodeAt(0) - 97, y: Number(s[1]) - 1 });
const place = (at: string, kind: 'F' | 'S' | 'C' = 'F'): Action => ({ type: 'place', at: position(at), kind });
const spread = (from: string, at: string): Action => ({
  type: 'spread',
  from: position(from),
  drops: [{ at: position(at), count: 1 }],
});
export const sandboxSettings = defaultSettings(5);
export function openingDemo(): Entry[] {
  const entries: Entry[] = [{ state: initialState(sandboxSettings) }];
  const actions = [
    place('a1'),
    place('e5'),
    place('c3'),
    place('b2'),
    place('d3'),
    place('c2'),
    place('b3'),
    place('d2'),
    place('c4', 'S'),
    place('d4', 'C'),
    place('e3'),
    spread('c2', 'c3'),
    spread('b3', 'c3'),
    place('a4'),
  ];
  for (const action of actions) {
    const old = entries.at(-1)!.state;
    entries.push({ action, actor: old.turn, state: applyAction(old, sandboxSettings, action) });
  }
  return entries;
}

export class Timeline {
  private lines: Branch[] = [];
  private serial = 0;
  private stepCache?: {
    entries: Entry[];
    tip?: Entry;
    indices: number[];
    pairs?: Map<number, readonly [number, number]>;
  };
  selected = 0;
  index = -1;
  time?: number;
  main: Entry[];
  readonly order: Settings['order'];

  constructor(main: Entry[], order: Settings['order'] = 'alternating') {
    this.main = main;
    this.order = order;
  }

  get entries(): Entry[] {
    return this.lines.find(v => v.id === this.selected)?.entries ?? this.main;
  }
  get cursor(): number {
    return this.index < 0 ? this.entries.length - 1 : Math.min(this.index, this.entries.length - 1);
  }
  get current(): Entry {
    return this.entries[this.cursor];
  }
  get atLive(): boolean {
    return !this.selected && this.index < 0 && this.time === undefined;
  }
  get isTimed(): boolean {
    return !this.selected && this.entries.length > 0 && this.entries[0].at !== undefined;
  }
  get branches(): BranchSummary[] {
    const depths = new Map([[0, 0]]);
    return this.lines.map(({ id, parentId, forkIndex, head }) => {
      const depth = depths.get(parentId)!; // parents precede children
      depths.set(id, depth + 1);
      return { id, parentId, forkIndex, head: '> '.repeat(depth) + head };
    });
  }

  get stepIndices(): readonly number[] {
    const entries = this.entries,
      tip = entries.at(-1);
    // Online snapshots replace the array; local moves and takebacks change its tip.
    if (this.stepCache?.entries === entries && this.stepCache.tip === tip) return this.stepCache.indices;
    if (this.order === 'simultak') {
      const indices = entries.length ? [0] : [];
      const pairs = new Map<number, readonly [number, number]>();
      for (const row of moveRows(entries, 'simultak')) {
        if (row.span !== undefined) {
          indices.push(row.span);
        } else if (row.W !== undefined && row.B !== undefined) {
          const step = Math.max(row.W, row.B);
          indices.push(step);
          pairs.set(step, row.W < row.B ? [row.W, row.B] : [row.B, row.W]);
        } else {
          indices.push((row.W ?? row.B)!);
        }
      }
      this.stepCache = { entries, tip, indices, pairs };
      return indices;
    }
    const out: number[] = [];
    const seen = new Set<number>();
    // Only the latest frame of each spread is a step. A reverse pass avoids
    // searching the remaining history for every flight in a long replay.
    for (let i = entries.length - 1; i >= 0; i--) {
      if (isStepEntry(entries, i, seen)) out.push(i);
      const id = entries[i].spread?.id;
      if (id !== undefined) seen.add(id);
    }
    this.stepCache = { entries, tip, indices: out.reverse() };
    return this.stepCache.indices;
  }

  stepPosition(steps: readonly number[]): number {
    const cursor = this.cursor;
    let hi = steps.length,
      lo = 0;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (steps[mid] <= cursor) lo = mid + 1;
      else hi = mid;
    }
    return Math.max(0, lo - 1);
  }

  get activeStep(): number {
    const steps = this.stepIndices;
    return steps[this.stepPosition(steps)] ?? 0;
  }

  get activeEntries(): readonly number[] {
    const active = this.activeStep;
    if (this.order === 'simultak' && this.cursor > active && isStepEntry(this.entries, this.cursor)) {
      return [this.cursor];
    }
    if (!active) return [];
    return this.stepCache?.pairs?.get(active) ?? [active];
  }

  timeRange(liveEnd?: number): { start: number; end: number; current: number } | undefined {
    if (!this.isTimed) return undefined;
    const entries = this.entries;
    const start = entries[0].at!;
    const lastAt = entries.at(-1)?.at ?? start;
    const end = Math.max(start, liveEnd !== undefined ? Math.max(lastAt, liveEnd) : lastAt);
    const current =
      this.index < 0 && this.time === undefined
        ? end
        : Math.min(end, Math.max(start, this.time ?? entries[this.cursor]?.at ?? end));
    return { start, end, current };
  }

  clocks(settings: Settings, fallback?: Record<Color, number>, liveEnd?: number): Record<Color, number> | undefined {
    const entry = this.current;
    const base = entry?.clocks ?? (this.atLive ? fallback : undefined);
    if (!base) return undefined;
    const tr = this.timeRange(liveEnd);
    if (!tr || entry?.at === undefined || entry.state.result) return base;
    const elapsed = Math.max(0, tr.current - entry.at);
    if (!elapsed) return base;
    return {
      W: settings.sides.W.base > 0 ? Math.max(0, base.W - elapsed) : base.W,
      B: settings.sides.B.base > 0 ? Math.max(0, base.B - elapsed) : base.B,
    };
  }

  move(index: number) {
    const last = this.entries.length - 1;
    if (index >= last) {
      this.index = -1;
      this.time = undefined;
    } else {
      this.index = Math.max(0, index);
      this.time = this.isTimed ? this.entries[this.index]?.at : undefined;
    }
  }

  stepBy(delta: number) {
    const steps = this.stepIndices;
    if (!steps.length) return;
    if (!Number.isFinite(delta)) {
      this.move(delta < 0 ? 0 : this.entries.length - 1);
      return;
    }
    const pos = this.stepPosition(steps);
    const active = steps[pos];
    if (delta < 0) {
      const activeAt = this.entries[active]?.at;
      const afterActive =
        this.cursor > active || (this.time !== undefined && activeAt !== undefined && this.time > activeAt);
      const targetPos = afterActive ? pos + delta + 1 : pos + delta;
      this.move(steps[Math.max(0, targetPos)]);
    } else {
      this.move(steps[Math.min(steps.length - 1, pos + delta)]);
    }
  }

  seekTime(at: number, endAt?: number) {
    if (!this.isTimed) return;
    const entries = this.entries;
    const start = entries[0].at!;
    const end = Math.max(start, endAt ?? entries.at(-1)?.at ?? start);
    if (at >= end) {
      this.index = -1;
      this.time = undefined;
      return;
    }
    if (at <= start) {
      this.index = 0;
      this.time = start;
      return;
    }
    let idx = 0;
    for (let i = 1; i < entries.length; i++) {
      if ((entries[i].at ?? start) <= at) idx = i;
      else break;
    }
    this.index = idx;
    this.time = at;
  }

  syncMain(main: Entry[], unmasked = false) {
    const prevEntry = !this.selected && this.index >= 0 ? this.current : undefined;
    const prevTime = this.time;
    this.main = main;
    // A takeback can remove the position being reviewed. Follow the new tip
    // rather than leaving an out-of-range cursor that later jumps on its own.
    if (!this.selected && !this.isTimed && this.index >= main.length - 1) this.move(this.index);
    if (!unmasked || this.selected || this.index < 0 || prevTime === undefined) return;
    if ((prevEntry?.action || prevEntry?.spread) && prevTime === prevEntry.at) {
      const match = main.findIndex(h => h.at === prevTime && (sameMove(h, prevEntry) || sameSpread(h, prevEntry)));
      if (match >= 0) {
        this.move(match);
        return;
      }
    }
    this.seekTime(prevTime);
  }

  choose(id: number) {
    const target = this.lines.find(l => l.id === id);
    const nextId = target ? id : 0;
    if (nextId === this.selected) return;
    const wasTip = this.index < 0 && this.time === undefined;
    const prevCursor = this.cursor;
    this.selected = nextId;
    this.time = undefined;
    if (wasTip) {
      this.index = -1;
    } else if (target && prevCursor <= target.forkIndex) {
      this.move(target.moveIndex);
    } else {
      this.move(prevCursor);
    }
  }

  remove(id: number) {
    const removed = this.lines.find(l => l.id === id);
    if (!removed) return;
    this.lines = this.lines
      .filter(l => l.id !== id)
      .map(l =>
        l.parentId === id
          ? { ...l, parentId: removed.parentId, forkIndex: Math.min(l.forkIndex, removed.forkIndex) }
          : l,
      );
    if (this.selected === id) {
      this.selected = this.lines.some(l => l.id === removed.parentId) ? removed.parentId : 0;
      this.move(removed.forkIndex);
    }
  }

  /** Only the sandbox may edit main; recorded games may undo local analysis moves only. */
  canUndo(editMain: boolean): boolean {
    return (
      this.index < 0 &&
      this.time === undefined &&
      this.entries.length > 1 &&
      (editMain || this.lines.some(l => l.id === this.selected))
    );
  }

  undo(editMain: boolean): void {
    if (!this.canUndo(editMain)) return;
    const branch = this.lines.find(l => l.id === this.selected);
    const removeBranch = branch && this.cursor === branch.moveIndex;
    // A first branch move may also have inserted a synthetic 'Flights land' entry.
    const keepThrough = removeBranch ? branch.forkIndex : this.cursor - 1;
    const affected = new Set([this.selected]);
    for (const line of this.lines) {
      if (affected.has(line.parentId) && line.forkIndex > keepThrough) affected.add(line.id);
    }
    if (!removeBranch) {
      this.entries.pop();
      affected.delete(this.selected);
    }
    // remove() reparents children that forked in the surviving prefix.
    for (const id of affected) this.remove(id);
  }

  append(entry: Entry, name: string, editMain = false, settings?: Settings) {
    let parentId = this.selected;
    let entries = this.entries;
    let forkIndex = this.cursor;
    let hasFlights = !!(entries[forkIndex]?.flights?.length && settings);
    const atTip = forkIndex === entries.length - 1 && this.time === undefined && !hasFlights;
    if ((parentId && atTip) || (!parentId && editMain && this.atLive && !hasFlights)) {
      entries.push(entry);
      this.index = -1;
      this.time = undefined;
      return;
    }
    if (!hasFlights && sameMove(entries[forkIndex + 1], entry)) {
      this.move(forkIndex + 1);
      return;
    }
    // A position before the selected branch's own first move is inherited, so the fork belongs to
    // the line that made it. The synthetic 'Flights land' entry is not a move of the branch either.
    for (;;) {
      const line = this.lines.find(l => l.id === parentId);
      if (!line || line.entries.slice(line.forkIndex + 1, forkIndex + 1).some(e => e.action)) break;
      parentId = line.parentId;
      forkIndex = Math.min(forkIndex, line.forkIndex);
    }
    if (parentId !== this.selected) {
      entries = this.lines.find(l => l.id === parentId)?.entries ?? this.main;
      hasFlights = !!(entries[forkIndex]?.flights?.length && settings);
      if (!hasFlights && sameMove(entries[forkIndex + 1], entry)) {
        this.selected = parentId;
        this.move(forkIndex + 1);
        return;
      }
    }
    const existing = this.lines.find(
      l => l.parentId === parentId && l.forkIndex === forkIndex && sameMove(l.entries[l.moveIndex], entry),
    );
    if (existing) {
      this.selected = existing.id;
      this.move(existing.moveIndex);
      return;
    }
    const branchEntries = entries.slice(0, forkIndex + 1);
    if (hasFlights) {
      const forkEntry = entries[forkIndex];
      branchEntries.push({
        state: settleFlights(forkEntry.state, settings!, forkEntry.flights),
        label: 'Flights land',
      });
    }
    const basePly = branchEntries.at(-1)?.state.ply ?? 0;
    const moveIndex = branchEntries.length;
    branchEntries.push(entry);
    const moveNum = Math.floor(basePly / 2) + 1;
    const head = `${entry.actor === 'B' ? `${moveNum}…` : `${moveNum}.`} ${name}`;
    const id = ++this.serial;
    this.lines.push({ id, parentId, forkIndex, moveIndex, head, entries: branchEntries });
    this.selected = id;
    this.index = -1;
    this.time = undefined;
  }
}

export function resultText(result: State['result'], players?: Partial<Record<Color, string>>) {
  if (!result) return '';
  const name = result.winner && (players?.[result.winner] || (result.winner === 'W' ? 'White' : 'Black'));
  const reason = result.reason.toLowerCase().replaceAll('_', '-');
  const label: Record<string, string> = {
    road: 'by road',
    crossroads: 'by crossroads',
    flat: 'on flats',
    flats: 'on flats',
    'flat count': 'on flats',
    'board fill': 'on flats',
    fill: 'on flats',
    'flat out': 'on flats',
    'flat-out': 'on flats',
    'no-legal-actions': 'on flats',
    timeout: 'on time',
    time: 'on time',
    resign: 'by resignation',
    resignation: 'by resignation',
  };
  const detail = label[reason] ?? `(${result.reason})`;
  return name ? `${name} wins ${detail}` : `Draw ${detail}`;
}
