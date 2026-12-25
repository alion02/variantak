import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Board, type BoardOptions } from '../board.js';
import type { Action, Piece, Pos } from '../rules.js';
import { applyAction, defaultSettings, initialState } from '../rules.js';

class FakeClassList {
  constructor(private el: FakeElement) {}
  private set() {
    return new Set(this.el.className.split(/\s+/).filter(Boolean));
  }
  private write(values: Set<string>) {
    this.el.className = [...values].join(' ');
  }
  add(...names: string[]) {
    const s = this.set();
    for (const n of names) s.add(n);
    this.write(s);
  }
  remove(...names: string[]) {
    const s = this.set();
    for (const n of names) s.delete(n);
    this.write(s);
  }
  toggle(name: string, force?: boolean) {
    const s = this.set();
    const on = force ?? !s.has(name);
    if (on) s.add(name);
    else s.delete(name);
    this.write(s);
    return on;
  }
  contains(name: string) {
    return this.set().has(name);
  }
}

class FakeElement {
  className = '';
  classList = new FakeClassList(this);
  dataset: Record<string, string | undefined> = {};
  attrs = new Map<string, string>();
  style: Record<string, string> & { setProperty(k: string, v: string): void } = Object.assign(
    {} as Record<string, string>,
    {
      setProperty(this: Record<string, string>, k: string, v: string) {
        this[k] = v;
      },
    },
  );
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  textContent = '';
  tabIndex = 0;
  disabled = false;
  hidden = false;
  title = '';
  type = '';
  clientWidth = 480;
  clientHeight = 480;
  listeners = new Map<string, ((event: unknown) => void)[]>();

  constructor(public tagName: string) {}
  get childElementCount() {
    return this.children.length;
  }
  setAttribute(name: string, value: string) {
    this.attrs.set(name, value);
  }
  append(...nodes: FakeElement[]) {
    for (const node of nodes) {
      node.remove();
      node.parentElement = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes: FakeElement[]) {
    for (const child of this.children) child.parentElement = null;
    this.children = [];
    this.append(...nodes);
  }
  replaceWith(node: FakeElement) {
    const parent = this.parentElement;
    if (!parent) return;
    node.remove();
    parent.children[parent.children.indexOf(this)] = node;
    node.parentElement = parent;
    this.parentElement = null;
  }
  remove() {
    if (!this.parentElement) return;
    const siblings = this.parentElement.children;
    const idx = siblings.indexOf(this);
    if (idx >= 0) siblings.splice(idx, 1);
    this.parentElement = null;
  }
  contains(node: unknown): boolean {
    if (node === this) return true;
    return this.children.some(child => child.contains(node));
  }
  matches(selector: string): boolean {
    return selector
      .split(',')
      .map(s => s.trim())
      .some(part => {
        if (part.startsWith('.')) return this.classList.contains(part.slice(1));
        return false;
      });
  }
  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  addEventListener(type: string, fn: (event: unknown) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (event: unknown) => void) {
    const list = this.listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }
  dispatch(type: string, event: unknown) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }
  focus() {}
  blur() {}
}

type FakeDom = {
  root: FakeElement;
  docListeners: Map<string, ((event: unknown) => void)[]>;
  setPointTarget: (el: FakeElement | null) => void;
  framePending: () => boolean;
  stepFrame: () => void;
};

function withFakeDom(fn: (ctx: FakeDom) => void) {
  const docListeners = new Map<string, ((event: unknown) => void)[]>();
  let frame: (() => void) | undefined;
  let pointTarget: FakeElement | null = null;
  const fakeDocument = {
    body: new FakeElement('body'),
    activeElement: null as FakeElement | null,
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    addEventListener: (type: string, handler: (event: unknown) => void) => {
      const list = docListeners.get(type) ?? [];
      list.push(handler);
      docListeners.set(type, list);
    },
    removeEventListener: (type: string, handler: (event: unknown) => void) => {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(handler);
      if (idx >= 0) list.splice(idx, 1);
    },
    elementFromPoint: () => pointTarget,
  };
  const globals = globalThis as Record<string, unknown>;
  const saved: Record<string, unknown> = {};
  const patches: Record<string, unknown> = {
    document: fakeDocument,
    Node: FakeElement,
    Element: FakeElement,
    HTMLElement: FakeElement,
    HTMLButtonElement: FakeElement,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    getComputedStyle: () => ({ paddingLeft: '0', paddingRight: '0', paddingTop: '0', paddingBottom: '0' }),
    requestAnimationFrame: (fn: () => void) => {
      frame = fn;
      return 1;
    },
    cancelAnimationFrame: () => {
      frame = undefined;
    },
  };
  for (const [k, v] of Object.entries(patches)) {
    saved[k] = globals[k];
    globals[k] = v;
  }
  try {
    fn({
      root: new FakeElement('div'),
      docListeners,
      setPointTarget: el => {
        pointTarget = el;
      },
      framePending: () => !!frame,
      stepFrame: () => {
        const fn = frame;
        frame = undefined;
        assert.ok(fn);
        fn();
      },
    });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globals[k];
      else globals[k] = v;
    }
  }
}

function renderedPieces(layer: FakeElement) {
  return layer.querySelectorAll('.tak-piece').map(box => {
    const stone = box.children[0];
    const kind = stone.classList.contains('duck')
      ? 'duck'
      : stone.classList.contains('C')
        ? 'C'
        : stone.classList.contains('S')
          ? 'S'
          : 'F';
    // A preview fades as a group: the pieces in it are opaque and carry no ghost class of their own.
    return {
      left: box.style.left,
      top: box.style.top,
      kind,
      ghost: !!box.parentElement?.classList.contains('tak-ghost'),
    };
  });
}

function ghostGroups(layer: FakeElement) {
  return layer.children.filter(child => child.classList.contains('tak-ghost'));
}

/** The pieces of the one preview group in a layer, bottom first, as the finished stack will hold them. */
function previewPieces(layer: FakeElement) {
  const groups = ghostGroups(layer);
  assert.equal(groups.length, 1);
  return groups[0].children.map(box => {
    const stone = box.children[0];
    const kind = stone.classList.contains('duck')
      ? 'duck'
      : stone.classList.contains('C')
        ? 'C'
        : stone.classList.contains('S')
          ? 'S'
          : 'F';
    return {
      color: stone.classList.contains('p1') ? 'W' : stone.classList.contains('p2') ? 'B' : undefined,
      kind,
      left: box.style.left,
      top: box.style.top,
      rise: box.style.transform,
      ownGhost: box.classList.contains('is-ghost'),
    };
  });
}

test('timed boards keep clock nodes and digits across moves and with the turn indicator off', () => {
  withFakeDom(({ root }) => {
    const settings = defaultSettings();
    const state = initialState(settings);
    const board = new Board(root as unknown as HTMLElement, () => {});
    const opts = { state, settings, interactive: false };
    board.update(opts);
    assert.equal(root.querySelector('.tak-clocks'), null);
    board.update({ ...opts, hasClocks: true });
    const strip = root.querySelector('.tak-clocks')!;
    assert.equal(strip.parentElement?.children[1].className, 'tak-turn-names');
    const [white, black] = strip.children;
    assert.equal(white.attrs.get('aria-label'), 'White clock');
    assert.equal(black.attrs.get('aria-label'), 'Black clock');
    const square = root.querySelector('.tak-square');
    board.setClock('W', { secs: 9, tenth: 4, heartbeat: 600, nextIn: 100 });
    board.setClock('B', { secs: 62, nextIn: Infinity });
    assert.equal(root.querySelector('.tak-square'), square);
    assert.deepEqual(
      white.children[0].children.map(n => n.textContent),
      ['9.', '4'],
    );
    assert.equal(white.children[0].children[1].tagName, 'small');
    assert.equal(white.classList.contains('is-heartbeat'), true);
    assert.equal(white.style['--tak-heartbeat-delay'], '-600ms');
    assert.equal(black.classList.contains('is-heartbeat'), false);
    assert.deepEqual(
      black.children[0].children.map(n => n.textContent),
      ['1:02', ''],
    );
    // In-sync ticks keep the running CSS animation untouched.
    board.setClock('W', { secs: 9, tenth: 4, heartbeat: 605, nextIn: 95 });
    assert.equal(white.style['--tak-heartbeat-delay'], '-600ms');
    // A phase jump (e.g. undo or clock resync) snaps the CSS animation to the new phase.
    board.setClock('W', { secs: 8, tenth: 8, heartbeat: 200, nextIn: 100 });
    assert.equal(white.style['--tak-heartbeat-delay'], '-200ms');
    const moved = applyAction(state, settings, { type: 'place', kind: 'F', at: { x: 0, y: 0 } });
    board.update({ ...opts, hasClocks: true, state: moved });
    assert.equal(root.querySelector('.tak-clocks'), strip);
    assert.equal(white.classList.contains('is-heartbeat'), true);
    board.update({ ...opts, hasClocks: true, prefs: { turn: false } });
    assert.equal(root.querySelector('.tak-turn-names'), null);
    assert.equal(root.querySelector('.tak-clocks'), strip);
    // In live kung-fu, board patches keep the clock strip mounted inside the same turn section.
    const kungFu = { ...defaultSettings(), order: 'kung-fu' as const };
    const kfState = initialState(kungFu);
    const kfRuntime = { startAt: 0, placements: {}, squares: {}, flights: [], pending: [] };
    board.update({
      state: kfState,
      settings: kungFu,
      interactive: true,
      actor: 'W',
      hasClocks: true,
      runtime: kfRuntime,
    });
    const kfTurn = root.querySelector('.tak-clocks')!.parentElement;
    board.update({
      state: applyAction(kfState, kungFu, { type: 'place', kind: 'F', at: { x: 0, y: 0 } }),
      settings: kungFu,
      interactive: true,
      actor: 'W',
      hasClocks: true,
      runtime: kfRuntime,
    });
    assert.equal(root.querySelector('.tak-clocks')!.parentElement, kfTurn);
    board.setClock('W', undefined);
    assert.deepEqual(
      white.children[0].children.map(n => n.textContent),
      ['—', ''],
    );
    assert.equal(white.classList.contains('is-heartbeat'), false);
    assert.equal(white.style['--tak-heartbeat-delay'], '');
    board.destroy();
  });
});

test('board CSS animates the clock heartbeat from 120% back to 100% with ease-out every second', () => {
  const css = readFileSync(new URL('../../public/board.css', import.meta.url), 'utf8');
  assert.match(
    css,
    /\.tak-clock\.is-heartbeat\s*\{[^}]*animation:\s*tak-clock-heartbeat\s+1s\s+ease-out\s+var\(--tak-heartbeat-delay,\s*0ms\)\s+infinite/,
  );
  assert.match(
    css,
    /@keyframes\s+tak-clock-heartbeat\s*\{\s*from\s*\{\s*transform:\s*scale\(1\.2\);\s*\}\s*to\s*\{\s*transform:\s*scale\(1\);\s*\}\s*\}/,
  );
});

test('Thue-Morse turn strip shows 20 turns starting with the viewed turn, including an inverted TPS schedule', () => {
  withFakeDom(({ root }) => {
    const settings = defaultSettings();
    settings.order = 'thue-morse';
    const board = new Board(root as unknown as HTMLElement, () => {});
    const update = (state = initialState(settings), prefs: BoardOptions['prefs'] = {}) =>
      board.update({ state, prefs, settings, interactive: false });
    const strip = () => root.querySelector('.tak-turn-order');
    const colors = () =>
      strip()
        ?.children.filter(n => n.tagName === 'span')
        .map(n => (n.className === 'p1' ? 'W' : 'B'))
        .join('');
    update();
    assert.equal(colors(), 'WBBWBWWBBWWBWBBWBWWB');
    assert.match(strip()!.attrs.get('aria-label')!, /starting with the current turn: White, Black, Black, White/);

    settings.tps = 'x5/x5/x5/x5/x5 1 2'; // White instead of the usual Black at ply 2.
    const state = initialState(settings);
    update(state);
    assert.equal(colors()?.slice(0, 6), 'WBWBBW');
    assert.equal(root.querySelector('.tak-move-number')?.textContent, '2.');
    update({ ...state, ply: 3 });
    assert.equal(root.querySelector('.tak-move-number')?.textContent, '2.');
    update({ ...state, ply: 4 });
    assert.equal(root.querySelector('.tak-move-number')?.textContent, '3.');
    update(state, { turn: false });
    assert.equal(strip(), null);
    update({ ...state, result: { winner: 'W', reason: 'resignation' } });
    assert.equal(strip(), null);

    settings.order = 'doubled';
    update(state);
    assert.equal(strip(), null);
    assert.equal(root.querySelector('.tak-move-number')?.textContent, '2.');
    settings.order = 'alternating';
    update(state);
    assert.equal(root.querySelector('.tak-move-number')?.textContent, '2.');
    board.destroy();
  });
});

test('kung-fu placement premove stays visible while hover hides matching piece and renders differing piece on top', () => {
  withFakeDom(({ root, docListeners, setPointTarget }) => {
    const settings = defaultSettings(5);
    settings.order = 'kung-fu';
    settings.opening = 'none';
    const state = initialState(settings);
    const canceled: Action[] = [];
    const board = new Board(
      root as unknown as HTMLElement,
      () => {},
      undefined,
      action => canceled.push(action),
    );

    const c3: Pos = { x: 2, y: 2 };
    const a1: Pos = { x: 0, y: 0 };
    const placeFlat: Action = { type: 'place', at: c3, kind: 'F' };
    const placeWall: Action = { type: 'place', at: c3, kind: 'S' };
    const makeRuntime = (action: Action) => ({
      startAt: 5000,
      placements: { W: 5000 },
      squares: {},
      flights: [],
      pending: [{ actor: 'W' as const, action }],
    });

    board.update({ state, settings, actor: 'W', interactive: true, runtime: makeRuntime(placeFlat), now: () => 4000 });

    const grid = root.querySelector('.tak-grid')!;
    const premoves = root.querySelector('.tak-premoves')!;
    const hover = root.querySelector('.tak-hover')!;
    const flights = root.querySelector('.tak-flights')!;
    assert.ok(grid.children.indexOf(hover) > grid.children.indexOf(premoves));
    assert.ok(grid.children.indexOf(flights) > grid.children.indexOf(hover));

    const square = (p: Pos) => root.querySelectorAll('.tak-square').find(el => el.dataset.key === `${p.x},${p.y}`)!;
    const moveTo = (target: FakeElement | null) => {
      for (const fn of docListeners.get('pointermove') ?? []) fn({ target });
    };

    // Not hovering anything: premoved flat is shown, hover layer is empty.
    assert.deepEqual(renderedPieces(premoves), [{ left: '40%', top: '40%', kind: 'F', ghost: true }]);
    assert.deepEqual(renderedPieces(hover), []);

    // Hovering another square: premoved flat stays visible, hover preview shows at a1.
    moveTo(square(a1));
    assert.deepEqual(renderedPieces(premoves), [{ left: '40%', top: '40%', kind: 'F', ghost: true }]);
    assert.deepEqual(renderedPieces(hover), [{ left: '0%', top: '80%', kind: 'F', ghost: true }]);

    // Hovering the premove square with the same piece (default Flat): premove stays visible, preview is hidden.
    moveTo(square(c3));
    assert.deepEqual(renderedPieces(premoves), [{ left: '40%', top: '40%', kind: 'F', ghost: true }]);
    assert.deepEqual(renderedPieces(hover), []);

    // Hovering the premove square with a different piece (Wall, then Capstone): premove stays visible, preview renders on top.
    board.toggleKind('S');
    assert.deepEqual(renderedPieces(root.querySelector('.tak-premoves')!), [
      { left: '40%', top: '40%', kind: 'F', ghost: true },
    ]);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-hover')!), [
      { left: '40%', top: '40%', kind: 'S', ghost: true },
    ]);

    board.toggleKind('C');
    assert.deepEqual(renderedPieces(root.querySelector('.tak-premoves')!), [
      { left: '40%', top: '40%', kind: 'F', ghost: true },
    ]);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-hover')!), [
      { left: '40%', top: '40%', kind: 'C', ghost: true },
    ]);

    // Switching back to no selection (Flat) hides the preview again while keeping the premove visible.
    board.cancel();
    assert.deepEqual(renderedPieces(root.querySelector('.tak-premoves')!), [
      { left: '40%', top: '40%', kind: 'F', ghost: true },
    ]);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-hover')!), []);

    // Premoved Wall while hovering c3 with default Flat: premoved Wall stays visible, preview Flat renders on top.
    board.update({ state, settings, actor: 'W', interactive: true, runtime: makeRuntime(placeWall), now: () => 4000 });
    assert.deepEqual(renderedPieces(root.querySelector('.tak-premoves')!), [
      { left: '40%', top: '40%', kind: 'S', ghost: true },
    ]);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-hover')!), [
      { left: '40%', top: '40%', kind: 'F', ghost: true },
    ]);

    // Selecting Wall matches the premoved Wall: premove stays visible, preview is hidden.
    board.toggleKind('S');
    assert.deepEqual(renderedPieces(root.querySelector('.tak-premoves')!), [
      { left: '40%', top: '40%', kind: 'S', ghost: true },
    ]);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-hover')!), []);

    // Clicking c3 with matching Wall cancels the premove and immediately reveals the Wall hover preview.
    const view = root.children[0];
    const target = square(c3);
    setPointTarget(target);
    view.dispatch('pointerdown', { button: 0, pointerId: 1, target });
    for (const fn of docListeners.get('pointerup') ?? []) fn({ button: 0, pointerId: 1, clientX: 0, clientY: 0 });
    assert.deepEqual(canceled, [placeWall]);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-premoves')!), []);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-hover')!), [
      { left: '40%', top: '40%', kind: 'S', ghost: true },
    ]);

    board.destroy();
  });
});

test('a wall hover sits at the final placement height, including on a stack at or above the carry limit', () => {
  withFakeDom(({ root, docListeners }) => {
    const settings = defaultSettings(5);
    settings.opening = 'none';
    settings.sides.W.placeOnOwnStacks = 'any';
    const flat = { color: 'W', kind: 'F' } as const;
    const wall = { color: 'W', kind: 'S' } as const;
    const board = new Board(root as unknown as HTMLElement, () => {});
    const location = (stone: FakeElement) => {
      const { left, top, transform } = stone.parentElement!.style;
      return [left, top, transform];
    };
    for (const depth of [0, 1, settings.sides.W.carry, settings.sides.W.carry + 2]) {
      const state = initialState(settings);
      state.board['1,0'] = Array(depth).fill(flat);
      const options = { state, settings, interactive: true, prefs: { flip: true } };
      board.update(options);
      board.toggleKind('S');
      const target = root.querySelectorAll('.tak-square').find(el => el.dataset.key === '1,0')!;
      for (const fn of docListeners.get('pointermove') ?? []) fn({ target });
      const preview = location(root.querySelector('.tak-hover')!.querySelector('.S')!);
      board.update({ ...options, state: { ...state, board: { '1,0': [...state.board['1,0'], wall] } } });
      assert.deepEqual(preview, location(root.querySelector('.tak-pieces')!.querySelector('.S')!), `depth ${depth}`);
    }
    board.destroy();
  });
});

test('live snapshots retain unaffected squares but update adjacent roads, last move, legality and press targets', () => {
  withFakeDom(({ root, docListeners, setPointTarget }) => {
    const settings = defaultSettings(5);
    settings.order = 'kung-fu';
    settings.opening = 'none';
    const state = initialState(settings);
    const stone = { color: 'W', kind: 'F' } as const;
    state.board = { '0,0': [stone], '1,0': [stone] };
    state.last = [{ x: 0, y: 0 }];
    const options = {
      state,
      settings,
      actor: 'W' as const,
      interactive: true,
      runtime: { startAt: 0, placements: {}, squares: {}, flights: [] },
    };
    const actions: Action[] = [];
    const board = new Board(root as unknown as HTMLElement, a => actions.push(a));
    board.update(options);
    const square = (id: string) => root.querySelectorAll('.tak-square').find(el => el.dataset.key === id)!;
    const untouched = square('4,4'),
      reserves = root.querySelector('.tak-reserves');
    assert.ok(square('0,0').querySelector('.e')); // east road link to b1
    const target = square('1,0');
    root.children[0].dispatch('pointerdown', { button: 0, pointerId: 1, target });

    const next = {
      ...state,
      ply: state.ply + 1,
      board: { '0,0': [stone], '1,1': [stone] },
      last: [
        { x: 1, y: 0 },
        { x: 1, y: 1 },
      ],
    };
    board.update({ ...options, state: next });
    assert.equal(square('4,4'), untouched);
    assert.equal(root.querySelector('.tak-reserves'), reserves);
    assert.equal(square('0,0').querySelector('.e'), null);
    assert.ok(!square('0,0').classList.contains('is-last'));
    assert.ok(square('1,1').classList.contains('is-last-main'));
    assert.equal(square('1,0').attrs.get('aria-label'), 'b1, empty');
    assert.notEqual(square('1,0'), target);
    assert.equal(root.querySelectorAll('.tak-square').filter(el => el.tabIndex === 0).length, 1);

    // b1 changed during the press. Release is on the same coordinate, now empty.
    setPointTarget(square('1,0'));
    for (const fn of docListeners.get('pointerup') ?? []) fn({ button: 0, pointerId: 1, clientX: 0, clientY: 0 });
    assert.deepEqual(actions, [{ type: 'place', at: { x: 1, y: 0 }, kind: 'F' }]);
    assert.equal(square('4,4'), untouched); // an implicit placement needs no local redraw

    // A global legality change still reaches an untouched square and the reserve buttons.
    const depleted = { ...next, reserves: { ...next.reserves!, W: { stones: 0, caps: 0 } } };
    board.update({ ...options, state: depleted });
    assert.ok(!untouched.classList.contains('is-legal'));
    assert.ok(root.querySelectorAll('.tak-reserve-pick').every(el => el.disabled));
    board.destroy();
  });
});

test('board submits the first action of a pair immediately and previews a duck on the second', () => {
  withFakeDom(({ root }) => {
    const settings = defaultSettings(5);
    settings.opening = 'none';
    settings.order = 'thue-morse';
    settings.sides.B.duck = true;
    const start = applyAction(initialState(settings), settings, { type: 'place', at: { x: 0, y: 0 }, kind: 'F' });
    const actions: Action[] = [];
    const board = new Board(root as unknown as HTMLElement, action => actions.push(action));
    const click = (id: string) =>
      root
        .querySelectorAll('.tak-square')
        .find(el => el.dataset.key === id)!
        .dispatch('click', { detail: 0 });
    board.update({ state: start, settings, interactive: true });
    click('1,0');
    const first: Action = { type: 'place', at: { x: 1, y: 0 }, kind: 'F' };
    assert.deepEqual(actions, [first]);

    board.update({ state: applyAction(start, settings, first), settings, interactive: true });
    click('1,0');
    click('1,1');
    assert.equal(root.children[0].dataset.phase, 'duck');
    assert.deepEqual(actions, [first]);
    click('1,0'); // The spread vacated the source, making it a valid duck target.
    assert.deepEqual(actions[1], {
      type: 'spread',
      from: { x: 1, y: 0 },
      drops: [{ at: { x: 1, y: 1 }, count: 1 }],
      duck: { x: 1, y: 0 },
    });
    board.destroy();
  });
});

test('reports every change of the selected piece, so outside controls can follow it', () => {
  withFakeDom(({ root }) => {
    const settings = defaultSettings(5);
    settings.opening = 'none';
    const start = applyAction(initialState(settings), settings, { type: 'place', at: { x: 0, y: 0 }, kind: 'F' });
    const state = applyAction(start, settings, { type: 'place', at: { x: 4, y: 4 }, kind: 'F' });
    const seen: (string | undefined)[] = [];
    const actions: Action[] = [];
    const board: Board = new Board(
      root as unknown as HTMLElement,
      action => actions.push(action),
      () => seen.push(board.selectedKind),
    );
    const click = (id: string) =>
      root
        .querySelectorAll('.tak-square')
        .find(el => el.dataset.key === id)!
        .dispatch('click', { detail: 0 });
    board.update({ state, settings, interactive: true });
    board.toggleKind('S');
    board.toggleKind('S');
    board.toggleKind('C');
    click('1,1');
    assert.deepEqual(actions, [{ type: 'place', at: { x: 1, y: 1 }, kind: 'C' }]);
    board.toggleKind('F');
    board.update({ state, settings, interactive: false });
    assert.deepEqual(seen, ['S', undefined, 'C', undefined, 'F', undefined]);
    board.destroy();
  });
});

test('a live draft keeps its hand through unrelated updates and clears highlights on submit', () => {
  withFakeDom(({ root }) => {
    const settings = defaultSettings(5);
    settings.order = 'kung-fu';
    settings.opening = 'none';
    const state = initialState(settings);
    const flat = { color: 'W', kind: 'F' } as const;
    const from = { x: 0, y: 0 },
      first = { x: 1, y: 0 },
      last = { x: 2, y: 0 };
    state.board = { '0,0': [flat, flat] };
    const options = {
      state,
      settings,
      actor: 'W' as const,
      interactive: true,
      runtime: { startAt: 0, placements: {}, squares: {}, flights: [] },
    };
    const actions: Action[] = [];
    const board = new Board(root as unknown as HTMLElement, a => actions.push(a));
    const square = (id: string) => root.querySelectorAll('.tak-square').find(el => el.dataset.key === id)!;
    board.update(options);
    const unchanged = square('4,4');
    square('0,0').dispatch('click', { detail: 0 });
    assert.equal(square('0,0').querySelector('.tak-count')?.textContent, '2');
    square('1,0').dispatch('click', { detail: 0 });
    const next = { ...state, board: { ...state.board, '3,3': [flat] }, ply: state.ply + 1 };
    board.update({ ...options, state: next });
    assert.ok(square('0,0').classList.contains('is-selected'));
    assert.ok(square('1,0').classList.contains('is-current'));
    assert.equal(square('1,0').querySelector('.tak-count')?.textContent, '1');
    assert.ok(square('2,0').classList.contains('is-legal'));
    assert.equal(square('4,4'), unchanged);
    square('2,0').dispatch('click', { detail: 0 });
    assert.deepEqual(actions, [
      {
        type: 'spread',
        from,
        drops: [
          { at: first, count: 1 },
          { at: last, count: 1 },
        ],
      },
    ]);
    assert.equal(root.querySelector('.is-selected'), null);
    assert.equal(root.querySelector('.is-current'), null);

    // Void-enabled input changes the number of squares; cancel restores the ordinary grid.
    board.update({
      ...options,
      settings: { ...settings, sides: { ...settings.sides, W: { ...settings.sides.W, void: 'return' } } },
    });
    square('0,0').dispatch('click', { detail: 0 });
    assert.ok(root.querySelector('.is-void'));
    board.cancel();
    assert.equal(root.querySelectorAll('.tak-square').length, settings.size ** 2);
    board.destroy();
  });
});

function liveSpreadTable(ctx: FakeDom, stacks: Record<string, Piece[]>, overrides: Partial<BoardOptions> = {}) {
  const { root, docListeners, setPointTarget } = ctx;
  const settings = defaultSettings(5);
  settings.order = 'kung-fu';
  settings.opening = 'none';
  const state = { ...initialState(settings), board: stacks };
  let options: BoardOptions = {
    state,
    settings,
    actor: 'W',
    interactive: true,
    runtime: { startAt: 0, placements: {}, squares: {}, flights: [] },
    ...overrides,
  };
  const actions: Action[] = [],
    canceled: Action[] = [];
  const board = new Board(
    root as unknown as HTMLElement,
    action => actions.push(action),
    undefined,
    action => canceled.push(action),
  );
  board.update(options);
  const square = (id: string) => root.querySelectorAll('.tak-square').find(el => el.dataset.key === id)!;
  return {
    board,
    actions,
    canceled,
    square,
    state,
    runtime: options.runtime!,
    update: (changes: Partial<BoardOptions>) => board.update((options = { ...options, ...changes })),
    click: (id: string) => square(id).dispatch('click', { detail: 0 }),
    down: (id: string) => root.children[0].dispatch('pointerdown', { button: 0, pointerId: 1, target: square(id) }),
    up: (id: string) => {
      setPointTarget(square(id));
      for (const fn of docListeners.get('pointerup') ?? []) fn({ button: 0, pointerId: 1 });
    },
    hand: () => {
      const cell = root.querySelector('.is-current');
      return cell && `${cell.dataset.key}:${cell.querySelector('.tak-count')?.textContent}`;
    },
  };
}

const whiteFlat = { color: 'W', kind: 'F' } as const;
const blackFlat = { color: 'B', kind: 'F' } as const;
const spreadFromA1 = { type: 'spread', from: { x: 0, y: 0 } } as const;

test('a fogged view marks the counts it cannot know with a question mark', () => {
  withFakeDom(({ root }) => {
    const settings = defaultSettings(5);
    settings.opening = 'none';
    const state = { ...initialState(settings), board: { '0,0': [whiteFlat], '4,4': [blackFlat] } };
    // What the server sends under fog: only the squares this viewer can see.
    const masked = { ...state, board: { '0,0': [whiteFlat] } };
    const board = new Board(root as unknown as HTMLElement, () => {});
    const update = (changes: Partial<BoardOptions> = {}) =>
      board.update({ state, settings, actor: 'W' as const, interactive: true, ...changes });
    const reserves = () =>
      root
        .querySelectorAll('.tak-reserve')
        .map(card => `${card.dataset.color}:${card.querySelector('.tak-reserve-count')!.textContent}`);
    const flats = () => root.querySelectorAll('.tak-bar-flats').map(el => el.textContent);
    const picks = () => root.querySelectorAll('.tak-reserve-pick').map(el => el.disabled);
    const own = String(state.reserves!.W.stones),
      theirs = String(state.reserves!.B.stones);

    update();
    assert.deepEqual(reserves(), [`W:${own}`, `B:${theirs}`]);
    assert.deepEqual(flats(), ['1', '1']);

    // The server sends no counts: White's own is derived from its placements, Black's is a guess.
    update({ state: masked, visible: ['0,0'], ownReserves: { stones: 20, caps: 1 } });
    assert.deepEqual(reserves(), ['W:20', `B:${theirs}?`]);
    assert.deepEqual(flats(), ['1', '0?']);
    assert.match(root.querySelector('.tak-turn')!.attrs.get('aria-label')!, /White 1, Black 0\?/);

    // A count the viewer cannot pin down never blocks a placement; a known empty one does.
    update({ state: masked, visible: ['0,0'], ownReserves: { stones: 0, caps: 0 } });
    assert.ok(picks().every(disabled => disabled));
    update({ state: masked, visible: ['0,0'], ownReserves: undefined });
    assert.ok(picks().some(disabled => !disabled));
    assert.deepEqual(reserves(), ['W:20?', `B:${theirs}?`]);

    update(); // An unmasked view is exact again.
    assert.deepEqual(reserves(), [`W:${own}`, `B:${theirs}`]);
    assert.deepEqual(flats(), ['1', '1']);
    board.destroy();
  });
});

test('a chosen fog viewer controls reserve and flat hints even when reviewing as another colour', () => {
  withFakeDom(({ root }) => {
    const settings = defaultSettings(5);
    settings.opening = 'none';
    settings.sides.W.fog = settings.sides.B.fog = 'on';
    const state = { ...initialState(settings), board: { '0,0': [whiteFlat], '4,4': [blackFlat] } };
    const masked = { ...state, board: { '0,0': [whiteFlat] } };
    const board = new Board(root as unknown as HTMLElement, () => {});
    const reserves = () =>
      root
        .querySelectorAll('.tak-reserve')
        .map(card => `${card.dataset.color}:${card.querySelector('.tak-reserve-count')!.textContent}`);
    const flats = () => root.querySelectorAll('.tak-bar-flats').map(el => el.textContent);
    // Black is the analysis actor, but White's fog is on display: White's counts are exact.
    board.update({
      state: masked,
      settings,
      actor: 'B',
      viewer: 'W',
      visible: ['0,0'],
      ownReserves: { stones: 20, caps: 1 },
      interactive: false,
    });
    assert.deepEqual(reserves(), ['W:20', `B:${state.reserves!.B.stones}?`]);
    assert.deepEqual(flats(), ['1', '0?']);
    assert.match(root.querySelector('.tak-turn')!.attrs.get('aria-label')!, /White 1, Black 0\?/);
    board.destroy();
  });
});

test('a refused placement floats a message above the clicked square and removes it when the animation ends', () => {
  withFakeDom(({ root }) => {
    const settings = defaultSettings(5);
    settings.opening = 'none';
    const board = new Board(root as unknown as HTMLElement, () => {});
    board.update({ state: initialState(settings), settings, actor: 'W', interactive: false });
    board.flashMessage({ x: 0, y: 0 }, 'Square is occupied');
    const message = root.querySelector('.tak-message')!;
    assert.equal(message.textContent, 'Square is occupied');
    assert.equal(message.style.left, '10%'); // a1 is the bottom-left column
    assert.equal(message.style.top, '80%'); // above the top edge of that square
    assert.equal(message.parentElement?.classList.contains('tak-feedback'), true);
    message.dispatch('animationend', {});
    assert.equal(root.querySelector('.tak-message'), null);
    board.destroy();
  });
});

test('a kung-fu draft keeps its drops as flats enter and leave the entered path', () => {
  withFakeDom(ctx => {
    const t = liveSpreadTable(ctx, { '0,0': [blackFlat, whiteFlat, whiteFlat], '2,0': [blackFlat] });
    t.click('0,0');
    t.click('1,0');
    t.click('2,0');
    assert.equal(t.hand(), '2,0:1');

    // b1 receives a flat and c1 loses its original flat. Redraw both projected stacks,
    // preserving the drops and the stone in hand. Takeoff need not change ply.
    t.update({ state: { ...t.state, board: { '0,0': structuredClone(t.state.board['0,0']), '1,0': [blackFlat] } } });
    assert.equal(t.hand(), '2,0:1');
    assert.equal(t.square('1,0').attrs.get('aria-label'), 'b1, 2 stones, top: Black flat');
    assert.equal(t.square('2,0').attrs.get('aria-label'), 'c1, White flat');
    t.down('3,0');
    t.update({ state: { ...t.state, board: { ...t.state.board, '1,0': [blackFlat] } } });
    assert.equal(t.hand(), '2,0:1');
    t.up('3,0');
    assert.deepEqual(t.actions, [{ ...spreadFromA1, drops: [1, 2, 3].map(x => ({ at: { x, y: 0 }, count: 1 })) }]);
    t.board.destroy();
  });
});

test('unrelated duck moves and new blockers ahead do not cancel a kung-fu draft', () => {
  withFakeDom(ctx => {
    const t = liveSpreadTable(ctx, { '0,0': [whiteFlat, whiteFlat] });
    t.click('0,0');
    t.click('1,0');
    t.update({ state: { ...t.state, duck: { x: 3, y: 3 } } });
    assert.equal(t.hand(), '1,0:1');
    t.update({ state: { ...t.state, duck: { x: 2, y: 0 } } });
    assert.equal(t.hand(), '1,0:1');
    assert.ok(!t.square('2,0').classList.contains('is-legal'));
    // There is no onward step, but the hand can still be lowered on b1.
    t.click('1,0');
    assert.deepEqual(t.actions, [{ ...spreadFromA1, drops: [{ at: { x: 1, y: 0 }, count: 2 }] }]);
    t.board.destroy();
  });
});

test('a kung-fu draft clears when the origin changes or the entered path becomes illegal', () => {
  withFakeDom(ctx => {
    const visible = ['0,0', '1,0', '2,0'];
    const t = liveSpreadTable(ctx, { '0,0': [whiteFlat, whiteFlat] }, { visible });
    const changesToCancel: Partial<BoardOptions>[] = [
      { state: { ...t.state, board: { '0,0': [whiteFlat, whiteFlat, whiteFlat] } } },
      { state: { ...t.state, board: {} } },
      { state: { ...t.state, board: { ...t.state.board, '1,0': [{ color: 'B', kind: 'S' }] } } },
      { state: { ...t.state, board: { ...t.state.board, '1,0': [{ color: 'B', kind: 'C' }] } } },
      { state: { ...t.state, duck: { x: 1, y: 0 } } },
      { visible: ['0,0', '2,0'] }, // A visibility-only update can hide an entered drop.
      { visible: ['1,0', '2,0'] },
      { interactive: false },
      { actor: 'B' },
      { state: { ...t.state, result: { winner: 'B', reason: 'road' } } },
    ];
    for (const changes of changesToCancel) {
      t.update({ state: t.state, visible, interactive: true, actor: 'W' });
      t.click('0,0');
      t.click('1,0');
      assert.equal(t.hand(), '1,0:1');
      t.update(changes);
      assert.equal(t.hand(), null, JSON.stringify(changes));
    }
    assert.deepEqual(t.actions, []);
    assert.deepEqual(t.canceled, []);
    t.board.destroy();
  });
});

test('a live update between press and release does not reinterpret a drop as a cancel or placement', () => {
  withFakeDom(ctx => {
    const t = liveSpreadTable(ctx, { '0,0': [whiteFlat, whiteFlat] });
    t.click('0,0');
    t.click('1,0');
    t.down('2,0');
    t.update({ state: { ...t.state, duck: { x: 2, y: 0 } } });
    t.up('2,0');
    assert.equal(t.hand(), '1,0:1');

    t.update({ state: t.state });
    t.down('2,0');
    t.update({ state: { ...t.state, board: {} } });
    t.up('2,0');
    assert.equal(t.hand(), null);
    assert.deepEqual(t.actions, []);
    t.board.destroy();
  });
});

test('intentional cancels still work after a kung-fu update', () => {
  withFakeDom(ctx => {
    const queued = { ...spreadFromA1, drops: [{ at: { x: 1, y: 0 }, count: 2 }] };
    const t = liveSpreadTable(ctx, { '0,0': [whiteFlat, whiteFlat] });
    t.click('0,0');
    t.click('1,0');
    t.update({ state: { ...t.state, board: { ...t.state.board, '1,0': [blackFlat] } } });
    assert.equal(t.hand(), '1,0:1');
    for (const fn of ctx.docListeners.get('keydown') ?? []) fn({ key: 'Escape', preventDefault() {} });
    assert.equal(t.hand(), null);

    t.click('0,0');
    t.click('1,0');
    t.down('1,1'); // Off-axis click is still a real cancel.
    t.up('1,1');
    assert.equal(t.hand(), null);

    t.click('0,0');
    t.update({ runtime: { ...t.runtime, pending: [{ actor: 'W', action: queued }] } });
    assert.equal(t.hand(), '0,0:2');
    t.click('0,0');
    t.click('0,0');
    assert.equal(t.hand(), null);
    assert.deepEqual(t.actions, []);
    assert.deepEqual(t.canceled, [queued]);
    t.board.destroy();
  });
});

test('a click or key press along the row or column aims the drop beside the lifted stack', () => {
  withFakeDom(({ root, docListeners }) => {
    const settings = defaultSettings(5);
    settings.order = 'kung-fu';
    settings.opening = 'none';
    const state = initialState(settings);
    const flat = { color: 'W', kind: 'F' } as const;
    state.board = { '0,0': [flat, flat] };
    const options = {
      state,
      settings,
      actor: 'W' as const,
      interactive: true,
      runtime: { startAt: 0, placements: {}, squares: {}, flights: [] },
    };
    const actions: Action[] = [];
    const board = new Board(root as unknown as HTMLElement, a => actions.push(a));
    const square = (id: string) => root.querySelectorAll('.tak-square').find(el => el.dataset.key === id)!;
    const click = (id: string) => square(id).dispatch('click', { detail: 0 });
    const press = (key: string) => {
      for (const fn of docListeners.get('keydown') ?? []) fn({ key, preventDefault() {} });
    };
    const moveTo = (target: FakeElement) => {
      for (const fn of docListeners.get('pointermove') ?? []) fn({ target });
    };
    const hover = () => root.querySelector('.tak-hover')!;
    board.update(options);

    // Off the row and off the column of every step, a click still cancels the spread.
    click('0,0');
    assert.ok(square('0,0').classList.contains('is-selected'));
    click('1,1');
    assert.equal(root.querySelector('.is-selected'), null);
    assert.deepEqual(actions, []);

    // Pointing down the row aims the square beside the lifted stack: the ghost and the
    // pointer mark sit on it, and the number key drops there without touching it.
    click('0,0');
    moveTo(square('4,0'));
    assert.ok(square('4,0').classList.contains('is-aim'));
    // Both stones still in hand are previewed there, not just the one a left click lets go of.
    assert.deepEqual(renderedPieces(hover()), [
      { left: '20%', top: '80%', kind: 'F', ghost: true },
      { left: '20%', top: '80%', kind: 'F', ghost: true },
    ]);
    press('2');
    assert.deepEqual(actions, [{ type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 2 }] }]);
    assert.ok(!square('4,0').classList.contains('is-aim'));
    assert.deepEqual(renderedPieces(hover()), [{ left: '80%', top: '80%', kind: 'F', ghost: true }]);

    // A click far along the row does the same, at every step of the spread.
    click('0,0');
    click('3,0');
    assert.ok(square('1,0').classList.contains('is-current'));
    assert.equal(square('1,0').querySelector('.tak-count')?.textContent, '1');
    click('4,0');
    assert.deepEqual(actions, [
      { type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 2 }] },
      {
        type: 'spread',
        from: { x: 0, y: 0 },
        drops: [
          { at: { x: 1, y: 0 }, count: 1 },
          { at: { x: 2, y: 0 }, count: 1 },
        ],
      },
    ]);
    board.destroy();
  });
});

test('a spread preview shows every remaining piece in one group, where the finished stack will put them', () => {
  withFakeDom(({ root, docListeners }) => {
    const settings = defaultSettings(5);
    settings.opening = 'none';
    const state = initialState(settings);
    const hand: Piece[] = [
      { color: 'W', kind: 'F' },
      { color: 'B', kind: 'F' },
      { color: 'W', kind: 'S' },
    ];
    state.board = { '0,0': hand, '1,0': [{ color: 'B', kind: 'F' }] };
    const actions: Action[] = [];
    const board = new Board(root as unknown as HTMLElement, action => actions.push(action));
    board.update({ state, settings, actor: 'W', interactive: true });
    const square = (id: string) => root.querySelectorAll('.tak-square').find(el => el.dataset.key === id)!;
    const point = (id: string) => {
      for (const fn of docListeners.get('pointermove') ?? []) fn({ target: square(id) });
    };
    const press = (key: string) => {
      for (const fn of docListeners.get('keydown') ?? []) fn({ key, preventDefault() {} });
    };

    square('0,0').dispatch('click', { detail: 0 });
    point('2,0');
    const hover = root.querySelector('.tak-hover')!;
    const preview = previewPieces(hover);
    // The whole hand is previewed on the square the aim reaches, not just its bottommost stone.
    assert.deepEqual(
      preview.map(p => [p.color, p.kind]),
      [
        ['W', 'F'],
        ['B', 'F'],
        ['W', 'S'],
      ],
    );
    assert.ok(preview.every(p => p.left === '20%' && p.top === '80%'));
    assert.ok(
      preview.every(p => !p.ownGhost),
      'pieces in a preview are opaque on their own',
    );

    // Dropping the whole hand there puts those pieces exactly where the preview drew them.
    press('Enter');
    assert.deepEqual(actions, [{ type: 'spread', from: { x: 0, y: 0 }, drops: [{ at: { x: 1, y: 0 }, count: 3 }] }]);
    board.update({ state: applyAction(state, settings, actions[0], 'W'), settings, actor: 'W', interactive: true });
    const landed = root
      .querySelector('.tak-pieces')!
      .querySelectorAll('.tak-piece')
      .filter(box => box.style.left === '20%' && box.style.top === '80%');
    assert.equal(landed.length, 4);
    assert.deepEqual(
      landed.slice(-3).map(box => box.style.transform),
      preview.map(p => p.rise),
    );
    board.destroy();
  });
});

test('a capstone aimed at a wall previews alone on a flattened wall, and hands the wall back afterwards', () => {
  withFakeDom(({ root, docListeners }) => {
    const settings = defaultSettings(5);
    settings.opening = 'none';
    const state = initialState(settings);
    state.board = {
      '0,0': [
        { color: 'W', kind: 'F' },
        { color: 'W', kind: 'C' },
      ],
      '1,0': [{ color: 'B', kind: 'S' }],
    };
    const board = new Board(root as unknown as HTMLElement, () => {});
    board.update({ state, settings, actor: 'W', interactive: true });
    const square = (id: string) => root.querySelectorAll('.tak-square').find(el => el.dataset.key === id)!;
    const point = (id?: string) => {
      for (const fn of docListeners.get('pointermove') ?? []) fn({ target: id ? square(id) : null });
    };
    const wall = () =>
      root
        .querySelector('.tak-pieces')!
        .querySelectorAll('.tak-piece')
        .find(box => box.children[0].classList.contains('S'))!;

    square('0,0').dispatch('click', { detail: 0 });
    point('1,0');
    // The rules only let a lone capstone, as the final drop, cover a wall: the flat stays behind.
    assert.deepEqual(
      previewPieces(root.querySelector('.tak-hover')!).map(p => [p.color, p.kind]),
      [
        ['B', 'F'],
        ['W', 'C'],
      ],
    );
    assert.ok(wall().classList.contains('is-crushed'));

    // Moving the pointer away ends the preview and gives the wall back to the pieces layer.
    point();
    assert.equal(root.querySelector('.tak-hover')!.childElementCount, 0);
    assert.ok(!wall().classList.contains('is-crushed'));
    board.destroy();
  });
});

test('placing a capstone on a wall previews the flattened wall too', () => {
  withFakeDom(({ root, docListeners }) => {
    const settings = defaultSettings(5);
    settings.opening = 'none';
    settings.sides.W.placeOnOwnStacks = 'any';
    const state = initialState(settings);
    state.board = { '1,0': [{ color: 'W', kind: 'S' }] };
    const board = new Board(root as unknown as HTMLElement, () => {});
    board.update({ state, settings, actor: 'W', interactive: true });
    const square = (id: string) => root.querySelectorAll('.tak-square').find(el => el.dataset.key === id)!;
    const wall = () =>
      root
        .querySelector('.tak-pieces')!
        .querySelectorAll('.tak-piece')
        .find(box => box.children[0].classList.contains('S'))!;

    board.toggleKind('C');
    for (const fn of docListeners.get('pointermove') ?? []) fn({ target: square('1,0') });
    assert.deepEqual(
      previewPieces(root.querySelector('.tak-hover')!).map(p => [p.color, p.kind]),
      [
        ['W', 'F'],
        ['W', 'C'],
      ],
    );
    assert.ok(wall().classList.contains('is-crushed'));
    board.destroy();
  });
});

test('a void preview stops before a capstone the side may not drop there', () => {
  withFakeDom(({ root, docListeners }) => {
    const settings = defaultSettings(5);
    settings.opening = 'none';
    settings.sides.W.void = 'return';
    settings.sides.W.snak = 'full';
    const state = initialState(settings);
    const flat = { color: 'W', kind: 'F' } as const;
    state.board = { '4,0': [flat, flat, { color: 'W', kind: 'C' }] };
    const board = new Board(root as unknown as HTMLElement, () => {});
    board.update({ state, settings, actor: 'W', interactive: true });
    const square = (id: string) => root.querySelectorAll('.tak-square').find(el => el.dataset.key === id)!;

    square('4,0').dispatch('click', { detail: 0 });
    for (const fn of docListeners.get('pointermove') ?? []) fn({ target: square('5,0') });
    assert.ok(square('5,0').classList.contains('is-aim'));
    assert.deepEqual(
      previewPieces(root.querySelector('.tak-hover')!).map(p => [p.color, p.kind]),
      [
        ['W', 'F'],
        ['W', 'F'],
      ],
    );
    board.destroy();
  });
});

test('winning road lights only minimal road connectors for planar and torus boards, respecting roads pref and flip', () => {
  withFakeDom(({ root }) => {
    const stone = { color: 'W', kind: 'F' } as const;
    const square = (id: string) => root.querySelectorAll('.tak-square').find(el => el.dataset.key === id)!;
    const classes = (id: string) =>
      square(id)
        .querySelector('.tak-road')
        ?.children.map(el => el.className)
        .sort() ?? [];

    // Planar: vertical road along file a with a dead-end spur at b2.
    const settings = defaultSettings(3);
    settings.opening = 'none';
    const state = {
      ...initialState(settings),
      board: { '0,0': [stone], '0,1': [stone], '0,2': [stone], '1,1': [stone] },
      result: { winner: 'W' as const, reason: 'road' },
    };
    const board = new Board(root as unknown as HTMLElement, () => {});
    board.update({ state, settings, actor: 'W', interactive: false });
    assert.deepEqual(classes('0,1'), ['center win', 'e conn', 'n win', 's win', 'w conn']);
    assert.deepEqual(classes('1,1'), ['center conn', 'w conn']);
    assert.deepEqual(classes('0,0'), ['center win', 'n win', 's win', 'w conn']);
    assert.deepEqual(classes('0,2'), ['center win', 'n win edge', 's win', 'w conn']);

    // With roads pref disabled, only winning connectors remain.
    board.update({ state, settings, actor: 'W', interactive: false, prefs: { roads: false } });
    assert.deepEqual(classes('0,1'), ['center win', 'n win', 's win']);
    assert.deepEqual(classes('1,1'), []);

    // With flip enabled, board-direction win bits flip to screen directions.
    const horiz = {
      ...initialState(settings),
      board: { '0,1': [stone], '1,1': [stone], '2,1': [stone], '1,2': [stone] },
      result: { winner: 'W' as const, reason: 'road' },
    };
    board.update({ state: horiz, settings, actor: 'W', interactive: false, prefs: { flip: true } });
    // On a flipped board, b2's north link (to spur b3) renders as screen south (.s).
    assert.deepEqual(classes('1,1'), ['center win', 'e win', 's conn', 'w win']);

    // Torus: horizontal loop along row 2 with a spur at b3 lights only the loop (including seam edges).
    const torusSettings = defaultSettings(3);
    torusSettings.opening = 'none';
    torusSettings.sides.W.torus = true;
    const torusState = {
      ...initialState(torusSettings),
      board: { '0,1': [stone], '1,1': [stone], '2,1': [stone], '1,2': [stone] },
      result: { winner: 'W' as const, reason: 'road' },
    };
    board.update({ state: torusState, settings: torusSettings, actor: 'W', interactive: false });
    assert.deepEqual(classes('0,1'), ['center win', 'e win', 'w win']);
    assert.deepEqual(classes('1,1'), ['center win', 'e win', 'n conn', 'w win']);
    assert.deepEqual(classes('2,1'), ['center win', 'e win edge', 'w win']);
    assert.deepEqual(classes('1,2'), ['center conn', 's conn']);
    board.destroy();
  });
});

test('board CSS fades a preview as one group, never piece by piece', () => {
  const css = readFileSync(new URL('../../public/board.css', import.meta.url), 'utf8');
  assert.ok(!css.includes('.tak-piece.is-ghost'), 'no per-piece ghost styling');
  assert.match(css, /\.tak-ghost \{[^}]*opacity: 0\.45/);
  assert.match(css, /\.tak-premoves \.tak-ghost \{[^}]*opacity: 0\.6/);
});

test('aiming along a row stops at the void instead of reaching across it', () => {
  withFakeDom(({ root }) => {
    const settings = defaultSettings(5);
    settings.order = 'kung-fu';
    settings.opening = 'none';
    settings.holes = ['1,0'];
    const state = initialState(settings);
    const flat = { color: 'W', kind: 'F' } as const;
    state.board = { '0,0': [flat, flat] };
    const options = {
      state,
      settings,
      actor: 'W' as const,
      interactive: true,
      runtime: { startAt: 0, placements: {}, squares: {}, flights: [] },
    };
    const actions: Action[] = [];
    const board = new Board(root as unknown as HTMLElement, a => actions.push(a));
    const square = (id: string) => root.querySelectorAll('.tak-square').find(el => el.dataset.key === id)!;
    const click = (id: string) => square(id).dispatch('click', { detail: 0 });
    board.update(options);

    // The hole beside the stack leaves no step east: clicking it, or anything past it, cancels.
    click('0,0');
    click('1,0');
    assert.equal(root.querySelector('.is-selected'), null);
    click('0,0');
    click('3,0');
    assert.equal(root.querySelector('.is-selected'), null);
    assert.deepEqual(actions, []);

    // A hole further along still has a step before it, and that step is what the row aims.
    board.update({ ...options, settings: { ...settings, holes: ['3,0'] } });
    click('0,0');
    click('3,0');
    assert.ok(square('1,0').classList.contains('is-current'));
    assert.equal(square('1,0').querySelector('.tak-count')?.textContent, '1');
    board.destroy();
  });
});

test('a spread standing in the void aims back along its row', () => {
  withFakeDom(({ root }) => {
    const settings = defaultSettings(5);
    settings.order = 'kung-fu';
    settings.opening = 'none';
    settings.sides.W.void = 'return';
    settings.sides.W.snak = 'full';
    const state = initialState(settings);
    const flat = { color: 'W', kind: 'F' } as const;
    state.board = { '4,0': [flat, flat, flat] };
    const options = {
      state,
      settings,
      actor: 'W' as const,
      interactive: true,
      runtime: { startAt: 0, placements: {}, squares: {}, flights: [] },
    };
    const actions: Action[] = [];
    const board = new Board(root as unknown as HTMLElement, a => actions.push(a));
    const square = (id: string) => root.querySelectorAll('.tak-square').find(el => el.dataset.key === id)!;
    const click = (id: string) => square(id).dispatch('click', { detail: 0 });
    board.update(options);

    // The ring appears beside the lifted stack, and the drop into it lands on the ring square.
    click('4,0');
    assert.ok(root.querySelector('.is-void'));
    click('5,0');
    assert.ok(square('5,0').classList.contains('is-current'));
    assert.equal(square('5,0').querySelector('.tak-count')?.textContent, '2');

    // Standing outside the board, the row aims back onto the square beside it.
    click('2,0');
    assert.ok(square('4,0').classList.contains('is-current'));
    assert.equal(square('4,0').querySelector('.tak-count')?.textContent, '1');
    click('3,0');
    assert.deepEqual(actions, [
      {
        type: 'spread',
        from: { x: 4, y: 0 },
        drops: [
          { at: { x: 5, y: 0 }, count: 1 },
          { at: { x: 4, y: 0 }, count: 1 },
          { at: { x: 3, y: 0 }, count: 1 },
        ],
      },
    ]);
    board.destroy();
  });
});

/** A turn-based table with White to move and one lifted-stack scenario, driven like a pointer and keyboard. */
function spreadTable(
  ctx: { root: FakeElement; docListeners: Map<string, ((event: unknown) => void)[]> },
  stacks: Record<string, number>,
  tweak: (side: ReturnType<typeof defaultSettings>['sides']['W']) => void = () => {},
) {
  const { root, docListeners } = ctx;
  const settings = defaultSettings(5);
  settings.opening = 'none';
  tweak(settings.sides.W);
  const state = initialState(settings);
  state.board = Object.fromEntries(
    Object.entries(stacks).map(([id, n]) => [
      id,
      Array.from({ length: n }, () => ({ color: 'W', kind: 'F' }) as const),
    ]),
  );
  const actions: Action[] = [];
  const board = new Board(root as unknown as HTMLElement, a => actions.push(a));
  board.update({ state, settings, actor: 'W', interactive: true });
  const square = (id: string) => root.querySelectorAll('.tak-square').find(el => el.dataset.key === id)!;
  return {
    board,
    actions,
    square,
    click: (id: string) => square(id).dispatch('click', { detail: 0 }),
    press: (key: string) => {
      for (const fn of docListeners.get('keydown') ?? []) fn({ key, preventDefault() {} });
    },
    /** Rest the pointer on a square, or take it off the board. */
    point: (id?: string) => {
      for (const fn of docListeners.get('pointermove') ?? []) fn({ target: id ? square(id) : null });
    },
    /** The square the hand is over and how many stones it still holds. */
    hand: () => {
      const cell = root.querySelector('.is-current');
      return cell ? `${cell.dataset.key}:${cell.querySelector('.tak-count')?.textContent}` : undefined;
    },
    lifted: () => !!root.querySelector('.is-selected'),
  };
}

test('number keys follow the pointer the same way in every snak mode', () => {
  for (const snak of ['off', 'full', 'snake', 'unique', 'stutterstep'] as const) {
    withFakeDom(ctx => {
      const t = spreadTable(ctx, { '0,0': 4 }, side => {
        side.snak = snak;
      });
      t.click('0,0');

      // Far along the row: the step beside the stack.
      t.point('4,0');
      t.press('1');
      assert.equal(t.hand(), '1,0:3', snak);
      // On the hand's own square: one more stone there, not a step onward.
      t.point('1,0');
      t.press('1');
      assert.equal(t.hand(), '1,0:2', snak);
      // Off every row and column of a step: nothing.
      t.point('2,2');
      t.press('1');
      assert.equal(t.hand(), '1,0:2', snak);
      // Off the board: the spread keeps its heading.
      t.point();
      t.press('1');
      assert.equal(t.hand(), '2,0:1', snak);
      // The origin is not a step from here, so it aims nothing, and a click on it cancels.
      t.point('0,0');
      t.press('1');
      assert.equal(t.hand(), '2,0:1', snak);
      t.click('0,0');
      assert.ok(!t.lifted(), snak);
      assert.deepEqual(t.actions, [], snak);
      t.board.destroy();
    });
  }
});

test('the origin is a snak move only as a step, and a turned spread keeps its last heading', () => {
  withFakeDom(ctx => {
    const t = spreadTable(ctx, { '0,0': 4 }, side => {
      side.snak = 'full';
    });
    // Stepping straight back onto the origin is the move itself.
    t.click('0,0');
    t.click('1,0');
    t.click('0,0');
    assert.equal(t.hand(), '0,0:2');
    t.board.cancel();

    // After a turn, no pointer means onward the way the last step went, not the first.
    t.click('0,0');
    t.click('1,0');
    t.click('1,1');
    t.press('1');
    assert.equal(t.hand(), '1,2:1');
    t.board.destroy();
  });
});

test('a torus row aims the pointer side first and carries a straight spread across the seam', () => {
  withFakeDom(ctx => {
    const t = spreadTable(ctx, { '3,0': 3 }, side => {
      side.torus = true;
    });
    t.click('3,0');
    t.click('4,0');
    assert.equal(t.hand(), '4,0:2');
    // The only step wraps to a1; any other square of the row lies that way round.
    t.click('2,0');
    assert.equal(t.hand(), '0,0:1');
    // The origin still cancels, as it does off a torus.
    t.click('3,0');
    assert.ok(!t.lifted());
    assert.deepEqual(t.actions, []);
    t.board.destroy();
  });
  withFakeDom(ctx => {
    const t = spreadTable(ctx, { '4,0': 2 }, side => {
      side.torus = true;
      side.snak = 'full';
    });
    // Both ways are open: pointing left of the stack steps left, not across the seam.
    t.click('4,0');
    t.click('1,0');
    assert.equal(t.hand(), '3,0:1');
    t.board.destroy();
  });
});

test('cooldowns expire or clear on snapshots; torus flights land, freeze and stop requesting frames', () => {
  withFakeDom(({ root, stepFrame, framePending }) => {
    const settings = defaultSettings(5);
    settings.order = 'kung-fu';
    settings.opening = 'none';
    settings.sides.W.torus = true;
    settings.sides.W.placementMs = 400;
    settings.sides.B.movementMs = 200;
    const state = initialState(settings);
    state.board['2,2'] = [{ color: 'B', kind: 'F' }];
    let now = 1060;
    const board = new Board(root as unknown as HTMLElement, () => {});
    const runtime = {
      startAt: 1100,
      placements: { W: 1200 },
      squares: { '2,2': 1100 },
      flights: [
        {
          actor: 'W' as const,
          from: { x: 4, y: 2 },
          to: { x: 0, y: 2 },
          depart: 1000,
          arrive: 1200,
          pieces: [{ color: 'W', kind: 'C' } as const],
        },
      ],
    };
    const options = {
      state,
      settings,
      actor: 'W' as const,
      interactive: true,
      runtime,
      now: () => now,
      flightNow: () => now - 60,
    };
    board.update(options);
    const cell = root.querySelectorAll('.tak-square').find(el => el.dataset.key === '2,2')!;
    const reserve = root.querySelectorAll('.tak-reserve').find(el => el.dataset.color === 'W')!;
    const positions = () => root.querySelectorAll('.tak-flight').map(el => [el.style.left, el.style.top]);
    assert.equal(root.querySelector('.tak-countdown')!.textContent, '1');
    assert.equal(cell.querySelector('.tak-cd')!.style.height, '20%');
    assert.equal(reserve.querySelector('.tak-cd')!.style.height, '35%');
    now = 1160;
    stepFrame();
    assert.ok(!cell.classList.contains('is-cooling'));
    assert.ok(root.querySelector('.tak-countdown')!.hidden);
    assert.equal(reserve.querySelector('.tak-cd')!.style.height, '10%');
    assert.deepEqual(positions(), [
      ['90%', '40%'],
      ['-10%', '40%'],
    ]);

    board.update({ ...options, runtime: { ...runtime, placements: {} } });
    assert.ok(!reserve.classList.contains('is-cooling'));
    now = 1200;
    stepFrame(); // real-time timers are done; the hand still has 60 ms to travel
    assert.ok(framePending());
    now = 1260;
    stepFrame();
    assert.deepEqual(positions(), [
      ['100%', '40%'],
      ['0%', '40%'],
    ]);
    assert.ok(!framePending());
    board.update({ ...options, runtime: { ...runtime, at: 1050 } });
    assert.deepEqual(positions(), [
      ['85%', '40%'],
      ['-15%', '40%'],
    ]);
    // A frozen review keeps the cooldowns as they stood at that moment, and asks for no frames.
    assert.equal(cell.querySelector('.tak-cd')!.style.height, '25%');
    assert.equal(reserve.querySelector('.tak-cd')!.style.height, '37.5%');
    assert.ok(cell.classList.contains('is-cooling') && reserve.classList.contains('is-cooling'));
    assert.ok(!framePending());
    board.update({ ...options, runtime: { ...runtime, at: 1150 } }); // past the stack cooldown, inside the placement one
    assert.ok(!cell.classList.contains('is-cooling') && reserve.classList.contains('is-cooling'));
    assert.equal(reserve.querySelector('.tak-cd')!.style.height, '12.5%');
    assert.ok(!framePending());
    board.destroy();
  });
});

test('board CSS stacks void tiles above reserves and previews between premoves and cooldowns', () => {
  const css = readFileSync(new URL('../../public/board.css', import.meta.url), 'utf8');
  const zIndex = (selector: string) => {
    const match = css.match(
      new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{[^}]*z-index:\\s*(\\d+)`),
    );
    assert.ok(match, `missing z-index for ${selector}`);
    return Number(match[1]);
  };
  assert.ok(zIndex('.tak-reserves') < zIndex('.tak-grid')); // the void ring belongs to the grid
  const pieces = zIndex('.tak-pieces');
  const premoves = zIndex('.tak-premoves');
  const hover = zIndex('.tak-hover');
  const cooldown = zIndex('.tak-cd');
  assert.ok(pieces < premoves && premoves < hover && hover < cooldown);
});
