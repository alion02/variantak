import { actionId, applyAction, coord, flatCount, key, legalSpreadSteps, opposite, visibleSquares } from './rules.js';
import type { Action, Color, Kind, Piece, Pos, Settings, State } from './rules.js';

export interface BoardOptions {
  state: State;
  settings: Settings;
  actor?: Color;
  interactive: boolean;
  prefs?: { coords?: boolean; lastMove?: boolean; reserves?: boolean; flatDiff?: boolean; flip?: boolean; theme?: string };
  visible?: string[];
  runtime?: {
    startAt: number;
    placements: Partial<Record<Color, number>>;
    squares: Record<string, number>;
    flights: { actor: Color; from: Pos; to: Pos; depart: number; arrive: number; pieces: Piece[] }[];
  };
  banned?: Action[];
}

type SpreadAction = Extract<Action, { type: 'spread' }>;
type DropCount = number | 'friendly' | 'all';
type Draft = { from: Pos; held: Piece[]; drops: SpreadAction['drops']; direction?: Pos };
type Flight = NonNullable<BoardOptions['runtime']>['flights'][number];
const DIRS: Pos[] = [{ x: 1, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 0 }, { x: 0, y: -1 }];
const KINDS: Record<Kind, string> = { F: 'Flat', S: 'Wall', C: 'Capstone' };
const COLORS: Record<Color, string> = { W: 'White', B: 'Black' };
const DUCK = '<svg class="tak-duck" viewBox="0 0 32 32" aria-hidden="true"><path d="M4 18 2 13l9 3 3-2V9a5 5 0 0 1 10-1l6 3-6 2v3c0 6-4 10-11 10-5 0-8-3-9-8Z" fill="#efc36b" stroke="#37291c" stroke-width="1.5" stroke-linejoin="round"/><path d="m24 8 6 3-6 2Z" fill="#ef7859" stroke="#37291c" stroke-width="1.2"/><circle cx="21" cy="8" r="1" fill="#37291c"/><path d="M9 19c3 2 6 2 9 0" fill="none" stroke="#90622d" stroke-width="1.4" stroke-linecap="round"/></svg>';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function same(a: Pos, b: Pos) { return a.x === b.x && a.y === b.y; }
function plus(a: Pos, b: Pos): Pos { return { x: a.x + b.x, y: a.y + b.y }; }
function position(id: string): Pos { const [x, y] = id.split(',').map(Number); return { x, y }; }
function top<T>(array: T[]): T | undefined { return array[array.length - 1]; }
function signature(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    const obj = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]]));
  });
}

export class Board {
  private options?: BoardOptions;
  private view = element('div', 'tak-board');
  private grid?: HTMLElement;
  private draft?: Draft;
  private pendingDuck?: { action: Action; state: State; targets: Set<string> };
  private kind: Kind = 'F';
  private pickedReserve = false;
  private hover?: Pos;
  private focus?: Pos;
  private cells = new Map<string, HTMLButtonElement>();
  private shown?: Record<string, Piece[]>;
  private allowedVisibility?: Set<string>;
  private holes = new Set<string>();
  private flightLayer?: HTMLElement;
  private frame = 0;
  private layoutKey = '';
  private runtimeKey = '';
  private previousStateKey = '';
  private lastStatus = '';
  private restoreFocus = false;
  private countdown?: HTMLElement;
  private reserveCards = new Map<Color, HTMLElement>();

  constructor(private root: HTMLElement, private onMove: (action: Action) => void, private onStatus?: (text: string) => void) {
    root.replaceChildren(this.view);
    this.view.addEventListener('click', this.cancelFromFrame);
    this.view.addEventListener('contextmenu', this.cancelFromFrame);
    document.addEventListener('keydown', this.handleKey, true);
    document.addEventListener('click', this.outsideClick);
    document.addEventListener('contextmenu', this.outsideClick);
  }

  get selectedKind(): Kind { return this.kind; }

  setKind(kind: Kind): void {
    if (!this.canPlay()) return;
    if (!this.canPlaceKind(kind)) {
      this.status(`${KINDS[kind]} placement is unavailable.`);
      return;
    }
    this.draft = undefined;
    this.pendingDuck = undefined;
    this.kind = kind;
    this.pickedReserve = kind !== 'F';
    this.render();
    this.status(`${KINDS[kind]} selected.`, true);
  }

  update(options: BoardOptions): void {
    const prev = this.options;
    const actor = options.actor ?? options.state.turn;
    const stateKey = signature(options.state);
    const layoutKey = signature([options.settings, options.prefs, options.visible, options.banned, options.interactive, actor]);
    const runtimeKey = signature(options.runtime);
    const stateChanged = this.previousStateKey !== stateKey;
    const layoutChanged = layoutKey !== this.layoutKey;
    const runtimeChanged = runtimeKey !== this.runtimeKey;
    const keepStatus = !!(this.draft || this.pendingDuck || this.pickedReserve);
    const changedGame = !prev || !options.interactive || !!options.state.result || (prev.actor ?? prev.state.turn) !== actor ||
      signature(prev.settings) !== signature(options.settings) || options.state.ply < prev.state.ply;
    if (changedGame || stateChanged && (options.settings.order !== 'kung-fu' || !this.draft || !this.draftSurvives(prev!.state, options.state))) {
      this.clearDraft();
    }
    this.options = options;
    this.previousStateKey = stateKey;
    this.layoutKey = layoutKey;
    this.runtimeKey = runtimeKey;
    if (layoutChanged || stateChanged) {
      this.holes = new Set(options.settings.holes);
      const visible = options.visible ?? (options.settings.sides[actor].fog && options.actor ? [...visibleSquares(options.state, options.settings, actor)] : undefined);
      this.allowedVisibility = visible && new Set(visible);
      if (this.draft && this.isFog(this.draft.from)) this.clearDraft();
      if ((this.kind !== 'F' || this.pickedReserve) && !this.canPlaceKind(this.kind)) this.clearDraft();
      this.render();
    } else if (runtimeChanged) {
      if (options.runtime) {
        this.renderFlights();
        this.startTimers();
      } else this.render();
    }
    if (keepStatus && !this.draft && !this.pendingDuck && !this.pickedReserve) this.status('', true);
  }

  destroy(): void {
    document.removeEventListener('keydown', this.handleKey, true);
    document.removeEventListener('click', this.outsideClick);
    document.removeEventListener('contextmenu', this.outsideClick);
    this.view.removeEventListener('click', this.cancelFromFrame);
    this.view.removeEventListener('contextmenu', this.cancelFromFrame);
    cancelAnimationFrame(this.frame);
    this.view.remove();
  }

  cancel(): void {
    const active = this.draft || this.pendingDuck || this.pickedReserve || this.kind !== 'F';
    this.clearDraft();
    if (active) {
      this.render();
      this.status('Selection cleared.');
    }
  }

  private get actor(): Color { return this.options!.actor ?? this.options!.state.turn; }
  private get settings(): Settings { return this.options!.settings; }

  private canPlay(): boolean {
    if (!this.options?.interactive || this.options.state.result) return false;
    const { settings, state } = this.options;
    return settings.order === 'simultak' || settings.order === 'kung-fu' || state.turn === this.actor;
  }

  private clearDraft() {
    this.draft = undefined;
    this.pendingDuck = undefined;
    this.kind = 'F';
    this.pickedReserve = false;
    this.lastStatus = '';
  }

  private status(text: string, force = false) {
    if (force || this.lastStatus !== text) this.onStatus?.(text);
    this.lastStatus = text;
  }

  private draftSurvives(prev: State, next: State) {
    const draft = this.draft!;
    return sameOptional(prev.duck, next.duck) && [draft.from, ...draft.drops.map(drop => drop.at)].every(p =>
      signature(prev.board[key(p)]) === signature(next.board[key(p)]));
  }

  private inside(p: Pos): boolean {
    return p.x >= 0 && p.y >= 0 && p.x < this.settings.size && p.y < this.settings.size;
  }

  private isVoid(p: Pos): boolean { return !this.inside(p) || this.holes.has(key(p)); }
  private isFog(p: Pos): boolean { return !this.isVoid(p) && !!this.allowedVisibility && !this.allowedVisibility.has(key(p)); }
  private get side() { return this.settings.sides[this.actor]; }
  private get carry(): number { return this.side.carry; }
  private get openingSwap(): boolean {
    return this.options!.state.ply < 2 && ['swap', 'double', 'noedge'].includes(this.settings.opening);
  }
  private get reserveColor(): Color { return this.openingSwap ? opposite(this.actor) : this.actor; }
  private get forcedFlat(): boolean { return this.openingSwap || (this.actor === 'W' && this.options!.state.ply === 0 && this.settings.opening === 'danish'); }

  private canPlaceKind(kind: Kind) {
    if (!this.options || this.forcedFlat && kind !== 'F') return false;
    const reserve = this.options.state.reserves[this.reserveColor];
    if (kind === 'S' && !this.side.walls) return false;
    if (kind === 'C') return reserve.caps > 0;
    if (this.settings.opening === 'double' && this.options.state.ply === 0) return reserve.stones >= 2;
    if (this.settings.opening === 'danish' && this.options.state.ply === 0 && this.options.state.reserves[opposite(this.actor)].stones === 0) return false;
    return reserve.stones > 0;
  }

  private placementKind(alt: boolean): Kind | undefined {
    if (this.pickedReserve) return this.canPlaceKind(this.kind) ? this.kind : undefined;
    const kinds: Kind[] = alt ? ['C', 'S', 'F'] : ['F', 'S', 'C'];
    return kinds.find(kind => this.canPlaceKind(kind));
  }

  private boardStack(p: Pos): Piece[] {
    return this.isFog(p) ? [] : this.options!.state.board[key(p)] ?? [];
  }

  private canPick(p: Pos): boolean {
    return this.carry > 0 && !this.isVoid(p) && !this.forcedFlat && !sameOptional(this.options!.state.duck, p) && top(this.boardStack(p))?.color === this.actor;
  }

  private canPlaceAt(p: Pos): boolean {
    if (this.isVoid(p) || this.boardStack(p).length || sameOptional(this.options!.state.duck, p)) return false;
    const n = this.settings.size - 1;
    return !(this.settings.opening === 'noedge' && !this.settings.torus && this.options!.state.ply === 0 && (p.x === 0 || p.y === 0 || p.x === n || p.y === n));
  }

  private current(draft: Draft): Pos { return top(draft.drops)?.at ?? draft.from; }

  private neighbor(p: Pos, vector: Pos): Pos {
    const next = plus(p, vector);
    if (!this.settings.torus) return next;
    const n = this.settings.size;
    return { x: (next.x % n + n) % n, y: (next.y % n + n) % n };
  }

  private geometry(draft: Draft): { at: Pos; vector: Pos }[] {
    const from = this.current(draft);
    const used = [draft.from, ...draft.drops.map(drop => drop.at)];
    const previous = used[used.length - 2];
    return DIRS.flatMap(vector => {
      const at = this.neighbor(from, vector);
      if (this.side.snak === 'off' && draft.direction && !same(vector, draft.direction)) return [];
      if (this.side.snak === 'stutterstep' && draft.direction && (vector.x === 0) !== (draft.direction.x === 0)) return [];
      if (this.side.snak === 'snake' && previous && same(at, previous)) return [];
      if (this.side.snak === 'unique' && used.some(p => same(at, p))) return [];
      if (this.isVoid(at) && this.side.void === 'off') return [];
      if (sameOptional(this.options!.state.duck, at)) return [];
      return [{ at, vector }];
    });
  }

  /** Board after just the draft's explicit drops (lifted pieces stay out of it). */
  private projection(draft: Draft): Record<string, Piece[]> {
    const lifted = draft.held.length + draft.drops.reduce((n, drop) => n + drop.count, 0);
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
    const lift = draft.held.length + draft.drops.reduce((n, step) => n + step.count, 0);
    return legalSpreadSteps(this.options!.state, this.settings, draft.from, lift, draft.drops, this.actor);
  }

  private candidates(draft: Draft, board = this.projection(draft)) {
    const legal = this.spreadSteps(draft);
    return this.geometry(draft).filter(({ at }) => {
      if (legal.some(step => same(step.at, at))) return true;
      // A capstone can still crush if we first lower the rest of the pile.
      const target = this.isVoid(at) || this.isFog(at) ? undefined : top(board[key(at)] ?? []);
      return target?.kind === 'S' && draft.held.length > 1 && top(draft.held)?.kind === 'C' &&
        this.spreadSteps(this.withDropHere(draft, draft.held.length - 1)).some(step => same(step.at, at));
    });
  }

  private withDropHere(draft: Draft, count: number): Draft {
    const next = { ...draft, drops: draft.drops.map(drop => ({ ...drop })) };
    this.dropHere(next, count);
    return next;
  }

  private pickup(at: Pos, how: DropCount) {
    if (!this.canPick(at) || this.pickedReserve) return;
    const stack = this.boardStack(at);
    const max = Math.min(this.carry, stack.length);
    let count = how === 'all' ? max : Math.min(max, Number(how));
    if (how === 'friendly') {
      // Take the largest stack that leaves a friendly stone showing at home.
      const firstKept = stack.findIndex((piece, i) => i >= stack.length - max - 1 && i < stack.length - 1 && piece.color === this.actor);
      count = firstKept < 0 ? 0 : stack.length - firstKept - 1;
    }
    if (!count) return;
    this.draft = { from: at, held: stack.slice(-count), drops: [] };
    this.render();
    this.describeCarry();
  }

  private describeCarry() {
    const n = this.draft?.held.length;
    if (n) this.status(`Carrying ${n} ${n === 1 ? 'stone' : 'stones'}.`);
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
      const lifted = draft.held.length + draft.drops.reduce((n, drop) => n + drop.count, 0);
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
      if (!step) {
        if (how === undefined) this.cancel();
        return;
      }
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
      if (!this.canDropAt(at, draft.held.slice(0, count))) {
        this.status('Capstones cannot enter the void.');
        return;
      }
      draft.direction ??= step.vector;
      draft.drops.push({ at, count });
      draft.held = draft.held.slice(count);
      if (draft.held.length && !this.candidates(draft).length && !this.dropHere(draft, draft.held.length)) {
        this.status('No legal exit from the void for the stones in hand.');
        return;
      }
    }
    if (draft.held.length === 0) {
      if (!draft.drops.length) { this.cancel(); return; }
      this.propose({ type: 'spread', from: draft.from, drops: draft.drops });
      return;
    }
    this.keepDraft(draft);
  }

  private keepDraft(draft: Draft) {
    this.draft = draft;
    this.render();
    this.describeCarry();
  }

  private preview(action: Action, skipDuck: boolean): { state?: State; error?: string } {
    try {
      return { state: applyAction(this.options!.state, this.settings, action, this.actor, { deferEnd: true, deferTurn: true, skipDuck }) };
    } catch (error) {
      return { error: error instanceof Error ? error.message : 'Illegal move.' };
    }
  }

  private isBanned(action: Action): boolean {
    const id = actionId(action, this.settings);
    return this.options!.banned?.some(a => actionId(a, this.settings) === id) ?? false;
  }

  private propose(action: Action): boolean {
    const needsDuck = this.side.duck && (action.type === 'place' || action.type === 'spread' && this.settings.order !== 'kung-fu');
    if (!needsDuck && this.isBanned(action)) { this.status('That move is unavailable this round.'); return false; }
    const trial = this.preview(action, needsDuck);
    if (!trial.state) { this.status(trial.error ?? 'Illegal move.'); return false; }
    if (needsDuck) {
      const targets = new Set<string>();
      for (let y = 0; y < this.settings.size; y++) for (let x = 0; x < this.settings.size; x++) {
        const at = { x, y };
        if (this.isVoid(at) || trial.state.board[key(at)]?.length) continue;
        const withDuck = { ...action, duck: at };
        if (!this.isBanned(withDuck) && this.preview(withDuck, false).state) targets.add(key(at));
      }
      if (targets.size) {
        this.pendingDuck = { action, state: trial.state, targets };
        this.draft = undefined;
        this.render();
        this.status('Choose an empty square for the duck.');
        return true;
      }
      const final = this.preview(action, false);
      if (!final.state || this.isBanned(action)) {
        this.status(final.error ?? 'That move is unavailable this round.');
        return false;
      }
    }
    this.submit(action);
    return true;
  }

  private submit(action: Action) {
    this.clearDraft();
    this.render();
    this.status('', true);
    this.onMove(action);
  }

  private activate(at: Pos, alt: boolean) {
    if (!this.canPlay()) return;
    if (this.pendingDuck) {
      const action = { ...this.pendingDuck.action, duck: at };
      if (this.pendingDuck.targets.has(key(at)) && !this.isBanned(action)) this.submit(action);
      else this.status('Choose an empty square for the duck.');
      return;
    }
    if (this.draft) { this.advance(at, alt); return; }
    if (this.canPick(at) && !this.pickedReserve) { this.pickup(at, alt ? 1 : 'all'); return; }
    if (!this.canPlaceAt(at)) return;
    const kind = this.placementKind(alt);
    if (kind) this.propose({ type: 'place', at, kind });
    else this.status('No pieces available to place.');
  }

  private selectReserve(kind: Kind, alt: boolean) {
    if (!this.canPlay() || !this.canPlaceKind(kind)) return;
    if (kind === 'C' && this.pickedReserve && this.kind === 'C') { this.cancel(); return; }
    const next: Kind = kind !== 'F' || !this.canPlaceKind('S') ? kind :
      this.pickedReserve && this.kind === 'S' ? 'F' : alt || this.pickedReserve && this.kind === 'F' ? 'S' : 'F';
    this.setKind(next);
    this.pickedReserve = true;
    this.render();
  }

  private cancelFromFrame = (event: MouseEvent) => {
    if (!(this.draft || this.pendingDuck || this.pickedReserve) || !(event.target instanceof Element) ||
        event.target.closest('.tak-square, .tak-reserve-pick:not(:disabled)')) return;
    event.preventDefault();
    this.cancel();
  };

  private outsideClick = (event: MouseEvent) => {
    if ((this.draft || this.pendingDuck || this.pickedReserve) && !event.composedPath().includes(this.view) &&
        !(event.target instanceof Element && event.target.closest('button[data-kind]'))) this.cancel();
  };

  private handleKey = (event: KeyboardEvent) => {
    if (!this.canPlay() || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
    if (event.target instanceof HTMLElement && event.target.closest('input,textarea,select,[contenteditable],dialog[open]')) return;
    if (event.key === 'Escape' && (this.draft || this.pendingDuck || this.pickedReserve)) {
      event.preventDefault();
      this.cancel();
      return;
    }
    const onSquare = event.target instanceof HTMLElement && this.view.contains(event.target) && event.target.matches('.tak-square');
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
    const how: DropCount | undefined = /^[1-9]$/.test(event.key) ? Number(event.key) :
      event.code === 'Backquote' || event.key === '`' ? 'friendly' : event.key === 'Enter' ? 'all' : undefined;
    if (how === undefined || (event.key === 'Enter' && !this.draft && event.target instanceof HTMLButtonElement)) return;
    if (!this.draft) {
      const at = this.hover ?? (onSquare ? this.focus : undefined);
      if (!at || !this.canPick(at) || this.pickedReserve) return;
      event.preventDefault();
      this.pickup(at, how);
      return;
    }
    const draft = this.draft;
    const current = this.current(draft);
    const hovered = this.hover ?? (onSquare ? this.focus : undefined);
    const next = draft.direction && this.neighbor(current, draft.direction);
    const at = draft.drops.length && this.side.snak === 'off' ? next : hovered ?? next;
    if (!at) return;
    event.preventDefault();
    this.advance(at, false, how);
  };

  private point(p: Pos): Pos {
    const edge = this.settings.size - 1;
    return this.options!.prefs?.flip ? { x: edge - p.x, y: p.y } : { x: p.x, y: edge - p.y };
  }

  private piece(piece: Piece, small = false): HTMLElement {
    const stone = element('span', `tak-piece tak-piece-${piece.color.toLowerCase()} tak-piece-${piece.kind.toLowerCase()}${small ? ' is-small' : ''}`);
    stone.setAttribute('aria-hidden', 'true');
    return stone;
  }

  private stack(pieces: Piece[], lifted = false): HTMLElement {
    const stack = element('span', `tak-stack${lifted ? ' is-lifted' : ''}`);
    stack.setAttribute('aria-hidden', 'true');
    const limit = this.settings.sides[top(pieces)?.color ?? this.actor].carry;
    const normal = lifted ? pieces.length : Math.min(pieces.length, limit);
    const small = pieces.length - normal;
    const spacing = Math.min(7, 44 / Math.max(1, normal - 1));
    const smallSpacing = Math.min(4, 16 / Math.max(1, small - 1));
    for (let i = 0; i < pieces.length; i++) {
      const stone = this.piece(pieces[i], i < small);
      stone.style.setProperty('--tak-level', `${i < small ? i * smallSpacing : (i - small) * spacing}%`);
      stack.append(stone);
    }
    return stack;
  }

  private square(at: Pos, external: boolean, last: Set<string>, primary?: Pos): HTMLButtonElement {
    const id = key(at);
    const isHole = !external && this.holes.has(id);
    const fog = this.isFog(at);
    const pieces = this.shown?.[id] ?? [];
    const button = element('button', `tak-square ${(at.x + at.y) % 2 === 0 ? 'is-dark' : 'is-light'}`);
    button.type = 'button';
    button.dataset.key = id;
    button.dataset.coord = external ? `void(${at.x},${at.y})` : coord(at);
    button.tabIndex = -1;
    button.classList.toggle('is-hole', isHole);
    button.classList.toggle('is-void', external);
    button.classList.toggle('is-fog', fog);
    button.classList.toggle('is-last', last.has(id) && !fog);
    button.classList.toggle('is-last-main', !fog && last.has(id) && sameOptional(primary, at));
    button.classList.toggle('is-origin', sameOptional(this.draft?.from, at));
    button.classList.toggle('is-path', !!this.draft?.drops.some(drop => same(drop.at, at)));
    const duck = this.pendingDuck ? undefined : this.options!.state.duck;
    const hasDuck = sameOptional(duck, at);
    const description = hasDuck ? 'duck' : fog ? 'hidden' : external || isHole ? 'void' : pieces.length ?
      `${pieces.length > 1 ? `${pieces.length} stones, top: ` : ''}${COLORS[top(pieces)!.color]} ${KINDS[top(pieces)!.kind].toLowerCase()}` : 'empty';
    button.setAttribute('aria-label', `${button.dataset.coord}, ${description}`);
    if (!fog && pieces.length) {
      button.append(this.stack(pieces));
      if (pieces.length > 1) button.append(element('span', 'tak-height', String(pieces.length)));
    }
    if (fog) button.append(element('span', 'tak-fog-mark', '?'));
    if (hasDuck) button.insertAdjacentHTML('beforeend', DUCK);
    if (external) button.append(element('span', 'tak-void-label', 'VOID'));
    button.addEventListener('click', () => this.activate(at, false));
    button.addEventListener('contextmenu', event => {
      event.preventDefault();
      this.activate(at, true);
    });
    button.addEventListener('pointerenter', () => { this.hover = at; this.renderHover(); });
    button.addEventListener('pointerleave', () => {
      if (sameOptional(this.hover, at)) this.hover = undefined;
      this.renderHover();
    });
    button.addEventListener('focus', () => {
      this.focus = at;
      this.setTabStop(at);
      this.renderHover();
    });
    this.cells.set(id, button);
    return button;
  }

  private setTabStop(p: Pos) {
    for (const [id, cell] of this.cells) cell.tabIndex = id === key(p) ? 0 : -1;
  }

  private renderHover() {
    if (!this.grid || !this.options) return;
    const hovered = this.hover ?? (this.view.contains(document.activeElement) ? this.focus : undefined);
    const cell = hovered && this.cells.get(key(hovered));
    for (const previous of this.grid.querySelectorAll('.tak-placement-ghost, .tak-duck-ghost')) previous.remove();
    if (!cell || !hovered || !this.canPlay() || !cell.classList.contains('is-legal')) return;
    if (this.pendingDuck) {
      const ghost = element('span', 'tak-duck-ghost');
      ghost.innerHTML = DUCK;
      cell.append(ghost);
    } else if (!this.draft && this.canPlaceAt(hovered)) {
      const kind = this.placementKind(false);
      if (!kind) return;
      const ghost = this.piece({ color: this.reserveColor, kind });
      cell.append(ghost);
      ghost.classList.add('tak-placement-ghost');
    }
  }

  private render() {
    if (!this.options) return;
    const { prefs, state, settings } = this.options;
    const { size } = settings;
    const playing = this.canPlay();
    const focused = document.activeElement instanceof HTMLButtonElement && this.view.contains(document.activeElement) ? document.activeElement : undefined;
    const focusedReserve = focused?.closest<HTMLElement>('.tak-reserve')?.dataset.color;
    const focusedKind = focused?.dataset.kind;
    this.restoreFocus = !!focused?.dataset.key;
    const last = new Set(prefs?.lastMove !== false ? state.last.map(key) : []);
    const projected = this.draft ? this.projection(this.draft) : undefined;
    this.shown = this.pendingDuck?.state.board ?? projected ?? state.board;
    this.cells.clear();
    this.reserveCards.clear();
    this.countdown = undefined;
    this.view.dataset.theme = prefs?.theme ?? 'mint';
    this.view.dataset.turn = state.turn;
    this.view.dataset.actor = this.actor;
    this.view.dataset.kind = this.kind;
    this.view.dataset.phase = this.pendingDuck ? 'duck' : this.draft ? 'spread' : 'place';
    this.view.dataset.interactive = String(playing);
    this.view.style.setProperty('--tak-size', String(size));
    const frame = element('div', 'tak-frame');
    const grid = this.grid = element('div', 'tak-grid');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', `${size} by ${size} Tak board${settings.order === 'kung-fu' ? ', real time' : settings.order === 'simultak' ? ', simultaneous turns' : `, ${COLORS[state.turn]} to move`}`);
    const rows = element('div', 'tak-ranks');
    const cols = element('div', 'tak-files');
    rows.setAttribute('aria-hidden', 'true');
    cols.setAttribute('aria-hidden', 'true');
    for (let row = 0; row < size; row++) {
      const y = prefs?.flip ? row : size - 1 - row;
      rows.append(element('span', '', String(y + 1)));
      for (let col = 0; col < size; col++) {
        const x = prefs?.flip ? size - 1 - col : col;
        if (!row) cols.append(element('span', '', coord({ x, y: 0 })[0]));
        grid.append(this.square({ x, y }, false, last, top(state.last)));
      }
    }
    if (prefs?.coords !== false) frame.append(rows, cols);
    frame.append(grid);
    const moves = this.draft ? this.candidates(this.draft, projected) : [];
    const current = this.draft && this.current(this.draft);
    const inOuterVoid = !!current && !this.inside(current);
    const tray = inOuterVoid ? element('div', 'tak-void-tray') : undefined;
    if (tray) {
      frame.classList.add('has-void-tray');
      grid.append(tray);
      const here = this.square(current!, true, last);
      here.dataset.edge = 'tray';
      here.classList.add('is-current');
      here.setAttribute('aria-label', `${here.dataset.coord}, current square; drop one stone here`);
      here.querySelector('.tak-void-label')!.textContent = 'HOLD';
      tray.append(here);
    }
    for (const { at, vector } of moves) {
      if (this.inside(at)) continue;
      const button = this.square(at, true, last, top(state.last));
      if (tray) {
        button.dataset.edge = 'tray';
        const direction = vector.x ? (vector.x > 0 ? 'E' : 'W') : (vector.y > 0 ? 'N' : 'S');
        button.querySelector('.tak-void-label')!.textContent = direction;
        button.setAttribute('aria-label', `${direction}: ${button.dataset.coord}, drop into void`);
        tray.append(button);
        continue;
      }
      const p = this.point(at);
      const side = p.x < 0 ? 'left' : p.x >= size ? 'right' : p.y < 0 ? 'top' : 'bottom';
      button.dataset.edge = side;
      const line = side === 'left' || side === 'right' ? p.y : p.x;
      button.style.setProperty('--tak-void-offset', `${(line + 0.5) * 100 / size}%`);
      button.setAttribute('aria-label', `${button.dataset.coord}, drop into void`);
      grid.append(button);
    }
    for (const [id, cell] of this.cells) {
      const at = position(id);
      const legal = playing && (this.pendingDuck ? this.pendingDuck.targets.has(id) : this.draft ?
        same(this.current(this.draft), at) || moves.some(move => same(move.at, at)) :
        !this.pickedReserve && this.canPick(at) || this.canPlaceAt(at) && !!this.placementKind(false));
      cell.classList.toggle('is-legal', legal);
    }
    if (this.draft) {
      const at = this.current(this.draft);
      const hand = this.stack(this.draft.held, true);
      const cell = this.cells.get(key(at));
      if (!inOuterVoid && cell) cell.append(hand);
      else {
        // When the hand is in the outer void, keep its pile visible at the nearest edge.
        const p = this.point(at);
        hand.classList.add('is-outside');
        hand.style.left = `${Math.min(size - .65, Math.max(-.35, p.x)) * 100 / size}%`;
        hand.style.top = `${Math.min(size - .65, Math.max(-.35, p.y)) * 100 / size}%`;
        grid.append(hand);
      }
      const count = element('span', 'tak-held-count', String(this.draft.held.length));
      hand.append(count);
    }
    this.flightLayer = element('div', 'tak-flights');
    this.flightLayer.setAttribute('aria-hidden', 'true');
    this.countdown = element('div', 'tak-countdown');
    this.countdown.hidden = true;
    grid.append(this.flightLayer, this.countdown);
    this.view.replaceChildren(frame);
    if (prefs?.reserves !== false) this.view.append(this.renderReserves());
    if (prefs?.flatDiff !== false) this.view.append(this.renderFlatDiff());
    const tab = (this.focus && this.cells.get(key(this.focus))) || [...this.cells.values()].find(cell => cell.classList.contains('is-legal')) || this.cells.values().next().value;
    if (tab) tab.tabIndex = 0;
    if (this.restoreFocus && tab) tab.focus({ preventScroll: true });
    if (focusedReserve && focusedKind) this.reserveCards.get(focusedReserve as Color)?.querySelector<HTMLButtonElement>(`[data-kind="${focusedKind}"]`)?.focus({ preventScroll: true });
    this.renderHover();
    this.renderFlights();
    this.startTimers();
  }

  private renderReserves(): HTMLElement {
    const section = element('section', 'tak-reserves');
    section.setAttribute('aria-label', 'Piece reserves');
    const state = this.pendingDuck?.state ?? this.options!.state;
    const colors: Color[] = this.options!.prefs?.flip ? ['B', 'W'] : ['W', 'B'];
    for (const color of colors) {
      const { stones, caps } = state.reserves[color];
      const card = element('div', 'tak-reserve');
      card.dataset.color = color;
      card.classList.toggle('is-turn', !state.result && this.settings.order !== 'simultak' && this.settings.order !== 'kung-fu' && this.options!.state.turn === color);
      this.reserveCards.set(color, card);
      const header = element('div', 'tak-reserve-header');
      header.append(element('span', 'tak-reserve-title', COLORS[color]), element('span', 'tak-reserve-caption', 'Reserve'));
      const bank = element('div', 'tak-reserve-bank');
      for (const [kind, count] of [['F', stones], ['C', caps]] as const) {
        const button = element('button', `tak-reserve-pick tak-reserve-${kind.toLowerCase()}`);
        button.type = 'button';
        button.dataset.kind = kind;
        button.disabled = !this.canPlay() || color !== this.reserveColor || !this.canPlaceKind(kind);
        const selected = color === this.reserveColor && this.pickedReserve && (kind === this.kind || kind === 'F' && this.kind === 'S');
        button.setAttribute('aria-pressed', String(selected));
        button.setAttribute('aria-label', `${COLORS[color]}: ${count} ${kind === 'F' ? 'stones' : 'capstones'} in reserve${selected && kind === 'F' && this.kind === 'S' ? ', wall selected' : ''}`);
        button.title = kind === 'F' && !button.disabled && this.canPlaceKind('S') ? 'Select flat; click again for wall' : '';
        const chips = element('span', 'tak-reserve-pieces');
        const shown = Math.min(count, kind === 'F' ? 10 : 4);
        chips.style.setProperty('--tak-bank-count', String(Math.max(1, shown)));
        for (let i = 0; i < shown; i++) {
          const chip = this.piece({ color, kind: i === shown - 1 && selected && this.kind === 'S' ? 'S' : kind });
          chip.style.setProperty('--tak-bank-i', String(i));
          chips.append(chip);
        }
        if (!count) chips.classList.add('is-empty');
        button.append(chips, element('span', 'tak-reserve-count', String(count)));
        button.addEventListener('click', () => this.selectReserve(kind, false));
        button.addEventListener('contextmenu', event => {
          event.preventDefault();
          if (!button.disabled) this.selectReserve(kind, true);
        });
        bank.append(button);
      }
      const meter = element('span', 'tak-placement-cooldown');
      meter.setAttribute('aria-hidden', 'true');
      card.append(header, bank, meter);
      section.append(card);
    }
    return section;
  }

  private renderFlatDiff(): HTMLElement {
    const { settings, state } = this.options!;
    const board = this.allowedVisibility ? Object.fromEntries(Object.entries(state.board).filter(([id]) => this.allowedVisibility!.has(id))) : state.board;
    const score = flatCount({ ...state, board }, settings);
    const [w, b] = Array.isArray(score) ? score : [score.W, score.B];
    const diff = (w ?? 0) - (b ?? 0);
    const caption = `${this.allowedVisibility ? 'Visible flat' : 'Flat'} diff.`;
    const bar = element('section', 'tak-flat-diff');
    bar.setAttribute('aria-label', `${caption} White ${w}, Black ${b}${settings.komi ? ' including komi' : ''}`);
    const lead = diff ? `${COLORS[diff > 0 ? 'W' : 'B']} +${Math.abs(diff)}` : 'Even';
    const counts = element('span', 'tak-flat-counts');
    const colors: Color[] = this.options!.prefs?.flip ? ['B', 'W'] : ['W', 'B'];
    for (const color of colors) {
      const stat = element('span', `tak-flat-count is-${color.toLowerCase()}`);
      stat.append(this.piece({ color, kind: 'F' }), element('span', '', String(color === 'W' ? w : b)));
      counts.append(stat);
    }
    const balance = element('span', 'tak-flat-balance');
    const first = colors[0] === 'W' ? w : b;
    const pct = w + b > 0 ? 100 * first / (w + b) : w === b ? 50 : first === Math.max(w, b) ? 100 : 0;
    balance.style.setProperty('--tak-balance', `${Math.max(0, Math.min(100, pct))}%`);
    balance.dataset.first = colors[0];
    balance.setAttribute('aria-hidden', 'true');
    bar.append(element('span', 'tak-flat-label', caption), counts, balance, element('span', 'tak-flat-lead', lead));
    return bar;
  }

  private renderFlights() {
    const layer = this.flightLayer;
    if (!layer) return;
    layer.replaceChildren();
    const flights = this.options!.runtime?.flights ?? [];
    flights.forEach((flight, index) => {
      // An animated torus crossing exits one edge and enters the opposite edge.
      const delta = this.flightDelta(flight);
      const raw = this.point(flight.to);
      const from = this.point(flight.from);
      const wrap = { x: raw.x - from.x - delta.x, y: raw.y - from.y - delta.y };
      const offsets = wrap.x || wrap.y ? [{ x: 0, y: 0 }, wrap] : [{ x: 0, y: 0 }];
      for (const offset of offsets) {
        const node = this.stack(flight.pieces, true);
        node.classList.add('tak-flight');
        node.dataset.index = String(index);
        node.dataset.x = String(offset.x);
        node.dataset.y = String(offset.y);
        node.dataset.actor = flight.actor;
        layer.append(node);
      }
    });
  }

  private flightDelta(flight: Flight): Pos {
    const a = this.point(flight.from), b = this.point(flight.to);
    const n = this.settings.size;
    const wrap = (d: number) => this.settings.torus && Math.abs(d) > n / 2 ? d - Math.sign(d) * n : d;
    return { x: wrap(b.x - a.x), y: wrap(b.y - a.y) };
  }

  private startTimers() {
    cancelAnimationFrame(this.frame);
    if (this.options?.runtime) this.tick();
  }

  private tick = () => {
    const runtime = this.options?.runtime;
    if (!runtime) return;
    const now = Date.now();
    let animate = runtime.startAt > now;
    if (this.countdown) {
      this.countdown.hidden = runtime.startAt <= now;
      this.countdown.textContent = runtime.startAt > now ? String(Math.ceil((runtime.startAt - now) / 1000)) : '';
    }
    const progress = (until: number, duration: number) => Math.max(0, Math.min(1, (until - now) / Math.max(1, duration)));
    for (const [id, cell] of this.cells) {
      const until = runtime.squares[id] ?? 0;
      animate ||= until > now;
      cell.classList.toggle('is-cooling', until > now);
      cell.style.setProperty('--tak-cooldown', String(progress(until, this.settings.movementMs)));
    }
    for (const [color, card] of this.reserveCards) {
      const until = runtime.placements[color] ?? 0;
      animate ||= until > now;
      card.classList.toggle('is-cooling', until > now);
      card.style.setProperty('--tak-cooldown', String(progress(until, this.settings.placementMs)));
    }
    for (const node of this.flightLayer?.querySelectorAll<HTMLElement>('.tak-flight') ?? []) {
      const flight = runtime.flights[Number(node.dataset.index)];
      if (!flight) continue;
      animate ||= now < flight.arrive;
      node.hidden = now >= flight.arrive;
      const time = Math.max(0, Math.min(1, (now - flight.depart) / Math.max(1, flight.arrive - flight.depart)));
      const from = this.point(flight.from), d = this.flightDelta(flight);
      const unit = 100 / this.settings.size;
      node.style.left = `${(from.x + d.x * time + Number(node.dataset.x)) * unit}%`;
      node.style.top = `${(from.y + d.y * time + Number(node.dataset.y)) * unit}%`;
    }
    if (animate) this.frame = requestAnimationFrame(this.tick);
  };
}

function sameOptional(a: Pos | undefined, b: Pos | undefined): boolean { return a && b ? same(a, b) : a === b; }
