import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Board } from '../board.js';
import { defaultSettings, initialState } from '../rules.js';
import type { Action, Pos } from '../rules.js';

class FakeClassList {
  constructor(private el: FakeElement) {}
  private set() { return new Set(this.el.className.split(/\s+/).filter(Boolean)); }
  private write(values: Set<string>) { this.el.className = [...values].join(' '); }
  add(...names: string[]) { const s = this.set(); for (const n of names) s.add(n); this.write(s); }
  toggle(name: string, force?: boolean) {
    const s = this.set();
    const on = force ?? !s.has(name);
    if (on) s.add(name);
    else s.delete(name);
    this.write(s);
    return on;
  }
  contains(name: string) { return this.set().has(name); }
}

class FakeElement {
  className = '';
  classList = new FakeClassList(this);
  dataset: Record<string, string | undefined> = {};
  attrs = new Map<string, string>();
  style: Record<string, string> & { setProperty(k: string, v: string): void } = Object.assign(
    {} as Record<string, string>,
    { setProperty(this: Record<string, string>, k: string, v: string) { this[k] = v; } },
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
  get childElementCount() { return this.children.length; }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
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
    return selector.split(',').map(s => s.trim()).some(part => {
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
  querySelector(selector: string): FakeElement | null { return this.querySelectorAll(selector)[0] ?? null; }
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

function withFakeDom(fn: (ctx: {
  root: FakeElement;
  docListeners: Map<string, ((event: unknown) => void)[]>;
  setPointTarget: (el: FakeElement | null) => void;
}) => void) {
  const docListeners = new Map<string, ((event: unknown) => void)[]>();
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
    ResizeObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ paddingLeft: '0', paddingRight: '0', paddingTop: '0', paddingBottom: '0' }),
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
  };
  for (const [k, v] of Object.entries(patches)) {
    saved[k] = globals[k];
    globals[k] = v;
  }
  try {
    fn({ root: new FakeElement('div'), docListeners, setPointTarget: el => { pointTarget = el; } });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete globals[k];
      else globals[k] = v;
    }
  }
}

function renderedPieces(layer: FakeElement) {
  return layer.children.filter(c => c.classList.contains('tak-piece')).map(box => {
    const stone = box.children[0];
    const kind = stone.classList.contains('duck') ? 'duck' : stone.classList.contains('C') ? 'C' : stone.classList.contains('S') ? 'S' : 'F';
    return { left: box.style.left, top: box.style.top, kind, ghost: box.classList.contains('is-ghost') };
  });
}

test('kung-fu placement premove stays visible while hover hides matching piece and renders differing piece on top', () => {
  withFakeDom(({ root, docListeners, setPointTarget }) => {
    const settings = defaultSettings(5);
    settings.order = 'kung-fu';
    settings.opening = 'none';
    const state = initialState(settings);
    const canceled: Action[] = [];
    const board = new Board(root as unknown as HTMLElement, () => {}, undefined, action => canceled.push(action));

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
    assert.deepEqual(renderedPieces(root.querySelector('.tak-premoves')!), [{ left: '40%', top: '40%', kind: 'F', ghost: true }]);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-hover')!), [{ left: '40%', top: '40%', kind: 'S', ghost: true }]);

    board.toggleKind('C');
    assert.deepEqual(renderedPieces(root.querySelector('.tak-premoves')!), [{ left: '40%', top: '40%', kind: 'F', ghost: true }]);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-hover')!), [{ left: '40%', top: '40%', kind: 'C', ghost: true }]);

    // Switching back to no selection (Flat) hides the preview again while keeping the premove visible.
    board.cancel();
    assert.deepEqual(renderedPieces(root.querySelector('.tak-premoves')!), [{ left: '40%', top: '40%', kind: 'F', ghost: true }]);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-hover')!), []);

    // Premoved Wall while hovering c3 with default Flat: premoved Wall stays visible, preview Flat renders on top.
    board.update({ state, settings, actor: 'W', interactive: true, runtime: makeRuntime(placeWall), now: () => 4000 });
    assert.deepEqual(renderedPieces(root.querySelector('.tak-premoves')!), [{ left: '40%', top: '40%', kind: 'S', ghost: true }]);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-hover')!), [{ left: '40%', top: '40%', kind: 'F', ghost: true }]);

    // Selecting Wall matches the premoved Wall: premove stays visible, preview is hidden.
    board.toggleKind('S');
    assert.deepEqual(renderedPieces(root.querySelector('.tak-premoves')!), [{ left: '40%', top: '40%', kind: 'S', ghost: true }]);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-hover')!), []);

    // Clicking c3 with matching Wall cancels the premove and immediately reveals the Wall hover preview.
    const view = root.children[0];
    const target = square(c3);
    setPointTarget(target);
    view.dispatch('pointerdown', { button: 0, pointerId: 1, target });
    for (const fn of docListeners.get('pointerup') ?? []) fn({ button: 0, pointerId: 1, clientX: 0, clientY: 0 });
    assert.deepEqual(canceled, [placeWall]);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-premoves')!), []);
    assert.deepEqual(renderedPieces(root.querySelector('.tak-hover')!), [{ left: '40%', top: '40%', kind: 'S', ghost: true }]);

    board.destroy();
  });
});

test('board CSS stacks the hover preview layer above premoves and below cooldowns', () => {
  const css = readFileSync(new URL('../../public/board.css', import.meta.url), 'utf8');
  const zIndex = (selector: string) => {
    const match = css.match(new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\{[^}]*z-index:\\s*(\\d+)`));
    assert.ok(match, `missing z-index for ${selector}`);
    return Number(match[1]);
  };
  const pieces = zIndex('.tak-pieces');
  const premoves = zIndex('.tak-premoves');
  const hover = zIndex('.tak-hover');
  const cooldown = zIndex('.tak-cd');
  assert.ok(pieces < premoves && premoves < hover && hover < cooldown);
});
