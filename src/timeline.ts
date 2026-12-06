import {
  actionId, applyAction, coord, defaultSettings, initialState, settleFlights,
  type Action, type Color, type FlightView, type Settings, type State,
} from './rules.js';

export type Entry = {
  action?: Action;
  state: State;
  actor?: Color;
  label?: string;
  visible?: string[];
  at?: number;
  flights?: FlightView[];
};

export type Branch = {
  id: number;
  parentId: number;
  forkIndex: number;
  moveIndex: number;
  head: string;
  entries: Entry[];
};

export type BranchSummary = Pick<Branch, 'id' | 'parentId' | 'forkIndex' | 'head'>;

export function notation(action: Action | undefined, settings: Settings, actor?: Color): string {
  if (!action) return 'Start';
  const torus = actor ? settings.sides[actor].torus : settings.sides.W.torus || settings.sides.B.torus;
  let ptn: string;
  switch (action.type) {
    case 'place': ptn = (action.kind === 'F' ? '' : action.kind) + coord(action.at); break;
    case 'pie': ptn = 'Swap colors'; break;
    case 'pass': ptn = 'Pass'; break;
    case 'spread': {
      const total = action.drops.reduce((n, d) => n + d.count, 0);
      let previous = action.from;
      const dirs = action.drops.map(d => {
        let x = d.at.x - previous.x, y = d.at.y - previous.y;
        if (torus) {
          if (Math.abs(x) === settings.size - 1) x = -Math.sign(x);
          if (Math.abs(y) === settings.size - 1) y = -Math.sign(y);
        }
        previous = d.at;
        return x > 0 ? '>' : x < 0 ? '<' : y > 0 ? '+' : '-';
      });
      const straight = dirs.every(d => d === dirs[0]);
      ptn = (total > 1 ? total : '') + coord(action.from) + (straight
        ? dirs[0] + (dirs.length > 1 ? action.drops.map(d => d.count).join('') : '')
        : action.drops.map((d, i) => `${dirs[i]}${d.count}`).join(''));
      break;
    }
  }
  return ptn + (action.duck ? ` / D${coord(action.duck)}` : '');
}

export function entryLabel(entry: Entry, settings: Settings): string {
  if (entry.action && entry.label) return `${notation(entry.action, settings, entry.actor)} (${entry.label.toLowerCase()})`;
  if (entry.label) return entry.label;
  if (entry.action) return notation(entry.action, settings, entry.actor);
  return 'Hidden move';
}

/** Whether an entry is a move or terminal event rather than an intermediate kung-fu flight frame. */
export function isStepEntry(entries: readonly Entry[], index: number): boolean {
  if (index <= 0) return index === 0 && entries.length > 0;
  const entry = entries[index];
  if (!entry) return false;
  return !!(entry.action || entry.label || entry.state.result || entry.state.ply !== entries[index - 1].state.ply);
}

const sameMove = (a: Entry | undefined, b: Entry): boolean =>
  !!a?.action && !!b.action && a.actor === b.actor && actionId(a.action) === actionId(b.action);

const position = (s: string) => ({ x: s.charCodeAt(0) - 97, y: Number(s[1]) - 1 });
const place = (at: string, kind: 'F' | 'S' | 'C' = 'F'): Action => ({ type: 'place', at: position(at), kind });
const spread = (from: string, at: string): Action => ({ type: 'spread', from: position(from), drops: [{ at: position(at), count: 1 }] });
export const sandboxSettings = defaultSettings(5);
export function openingDemo(): Entry[] {
  const entries: Entry[] = [{ state: initialState(sandboxSettings) }];
  const actions = [
    place('a1'), place('e5'), place('c3'), place('b2'), place('d3'), place('c2'), place('b3'),
    place('d2'), place('c4', 'S'), place('d4', 'C'), place('e3'), spread('c2', 'c3'), spread('b3', 'c3'), place('a4'),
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
  selected = 0;
  index = -1;
  time?: number;
  main: Entry[];

  constructor(main: Entry[]) { this.main = main; }

  get entries(): Entry[] { return this.lines.find(v => v.id === this.selected)?.entries ?? this.main; }
  get cursor(): number { return this.index < 0 ? this.entries.length - 1 : Math.min(this.index, this.entries.length - 1); }
  get current(): Entry { return this.entries[this.cursor]; }
  get atLive(): boolean { return !this.selected && this.index < 0 && this.time === undefined; }
  get isTimed(): boolean { return !this.selected && this.entries.length > 0 && this.entries[0].at !== undefined; }
  get branches(): BranchSummary[] {
    return this.lines.map(({ id, parentId, forkIndex, head }) => ({ id, parentId, forkIndex, head }));
  }

  get stepIndices(): number[] {
    const entries = this.entries;
    const out: number[] = [];
    for (let i = 0; i < entries.length; i++) if (isStepEntry(entries, i)) out.push(i);
    return out;
  }

  get activeStep(): number {
    const cursor = this.cursor;
    const steps = this.stepIndices;
    let active = steps[0] ?? 0;
    for (const s of steps) {
      if (s <= cursor) active = s;
      else break;
    }
    return active;
  }

  timeRange(liveEnd?: number): { start: number; end: number; current: number } | undefined {
    if (!this.isTimed) return undefined;
    const entries = this.entries;
    const start = entries[0].at!;
    const lastAt = entries.at(-1)?.at ?? start;
    const end = Math.max(start, liveEnd !== undefined ? Math.max(lastAt, liveEnd) : lastAt);
    const current = this.index < 0 && this.time === undefined
      ? end : Math.min(end, Math.max(start, this.time ?? entries[this.cursor]?.at ?? end));
    return { start, end, current };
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
    const active = this.activeStep;
    const pos = Math.max(0, steps.indexOf(active));
    if (delta < 0) {
      const activeAt = this.entries[active]?.at;
      const afterActive = this.cursor > active || (this.time !== undefined && activeAt !== undefined && this.time > activeAt);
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
    if (!unmasked || this.selected || this.index < 0 || prevTime === undefined) return;
    if (prevEntry?.action && prevTime === prevEntry.at) {
      const match = main.findIndex(h => h.at === prevTime && sameMove(h, prevEntry));
      if (match >= 0) { this.move(match); return; }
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
      .map(l => l.parentId === id ? { ...l, parentId: removed.parentId, forkIndex: Math.min(l.forkIndex, removed.forkIndex) } : l);
    if (this.selected === id) {
      this.selected = this.lines.some(l => l.id === removed.parentId) ? removed.parentId : 0;
      this.move(removed.forkIndex);
    }
  }

  private depthOf(parentId: number): number {
    let depth = 0;
    let cur = parentId;
    while (cur) {
      depth++;
      cur = this.lines.find(l => l.id === cur)?.parentId ?? 0;
    }
    return depth;
  }

  append(entry: Entry, name: string, editMain = false, settings?: Settings) {
    const parentId = this.selected;
    const entries = this.entries;
    const forkIndex = this.cursor;
    const forkEntry = entries[forkIndex];
    const hasFlights = !!(forkEntry?.flights?.length && settings);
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
    const existing = this.lines.find(l =>
      l.parentId === parentId && l.forkIndex === forkIndex && sameMove(l.entries[l.moveIndex], entry));
    if (existing) {
      this.selected = existing.id;
      this.move(existing.moveIndex);
      return;
    }
    const branchEntries = entries.slice(0, forkIndex + 1);
    if (hasFlights) {
      branchEntries.push({
        state: settleFlights(forkEntry.state, settings!, forkEntry.flights),
        label: 'Flights land',
      });
    }
    const basePly = branchEntries.at(-1)?.state.ply ?? 0;
    const moveIndex = branchEntries.length;
    branchEntries.push(entry);
    const moveNum = Math.floor(basePly / 2) + 1;
    const depth = this.depthOf(parentId);
    const head = `${'> '.repeat(depth)}${entry.actor === 'B' ? `${moveNum}...` : `${moveNum}.`} ${name}`;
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
    'road': 'by road', 'crossroads': 'by crossroads', 'flat': 'on flats', 'flats': 'on flats',
    'flat count': 'on flats', 'board fill': 'on flats', 'fill': 'on flats', 'flat out': 'on flats',
    'flat-out': 'on flats', 'no-legal-actions': 'on flats', 'timeout': 'on time', 'time': 'on time',
    'resign': 'by resignation', 'resignation': 'by resignation',
  };
  const detail = label[reason] ?? `(${result.reason})`;
  return name ? `${name} wins ${detail}` : `Draw ${detail}`;
}
