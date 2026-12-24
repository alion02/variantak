const paths: Record<string, string> = {
  first: '<path d="M6 5v14m12-13-8 6 8 6"/>', last: '<path d="M18 5v14M6 6l8 6-8 6"/>', prev: '<path d="m15 5-7 7 7 7"/>', next: '<path d="m9 5 7 7-7 7"/>',
  // Pieces are solid and proportioned like the stones on the board.
  flat: '<path d="M2 2h20v20H2z" fill="currentColor" stroke="none"/>', wall: '<path d="M8.25 2h7.5v20h-7.5z" transform="rotate(-45 12 12)" fill="currentColor" stroke="none"/>', cap: '<circle cx="12" cy="12" r="10" fill="currentColor" stroke="none"/>',
};
export function icon(name: string, size = 14) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="square" aria-hidden="true">${paths[name] ?? ''}</svg>`;
}
export const esc = (val: unknown) => String(val ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
export const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel)!;
export type HelpItem = { label: string; text: string; active?: boolean; value?: string };
export type HelpSpec = { title?: string; body?: string; code?: string; items?: HelpItem[] };

export const helpButton = (label: string, text: string) =>
  `<button type="button" class="help-btn" aria-label="About ${esc(label)}" aria-expanded="false" data-help-title="${esc(label)}" data-help="${esc(text)}">?</button>`;
export const helpButtonSpec = (label: string, spec: HelpSpec, forId?: string) =>
  `<button type="button" class="help-btn" aria-label="About ${esc(label)}" aria-expanded="false"${forId ? ` data-help-for="${esc(forId)}"` : ''} data-help-spec="${esc(JSON.stringify(spec))}">?</button>`;

const popoverId = 'help-popover';
let popover: HTMLDivElement | undefined;
let supportsPopover = false;
let activeTrigger: HTMLElement | null = null;
let pinned = false;
let openTimer: ReturnType<typeof setTimeout> | undefined;
let closeTimer: ReturnType<typeof setTimeout> | undefined;
let lastTouchAt = -Infinity;
let outsideTouch: { id: number; x: number; y: number } | null = null;
let repositionFrame: number | undefined;

function ensurePopover(): HTMLDivElement {
  if (popover) return popover;
  popover = document.createElement('div');
  popover.id = popoverId;
  popover.className = 'help-popover';
  popover.setAttribute('role', 'tooltip');
  supportsPopover = typeof popover.showPopover === 'function';
  if (supportsPopover) {
    popover.setAttribute('popover', 'manual');
    document.body.append(popover);
  } else {
    popover.hidden = true;
    document.body.append(popover);
  }
  return popover;
}
function isPopoverOpen(): boolean {
  if (!popover) return false;
  return supportsPopover ? popover.matches(':popover-open') : !popover.hidden;
}
function clearTimers() {
  clearTimeout(openTimer); openTimer = undefined;
  clearTimeout(closeTimer); closeTimer = undefined;
}
function resolveHelp(trigger: HTMLElement): HelpSpec | undefined {
  const raw = trigger.dataset.helpSpec;
  if (raw) {
    try {
      const spec = JSON.parse(raw) as HelpSpec;
      const forId = trigger.dataset.helpFor;
      if (forId && spec.items) {
        const control = document.getElementById(forId) as HTMLSelectElement | null;
        if (control) {
          const current = control.value;
          return { ...spec, items: spec.items.map(item => ({ ...item, active: item.value !== undefined && item.value === current })) };
        }
      }
      return spec;
    } catch { return undefined; }
  }
  const body = trigger.dataset.help;
  if (!body) return undefined;
  return { title: trigger.dataset.helpTitle, body };
}
function renderPopoverContent(el: HTMLDivElement, spec: HelpSpec) {
  const frag = document.createDocumentFragment();
  if (spec.title) {
    const title = document.createElement('div');
    title.className = 'help-popover-title';
    title.textContent = spec.title;
    frag.append(title);
  }
  if (spec.body) {
    const body = document.createElement('div');
    body.className = 'help-popover-body';
    body.textContent = spec.body;
    frag.append(body);
  }
  if (spec.code) {
    const code = document.createElement('code');
    code.className = 'help-popover-code';
    code.textContent = spec.code;
    frag.append(code);
  }
  if (spec.items?.length) {
    const list = document.createElement('dl');
    list.className = 'help-popover-list';
    for (const item of spec.items) {
      const row = document.createElement('div');
      row.className = item.active ? 'help-popover-item active' : 'help-popover-item';
      const term = document.createElement('dt');
      term.textContent = item.label;
      const desc = document.createElement('dd');
      desc.textContent = item.text;
      row.append(term, desc);
      list.append(row);
    }
    frag.append(list);
  }
  el.replaceChildren(frag);
}
const anchorElementFor = (trigger: HTMLElement) =>
  trigger.classList.contains('rule-row-trigger') ? (trigger.closest('tr') ?? trigger) : trigger;
function isAnchorVisible(anchor: HTMLElement, vw: number, vh: number, vx: number, vy: number): boolean {
  if (!anchor.isConnected) return false;
  if (anchor.closest('[hidden]')) return false;
  const rect = anchor.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  if (rect.bottom < vy || rect.top > vy + vh || rect.right < vx || rect.left > vx + vw) return false;
  let clip = anchor.parentElement?.closest('.table-wrap, .sidebar, .main-area, dialog');
  while (clip) {
    const cr = clip.getBoundingClientRect();
    if (rect.bottom <= cr.top || rect.top >= cr.bottom || rect.right <= cr.left || rect.left >= cr.right) return false;
    clip = clip.parentElement?.closest('.table-wrap, .sidebar, .main-area, dialog');
  }
  return true;
}
function positionPopover(trigger: HTMLElement) {
  if (!popover) return;
  const vv = window.visualViewport;
  const vx = vv?.offsetLeft ?? 0;
  const vy = vv?.offsetTop ?? 0;
  const vw = vv?.width ?? document.documentElement.clientWidth;
  const vh = vv?.height ?? window.innerHeight;
  const anchor = anchorElementFor(trigger);
  if (!isAnchorVisible(anchor, vw, vh, vx, vy)) { hideHelp(); return; }
  const margin = 8;
  const gap = 6;
  const rect = anchor.getBoundingClientRect();
  popover.style.maxHeight = '';
  popover.style.left = `${vx}px`;
  popover.style.top = `${vy}px`;
  const pr = popover.getBoundingClientRect();
  const spaceBelow = vy + vh - rect.bottom - gap - margin;
  const spaceAbove = rect.top - vy - gap - margin;
  const placeBelow = spaceBelow >= pr.height || spaceBelow >= spaceAbove;
  const availH = Math.max(80, placeBelow ? spaceBelow : spaceAbove);
  popover.style.maxHeight = `${Math.round(availH)}px`;
  const pr2 = popover.getBoundingClientRect();
  const height = Math.min(pr2.height, availH);
  const width = pr2.width;
  const isRow = anchor !== trigger;
  const fieldRow = !isRow && vw <= 560 ? trigger.closest<HTMLElement>('.field-inline, .field, .hole-side') : null;
  let left = isRow ? rect.left + 8 : fieldRow ? fieldRow.getBoundingClientRect().left : rect.left;
  left = Math.max(vx + margin, Math.min(left, vx + vw - width - margin));
  let top = placeBelow ? rect.bottom + gap : rect.top - gap - height;
  top = Math.max(vy + margin, Math.min(top, vy + vh - height - margin));
  popover.style.left = `${Math.round(left)}px`;
  popover.style.top = `${Math.round(top)}px`;
}
function openHelp(trigger: HTMLElement, pin: boolean) {
  clearTimers();
  const spec = resolveHelp(trigger);
  if (!spec) { hideHelp(); return; }
  const el = ensurePopover();
  if (!supportsPopover) {
    const host = dialog.open ? dialog : document.body;
    if (el.parentElement !== host) host.append(el);
  }
  if (activeTrigger && activeTrigger !== trigger) {
    activeTrigger.setAttribute('aria-expanded', 'false');
    activeTrigger.removeAttribute('aria-describedby');
  }
  activeTrigger = trigger;
  pinned = pin;
  trigger.setAttribute('aria-expanded', 'true');
  trigger.setAttribute('aria-describedby', popoverId);
  renderPopoverContent(el, spec);
  el.style.visibility = 'hidden';
  if (supportsPopover) {
    if (!el.matches(':popover-open')) el.showPopover();
  } else {
    el.hidden = false;
  }
  positionPopover(trigger);
  el.style.visibility = '';
}
export function hideHelp() {
  clearTimers();
  outsideTouch = null;
  if (repositionFrame !== undefined) { cancelAnimationFrame(repositionFrame); repositionFrame = undefined; }
  if (activeTrigger) {
    activeTrigger.setAttribute('aria-expanded', 'false');
    activeTrigger.removeAttribute('aria-describedby');
    activeTrigger = null;
  }
  pinned = false;
  if (popover) {
    if (supportsPopover) {
      if (popover.matches(':popover-open')) popover.hidePopover();
    } else {
      popover.hidden = true;
    }
  }
}
export function syncHelp() {
  if (!activeTrigger) return;
  if (!activeTrigger.isConnected || (dialog.open && !dialog.contains(activeTrigger))) { hideHelp(); return; }
  positionPopover(activeTrigger);
}
export function refreshHelp() {
  if (!activeTrigger || !popover || !isPopoverOpen()) return;
  if (!activeTrigger.isConnected) { hideHelp(); return; }
  const spec = resolveHelp(activeTrigger);
  if (!spec) { hideHelp(); return; }
  renderPopoverContent(popover, spec);
  positionPopover(activeTrigger);
}
function clickTriggerFor(target: Element | null): HTMLElement | null {
  if (!target) return null;
  const direct = target.closest<HTMLElement>('.help-btn, .tag[data-help], .rule-row-trigger');
  if (direct) return direct;
  const row = target.closest<HTMLElement>('.rules-table tbody tr[data-help-row]');
  return row?.querySelector<HTMLElement>('.rule-row-trigger') ?? null;
}
function hoverTriggerFor(target: Element | null): HTMLElement | null {
  if (!target) return null;
  const direct = clickTriggerFor(target);
  if (direct) return direct;
  const fieldLabel = target.closest('.field-label');
  if (fieldLabel) return fieldLabel.querySelector<HTMLElement>('.help-btn');
  const headWrap = target.closest('.head-check-wrap');
  if (headWrap) return headWrap.querySelector<HTMLElement>('.help-btn');
  const select = target.closest<HTMLSelectElement>('select');
  if (select) {
    if (select.id && /^field-[\w-]+$/.test(select.id)) {
      const match = document.querySelector<HTMLElement>(`.help-btn[data-help-for="${select.id}"]`);
      if (match) return match;
    }
    return select.closest('.field-inline')?.querySelector<HTMLElement>('.field-label .help-btn') ?? null;
  }
  return null;
}
function scheduleReposition() {
  if (!activeTrigger || repositionFrame !== undefined) return;
  repositionFrame = requestAnimationFrame(() => {
    repositionFrame = undefined;
    syncHelp();
  });
}

document.addEventListener('pointerdown', event => {
  const isTouch = Boolean(event.pointerType && event.pointerType !== 'mouse');
  if (isTouch) lastTouchAt = performance.now();
  outsideTouch = null;
  if (!activeTrigger) return;
  const target = event.target instanceof Element ? event.target : null;
  if (popover?.contains(target) || clickTriggerFor(target) === activeTrigger) return;
  // Close hover previews immediately on press so native select menus never sit under them.
  // For pinned popovers, remember short outside taps so blank areas dismiss on iOS Safari too,
  // while touch scrolling over empty space keeps the popover open.
  if (!pinned) hideHelp();
  else if (isTouch && !clickTriggerFor(target)) outsideTouch = { id: event.pointerId, x: event.clientX, y: event.clientY };
}, true);
document.addEventListener('pointercancel', () => { outsideTouch = null; }, true);
document.addEventListener('pointerup', event => {
  if (event.pointerType && event.pointerType !== 'mouse') lastTouchAt = performance.now();
  if (outsideTouch && event.pointerId === outsideTouch.id) {
    const moved = Math.hypot(event.clientX - outsideTouch.x, event.clientY - outsideTouch.y);
    outsideTouch = null;
    if (moved < 8 && activeTrigger && pinned) hideHelp();
  }
}, true);
document.addEventListener('pointerover', event => {
  if (event.pointerType !== 'mouse' || performance.now() - lastTouchAt < 600 || pinned) return;
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  if (popover?.contains(target)) { clearTimeout(closeTimer); closeTimer = undefined; return; }
  const trigger = hoverTriggerFor(target);
  if (!trigger) return;
  clearTimeout(closeTimer); closeTimer = undefined;
  if (activeTrigger === trigger && isPopoverOpen()) return;
  clearTimeout(openTimer);
  if (activeTrigger && isPopoverOpen()) openHelp(trigger, false);
  else openTimer = setTimeout(() => { openTimer = undefined; if (!pinned && trigger.isConnected) openHelp(trigger, false); }, 160);
});
document.addEventListener('pointerout', event => {
  if (event.pointerType !== 'mouse' || pinned) return;
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  const fromPopover = !!popover?.contains(target);
  const fromTrigger = hoverTriggerFor(target);
  if (!fromPopover && !fromTrigger) return;
  const related = event.relatedTarget instanceof Element ? event.relatedTarget : null;
  if (related && (popover?.contains(related) || (activeTrigger && hoverTriggerFor(related) === activeTrigger))) return;
  clearTimeout(openTimer); openTimer = undefined;
  if (!activeTrigger) return;
  clearTimeout(closeTimer);
  closeTimer = setTimeout(() => { closeTimer = undefined; if (!pinned) hideHelp(); }, 120);
});
document.addEventListener('click', event => {
  const target = event.target instanceof Element ? event.target : null;
  const trigger = clickTriggerFor(target);
  if (trigger) {
    if (activeTrigger === trigger && pinned) hideHelp();
    else openHelp(trigger, true);
    return;
  }
  if (activeTrigger && !popover?.contains(target)) hideHelp();
});
document.addEventListener('focusin', event => {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;
  if (popover?.contains(target)) return;
  const trigger = clickTriggerFor(target);
  if (trigger) {
    if (activeTrigger === trigger) return;
    if (target === trigger && trigger.matches(':focus-visible')) { openHelp(trigger, false); return; }
  }
  if (activeTrigger) hideHelp();
});
document.addEventListener('focusout', event => {
  if (!activeTrigger || pinned) return;
  const related = event.relatedTarget instanceof Element ? event.relatedTarget : null;
  if (related && (popover?.contains(related) || clickTriggerFor(related) === activeTrigger)) return;
  hideHelp();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && activeTrigger) {
    event.preventDefault();
    event.stopPropagation();
    const prev = activeTrigger;
    const restore = prev.isConnected && document.activeElement === document.body;
    hideHelp();
    if (restore) prev.focus({ preventScroll: true });
  }
}, true);
document.addEventListener('scroll', event => {
  if (!activeTrigger) return;
  if (event.target instanceof Node && popover?.contains(event.target)) return;
  if (pinned) scheduleReposition();
  else hideHelp();
}, true);
window.addEventListener('resize', () => { if (activeTrigger) scheduleReposition(); });
window.visualViewport?.addEventListener('resize', () => { if (activeTrigger) scheduleReposition(); });
window.visualViewport?.addEventListener('scroll', () => { if (activeTrigger) scheduleReposition(); });

export const dialog = $<HTMLDialogElement>('#dialog');
export function showDialog(title: string, content: string, wide = false) {
  hideHelp();
  dialog.classList.toggle('wide', wide);
  dialog.innerHTML = `<div class="modal-title"><h2 id="dialog-title">${title}</h2><button type="button" class="sm" aria-label="Close" data-close>X</button></div>${content}`;
  $('[data-close]', dialog).onclick = () => dialog.close();
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}
dialog.addEventListener('cancel', event => {
  if (activeTrigger) {
    event.preventDefault();
    hideHelp();
  }
});
dialog.addEventListener('close', () => hideHelp());
dialog.addEventListener('click', event => { if (event.target === dialog) {
  const rect = dialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
}});
let toastTimer: ReturnType<typeof setTimeout>;
export function notify(text: string, error = false) {
  const toast = $('#toast'); toast.textContent = text; toast.hidden = false;
  toast.classList.toggle('error', error);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}
export class ApiError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}
export type ApiTiming = { elapsed: number; server?: number };
export async function api<T = unknown>(path: string, method = 'GET', value?: unknown, onTiming?: (timing: ApiTiming) => void): Promise<T> {
  const started = onTiming ? performance.now() : 0;
  const response = await fetch(`/api/${path}`, { method, headers: value === undefined ? {} : { 'Content-Type': 'application/json' }, body: value === undefined ? undefined : JSON.stringify(value), cache: 'no-store' });
  const payload = await response.json();
  if (!response.ok) throw new ApiError(payload.error || `Request failed (${response.status})`, response.status);
  if (onTiming) {
    const elapsed = performance.now() - started;
    const app = response.headers.get('Server-Timing')?.match(/(?:^|,)\s*app;dur=(\d+(?:\.\d+)?)(?=[;,]|\s*$)/);
    onTiming({ elapsed, server: app ? Number(app[1]) : undefined });
  }
  return payload as T;
}
export const errorText = (err: unknown) => err instanceof Error ? err.message : String(err);
export const anError = (err: unknown) => notify(errorText(err), true);
export function bindForm(form: HTMLFormElement, handler: (form: FormData) => Promise<void>) {
  form.onsubmit = (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const submit = form.querySelectorAll<HTMLButtonElement>('button[type=submit]');
    const error = form.querySelector<HTMLElement>('.form-error');
    if (error) error.textContent = '';
    submit.forEach(b => b.disabled = true);
    void handler(data).catch(err => { if (error) error.textContent = errorText(err); else anError(err); }).finally(() => submit.forEach(b => b.disabled = false));
  };
}
