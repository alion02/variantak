import type { ClockDisplay } from './clock.js';
import type { Action, Color, Kind, Piece, Pos, Settings, State } from './rules.js';
import {
  actionId,
  applyAction,
  canPlaceOnStack,
  coord,
  flatCount,
  forcedPlacement,
  hasRoad,
  inVoidRing,
  isLegalSpreadPrefix,
  key,
  legalSpreadSteps,
  needsDuck,
  opposite,
  scheduledTurn,
  settleFlights,
  swapPending,
} from './rules.js';
import type { BoardStyle, BoardTheme } from './themes.js';
import { BOARD_STYLES, compositeColors, isDarkColor, resolveTheme } from './themes.js';

export interface BoardPrefs {
  theme?: string;
  /** Board style override; empty keeps the theme's own. */
  style?: string;
  rounded?: boolean;
  coords?: boolean;
  lastMove?: boolean;
  reserves?: boolean;
  flatDiff?: boolean;
  flip?: boolean;
  turn?: boolean;
  counts?: boolean;
  roads?: boolean;
  moveNumber?: boolean;
}

export interface BoardOptions {
  state: State;
  settings: Settings;
  actor?: Color;
  interactive: boolean;
  prefs?: BoardPrefs;
  names?: Partial<Record<Color, string>>;
  /** Timed games reserve a row above the flat-count bar, even with the turn indicator off. */
  hasClocks?: boolean;
  /** Squares a fogged view can see, sent with the viewer's masked state and history. */
  visible?: string[];
  /** The side whose fog view is shown when it differs from `actor` (spectator or review views). */
  viewer?: Color;
  runtime?: {
    startAt: number;
    placements: Partial<Record<Color, number>>;
    squares: Record<string, number>;
    flights: { actor: Color; from: Pos; to: Pos; depart: number; arrive: number; pieces: Piece[] }[];
    /** The viewer's own queued moves. */
    pending?: { actor: Color; action: Action }[];
    /** Frozen timestamp for scrubbing: positions flights and cooldowns at that moment, without animation frames. */
    at?: number;
  };
  banned?: Action[];
  /** Own counts the viewer derived from the placements it knows about; absent when it cannot track them. */
  ownReserves?: { stones: number; caps: number };
  /** The server's clock, which real time timestamps refer to. */
  now?: () => number;
  /** Adaptive presentation clock for live flight interpolation, never for game timers or replay. */
  flightNow?: () => number | undefined;
}

type SpreadAction = Extract<Action, { type: 'spread' }>;
type DropCount = number | 'friendly' | 'all';
type Draft = { from: Pos; held: Piece[]; drops: SpreadAction['drops']; direction?: Pos };
type Flight = NonNullable<BoardOptions['runtime']>['flights'][number];
type Premove = NonNullable<NonNullable<BoardOptions['runtime']>['pending']>[number];
type PieceLook = { small?: boolean; raised?: boolean; text?: string };
const DIRS: Pos[] = [
  { x: 1, y: 0 },
  { x: 0, y: 1 },
  { x: -1, y: 0 },
  { x: 0, y: -1 },
];
const KINDS: Record<Kind, string> = { F: 'Flat', S: 'Wall', C: 'Capstone' };
const COLORS: Record<Color, string> = { W: 'White', B: 'Black' };
const PLAYER: Record<Color, 1 | 2> = { W: 1, B: 2 };
// Stack geometry in percent of a square, as in PTN Ninja.
const SPACING = 7;
const LIFT = 3 * SPACING;
// Reserve geometry in squares. A selected piece rises out of its strip; no room is kept for that.
const STONE = 0.5;
const MAX_FLATS = 35;
const MAX_CAPS = 8;
const HEARTBEAT_MS = 1000;
const HEARTBEAT_TOLERANCE_MS = 50;

function modHeartbeat(ms: number): number {
  return ((ms % HEARTBEAT_MS) + HEARTBEAT_MS) % HEARTBEAT_MS;
}

function heartbeatDiff(a: number, b: number): number {
  const diff = modHeartbeat(a - b);
  return Math.min(diff, HEARTBEAT_MS - diff);
}

function heartbeatDelay(phase: number): string {
  const delay = Math.round(modHeartbeat(phase)) % HEARTBEAT_MS;
  return delay ? `${-delay}ms` : '0ms';
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function same(a: Pos, b: Pos) {
  return a.x === b.x && a.y === b.y;
}
function plus(a: Pos, b: Pos): Pos {
  return { x: a.x + b.x, y: a.y + b.y };
}
function position(id: string): Pos {
  const [x, y] = id.split(',').map(Number);
  return { x, y };
}
function top<T>(array: T[]): T | undefined {
  return array[array.length - 1];
}
function signature(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    const obj = v as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(obj)
        .sort()
        .map(k => [k, obj[k]]),
    );
  });
}
/** Rise within the displayed pile: the carryable top starts back at square level. */
function stackRise(kind: Kind, z: number, total: number, carry: number): number {
  const small = Math.max(0, total - carry);
  const level = z < small ? z : z - small;
  return SPACING * (kind === 'S' && total > 1 ? level - 1 : level);
}
function komiText(komi: number): string {
  const abs = Math.abs(komi);
  return Number.isInteger(abs) ? String(abs) : abs < 1 ? '1/2' : `${Math.floor(abs)}.5`;
}

export class Board {
  private options?: BoardOptions;
  private view = element('div', 'tak-board');
  private grid?: HTMLElement;
  private theme: BoardTheme = resolveTheme();
  private vertical = false;
  private draft?: Draft;
  private pendingDuck?: { action: Action; state: State; targets: Set<string> };
  private pickedKind?: Kind; // An implicit flat on an empty square is not a reserve selection.
  private hover?: Pos;
  private focus?: Pos;
  /** The square marked as aiming a drop, so the mark can be taken off when the pointer moves on. */
  private aimCell?: HTMLButtonElement;
  private cells = new Map<string, HTMLButtonElement>();
  /** Appearance of in-board squares in the last render, excluding legality and timers. */
  private squareLooks = new Map<string, string>();
  private reserveLook = '';
  private shown?: Record<string, Piece[]>;
  private replaySettled?: State;
  private allowedVisibility?: Set<string>;
  private holes = new Set<string>();
  private flightLayer?: HTMLElement;
  private premoveLayer?: HTMLElement;
  private hoverLayer?: HTMLElement;
  private feedbackLayer?: HTMLElement;
  /** Premoves canceled here that the server has not dropped yet. */
  private withdrawn = new Set<string>();
  private frame = 0;
  private cooldowns = new Map<HTMLElement, { meter: HTMLElement; until: number; duration: number }>();
  private moving: { node: HTMLElement; flight: Flight; from: Pos; delta: Pos; time?: number }[] = [];
  private layoutKey = '';
  private runtimeKey = '';
  private previousStateKey = '';
  private restoreFocus = false;
  private countdown?: HTMLElement;
  private clockStrip?: HTMLElement;
  private clockNodes = new Map<
    Color,
    { box: HTMLElement; whole: HTMLElement; tenth: HTMLElement; beatEpoch?: number }
  >();
  private reserveCards = new Map<Color, HTMLElement>();
  /** The top piece of every stack in the pieces layer, by square. */
  private stackTops = new Map<string, HTMLElement>();
  /** Pieces-layer nodes a preview hides (a flattened wall), by the layer that previews them. */
  private hidden = new Map<HTMLElement, Set<HTMLElement>>();
  private observer: ResizeObserver;

  constructor(
    private root: HTMLElement,
    private onMove: (action: Action) => void,
    private onSelect?: () => void,
    private onCancel?: (action: Action) => void,
  ) {
    root.replaceChildren(this.view);
    this.view.addEventListener('pointerdown', this.pointerDown);
    this.view.addEventListener('mousedown', this.mouseDown);
    this.view.addEventListener('contextmenu', this.contextMenu);
    document.addEventListener('pointerup', this.pointerUp);
    document.addEventListener('pointermove', this.pointerMove);
    document.addEventListener('pointercancel', this.pointerCancel);
    document.addEventListener('keydown', this.handleKey, true);
    document.addEventListener('click', this.outsideClick);
    document.addEventListener('contextmenu', this.outsideClick);
    // The board is sized in pixels from its host, so every part can be laid out in squares.
    this.observer = new ResizeObserver(() => {
      if (this.options && this.fit()) this.render(true);
    });
    this.observer.observe(root);
  }

  get selectedKind(): Kind | undefined {
    return this.kind;
  }

  private get kind(): Kind | undefined {
    return this.pickedKind;
  }
  private set kind(kind: Kind | undefined) {
    if (this.pickedKind === kind) return;
    this.pickedKind = kind;
    this.onSelect?.();
  }

  canSelectKind(kind: Kind): boolean {
    return this.canPlay() && this.canPlaceKind(kind);
  }

  toggleKind(kind: Kind): void {
    if (!this.canSelectKind(kind)) return;
    if (this.kind === kind) {
      this.cancel();
      return;
    }
    this.draft = undefined;
    this.pendingDuck = undefined;
    this.kind = kind;
    this.render();
  }

  /** Update the clock without redrawing the board or rebuilding its bars. */
  setClock(color: Color, display: ClockDisplay | undefined): void {
    const clock = this.clockNodes.get(color);
    if (!clock) return;
    const whole = !display
      ? '—'
      : display.tenth !== undefined
        ? `${display.secs}.`
        : `${Math.floor(display.secs / 60)}:${String(display.secs % 60).padStart(2, '0')}`;
    const tenth = display?.tenth === undefined ? '' : String(display.tenth);
    if (clock.whole.textContent !== whole) clock.whole.textContent = whole;
    if (clock.tenth.textContent !== tenth) clock.tenth.textContent = tenth;
    const phase = display?.heartbeat;
    if (phase === undefined) {
      clock.beatEpoch = undefined;
      if (clock.box.classList.contains('is-heartbeat')) {
        clock.box.classList.remove('is-heartbeat');
        clock.box.style.setProperty('--tak-heartbeat-delay', '');
      }
      return;
    }
    const now = performance.now();
    const active = clock.box.classList.contains('is-heartbeat');
    const synced =
      active && clock.beatEpoch !== undefined && heartbeatDiff(now - clock.beatEpoch, phase) < HEARTBEAT_TOLERANCE_MS;
    if (synced) return;
    clock.beatEpoch = now - phase;
    clock.box.style.setProperty('--tak-heartbeat-delay', heartbeatDelay(phase));
    if (active) {
      clock.box.style.animation = 'none';
      void clock.box.offsetWidth;
      clock.box.style.animation = '';
    } else {
      clock.box.classList.add('is-heartbeat');
    }
  }

  update(options: BoardOptions): void {
    const prev = this.options;
    const actor = options.actor ?? options.state.turn;
    const stateKey = signature(options.state);
    const layoutKey = signature([
      options.settings,
      options.prefs,
      options.names,
      options.hasClocks,
      options.visible,
      options.viewer,
      options.banned,
      options.interactive,
      actor,
      options.ownReserves,
    ]);
    const runtimeKey = signature(options.runtime);
    const stateChanged = this.previousStateKey !== stateKey;
    const layoutChanged = layoutKey !== this.layoutKey;
    const runtimeChanged = runtimeKey !== this.runtimeKey;
    const queued = new Set(
      (options.runtime?.pending ?? []).map(p => this.premoveId(p.actor, p.action, options.settings)),
    );
    for (const id of this.withdrawn) if (!queued.has(id)) this.withdrawn.delete(id);
    const changedGame =
      !prev ||
      !options.interactive ||
      !!options.state.result ||
      (prev.actor ?? prev.state.turn) !== actor ||
      signature(prev.settings) !== signature(options.settings) ||
      options.state.ply < prev.state.ply;
    // A real-time refresh may change a drop's target stack without invalidating the spread.
    if (changedGame || (stateChanged && options.settings.order !== 'kung-fu')) this.clearSelection();
    this.options = options;
    this.replaySettled = undefined;
    this.previousStateKey = stateKey;
    this.layoutKey = layoutKey;
    this.runtimeKey = runtimeKey;
    if (layoutChanged || stateChanged) {
      this.holes = new Set(options.settings.holes);
      this.allowedVisibility = options.visible ? new Set(options.visible) : undefined;
      if (this.draft && !this.draftSurvives(prev!.state)) this.draft = undefined;
      if (this.kind && !this.canPlaceKind(this.kind)) this.kind = undefined;
      if (stateChanged && this.pendingDuck) this.refreshDuck();
      if (layoutChanged) this.fit();
      this.render(layoutChanged);
    } else if (runtimeChanged) {
      if (options.runtime) {
        this.renderFlights();
        this.renderPremoves();
        this.renderHover();
        this.startTimers();
      } else this.render();
    }
  }

  destroy(): void {
    this.observer.disconnect();
    document.removeEventListener('keydown', this.handleKey, true);
    document.removeEventListener('click', this.outsideClick);
    document.removeEventListener('contextmenu', this.outsideClick);
    document.removeEventListener('pointerup', this.pointerUp);
    document.removeEventListener('pointermove', this.pointerMove);
    document.removeEventListener('pointercancel', this.pointerCancel);
    this.view.removeEventListener('pointerdown', this.pointerDown);
    this.view.removeEventListener('mousedown', this.mouseDown);
    this.view.removeEventListener('contextmenu', this.contextMenu);
    cancelAnimationFrame(this.frame);
    this.view.remove();
  }

  cancel(): void {
    if (!this.hasSelection) return;
    this.clearSelection();
    this.render();
  }

  private get actor(): Color {
    return this.options!.actor ?? this.options!.state.turn;
  }
  /** Display perspective for fog-dependent counts, duck knowledge and flat bars. */
  private get viewer(): Color {
    return this.options!.viewer ?? this.actor;
  }
  private get settings(): Settings {
    return this.options!.settings;
  }
  private get prefs(): BoardPrefs {
    return this.options!.prefs ?? {};
  }

  private canPlay(): boolean {
    if (!this.options?.interactive || this.options.state.result) return false;
    const { settings, state } = this.options;
    return settings.order === 'simultak' || settings.order === 'kung-fu' || state.turn === this.actor;
  }

  private get hasSelection(): boolean {
    return !!(this.kind || this.draft || this.pendingDuck);
  }

  private clearSelection() {
    this.draft = undefined;
    this.pendingDuck = undefined;
    this.kind = undefined;
  }

  private draftSurvives(previous: State): boolean {
    const draft = this.draft!;
    const id = key(draft.from);
    // Don't substitute a different source stack, even if it could make the same move.
    if (this.isFog(draft.from) || signature(previous.board[id]) !== signature(this.boardStack(draft.from)))
      return false;
    return isLegalSpreadPrefix(
      this.settledState,
      this.settings,
      draft.from,
      this.lifted(draft),
      draft.drops,
      this.actor,
      this.allowedVisibility,
    );
  }

  private inside(p: Pos): boolean {
    return p.x >= 0 && p.y >= 0 && p.x < this.settings.size && p.y < this.settings.size;
  }

  private isVoid(p: Pos): boolean {
    return !this.inside(p) || this.holes.has(key(p));
  }
  private isFog(p: Pos): boolean {
    return !this.isVoid(p) && !!this.allowedVisibility && !this.allowedVisibility.has(key(p));
  }
  private get side() {
    return this.settings.sides[this.actor];
  }
  private get carry(): number {
    return this.side.carry;
  }
  private get settledState(): State {
    const { state, settings, runtime } = this.options!;
    // Every legality/hover check on a paused frame branches from the same landed board.
    return runtime?.at !== undefined && runtime.flights.length
      ? (this.replaySettled ??= settleFlights(state, settings, runtime.flights))
      : state;
  }
  private get openingSwap(): boolean {
    return swapPending(this.settledState, this.settings, this.actor);
  }
  private get reserveColor(): Color {
    return this.openingSwap ? opposite(this.actor) : this.actor;
  }
  private get forcedFlat(): boolean {
    return forcedPlacement(this.settledState, this.settings, this.actor);
  }
  /** The duck as this player knows it: fog hides it unless its square is seen or they put it there. */
  private get duck(): Pos | undefined {
    const { duck, duckBy } = this.options!.state;
    return duck && (!this.isFog(duck) || duckBy === this.viewer) ? duck : undefined;
  }

  /**
   * The counts behind one colour's reserve: exact in the clear, derived from the viewer's own
   * placements under fog, and otherwise an estimate over the pieces this view shows, marked unknown.
   */
  private reserveOf(color: Color): { stones: number; caps: number; known: boolean } {
    const state = this.settledState;
    if (!this.allowedVisibility && state.reserves) return { ...state.reserves[color], known: true };
    const own = color === this.viewer ? this.options!.ownReserves : undefined;
    if (own) return { ...own, known: true };
    const count = { stones: this.settings.sides[color].stones, caps: this.settings.sides[color].caps };
    for (const stack of Object.values(state.board))
      for (const piece of stack) {
        if (piece.color !== color) continue;
        if (piece.kind === 'C') count.caps--;
        else count.stones--;
      }
    return { stones: Math.max(0, count.stones), caps: Math.max(0, count.caps), known: false };
  }

  private canPlaceKind(kind: Kind) {
    if (!this.options || (this.forcedFlat && kind !== 'F')) return false;
    const reserve = this.reserveOf(this.reserveColor);
    if (kind === 'S' && !this.side.walls) return false;
    // A count the viewer cannot pin down never rules a placement out; the server wastes it if empty.
    if (!reserve.known) return true;
    if (kind === 'C') return reserve.caps > 0;
    if (this.settings.opening === 'double' && this.actor === 'W' && this.openingSwap) return reserve.stones >= 2;
    if (this.settings.opening === 'danish' && this.actor === 'W' && this.forcedFlat) {
      const other = this.reserveOf(opposite(this.actor));
      if (other.known && other.stones === 0) return false;
    }
    return reserve.stones > 0;
  }

  private placementKind(alt: boolean): Kind | undefined {
    if (alt) return (['C', 'S', 'F'] as const).find(k => this.canPlaceKind(k));
    const kind = this.kind ?? 'F';
    return this.canPlaceKind(kind) ? kind : undefined;
  }

  private boardStack(p: Pos): Piece[] {
    return this.isFog(p) ? [] : (this.options!.state.board[key(p)] ?? []);
  }

  private canPick(p: Pos): boolean {
    return (
      this.carry > 0 &&
      !this.isVoid(p) &&
      !this.forcedFlat &&
      !sameOptional(this.duck, p) &&
      top(this.boardStack(p))?.color === this.actor &&
      (this.isFog(p) || top(this.settledState.board[key(p)] ?? [])?.color === this.actor)
    );
  }

  /** Only an explicit left-click selection can turn an occupied square into a placement target. */
  private placementAt(p: Pos, alt: boolean): Kind | undefined {
    if (this.isVoid(p) || sameOptional(this.duck, p)) return;
    const n = this.settings.size - 1;
    if (
      this.settings.opening === 'noedge' &&
      this.actor === 'W' &&
      this.openingSwap &&
      (p.x === 0 || p.y === 0 || p.x === n || p.y === n)
    )
      return;
    if (!this.isFog(p)) {
      // In a mid-flight replay, the clicked stack and the stack a branch starts from can differ.
      const shown = this.options!.state.board[key(p)]?.at(-1);
      const settled = this.settledState.board[key(p)]?.at(-1);
      if (shown || settled) {
        if (alt || !this.kind || !shown || !settled) return;
        if (
          !canPlaceOnStack(shown, this.kind, this.actor, this.settings) ||
          !canPlaceOnStack(settled, this.kind, this.actor, this.settings)
        )
          return;
      }
    }
    return this.placementKind(alt);
  }

  private current(draft: Draft): Pos {
    return top(draft.drops)?.at ?? draft.from;
  }
  private lifted(draft: Draft): number {
    return draft.held.length + draft.drops.reduce((n, drop) => n + drop.count, 0);
  }

  /**
   * The square a pointer aims at while a stack is in hand: the square itself, the square a drop
   * lands on, or anything further along the row or column of a legal step. A square off those
   * lines aims nothing, so clicking away from every legal step still cancels the spread. Void
   * squares are only ever aimed at as the step beside the current one: the line stops at a hole
   * or the board edge that has no legal step, it never reaches across them.
   */
  private aim(draft: Draft, pointed?: Pos): Pos | undefined {
    // Squares are redrawn under a resting pointer, so a hover may have outlived its square.
    if (!pointed || !this.cells.has(key(pointed))) return undefined;
    const current = this.current(draft);
    if (same(pointed, current)) return current;
    // Only a shared row or column can point at the square beside the current one.
    if (pointed.x !== current.x && pointed.y !== current.y) return undefined;
    const moves = this.candidates(draft);
    if (moves.some(move => same(move.at, pointed))) return pointed;
    // The origin cancels the spread in every mode, unless stepping back onto it is the move itself.
    if (same(pointed, draft.from)) return undefined;
    const toward = { x: Math.sign(pointed.x - current.x), y: Math.sign(pointed.y - current.y) };
    const step = (vector: Pos) => moves.find(move => same(move.vector, vector))?.at;
    // A torus row runs both ways: the pointer's side wins, and the way round the seam is taken
    // when it is the only one open, as for a straight spread that is about to wrap.
    return step(toward) ?? (this.side.torus ? step({ x: -toward.x, y: -toward.y }) : undefined);
  }

  private neighbor(p: Pos, vector: Pos, torus = this.side.torus): Pos {
    const next = plus(p, vector);
    if (!torus) return next;
    const n = this.settings.size;
    return { x: ((next.x % n) + n) % n, y: ((next.y % n) + n) % n };
  }

  private geometry(draft: Draft): { at: Pos; vector: Pos }[] {
    const from = this.current(draft);
    const used = [draft.from, ...draft.drops.map(drop => drop.at)];
    const previous = used[used.length - 2];
    return DIRS.flatMap(vector => {
      const at = this.neighbor(from, vector);
      if (this.side.snak === 'off' && draft.direction && !same(vector, draft.direction)) return [];
      if (this.side.snak === 'stutterstep' && draft.direction && (vector.x === 0) !== (draft.direction.x === 0))
        return [];
      if (this.side.snak === 'snake' && previous && same(at, previous)) return [];
      if (this.side.snak === 'unique' && used.some(p => same(at, p))) return [];
      if (this.isVoid(at) && (this.side.void === 'off' || !inVoidRing(at, this.settings.size))) return [];
      if (this.isFog(at)) return [];
      if (sameOptional(this.duck, at)) return [];
      return [{ at, vector }];
    });
  }

  /** Board after just the draft's explicit drops (lifted pieces stay out of it). */
  private projection(draft: Draft): Record<string, Piece[]> {
    const lifted = this.lifted(draft);
    const source = this.boardStack(draft.from);
    const pickup = source.slice(-lifted);
    const board = { ...this.options!.state.board, [key(draft.from)]: source.slice(0, -lifted) };
    let used = 0;
    for (const drop of draft.drops) {
      if (!this.isVoid(drop.at)) {
        const id = key(drop.at);
        const base = this.isFog(drop.at) ? [] : (board[id] ?? []).slice();
        const pieces = pickup.slice(used, used + drop.count);
        if (top(base)?.kind === 'S' && pieces.length === 1 && pieces[0].kind === 'C') {
          base[base.length - 1] = { ...base[base.length - 1], kind: 'F' };
        }
        board[id] = base.concat(pieces);
      }
      used += drop.count;
    }
    return board;
  }

  private canDropAt(at: Pos, pieces: Piece[]): boolean {
    return !this.isVoid(at) || this.side.voidCaps || !pieces.some(p => p.kind === 'C');
  }

  private spreadSteps(draft: Draft) {
    return legalSpreadSteps(
      this.settledState,
      this.settings,
      draft.from,
      this.lifted(draft),
      draft.drops,
      this.actor,
      this.allowedVisibility,
    );
  }

  private candidates(draft: Draft, board = this.projection(draft)) {
    const legal = this.spreadSteps(draft);
    return this.geometry(draft).filter(({ at }) => {
      if (legal.some(step => same(step.at, at))) return true;
      // A capstone can still crush if we first lower the rest of the pile.
      const target = this.isVoid(at) || this.isFog(at) ? undefined : top(board[key(at)] ?? []);
      return (
        target?.kind === 'S' &&
        draft.held.length > 1 &&
        top(draft.held)?.kind === 'C' &&
        this.spreadSteps(this.withDropHere(draft, draft.held.length - 1)).some(step => same(step.at, at))
      );
    });
  }

  private withDropHere(draft: Draft, count: number): Draft {
    const next = { ...draft, drops: draft.drops.map(drop => ({ ...drop })) };
    this.dropHere(next, count);
    return next;
  }

  private pickup(at: Pos, how: DropCount) {
    if (!this.canPick(at)) return;
    const stack = this.boardStack(at);
    const max = Math.min(this.carry, stack.length);
    let count = how === 'all' ? max : Math.min(max, Number(how));
    if (how === 'friendly') {
      // Take the largest stack that leaves a friendly stone showing at home.
      const firstKept = stack.findIndex(
        (piece, i) => i >= stack.length - max - 1 && i < stack.length - 1 && piece.color === this.actor,
      );
      count = firstKept < 0 ? 0 : stack.length - firstKept - 1;
    }
    if (!count) return;
    this.kind = undefined;
    this.draft = { from: at, held: stack.slice(-count), drops: [] };
    this.render();
  }

  private count(held: Piece[], how: DropCount) {
    if (how === 'all') return held.length;
    if (how === 'friendly') return held.findIndex(piece => piece.color === this.actor) + 1;
    return Math.min(held.length, how);
  }

  private dropHere(draft: Draft, count: number) {
    const step = top(draft.drops);
    if (!count || !this.canDropAt(this.current(draft), draft.held.slice(0, count))) return false;
    if (step) step.count += count;
    draft.held = draft.held.slice(count);
    return true;
  }

  private undoDrop(draft: Draft) {
    const step = top(draft.drops);
    if (step) {
      if (step.count <= 1) return false;
      const lifted = this.lifted(draft);
      const source = this.boardStack(draft.from).slice(-lifted);
      const lastDrop = source[lifted - draft.held.length - 1];
      draft.held.unshift(lastDrop);
      step.count--;
    } else {
      const stack = this.boardStack(draft.from).slice(-this.carry);
      if (stack.length <= draft.held.length) return false;
      draft.held.unshift(stack[stack.length - draft.held.length - 1]);
    }
    return true;
  }

  private advance(at: Pos, alt: boolean, how?: DropCount) {
    const previous = this.draft!;
    const draft: Draft = { ...previous, held: previous.held.slice(), drops: previous.drops.map(drop => ({ ...drop })) };
    const current = this.current(draft);
    if (same(at, current)) {
      if (alt && this.undoDrop(draft)) {
        this.keepDraft(draft);
        return;
      }
      if (!this.dropHere(draft, this.count(draft.held, how ?? (alt ? 'all' : 1)))) return;
    } else {
      const board = this.projection(draft);
      const step = this.candidates(draft, board).find(candidate => same(candidate.at, at));
      if (!step) return;
      const crush = !this.isVoid(at) && !this.isFog(at) && top(board[key(at)] ?? [])?.kind === 'S';
      if (crush && draft.held.length > 1) {
        if (how !== undefined) {
          if (this.dropHere(draft, Math.min(draft.held.length - 1, this.count(draft.held, how)))) this.keepDraft(draft);
          return;
        }
        this.dropHere(draft, draft.held.length - 1);
      }
      const count = this.count(draft.held, how ?? (alt ? 'all' : 1));
      if (!count) return;
      if (!this.canDropAt(at, draft.held.slice(0, count))) return;
      // The heading of the last step: the line a plain spread is held to, and the axis of a stutterstep.
      draft.direction = step.vector;
      draft.drops.push({ at, count });
      draft.held = draft.held.slice(count);
      if (draft.held.length && !this.candidates(draft).length && !this.dropHere(draft, draft.held.length)) return;
    }
    if (draft.held.length === 0) {
      if (!draft.drops.length) {
        // Putting the whole stack back down also withdraws a spread queued from it.
        const queued = this.premoves.find(p => p.action.type === 'spread' && same(p.action.from, draft.from));
        this.cancel();
        if (queued) this.withdraw(queued);
        return;
      }
      this.propose({ type: 'spread', from: draft.from, drops: draft.drops });
      return;
    }
    this.keepDraft(draft);
  }

  private keepDraft(draft: Draft) {
    this.draft = draft;
    this.render();
  }

  /** The position after an action, or undefined if it is illegal. */
  private preview(action: Action, skipDuck: boolean): State | undefined {
    try {
      return applyAction(this.settledState, this.settings, action, this.actor, {
        deferEnd: true,
        deferTurn: true,
        skipDuck,
        strictFog: !this.allowedVisibility,
        visible: this.allowedVisibility,
      });
    } catch {
      return undefined;
    }
  }

  private premoveId(actor: Color, action: Action, settings = this.settings): string {
    return `${actor}:${actionId(action, settings, actor)}`;
  }

  private isBanned(action: Action): boolean {
    const id = actionId(action, this.settings, this.actor);
    return this.options!.banned?.some(a => actionId(a, this.settings, this.actor) === id) ?? false;
  }

  /** Legal duck squares after an action; no state if the action itself is illegal. */
  private duckChoices(action: Action): { state?: State; targets: Set<string> } {
    const state = this.preview(action, true);
    const targets = new Set<string>();
    if (!state) return { targets };
    for (let y = 0; y < this.settings.size; y++)
      for (let x = 0; x < this.settings.size; x++) {
        const at = { x, y };
        if (this.isVoid(at) || state.board[key(at)]?.length) continue;
        const withDuck = { ...action, duck: at };
        if (!this.isBanned(withDuck) && this.preview(withDuck, false)) targets.add(key(at));
      }
    return { state, targets };
  }

  /** After a real time update, keep the duck stage if its action is still possible. */
  private refreshDuck() {
    const { action } = this.pendingDuck!;
    const choices = this.duckChoices(action);
    if (choices.state && choices.targets.size)
      this.pendingDuck = { action, state: choices.state, targets: choices.targets };
    else this.pendingDuck = undefined;
  }

  private propose(action: Action) {
    if (needsDuck(this.settledState, this.settings, this.actor, action.type)) {
      const { state, targets } = this.duckChoices(action);
      if (!state) return;
      if (targets.size) {
        this.pendingDuck = { action, state, targets };
        this.draft = undefined;
        this.kind = undefined;
        this.render();
        return;
      }
    }
    if (!this.isBanned(action) && this.preview(action, false)) this.submit(action);
  }

  private submit(action: Action) {
    const revealed = this.withdrawn.delete(this.premoveId(this.actor, action));
    const redraw = this.hasSelection;
    this.clearSelection();
    // An implicit flat (or right-click special) changes no local board state. In
    // real time play do not rebuild the board before handing that press to the client.
    if (redraw) this.render();
    else if (revealed) {
      this.renderPremoves();
      this.renderHover();
    }
    this.onMove(action);
  }

  private activate(at: Pos, alt: boolean) {
    if (!this.canPlay()) return;
    if (this.pendingDuck) {
      const action = { ...this.pendingDuck.action, duck: at };
      if (this.pendingDuck.targets.has(key(at)) && !this.isBanned(action)) this.submit(action);
      return;
    }
    // Pointing along the row or column of a step aims that step instead of the square itself.
    if (this.draft) {
      const aim = this.aim(this.draft, at);
      if (aim) this.advance(aim, alt);
      else this.cancel();
      return;
    }
    const kind = this.placementAt(at, alt);
    const queued = this.samePlacement(at, kind);
    if (queued) {
      this.withdraw(queued);
      return;
    }
    if (kind) this.propose({ type: 'place', at, kind });
    else if (alt || !this.kind) this.pickup(at, alt ? 1 : 'all');
  }

  /** This player's queued moves, as far as they are still shown. */
  private get premoves(): Premove[] {
    const pending = this.options?.runtime?.pending ?? [];
    return pending.filter(p => p.actor === this.actor && !this.withdrawn.has(this.premoveId(p.actor, p.action)));
  }

  /** A queued placement matching this square and piece; clicking it cancels the premove. */
  private samePlacement(at: Pos, kind: Kind | undefined): Premove | undefined {
    if (!kind) return;
    return this.premoves.find(p => p.action.type === 'place' && same(p.action.at, at) && p.action.kind === kind);
  }

  private withdraw(premove: Premove) {
    this.withdrawn.add(this.premoveId(premove.actor, premove.action));
    this.renderPremoves();
    this.renderHover();
    this.onCancel?.(premove.action);
  }

  private selectReserve(kind: Kind, alt: boolean) {
    // Flats and walls share a reserve pile; the dedicated sidebar buttons do not.
    const wall = kind === 'F' && this.canPlaceKind('S') && this.kind !== 'S' && (alt || this.kind === 'F');
    this.toggleKind(wall ? 'S' : kind);
  }

  /**
   * What a pointer is on: a square, an enabled reserve pile, or the frame around them.
   * Squares and piles are redrawn on every update, so a press is matched by identity, not by element.
   */
  private targetOf(target: EventTarget | null): string | undefined {
    const node = target instanceof Element ? target.closest<HTMLElement>('.tak-square, .tak-reserve-pick') : null;
    if (!node || !this.view.contains(node))
      return target instanceof Node && this.view.contains(target) ? 'frame' : undefined;
    if (node.dataset.key !== undefined) return `square:${node.dataset.key}`;
    if ((node as HTMLButtonElement).disabled) return 'frame';
    return `reserve:${node.closest<HTMLElement>('.tak-reserve')?.dataset.color}:${node.dataset.kind}`;
  }

  private press?: { target: string; button: number; pointer: number; spread?: { draft: Draft; aim?: Pos } };
  private pressTime = -Infinity;

  private pointerDown = (event: PointerEvent) => {
    this.pressTime = performance.now();
    const target = event.button === 0 || event.button === 2 ? this.targetOf(event.target) : undefined;
    if (!target) {
      this.press = undefined;
      return;
    }
    const draft = this.options?.settings.order === 'kung-fu' && target.startsWith('square:') ? this.draft : undefined;
    const spread = draft && { draft, aim: this.aim(draft, position(target.slice(7))) };
    this.press = { target, button: event.button, pointer: event.pointerId, spread };
  };

  /** Pointer presses do not move keyboard focus onto board buttons; blur any prior focus instead. */
  private mouseDown = (event: MouseEvent) => {
    event.preventDefault();
    if (document.activeElement instanceof HTMLElement && document.activeElement !== document.body) {
      document.activeElement.blur();
    }
  };

  private pointerCancel = () => {
    this.press = undefined;
  };

  /** Squares are redrawn under a resting pointer, so hover follows the pointer, not square elements. */
  private pointerMove = (event: PointerEvent) => {
    const target = this.targetOf(event.target);
    const at = target?.startsWith('square:') ? position(target.slice(7)) : undefined;
    if (sameOptional(at, this.hover)) return;
    this.hover = at;
    this.renderHover();
  };

  /** A press and release on the same square or pile activates it, even if it was redrawn in between. */
  private pointerUp = (event: PointerEvent) => {
    const press = this.press;
    this.press = undefined;
    if (!press || press.pointer !== event.pointerId || press.button !== event.button) return;
    this.pressTime = performance.now();
    if (this.targetOf(document.elementFromPoint(event.clientX, event.clientY)) !== press.target) return;
    const { spread } = press;
    if (spread) {
      // Don't turn an invalidated drop into a cancel, a redirected drop, or a placement.
      if (spread.draft !== this.draft || !this.canPlay()) return;
      if (spread.aim && !sameOptional(spread.aim, this.aim(spread.draft, position(press.target.slice(7))))) return;
      if (!spread.aim) this.cancel();
      else this.advance(spread.aim, press.button === 2);
      return;
    }
    this.trigger(press.target, press.button === 2);
  };

  private trigger(target: string, alt: boolean) {
    const [type, a, b] = target.split(':');
    if (type === 'square') this.activate(position(a), alt);
    else if (type === 'reserve') this.selectReserve(b as Kind, alt);
    else if (this.hasSelection) this.cancel();
  }

  /** Mouse presses are handled by pointer events; a context menu key still drops or places the alternative. */
  private contextMenu = (event: MouseEvent) => {
    const target = this.targetOf(event.target);
    if (target !== 'frame' || this.hasSelection) event.preventDefault();
    if (!this.press && performance.now() - this.pressTime > 1000 && target) this.trigger(target, true);
  };

  /** Keyboard activation; a pointer click has already been handled on release. */
  private keyClick(event: MouseEvent, target: string) {
    if (event.detail === 0) this.trigger(target, false);
  }

  private outsideClick = (event: MouseEvent) => {
    if (
      this.hasSelection &&
      !event.composedPath().includes(this.view) &&
      !(event.target instanceof Element && event.target.closest('button[data-kind]'))
    )
      this.cancel();
  };

  private handleKey = (event: KeyboardEvent) => {
    if (!this.canPlay() || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
    if (
      event.target instanceof HTMLElement &&
      event.target.closest('input,textarea,select,[contenteditable],dialog[open]')
    )
      return;
    if (event.key === 'Escape' && this.hasSelection) {
      event.preventDefault();
      this.cancel();
      return;
    }
    const onSquare =
      event.target instanceof HTMLElement &&
      this.view.contains(event.target) &&
      event.target.matches('.tak-square:focus-visible');
    if (onSquare && event.key.startsWith('Arrow') && this.focus) {
      const vector = { ArrowRight: DIRS[0], ArrowUp: DIRS[1], ArrowLeft: DIRS[2], ArrowDown: DIRS[3] }[event.key];
      if (vector) {
        const at = this.neighbor(this.focus, this.options!.prefs?.flip ? { x: -vector.x, y: -vector.y } : vector);
        this.cells.get(key(at))?.focus();
        event.preventDefault();
      }
      return;
    }
    if (this.pendingDuck) return;
    const how: DropCount | undefined = /^[1-9]$/.test(event.key)
      ? Number(event.key)
      : event.code === 'Backquote' || event.key === '`'
        ? 'friendly'
        : event.key === 'Enter'
          ? 'all'
          : undefined;
    if (how === undefined || (event.key === 'Enter' && !this.draft && event.target instanceof HTMLButtonElement))
      return;
    if (!this.draft) {
      const at = this.hover ?? (onSquare ? this.focus : undefined);
      if (!at || !this.canPick(at)) return;
      event.preventDefault();
      this.pickup(at, how);
      return;
    }
    const draft = this.draft;
    // The pointer chooses the square in every mode: its own square takes more stones, a square
    // along a step's row or column takes that step. Off the board (or left behind on a void
    // square that is no longer there), the spread keeps its heading.
    const hovered = this.hover ?? (onSquare ? this.focus : undefined);
    const pointed = hovered && this.cells.has(key(hovered)) ? hovered : undefined;
    const at = pointed
      ? (this.aim(draft, pointed) ?? pointed)
      : draft.direction && this.neighbor(this.current(draft), draft.direction);
    if (!at) return;
    event.preventDefault();
    this.advance(at, false, how);
  };

  /** Visual column and row (counted from the top) of a board square. */
  private point(p: Pos): Pos {
    const edge = this.settings.size - 1;
    return this.prefs.flip ? { x: edge - p.x, y: p.y } : { x: p.x, y: edge - p.y };
  }

  /** Size the board to its host. Returns whether the reserves moved to another side. */
  private fit(): boolean {
    const { size, sides } = this.settings;
    const prefs = this.prefs;
    const box = getComputedStyle(this.root);
    const inner = (length: number, ...pads: string[]) =>
      Math.max(160, length - pads.reduce((sum, pad) => sum + (parseFloat(pad) || 0), 0));
    const width = inner(this.root.clientWidth, box.paddingLeft, box.paddingRight),
      height = inner(this.root.clientHeight, box.paddingTop, box.paddingBottom);
    const reserves = prefs.reserves !== false,
      coords = prefs.coords !== false;
    const vertical = reserves && width < height * 0.85;
    const chrome = (board: number) => {
      const square = board / size,
        font = Math.min(26, board * 0.04375),
        label = 1.4 * font;
      const clockHeight = this.options!.hasClocks ? Math.max(18, 1.15 * font) : 0;
      return {
        square,
        left: coords ? label : 0,
        right: reserves && !vertical ? 1.75 * square : 0,
        top:
          clockHeight +
          (prefs.turn !== false ? font * 2.2 + (this.settings.order === 'thue-morse' ? board / 20 : 0) : 0),
        bottom: vertical ? (coords ? label : 0) + 0.74 * square + label : coords || reserves ? label : 0,
      };
    };
    let board = Math.min(width, height);
    for (let i = 0; i < 4; i++) {
      const c = chrome(board);
      board *= Math.min(1, width / (c.left + board + c.right), height / (c.top + board + c.bottom));
    }
    // A void spread steps one square off the board, so that ring has to fit on every side.
    if ((!sides.W.torus && sides.W.void !== 'off') || (!sides.B.torus && sides.B.void !== 'off')) {
      for (let i = 0; i < 40; i++) {
        const c = chrome(board);
        const x = (width - c.left - board - c.right) / 2,
          y = (height - c.top - board - c.bottom) / 2;
        if (Math.min(x + c.left, x + c.right, y + c.top, y + c.bottom) >= c.square) break;
        board *= 0.98;
      }
    }
    const px = Math.max(96, Math.floor(board));
    this.view.style.setProperty('--tak-board', `${px}px`);
    this.view.style.setProperty('--tak-sq', `${px / size}px`);
    this.view.style.setProperty('--tak-font', `${Math.min(26, px * 0.04375)}px`);
    const changed = vertical !== this.vertical;
    this.vertical = vertical;
    return changed;
  }

  private piece(piece: Piece | 'duck', look: PieceLook = {}): HTMLElement {
    const box = element('span', 'tak-piece');
    box.setAttribute('aria-hidden', 'true');
    if (piece === 'duck') {
      box.append(element('span', 'tak-stone duck'));
      return box;
    }
    const n = PLAYER[piece.color];
    box.append(
      element(
        'span',
        `tak-stone p${n}${piece.kind === 'F' ? '' : ` ${piece.kind}`}${look.small ? ' is-small' : ''}${look.raised ? ' is-raised' : ''}`,
      ),
    );
    if (look.text) {
      const dark = this.theme[`player${n}${piece.kind === 'F' ? 'Flat' : 'Special'}Dark`];
      const count = element('span', 'tak-piece-count', look.text);
      count.style.color = dark ? this.theme.colors.textLight : this.theme.colors.textDark;
      box.append(count);
    }
    return box;
  }

  /** Put a piece on a visual square, raised by a percentage of the square. */
  private put(layer: HTMLElement, node: HTMLElement, at: Pos, rise: number, z: number) {
    const unit = 100 / this.settings.size;
    node.style.left = `${at.x * unit}%`;
    node.style.top = `${at.y * unit}%`;
    node.style.transform = `translateY(${-rise}%)`;
    node.style.zIndex = String(z);
    layer.append(node);
  }

  private stackAt(p: Pos): Piece[] {
    return this.isVoid(p) || this.isFog(p) ? [] : (this.shown?.[key(p)] ?? []);
  }

  /** A stack as PTN Ninja draws it: the carryable top at full size, the rest as a small pile beside it. */
  private renderStack(layer: HTMLElement, at: Pos, pieces: Piece[], held: Piece[] = []) {
    const owner = top(held) ?? top(pieces);
    if (!owner) return;
    const where = this.point(at);
    const carry = Math.max(1, this.settings.sides[owner.color].carry);
    const total = pieces.length + held.length;
    const overflow = Math.max(0, total - 10 - carry);
    const rise = (piece: Piece, z: number) => stackRise(piece.kind, z, total, carry);
    let head: HTMLElement | undefined;
    pieces.forEach((piece, z) => {
      if (z < overflow) return;
      const small = total - z > carry;
      head = this.piece(piece, { small });
      this.put(layer, head, where, rise(piece, z) - (small ? SPACING * overflow : 0), z + 1);
    });
    if (head) this.stackTops.set(key(at), head);
    held.forEach((piece, i) =>
      this.put(layer, this.piece(piece, { raised: i === 0 }), where, rise(piece, pieces.length + i) + LIFT, 30 + i),
    );
  }

  /** Road links of each visible square in screen directions, and the squares of a winning road. */
  private roads() {
    const { size } = this.settings;
    const result = this.options!.state.result;
    const colorAt = (p: Pos): Color | undefined => {
      const piece = top(this.stackAt(p));
      return piece && piece.kind !== 'S' ? piece.color : undefined;
    };
    const flip = this.prefs.flip ? -1 : 1;
    const screen = { n: { x: 0, y: flip }, e: { x: flip, y: 0 }, s: { x: 0, y: -flip }, w: { x: -flip, y: 0 } };
    const out = new Map<string, { color: Color; n: boolean; e: boolean; s: boolean; w: boolean; win: boolean }>();
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const p = { x, y },
          color = colorAt(p);
        if (!color) continue;
        const { torus } = this.settings.sides[color];
        const link = (vector: Pos) => {
          const q = plus(p, vector);
          return this.inside(q) ? colorAt(q) === color : !torus || colorAt(this.neighbor(p, vector, torus)) === color;
        };
        out.set(key(p), {
          color,
          n: link(screen.n),
          e: link(screen.e),
          s: link(screen.s),
          w: link(screen.w),
          win: false,
        });
      }
    if (result?.reason === 'road' && result.winner) {
      const mark = (color: Color) => {
        if (this.settings.sides[color].torus) return hasRoad(this.options!.state, this.settings, color);
        let found = false;
        const seen = new Set<string>();
        for (const [start, info] of out) {
          if (seen.has(start) || info.color !== color) continue;
          const group = [position(start)];
          seen.add(start);
          for (const p of group)
            for (const vector of DIRS) {
              const q = plus(p, vector),
                id = key(q);
              if (!seen.has(id) && out.get(id)?.color === color) {
                seen.add(id);
                group.push(q);
              }
            }
          const touches = (edge: (p: Pos) => boolean) => group.some(edge);
          if (
            (touches(p => p.x === 0) && touches(p => p.x === size - 1)) ||
            (touches(p => p.y === 0) && touches(p => p.y === size - 1))
          ) {
            found = true;
            for (const p of group) out.get(key(p))!.win = true;
          }
        }
        return found;
      };
      if (!mark(result.winner) && this.settings.sides[result.winner].road === 'crossroads')
        mark(opposite(result.winner));
    }
    return out;
  }

  private ringOf(p: Pos): number {
    const { size } = this.settings;
    const theme = this.theme;
    if (!theme.rings) return 0;
    const offset = (size - 1) / 2;
    const depth = (v: number) => 1 + Math.round(offset - Math.abs(v - offset));
    let ring = Math.min(depth(p.x), depth(p.y));
    if (theme.fromCenter) ring = Math.round(size / 2) - ring + 1;
    return ring > theme.rings || ring < 1 ? 0 : ring;
  }

  /** Text colour that reads on a square, given everything painted on it. */
  private inkOn(p: Pos, ring: number, last: boolean, primary: boolean): string {
    const { colors, boardStyle, boardChecker, vars } = this.theme;
    if (this.isVoid(p) || this.isFog(p)) return colors.textLight;
    const checkerDark = boardChecker && (p.x + p.y) % 2 === 0;
    const diamonds = boardStyle === 'diamonds3';
    let base = colors[checkerDark !== diamonds ? 'board2' : 'board1'];
    if (!diamonds) {
      if (ring) base = compositeColors(base, colors[`ring${ring}` as 'ring1'], vars['rings-opacity']);
      if (last) base = compositeColors(base, colors.primary, primary ? 0.72 : 0.4);
    }
    return isDarkColor(base) ? colors.textLight : colors.textDark;
  }

  private square(
    grid: HTMLElement,
    at: Pos,
    external: boolean,
    last: Set<string>,
    primary: Pos | undefined,
    roads: ReturnType<Board['roads']>,
  ) {
    const id = key(at);
    const { size } = this.settings;
    const where = this.point(at);
    const isHole = !external && this.holes.has(id);
    const fog = this.isFog(at);
    const pieces = this.stackAt(at);
    const draft = this.draft;
    const current = !!draft && same(this.current(draft), at);
    const isLast = !external && !fog && last.has(id);
    const isMain = isLast && sameOptional(primary, at);
    const road = roads.get(id);
    const hasDuck = !this.pendingDuck && sameOptional(this.duck, at);
    const selected = current || sameOptional(draft?.from, at) || !!draft?.drops.some(drop => same(drop.at, at));
    const number =
      current && draft
        ? String(draft.held.length)
        : this.prefs.counts !== false && pieces.length > 1
          ? String(pieces.length)
          : '';
    const description = hasDuck
      ? 'duck'
      : fog
        ? 'hidden'
        : external
          ? current
            ? 'current square'
            : 'drop into void'
          : isHole
            ? 'void'
            : pieces.length
              ? `${pieces.length > 1 ? `${pieces.length} stones, top: ` : ''}${COLORS[top(pieces)!.color]} ${KINDS[top(pieces)!.kind].toLowerCase()}`
              : 'empty';
    const old = this.cells.get(id);
    if (this.options!.runtime) {
      // Layout changes (theme, orientation, visibility, etc.) clear the grid. For a
      // position-only patch the dynamic contents below depend just on this look.
      const look = JSON.stringify([isLast, isMain, current, selected, description, number, road]);
      if (old && this.squareLooks.get(id) === look) return;
      this.squareLooks.set(id, look);
    }
    const button = element('button', `tak-square ${(at.x + at.y) % 2 === 0 ? 'is-dark' : 'is-light'}`);
    button.type = 'button';
    button.dataset.key = id;
    button.dataset.coord = external ? `void(${at.x},${at.y})` : coord(at);
    button.tabIndex = -1;
    button.style.left = `${(where.x * 100) / size}%`;
    button.style.top = `${(where.y * 100) / size}%`;
    button.classList.toggle('is-hole', isHole);
    button.classList.toggle('is-void', external);
    button.classList.toggle('is-fog', fog);
    button.classList.toggle('is-last', isLast);
    button.classList.toggle('is-last-main', isMain);
    button.classList.toggle('is-current', current);
    button.classList.toggle('is-selected', selected);
    const ring = external || isHole ? 0 : this.ringOf(at);
    if (ring) button.append(element('span', `tak-hl tak-ring ring${ring}`));
    button.append(element('span', 'tak-hl tak-hl-last'), element('span', 'tak-hl tak-hl-pick'));
    if (road && (this.prefs.roads !== false || road.win)) {
      button.classList.add(`p${PLAYER[road.color]}`);
      const layer = element('span', 'tak-road');
      const lit = road.win ? 'win' : 'conn';
      for (const side of ['s', 'w', 'n', 'e'] as const) {
        if (!road[side]) continue;
        const edge = (side === 'n' && where.y === 0) || (side === 'e' && where.x === size - 1);
        layer.append(element('span', `${side} ${lit}${edge ? ' edge' : ''}`));
      }
      if (layer.childElementCount) layer.append(element('span', `center ${lit}`));
      button.append(layer);
    }
    if (fog) button.append(element('span', 'tak-fog'));
    if (!external && !isHole) button.append(element('span', 'tak-cd'));
    if (number) {
      const label = element('span', 'tak-count', number);
      label.style.color = this.inkOn(at, ring, isLast, isMain);
      button.append(label);
    }
    button.setAttribute('aria-label', `${button.dataset.coord}, ${description}`);
    button.addEventListener('click', event => this.keyClick(event, `square:${id}`));
    button.addEventListener('focus', () => {
      if (!button.matches(':focus-visible')) return;
      this.focus = at;
      this.setTabStop(at);
      this.renderHover();
    });
    this.cells.set(id, button);
    if (old) old.replaceWith(button);
    else grid.append(button);
  }

  private setTabStop(p: Pos) {
    const target = key(p);
    for (const [id, cell] of this.cells) {
      const index = id === target ? 0 : -1;
      if (cell.tabIndex !== index) cell.tabIndex = index;
    }
  }

  /** A preview group: its pieces stay opaque, the group as a whole is what fades. */
  private ghostGroup(layer: HTMLElement): HTMLElement {
    const group = element('span', 'tak-ghost');
    layer.append(group);
    return group;
  }

  /** Let a layer's previews give back the pieces they hid in the pieces layer. */
  private release(layer: HTMLElement) {
    const mine = this.hidden.get(layer);
    if (!mine) return;
    for (const node of mine) {
      let kept = false;
      for (const [other, nodes] of this.hidden) if (other !== layer && nodes.has(node)) kept = true;
      if (!kept) node.classList.remove('is-crushed');
    }
    this.hidden.delete(layer);
  }

  /** Take the wall a preview flattens out of the pieces layer, so it does not show through. */
  private flatten(layer: HTMLElement, at: Pos) {
    const node = this.stackTops.get(key(at));
    if (!node) return;
    node.classList.add('is-crushed');
    const mine = this.hidden.get(layer) ?? new Set<HTMLElement>();
    mine.add(node);
    this.hidden.set(layer, mine);
  }

  /**
   * Draw what a move lays on `at`, in the place the finished stack will put it. Only the
   * incoming pieces are drawn; the stack already there stays in the pieces layer, except that
   * a lone capstone flattens the wall it covers, and that wall is drawn flat here instead.
   */
  private drawGhost(layer: HTMLElement, group: HTMLElement, at: Pos, incoming: Piece[]) {
    if (!incoming.length) return;
    const base = this.stackAt(at);
    const crush = incoming.length === 1 && incoming[0].kind === 'C' && top(base)?.kind === 'S';
    const stack = crush ? [...base.slice(0, -1), { ...base[base.length - 1], kind: 'F' as const }] : base;
    const carry = Math.max(1, this.settings.sides[top(incoming)!.color].carry);
    const total = stack.length + incoming.length;
    const overflow = Math.max(0, total - 10 - carry);
    const where = this.point(at);
    const draw = (piece: Piece, z: number) => {
      const small = total - z > carry;
      this.put(
        group,
        this.piece(piece, { small }),
        where,
        stackRise(piece.kind, z, total, carry) - (small ? SPACING * overflow : 0),
        z + 1,
      );
    };
    if (crush) {
      draw(stack[stack.length - 1], stack.length - 1);
      this.flatten(layer, at);
    }
    incoming.forEach((piece, i) => draw(piece, stack.length + i));
  }

  /**
   * The pieces a drop lays on `at`, by the rules: the whole remaining hand, except that a wall
   * takes only a lone capstone as the final drop, and the void takes no capstone unless the
   * side allows it.
   */
  private dropOnto(at: Pos, held: Piece[]): Piece[] {
    if (!held.length) return [];
    if (this.isVoid(at) && !this.side.voidCaps) {
      const cap = held.findIndex(piece => piece.kind === 'C');
      return cap < 0 ? held : held.slice(0, cap);
    }
    if (top(this.stackAt(at))?.kind === 'S') {
      const last = top(held)!;
      return last.kind === 'C' ? [last] : [];
    }
    return held;
  }

  /** A short-lived message floating up above a square, e.g. a refused probe. */
  flashMessage(at: Pos, text: string): void {
    const layer = this.feedbackLayer;
    if (!layer || !this.options || !text) return;
    const where = this.point(at);
    const node = element('span', 'tak-message', text);
    node.style.left = `${((where.x + 0.5) * 100) / this.settings.size}%`;
    node.style.top = `${(where.y * 100) / this.settings.size}%`;
    node.addEventListener('animationend', () => node.remove());
    layer.append(node);
  }

  /** Ghosts preview what a click on the hovered square does. */
  private renderHover() {
    const layer = this.hoverLayer;
    if (!layer || !this.options) return;
    layer.replaceChildren();
    this.release(layer);
    this.aimCell?.classList.remove('is-aim');
    this.aimCell = undefined;
    // Keyboard focus stands in for the pointer; a square merely focused by a click does not.
    const keyboard = this.view.contains(document.activeElement) && document.activeElement!.matches(':focus-visible');
    const hovered = this.hover ?? (keyboard ? this.focus : undefined);
    const cell = hovered && this.cells.get(key(hovered));
    if (!cell || !hovered || !this.canPlay()) return;
    if (this.pendingDuck) {
      if (!cell.classList.contains('is-legal')) return;
      this.put(this.ghostGroup(layer), this.piece('duck'), this.point(hovered), 0, 1);
      return;
    }
    if (this.draft) {
      // Any square along the row or column of a legal drop aims that drop, so the ghost sits
      // on the square the click or key press would actually reach, not on the hovered one.
      const target = this.aim(this.draft, hovered);
      if (!target || same(target, this.current(this.draft))) return;
      const incoming = this.dropOnto(target, this.draft.held);
      if (!incoming.length) return;
      cell.classList.add('is-aim');
      this.aimCell = cell;
      this.drawGhost(layer, this.ghostGroup(layer), target, incoming);
      return;
    }
    if (!cell.classList.contains('is-legal')) return;
    const kind = this.placementAt(hovered, false);
    if (kind && !this.samePlacement(hovered, kind)) {
      this.drawGhost(layer, this.ghostGroup(layer), hovered, [{ color: this.reserveColor, kind }]);
    }
  }

  private render(layoutChanged = false) {
    if (!this.options) return;
    const { state, settings, runtime } = this.options;
    const prefs = this.prefs;
    const { size } = settings;
    // Keep the grid and overlays attached while input and live snapshots change the
    // position. A draft that can enter the external void ring changes the grid itself.
    const patch =
      !layoutChanged &&
      settings.order === 'kung-fu' &&
      !!runtime &&
      runtime.at === undefined &&
      this.cells.size === size * size &&
      !(this.draft && !this.side.torus && this.side.void !== 'off');
    const playing = this.canPlay();
    const focused =
      document.activeElement instanceof HTMLButtonElement &&
      this.view.contains(document.activeElement) &&
      document.activeElement.matches(':focus-visible')
        ? document.activeElement
        : undefined;
    const focusedReserve = focused?.closest<HTMLElement>('.tak-reserve')?.dataset.color;
    const focusedKind = focused?.dataset.kind;
    this.restoreFocus = !!focused?.dataset.key;
    const last = new Set(prefs.lastMove !== false ? state.last.map(key) : []);
    const projected = this.draft ? this.projection(this.draft) : undefined;
    this.shown = this.pendingDuck?.state.board ?? projected ?? state.board;
    if (!patch) {
      this.cells.clear();
      this.squareLooks.clear();
      this.reserveCards.clear();
    }
    const showReserves = prefs.reserves !== false;
    const turnless = settings.order === 'simultak' || settings.order === 'kung-fu';
    const view = this.view;
    if (!patch) {
      const style = BOARD_STYLES.find(candidate => candidate === prefs.style) as BoardStyle | undefined;
      const theme = (this.theme = resolveTheme(prefs.theme, style && { boardStyle: style }));
      view.style.setProperty('--tak-size', String(size));
      for (const [name, value] of Object.entries(theme.colors)) view.style.setProperty(`--q-color-${name}`, value);
      view.style.setProperty('--piece-border-width', String(theme.vars['piece-border-width']));
      view.style.setProperty('--rings-opacity', String(theme.vars['rings-opacity']));
      view.style.setProperty('--p1-text', theme.player1Dark ? theme.colors.textLight : theme.colors.textDark);
      view.style.setProperty('--p2-text', theme.player2Dark ? theme.colors.textLight : theme.colors.textDark);
      view.style.setProperty('--axis-text', theme.secondaryDark ? theme.colors.textLight : theme.colors.textDark);
      this.root.style.setProperty('--tak-backdrop', theme.colors.secondary);
    }
    const theme = this.theme;
    const isTorus = this.options.actor ? this.side.torus : settings.sides.W.torus || settings.sides.B.torus;
    view.className = [
      'tak-board',
      theme.boardStyle,
      theme.boardChecker ? 'checker' : '',
      this.vertical ? 'vertical' : 'horizontal',
      showReserves ? 'has-reserves' : '',
      prefs.rounded ? 'is-rounded' : '',
      isTorus ? 'is-torus' : '',
      state.result ? 'is-over' : turnless ? 'turn-both' : `turn-${PLAYER[state.turn]}`,
    ]
      .filter(Boolean)
      .join(' ');
    view.dataset.phase = this.pendingDuck ? 'duck' : this.draft ? 'spread' : 'place';
    view.dataset.interactive = String(playing);

    const grid = patch ? this.grid! : (this.grid = element('div', 'tak-grid'));
    grid.setAttribute('role', 'group');
    grid.setAttribute(
      'aria-label',
      `${size} by ${size} Tak board${settings.order === 'kung-fu' ? ', real time' : settings.order === 'simultak' ? ', simultaneous turns' : `, ${COLORS[state.turn]} to move`}`,
    );
    const roads = this.roads();
    const rows = !patch && prefs.coords !== false ? element('div', 'tak-ranks') : undefined;
    const cols = !patch && prefs.coords !== false ? element('div', 'tak-files') : undefined;
    rows?.setAttribute('aria-hidden', 'true');
    cols?.setAttribute('aria-hidden', 'true');
    for (let row = 0; row < size; row++) {
      const y = prefs.flip ? row : size - 1 - row;
      rows?.append(element('span', '', String(y + 1)));
      for (let col = 0; col < size; col++) {
        const x = prefs.flip ? size - 1 - col : col;
        if (!row) cols?.append(element('span', '', coord({ x, y: 0 })[0]));
        this.square(grid, { x, y }, false, last, top(state.last), roads);
      }
    }
    // The void is a ring of squares around the board, shown only where the hand can go.
    const moves = this.draft ? this.candidates(this.draft, projected) : [];
    const current = this.draft && this.current(this.draft);
    const outside = new Map<string, Pos>();
    if (current && !this.inside(current)) outside.set(key(current), current);
    for (const { at } of moves) if (!this.inside(at)) outside.set(key(at), at);
    for (const at of outside.values()) this.square(grid, at, true, last, undefined, roads);
    for (const [id, cell] of this.cells) {
      const at = position(id);
      const legal =
        playing &&
        (this.pendingDuck
          ? this.pendingDuck.targets.has(id)
          : this.draft
            ? same(this.current(this.draft), at) || moves.some(move => same(move.at, at))
            : (!this.kind && this.canPick(at)) || !!this.placementAt(at, false));
      cell.classList.toggle('is-legal', legal);
    }

    const pieces = element('div', 'tak-pieces');
    pieces.setAttribute('aria-hidden', 'true');
    this.stackTops.clear();
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const at = { x, y };
        if (!current || !same(current, at)) this.renderStack(pieces, at, this.stackAt(at));
      }
    if (this.draft && current) this.renderStack(pieces, current, this.stackAt(current), this.draft.held);
    const duck = this.pendingDuck ? undefined : this.duck;
    if (duck) this.put(pieces, this.piece('duck'), this.point(duck), 0, 15);
    const reserveLook =
      showReserves && runtime
        ? JSON.stringify([
            (['W', 'B'] as const).map(color => this.reserveOf(color)),
            this.kind,
            this.reserveColor,
            playing,
            this.canPlaceKind('F'),
            this.canPlaceKind('S'),
            this.canPlaceKind('C'),
          ])
        : '';
    const moveNumber = `${Math.floor(state.ply / 2) + 1}.`;
    if (patch) {
      grid.querySelector('.tak-pieces')!.replaceWith(pieces);
      const turn = view.querySelector('.tak-turn');
      if (turn) this.renderTurn(turn as HTMLElement);
      const number = view.querySelector('.tak-move-number');
      if (number && number.textContent !== moveNumber) number.textContent = moveNumber;
      if (reserveLook !== this.reserveLook) view.querySelector('.tak-reserves')!.replaceWith(this.renderReserves());
    } else {
      this.premoveLayer = element('div', 'tak-premoves');
      this.hoverLayer = element('div', 'tak-hover');
      this.flightLayer = element('div', 'tak-flights');
      this.feedbackLayer = element('div', 'tak-feedback');
      // Both preview layers are new, so whatever the old ones hid is gone with them.
      this.hidden.clear();
      for (const layer of [this.premoveLayer, this.hoverLayer, this.flightLayer, this.feedbackLayer])
        layer.setAttribute('aria-hidden', 'true');
      this.countdown = element('div', 'tak-countdown');
      this.countdown.hidden = true;
      grid.append(pieces, this.premoveLayer, this.hoverLayer, this.flightLayer, this.countdown, this.feedbackLayer);

      const parts: HTMLElement[] = [];
      if (prefs.turn !== false || this.options!.hasClocks) parts.push(this.renderTurn());
      if (prefs.moveNumber !== false && showReserves && !this.vertical)
        parts.push(element('div', 'tak-move-number', moveNumber));
      if (rows && cols) parts.push(rows, cols);
      parts.push(grid);
      if (showReserves) parts.push(this.renderReserves());
      view.replaceChildren(...parts);
    }
    this.reserveLook = reserveLook;
    const tab =
      (this.focus && this.cells.get(key(this.focus))) ||
      [...this.cells.values()].find(cell => cell.classList.contains('is-legal')) ||
      this.cells.values().next().value;
    if (tab) {
      if (patch) this.setTabStop(position(tab.dataset.key!));
      else tab.tabIndex = 0;
      if (this.restoreFocus && document.activeElement !== tab) tab.focus({ preventScroll: true });
    }
    if (focusedReserve && focusedKind)
      this.reserveCards
        .get(focusedReserve as Color)
        ?.querySelector<HTMLButtonElement>(`[data-kind="${focusedKind}"]`)
        ?.focus({ preventScroll: true });
    this.renderPremoves();
    this.renderHover();
    this.renderFlights();
    this.startTimers();
  }

  private renderClocks(): HTMLElement {
    if (this.clockStrip) return this.clockStrip;
    const strip = (this.clockStrip = element('div', 'tak-clocks'));
    for (const color of ['W', 'B'] as const) {
      const box = element('div', `tak-clock p${PLAYER[color]}`);
      box.setAttribute('role', 'timer');
      box.setAttribute('aria-label', `${COLORS[color]} clock`);
      const digits = element('span', 'tak-clock-digits');
      const whole = element('span', '', '—'),
        tenth = element('small');
      digits.append(whole, tenth);
      box.append(digits);
      strip.append(box);
      this.clockNodes.set(color, { box, whole, tenth });
    }
    return strip;
  }

  /** Player names over a bar that is split by the flat count, with the side to move underlined. */
  private renderTurn(existing?: HTMLElement): HTMLElement {
    const { settings, state, names, hasClocks } = this.options!;
    const section = existing ?? element('section', 'tak-turn');
    if (existing) {
      // Keep the mounted clock strip attached so a running heartbeat animation does not restart on every move.
      for (const child of [...section.children]) if (child !== this.clockStrip) child.remove();
      if (hasClocks && (!this.clockStrip || this.clockStrip.parentElement !== section))
        section.append(this.renderClocks());
    } else if (hasClocks) {
      // Re-attaching the clock strip restarts CSS animations; refresh each delay so the beat resumes seamlessly.
      const now = performance.now();
      for (const clock of this.clockNodes.values()) {
        if (clock.beatEpoch !== undefined)
          clock.box.style.setProperty('--tak-heartbeat-delay', heartbeatDelay(now - clock.beatEpoch));
      }
      section.append(this.renderClocks());
    }
    if (this.prefs.turn === false) {
      section.setAttribute('aria-label', 'Game clocks');
      return section;
    }
    const board = this.allowedVisibility
      ? Object.fromEntries(Object.entries(state.board).filter(([id]) => this.allowedVisibility!.has(id)))
      : state.board;
    const score = flatCount({ ...state, board }, settings);
    const { komi } = settings;
    const flats = { W: score.W, B: score.B - komi };
    const bonus = { W: Math.max(0, -komi), B: Math.max(0, komi) };
    const showFlats = this.prefs.flatDiff !== false;
    const sum = score.W + bonus.W + flats.B + bonus.B;
    const least = 100 / settings.size;
    const share = showFlats && sum > 0 ? Math.max(least, Math.min(100 - least, (100 * (flats.W + bonus.W)) / sum)) : 50;
    // Under fog only the viewer's own flats are all accounted for; the other side's total is a guess.
    const unknown = (color: Color) => (this.allowedVisibility && color !== this.viewer ? '?' : '');
    section.setAttribute(
      'aria-label',
      `${this.allowedVisibility ? 'Visible flats' : 'Flats'}: White ${flats.W}${unknown('W')}, Black ${flats.B}${unknown('B')}${komi ? `, komi ${komi}` : ''}`,
    );
    const bars = element('div', 'tak-turn-names');
    for (const color of ['W', 'B'] as const) {
      const n = PLAYER[color];
      const bar = element('div', `tak-bar p${n}`);
      bar.style.width = `${(color === 'W' ? share : 100 - share).toFixed(2)}%`;
      const total = flats[color] + bonus[color];
      if (showFlats && bonus[color] && total > 0) {
        const strip = element('span', `tak-komi${this.theme[`player${n}Dark`] ? ' dark' : ''}`);
        strip.style.width = `${(100 * bonus[color]) / total}%`;
        bar.append(strip);
      }
      const extra = bonus[color] ? komiText(bonus[color]) : '';
      const count = !showFlats
        ? extra && `+${extra}`
        : !extra
          ? String(flats[color])
          : color === 'W'
            ? `${extra}+${flats.W}`
            : `${flats.B}+${extra}`;
      const inner = element('div', 'tak-bar-inner');
      const name = element('span', 'tak-bar-name', names?.[color] || COLORS[color]);
      const number = element('span', 'tak-bar-flats', count && showFlats ? `${count}${unknown(color)}` : count);
      inner.append(...(color === 'W' ? [name, number] : [number, name]));
      bar.append(inner);
      bars.append(bar);
    }
    const track = element('div', 'tak-turn-track');
    // The underline follows the bars, so it always sits under the name of the side to move.
    for (const color of ['W', 'B'] as const) {
      const mark = element('span', `p${PLAYER[color]}`);
      mark.style.width = `${(color === 'W' ? share : 100 - share).toFixed(2)}%`;
      track.append(mark);
    }
    section.append(bars, track);
    if (settings.order === 'thue-morse' && !state.result) {
      const strip = element('div', 'tak-turn-order');
      const sequence: string[] = [];
      for (let offset = 0; offset < 20 && Number.isSafeInteger(state.ply + offset); offset++) {
        const color = scheduledTurn(state.ply, state.turn, settings.order, offset);
        sequence.push(COLORS[color]);
        strip.append(element('span', `p${PLAYER[color]}`));
      }
      strip.title = `Thue-Morse turn order, starting with the current turn: ${sequence.join(', ')}`;
      strip.setAttribute('role', 'img');
      strip.setAttribute('aria-label', strip.title);
      section.append(strip);
    }
    return section;
  }

  /**
   * Each player's reserve is one strip: a pile of flats and, at its far end, the capstones.
   * The two never share space, and each is a single target as large as its part of the strip.
   */
  private renderReserves(): HTMLElement {
    const section = element('section', 'tak-reserves');
    section.setAttribute('aria-label', 'Piece reserves');
    const vertical = this.vertical;
    const length = vertical ? this.settings.size / 2 : this.settings.size;
    for (const color of ['W', 'B'] as const) {
      const { stones, caps, known } = this.reserveOf(color);
      const start = this.settings.sides[color];
      const mine = color === this.reserveColor;
      // A count the server withholds is shown as the guess it is, with a question mark behind it.
      const unknown = known ? '' : '?';
      const card = element('div', 'tak-reserve');
      card.dataset.color = color;
      this.reserveCards.set(color, card);
      // Slots follow the starting reserve, so pieces keep their place as the reserve empties.
      const capSlots = Math.min(MAX_CAPS, Math.max(caps, start.caps));
      const capStep = capSlots > 1 ? Math.min(0.32, 1 / (capSlots - 1)) : 0;
      const capZone = capSlots ? 0.1 + (capSlots - 1) * capStep + STONE + (vertical ? 0.15 : 0.12) : 0;
      const flatSlots = Math.min(MAX_FLATS, Math.max(stones, start.stones));
      const room = length - capZone - STONE - (vertical ? 0.2 : 0.12 + 0.14);
      const flatStep = flatSlots > 1 ? Math.min(vertical ? 0.2 : 0.11, Math.max(0, room) / (flatSlots - 1)) : 0;
      const zones: [Kind, number, number, number, number][] = [
        ['C', caps, Math.min(caps, MAX_CAPS), capStep, 0.1],
        ['F', stones, Math.min(stones, MAX_FLATS), flatStep, vertical ? 0.1 : 0.12],
      ];
      for (const [kind, count, shown, step, base] of zones) {
        if (kind === 'C' && !capSlots) continue;
        const button = element('button', `tak-reserve-pick tak-reserve-${kind.toLowerCase()}`);
        button.type = 'button';
        button.dataset.kind = kind;
        button.style.setProperty('--tak-zone', String(capZone));
        button.disabled = !this.canPlay() || !mine || !this.canPlaceKind(kind);
        const selected = mine && (kind === this.kind || (kind === 'F' && this.kind === 'S'));
        button.setAttribute('aria-pressed', String(selected));
        button.setAttribute(
          'aria-label',
          `${COLORS[color]}: ${count}${unknown} ${kind === 'F' ? 'stones' : 'capstones'} in reserve${selected && kind === 'F' && this.kind === 'S' ? ', wall selected' : ''}`,
        );
        button.title =
          kind === 'F' && !button.disabled && this.canPlaceKind('S') ? 'Select flat; click again for wall' : '';
        for (let i = 0; i < shown; i++) {
          const head = i === shown - 1;
          const stone = this.piece(
            { color, kind: head && selected && this.kind === 'S' ? 'S' : kind },
            { raised: head && selected, text: head && kind === 'C' && count > 3 ? `${count}${unknown}` : '' },
          );
          stone.style.setProperty('--tak-at', String(base + i * step));
          stone.style.setProperty('--tak-raise', head && selected ? '1' : '0');
          stone.style.zIndex = String(i + 1);
          button.append(stone);
        }
        button.addEventListener('click', event => this.keyClick(event, `reserve:${color}:${kind}`));
        card.append(button);
      }
      const meter = element('span', 'tak-cd');
      meter.setAttribute('aria-hidden', 'true');
      const label = element('span', 'tak-reserve-count', `${stones}${unknown}`);
      label.setAttribute('aria-hidden', 'true');
      card.append(meter, label);
      section.append(card);
    }
    return section;
  }

  /** Queued moves as outlined ghosts (the piece to be placed and its duck) or a thin arrow along the spread. */
  private renderPremoves() {
    const layer = this.premoveLayer;
    if (!layer) return;
    layer.replaceChildren();
    this.release(layer);
    const ns = 'http://www.w3.org/2000/svg';
    const size = this.settings.size;
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
    const line = (a: Pos, b: Pos, head: boolean) => {
      const path = document.createElementNS(ns, 'line');
      path.setAttribute('x1', String(a.x + 0.5));
      path.setAttribute('y1', String(a.y + 0.5));
      path.setAttribute('x2', String(b.x + 0.5));
      path.setAttribute('y2', String(b.y + 0.5));
      svg.append(path);
      if (!head) return;
      // An open arrowhead at the last drop.
      const angle = Math.atan2(b.y - a.y, b.x - a.x),
        length = 0.16;
      const tip = { x: b.x + 0.5, y: b.y + 0.5 };
      const barb = (turn: number) =>
        `${tip.x - length * Math.cos(angle + turn)},${tip.y - length * Math.sin(angle + turn)}`;
      const arrow = document.createElementNS(ns, 'polyline');
      arrow.setAttribute('points', `${barb(0.6)} ${tip.x},${tip.y} ${barb(-0.6)}`);
      svg.append(arrow);
    };
    for (const premove of this.premoves) {
      const { action } = premove;
      if (action.type === 'place') {
        const color = swapPending(this.options!.state, this.settings, premove.actor)
          ? opposite(premove.actor)
          : premove.actor;
        const group = this.ghostGroup(layer);
        this.drawGhost(layer, group, action.at, [{ color, kind: action.kind }]);
        if (action.duck) this.put(group, this.piece('duck'), this.point(action.duck), 0, 1);
      } else if (action.type === 'spread') {
        // While its stack is in hand, the queued spread is about to be replaced or withdrawn.
        if (this.draft && same(this.draft.from, action.from)) continue;
        let from = action.from;
        action.drops.forEach((drop, i) => {
          const a = this.point(from),
            delta = this.flightDelta({ actor: premove.actor, from, to: drop.at });
          const end = { x: a.x + delta.x, y: a.y + delta.y };
          const b = this.point(drop.at);
          const wraps = end.x !== b.x || end.y !== b.y;
          line(a, end, i === action.drops.length - 1 && !wraps);
          // A torus step leaves one edge and comes back in at the other.
          if (wraps) line({ x: b.x - delta.x, y: b.y - delta.y }, b, i === action.drops.length - 1);
          from = drop.at;
        });
      }
    }
    if (svg.childElementCount) layer.append(svg);
  }

  private renderFlights() {
    const layer = this.flightLayer;
    if (!layer) return;
    layer.replaceChildren();
    const flights =
      this.pendingDuck && this.options!.runtime?.at !== undefined ? [] : (this.options!.runtime?.flights ?? []);
    this.moving = [];
    flights.forEach(flight => {
      // An animated torus crossing exits one edge and enters the opposite edge.
      const delta = this.flightDelta(flight);
      const raw = this.point(flight.to);
      const from = this.point(flight.from);
      const wrap = { x: raw.x - from.x - delta.x, y: raw.y - from.y - delta.y };
      const offsets = wrap.x || wrap.y ? [{ x: 0, y: 0 }, wrap] : [{ x: 0, y: 0 }];
      for (const offset of offsets) {
        const node = element('span', 'tak-flight');
        flight.pieces.forEach((piece, i) => {
          const stone = this.piece(piece, { raised: i === 0 });
          stone.style.transform = `translateY(${-(SPACING * i + LIFT)}%)`;
          stone.style.zIndex = String(i + 1);
          node.append(stone);
        });
        this.moving.push({ node, flight, from: plus(from, offset), delta });
        node.dataset.actor = flight.actor;
        layer.append(node);
      }
    });
  }

  private flightDelta(flight: Pick<Flight, 'actor' | 'from' | 'to'>): Pos {
    const a = this.point(flight.from),
      b = this.point(flight.to);
    const n = this.settings.size;
    const { torus } = this.settings.sides[flight.actor];
    const wrap = (d: number) => (torus && Math.abs(d) > n / 2 ? d - Math.sign(d) * n : d);
    return { x: wrap(b.x - a.x), y: wrap(b.y - a.y) };
  }

  private startTimers() {
    cancelAnimationFrame(this.frame);
    const runtime = this.options!.runtime;
    // Build the work list at snapshot time. A single flight shouldn't cause style
    // writes to every idle square and reserve on every animation frame.
    for (const [host, { meter }] of this.cooldowns) {
      host.classList.toggle('is-cooling', false);
      meter.style.height = '';
    }
    this.cooldowns.clear();
    if (!runtime) return;
    // A frozen replay keeps the cooldowns as they stood at that moment instead of following the clock.
    const now = runtime.at ?? this.options!.now?.() ?? Date.now();
    const start = (host: HTMLElement | undefined, until: number, duration: number) => {
      if (!host || until <= now) return;
      const meter = host.querySelector<HTMLElement>('.tak-cd');
      if (!meter) return;
      host.classList.add('is-cooling');
      this.cooldowns.set(host, { meter, until, duration: Math.max(1, duration) });
    };
    for (const [id, until] of Object.entries(runtime.squares)) {
      const owner = top(this.options!.state.board[id] ?? [])?.color ?? this.actor;
      start(this.cells.get(id), until, this.settings.sides[owner].movementMs);
    }
    for (const [color, card] of this.reserveCards)
      start(card, runtime.placements[color] ?? 0, this.settings.sides[color].placementMs);
    this.tick();
  }

  private tick = () => {
    const runtime = this.options?.runtime;
    if (!runtime) return;
    const frozen = runtime.at !== undefined;
    const now = frozen ? runtime.at! : (this.options?.now?.() ?? Date.now());
    let animate = !frozen && runtime.startAt > now;
    if (this.countdown) {
      const hidden = !animate;
      const text = hidden ? '' : String(Math.ceil((runtime.startAt - now) / 1000));
      if (this.countdown.hidden !== hidden) this.countdown.hidden = hidden;
      if (this.countdown.textContent !== text) this.countdown.textContent = text;
    }
    for (const [host, { meter, until, duration }] of this.cooldowns) {
      if (until <= now) {
        host.classList.toggle('is-cooling', false);
        meter.style.height = '';
        this.cooldowns.delete(host);
      } else {
        meter.style.height = `${100 * Math.min(1, (until - now) / duration)}%`;
        animate ||= !frozen;
      }
    }
    const flightTime = !frozen && this.moving.length ? (this.options?.flightNow?.() ?? now) : now;
    for (const hand of this.moving) {
      const { node, flight, from, delta } = hand;
      animate ||= !frozen && flightTime < flight.arrive;
      // A landed hand stays over its square until the update with the drop replaces it.
      const time = Math.max(0, Math.min(1, (flightTime - flight.depart) / Math.max(1, flight.arrive - flight.depart)));
      if (hand.time === time) continue;
      const unit = 100 / this.settings.size;
      if (hand.time === undefined || delta.x) node.style.left = `${(from.x + delta.x * time) * unit}%`;
      if (hand.time === undefined || delta.y) node.style.top = `${(from.y + delta.y * time) * unit}%`;
      hand.time = time;
    }
    if (animate) this.frame = requestAnimationFrame(this.tick);
  };
}

function sameOptional(a: Pos | undefined, b: Pos | undefined): boolean {
  return a && b ? same(a, b) : a === b;
}
