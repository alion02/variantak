const paths: Record<string, string> = {
  plus: '<path d="M12 5v14M5 12h14"/>', arrow: '<path d="M5 12h14m-6-6 6 6-6 6"/>', northeast: '<path d="M6 18 18 6M8 6h10v10"/>',
  sliders: '<path d="M4 7h7m4 0h5M4 17h3m4 0h9"/><circle cx="13" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  user: '<circle cx="12" cy="8" r="3"/><path d="M5 20v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2"/>',
  board: '<rect x="3" y="3" width="18" height="18"/><path d="M9 3v18m6-18v18M3 9h18M3 15h18"/>',
  flip: '<path d="M4 8h15m-4-4 4 4-4 4m5 4H5m4-4-4 4 4 4"/>',
  reset: '<path d="M4 11a8 8 0 1 1 1 6m-1-6V4m0 7h7"/>',
  book: '<path d="M5 5h14v15H6a2 2 0 0 1 0-4h13M6 5a2 2 0 0 0-2 2v11m4-9h7m-7 3h5"/>',
  history: '<path d="M4 11a8 8 0 1 1 1 6m-1-6V5m0 6h6m2-4v5l3 2"/>',
  first: '<path d="M6 5v14m12-13-8 6 8 6"/>', last: '<path d="M18 5v14M6 6l8 6-8 6"/>', prev: '<path d="m15 5-7 7 7 7"/>', next: '<path d="m9 5 7 7-7 7"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>', flat: '<path d="M5 8h14v8H5zm0 8v2h14v-2"/>', wall: '<path d="M9 4h6v14H9zm0 14v2h6v-2"/>', cap: '<path d="m8 5-3 3v8l3 3h8l3-3V8l-3-3zM9 10h6v4H9z"/>',
  branch: '<path d="M7 7v10m0-4c7 0 10-3 10-6"/><circle cx="7" cy="5" r="2"/><circle cx="7" cy="19" r="2"/><circle cx="17" cy="5" r="2"/>',
  clock: '<circle cx="12" cy="12" r="8"/><path d="M12 7v5l3 2"/>', lock: '<rect x="5" y="11" width="14" height="10"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  copy: '<rect x="8" y="8" width="12" height="12"/><path d="M16 5V4H4v12h1"/>', flag: '<path d="M5 21V4h13l-3 4 3 4H5"/>',
};
export function icon(name: string, size = 18) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[name] ?? ''}</svg>`;
}
export const esc = (val: unknown) => String(val ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
export const $ = <T extends HTMLElement = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel)!;
export const dialog = $<HTMLDialogElement>('#dialog');
export function showDialog(title: string, label: string, content: string, wide = false) {
  dialog.classList.toggle('wide', wide);
  dialog.innerHTML = `<div class="dialog-head"><div><div class="eyebrow">${label}</div><h2 id="dialog-title">${title}</h2></div><button type="button" class="button square" aria-label="Close" data-close>${icon('close')}</button></div>${content}`;
  $('[data-close]', dialog).onclick = () => dialog.close();
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
}
dialog.addEventListener('click', event => { if (event.target === dialog) {
  const rect = dialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
}});
let toastTimer: ReturnType<typeof setTimeout>;
export function notify(text: string) {
  const toast = $('#toast'); toast.textContent = text; toast.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { toast.hidden = true; }, 4200);
}
export async function api<T = unknown>(path: string, method = 'GET', value?: unknown): Promise<T> {
  const response = await fetch(`/api/${path}`, { method, headers: value === undefined ? {} : { 'Content-Type': 'application/json' }, body: value === undefined ? undefined : JSON.stringify(value), cache: 'no-store' });
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
  return payload as T;
}
export const errorText = (err: unknown) => err instanceof Error ? err.message : String(err);
export const anError = (err: unknown) => notify(errorText(err));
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
