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
export const dialog = $<HTMLDialogElement>('#dialog');
export function showDialog(title: string, content: string, wide = false) {
  dialog.classList.toggle('wide', wide);
  dialog.innerHTML = `<div class="modal-title"><h2 id="dialog-title">${title}</h2><button type="button" class="sm" aria-label="Close" data-close>X</button></div>${content}`;
  $('[data-close]', dialog).onclick = () => dialog.close();
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}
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
