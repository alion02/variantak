import { esc } from './ui.js';

/** Attributes for an element that is explained by a tip: on hover, or on a tap where there is no hover. */
export const tip = (text?: string) => text ? ` data-tip="${esc(text)}" aria-description="${esc(text)}"` : '';
export function setTip(el: HTMLElement, text: string) {
  if (el.dataset.tip === text) return; // Often synced on every redraw.
  el.dataset.tip = text;
  el.setAttribute('aria-description', text);
  if (el === anchor) { fill(); place(); }
}

const hoverDelay = 400, edge = 8, gap = 5;
const controls = 'a, button, input, select, textarea';
const box = document.createElement('div');
box.className = 'tip';
box.setAttribute('role', 'tooltip');
/** The element the open tip explains. */
let anchor: HTMLElement | undefined;
/** Opened by a tap, so it stays until the next press. */
let pinned = false;
let hovered: HTMLElement | undefined;
let hoverJob: ReturnType<typeof setTimeout> | undefined;
let pointerX = 0;
/** Where the pointer was along the anchor, so the tip of a wide row opens next to it. */
let offset = 0;
/** The latest press, until it turns into a scroll. */
let press: PointerEvent | undefined;
let mouse = false;
let scrolledAt = -Infinity;
/** The tip closed by the current press; tapping its anchor must not open it again. */
let closed: HTMLElement | undefined;

const tipped = (target: EventTarget | null) => target instanceof Element ? target.closest<HTMLElement>('[data-tip]') ?? undefined : undefined;

function fill() {
  const line = (text: string) => { const p = document.createElement('p'); p.textContent = text; return p; };
  box.replaceChildren(line(anchor!.dataset.tip!));
  // A touchscreen's own option picker has no room for explanations, so the row of a dropdown covers them all.
  const select = anchor!.querySelector('select');
  for (const option of select?.options ?? []) {
    if (!option.title) continue;
    const item = line(` ${option.title}`), name = document.createElement('strong');
    name.textContent = option.label;
    item.className = 'tip-option';
    if (option.selected) item.setAttribute('aria-current', 'true');
    item.prepend(name);
    box.append(item);
  }
}
/** Above the anchor, clear of a finger or cursor, else below it. Over it only where neither side has the room. */
function place() {
  if (!anchor) return;
  const at = anchor.getBoundingClientRect(), view = window.visualViewport;
  // The part of the page left by an on-screen keyboard or a pinch zoom.
  const left = view?.offsetLeft ?? 0, top = view?.offsetTop ?? 0;
  const right = left + (view?.width ?? innerWidth), bottom = top + (view?.height ?? innerHeight);
  if (!anchor.isConnected || !at.width || at.bottom <= top || at.top >= bottom) { hide(); return; }
  box.style.maxHeight = `${bottom - top - 2 * edge}px`;
  const { offsetWidth: width, offsetHeight: height } = box;
  const above = at.top - gap - height, below = at.bottom + gap;
  const y = above >= top + edge ? above : below + height <= bottom - edge ? below : at.top - top > bottom - at.bottom ? top + edge : bottom - edge - height;
  const x = Math.max(at.left, Math.min(at.left + offset - edge, at.right - width));
  box.style.top = `${y}px`;
  box.style.left = `${Math.max(left + edge, Math.min(x, right - edge - width))}px`;
}
// Pages are redrawn as updates arrive. The tip follows its anchor and goes away with it.
const redraws = new MutationObserver(place);
function show(target: HTMLElement, pin: boolean) {
  hide();
  if (!target.isConnected) return;
  anchor = target; pinned = pin;
  offset = pointerX - target.getBoundingClientRect().left;
  target.classList.add('tip-open');
  box.classList.toggle('pinned', pin);
  fill();
  // Only the inside of a modal dialog is shown above it and can be tapped.
  (target.closest('dialog') ?? document.body).append(box);
  place();
  redraws.observe(document.body, { childList: true, subtree: true });
}
function hide() {
  clearTimeout(hoverJob);
  if (!anchor) return;
  redraws.disconnect();
  anchor.classList.remove('tip-open');
  anchor = undefined; pinned = false;
  box.remove();
}

document.addEventListener('pointerover', event => {
  if (event.pointerType === 'touch') return;
  const next = tipped(event.target);
  if (next === hovered) return;
  hovered = next;
  if (pinned) clearTimeout(hoverJob); else hide();
  if (next && next !== anchor && !event.buttons) hoverJob = setTimeout(() => show(next, false), hoverDelay);
});
document.addEventListener('pointermove', event => { pointerX = event.clientX; }, { passive: true });
document.documentElement.addEventListener('pointerleave', event => {
  if (event.pointerType === 'touch') return;
  hovered = undefined;
  if (pinned) clearTimeout(hoverJob); else hide();
});
document.addEventListener('pointerdown', event => {
  press = event;
  mouse = event.pointerType === 'mouse';
  if (event.target instanceof Node && box.contains(event.target)) return;
  closed = pinned ? anchor : undefined;
  hide();
}, true);
document.addEventListener('pointercancel', () => { press = undefined; }, true);
/** What a tap asks about. A control does its own job, and so does a label under a mouse, which can hover it instead. */
const asked = (target: EventTarget | null) => mouse || (target as Element).closest?.(controls) ? undefined : tipped(target);
function ask(target: HTMLElement, x: number) {
  if (target === closed || target === anchor) return;
  pointerX = x;
  show(target, true);
}
// WebKit only follows a tap with a click where it expects one to matter, so the tap itself opens the tip.
document.addEventListener('pointerup', event => {
  const target = asked(event.target);
  if (!target || press?.pointerId !== event.pointerId || Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) > 10) return;
  // A finger that stops a moving page is not asking anything.
  if (press.timeStamp - scrolledAt > 50) ask(target, event.clientX);
});
document.addEventListener('click', event => {
  const target = asked(event.target);
  if (!target) return;
  // Following a label would move the focus, open a keyboard or a picker, or flip a checkbox just for asking.
  event.preventDefault();
  // A screen reader can click without a press.
  if (!press) ask(target, event.clientX);
  press = closed = undefined;
});
// Closed by the whole tap: closing any sooner would hand the click to whatever lies under the tip. The tap that
// opened a tip over its own anchor can end in a click here too.
box.addEventListener('click', () => { if (press && box.contains(press.target as Node)) hide(); });
document.addEventListener('keydown', hide, true);
document.addEventListener('close', hide, true);
document.addEventListener('scroll', event => {
  scrolledAt = event.timeStamp;
  if (!anchor || !(event.target as Node).contains(anchor)) return;
  // A press has already closed a pinned tip, so this is the page settling, such as after a keyboard closes.
  if (pinned) place(); else hide();
}, { capture: true, passive: true });
window.addEventListener('resize', place);
window.visualViewport?.addEventListener('resize', place);
window.visualViewport?.addEventListener('scroll', place);
