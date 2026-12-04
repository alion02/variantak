import { coord, defaultSettings, normalizeSettings, type Color, type Settings, type Side } from './rules.js';
import { $, anError, api, bindForm, errorText, esc, notify } from './ui.js';

export type Preset = {name: string; settings: Settings};
export type GameSource = {id: string; index: number};
/** The choices of the last created game; the next setup starts from them. */
export type Setup = {settings: Settings; color: Color | 'random'; spectators: boolean; local: boolean};
export type CreateOptions = {
  presets: Preset[];
  setup?: Setup;
  source?: GameSource;
  settings?: Settings;
  onCreated: (id: string, setup: Setup) => void;
  savePresets: (presets: Preset[]) => Promise<void>;
};

const sizes = [3,4,5,6,7,8,9];
const turnless = (order: string) => order === 'simultak' || order === 'kung-fu';
const options = (choices: [string | number, string][], current?: string | number) => choices.map(([id, label]) => `<option value="${esc(id)}" ${String(id) === String(current) ? 'selected' : ''}>${esc(label)}</option>`).join('');
const field = (label: string, inner: string) => {
  const id = `field-${inner.match(/\bname="([\w-]+)"/)?.[1] ?? label.toLowerCase().replace(/\W+/g,'-')}`;
  const control = inner.replace(/^<(input|select|textarea)\b/, `<$1 id="${id}"`);
  return `<div class="field-inline"><label for="${id}">${label}</label>${control}</div>`;
};
const check = (name: string, label: string, checked: boolean) => field(label, `<input type="checkbox" name="${name}"${checked ? ' checked' : ''}>`);
const numSide: [keyof Side, string, number, number][] = [['stones','Stones',0,300],['caps','Capstones',0,30],['carry','Carry limit',1,9],['base','Base time (sec, 0 = off)',0,86400],['increment','Increment (sec)',0,3600]];
const boolSide: [keyof Side, string][] = [['walls','Walls'],['fill','End on full board'],['flatOut','End on empty reserve'],['duck','Duck'],['voidCaps','Capstones may enter void'],['fog','Fog of war']];
const enumsSide: [keyof Side, string, [string,string][]][] = [
  ['road','Roads',[['on','Enabled'],['crossroads','Crossroads'],['off','Disabled']]],
  ['snak','Snak spreads',[['off','Off'],['full','Full'],['snake','Snake'],['unique','Unique'],['stutterstep','Stutterstep']]],
  ['void','Void spreads',[['off','Off'],['return','Return to reserve'],['remove','Remove from game']]],
];
function sideFields(s: Side, c: Color, title: string) {
  return `<section class="side-rules" data-side="${c}"><div class="side-title">${title}</div>${numSide.map(([id,label,min,max]) => field(label, `<input name="${c}-${id}" type="number" min="${min}" max="${max}" value="${s[id]}">`)).join('')}${enumsSide.map(([id,label,choices]) => field(label,`<select name="${c}-${id}">${options(choices, String(s[id]))}</select>`)).join('')}${boolSide.map(([id,label]) => check(`${c}-${id}`,label,Boolean(s[id]))).join('')}</section>`;
}

export function mountCreate(host: HTMLElement, opts: CreateOptions) {
  const { source } = opts;
  const presets = [...opts.presets];
  let remembered: Setup | undefined;
  try { if (opts.setup) remembered = { ...opts.setup, settings: normalizeSettings(opts.setup.settings) }; } catch { /* Rules changed since; start fresh. */ }
  let settings = structuredClone(opts.settings ?? remembered?.settings ?? defaultSettings(5));
  // A position taken from a game replaces any remembered TPS.
  if (source) settings.tps = '';
  let usingSource = Boolean(source);
  let selectedPreset = '';
  let separate = JSON.stringify(settings.sides.W) !== JSON.stringify(settings.sides.B);
  let opponent = '', color: Setup['color'] = remembered?.color ?? 'random', spectators = remembered?.spectators ?? true, local = remembered?.local ?? false;
  function render(error = '') {
    const n = settings.size;
    host.innerHTML = `<form class="page-wrap" id="create-form">
      <div class="panel"><div class="panel-head">Presets</div><div class="panel-body row">
        <select name="preset" aria-label="Preset">${options([['','-- Select preset --'],...presets.map((p, i): [number, string] => [i,p.name])],selectedPreset)}</select>
        <button type="button" class="danger" id="delete-preset"${selectedPreset === '' ? ' disabled' : ''}>Del</button>
        <input name="presetName" maxlength="40" placeholder="Preset name..." aria-label="Preset name" value="${esc(selectedPreset === '' ? '' : presets[Number(selectedPreset)]?.name)}">
        <button type="button" id="save-preset">Save preset</button>
      </div></div>
      <div class="grid-2">
        <div class="panel"><div class="panel-head">Match &amp; rules</div><div class="panel-body">
          ${field('Opponent (blank = public)', `<input name="opponent" maxlength="24" placeholder="Public" value="${esc(opponent)}">`)}
          ${field('Your color',`<select name="color">${options([['random','Random'],['W','White'],['B','Black']],color)}</select>`)}
          ${check('spectators','Allow spectators',spectators)}
          ${check('local','Play both sides here',local)}
          ${field('Komi (0.5 step)',`<input name="komi" type="number" step="0.5" min="-300" max="300" value="${settings.komi}">`)}
          ${field('Turn order',`<select name="order">${options([['alternating','Alternating'],['doubled','Doubled'],['thue-morse','Thue-Morse'],['simultak','Simultak'],['kung-fu','Kung-fu']],settings.order)}</select>`)}
          ${field('Opening',`<select name="opening">${options([['swap','Swap'],['none','No swap'],['double','Double black stack'],['danish','Danish sandwich'],['noedge','No edge'],['pie','Pie rule']],settings.opening)}</select>`)}
          ${check('torus','Torus (wraparound)',settings.torus)}
        </div></div>
        <div class="panel"><div class="panel-head">Board &amp; start position</div><div class="panel-body">
          ${field('Board size',`<select name="size">${options(sizes.map(s=>[s,`${s}x${s}`]),n)}</select>`)}
          <div class="hole-row"><div class="hole-side"><span class="label" id="hole-count">Holes (${settings.holes.length})</span><button type="button" class="sm" id="clear-holes">Clear</button></div>
            <div class="hole-grid" style="--n:${n}">${Array.from({length:n ** 2}, (_,i) => { const x = i % n, y = n - 1 - Math.floor(i / n), k = `${x},${y}`; return `<button type="button" class="hole-cell" title="${coord({x,y})}" aria-label="Hole ${coord({x,y})}" aria-pressed="${settings.holes.includes(k)}" data-hole="${k}"></button>`; }).join('')}</div></div>
          ${source ? check('source','Start from the selected game position',usingSource) : ''}
          <div class="field"><label for="field-tps">Start TPS (blank = empty, D = duck)</label><input id="field-tps" name="tps" spellcheck="false" autocomplete="off" placeholder="x${n}${`/x${n}`.repeat(n - 1)} 1 1" value="${esc(settings.tps)}"></div>
        </div></div>
      </div>
      <div class="panel"><div class="panel-head"><span>Player rules</span><label class="head-check"><input type="checkbox" name="separate"${separate ? ' checked' : ''}>Configure per color</label></div>
        <div class="panel-body ${separate ? 'grid-2' : ''}">${sideFields(settings.sides.W, 'W', separate ? 'White' : 'White &amp; Black')}${separate ? sideFields(settings.sides.B, 'B', 'Black') : ''}</div></div>
      <div class="panel" id="kung-fields"><div class="panel-head">Kung-fu timing</div><div class="panel-body">
        ${field('Placement cooldown (ms)',`<input name="placementMs" type="number" min="0" max="60000" value="${settings.placementMs}">`)}${field('Square cooldown (ms)',`<input name="movementMs" type="number" min="0" max="60000" value="${settings.movementMs}">`)}${field('Travel per square (ms)',`<input name="travelMs" type="number" min="20" max="10000" value="${settings.travelMs}">`)}
      </div></div>
      <div class="row-between form-bottom"><div class="form-error" role="alert">${esc(error)}</div><div class="row"><button type="button" id="reset-setup">Reset defaults</button><button type="submit" class="primary" id="create-verb">Create game</button></div></div>
    </form>`;
    const form = $<HTMLFormElement>('#create-form', host);
    const elem = <T extends HTMLElement = HTMLInputElement>(name: string) => form.elements.namedItem(name) as unknown as T;
    const fail = (err: unknown) => { $('.form-error', form).textContent = errorText(err); };
    const displayConditional = () => {
      elem('opponent').disabled = elem('local').checked;
      elem('spectators').disabled = elem('local').checked;
      $('#create-verb', form).textContent = elem('local').checked ? 'Start local game' : 'Create game';
      const order = elem<HTMLSelectElement>('order').value;
      const opening = elem<HTMLSelectElement>('opening');
      // Without turns only the swapped first flat still makes sense as an opening.
      for (const option of opening.options) option.disabled = turnless(order) && option.value !== 'none' && option.value !== 'swap';
      if (opening.selectedOptions[0]?.disabled) opening.value = 'none';
      $('#kung-fields', form).hidden = order !== 'kung-fu';
      if (source) {
        elem('tps').disabled = elem('source').checked;
        elem('size').disabled = elem('source').checked;
      }
    };
    function capture() {
      opponent = elem('opponent').value.trim(); color = elem('color').value as Setup['color']; spectators = elem('spectators').checked; local = elem('local').checked;
      separate = elem('separate').checked;
      if (source) usingSource = elem('source').checked;
      const num = (name: string) => elem(name).valueAsNumber;
      const readSide = (c: Color) => {
        const values: Record<string, unknown> = {};
        numSide.forEach(([id]) => values[id] = num(`${c}-${id}`));
        boolSide.forEach(([id]) => values[id] = elem(`${c}-${id}`).checked);
        enumsSide.forEach(([id]) => values[id] = elem(`${c}-${id}`).value);
        return values as Side;
      };
      const white = readSide('W');
      settings = {...settings, size:Number(elem('size').value), order:elem('order').value as Settings['order'], opening:elem('opening').value as Settings['opening'], torus:elem('torus').checked, komi:num('komi'), tps:usingSource ? '' : elem('tps').value.trim(), sides:{W:white,B:elem('B-stones') ? readSide('B') : structuredClone(white)}, placementMs:num('placementMs'), movementMs:num('movementMs'), travelMs:num('travelMs')};
    }
    const current = (): Setup => ({ settings: normalizeSettings(settings), color, spectators: !local && spectators, local });
    displayConditional();
    for (const name of ['order','local',...(source ? ['source'] : [])]) elem(name).onchange = displayConditional;
    elem('separate').onchange = () => { capture(); render(); $<HTMLInputElement>('[name=separate]', host).focus(); };
    elem<HTMLSelectElement>('size').onchange = () => {
      const previous = settings.size;
      capture();
      const oldDefault = defaultSettings(previous), newDefault = defaultSettings(settings.size);
      for (const c of ['W','B'] as const) for (const f of ['stones','caps','carry'] as const) if (settings.sides[c][f] === oldDefault.sides[c][f]) settings.sides[c][f] = newDefault.sides[c][f];
      settings.holes = settings.holes.filter(k => k.split(',').every(v => Number(v) < settings.size));
      render(); $<HTMLSelectElement>('[name=size]', host).focus();
    };
    const countHoles = () => { $('#hole-count', form).textContent = `Holes (${settings.holes.length})`; };
    form.querySelectorAll<HTMLButtonElement>('[data-hole]').forEach(b => b.onclick = () => {
      if (source && elem('source').checked) return;
      const k = b.dataset.hole!;
      const on = b.getAttribute('aria-pressed') === 'true';
      b.setAttribute('aria-pressed', String(!on));
      settings.holes = on ? settings.holes.filter(v=>v!==k) : [...settings.holes,k];
      countHoles();
    });
    $('#clear-holes', form).onclick = () => {
      settings.holes = [];
      form.querySelectorAll('[data-hole]').forEach(b => b.setAttribute('aria-pressed','false'));
      countHoles();
    };
    elem<HTMLSelectElement>('preset').onchange = () => {
      capture(); selectedPreset = elem('preset').value;
      if (selectedPreset !== '') {
        settings = structuredClone(presets[Number(selectedPreset)].settings);
        separate = JSON.stringify(settings.sides.W) !== JSON.stringify(settings.sides.B);
        usingSource = false;
      }
      render();
    };
    $('#delete-preset', form).onclick = async () => {
      const index = Number(selectedPreset);
      if (selectedPreset === '' || !presets[index]) return;
      capture();
      const next = presets.filter((_, i) => i !== index);
      try { await opts.savePresets(next); } catch (err) { fail(err); return; }
      presets.splice(0, presets.length, ...next); selectedPreset = ''; render(); notify('Preset deleted.');
    };
    $('#save-preset', form).onclick = async () => {
      capture();
      const name = elem('presetName').value.trim();
      try {
        if (!name) throw new Error('Enter a name for the preset.');
        const preset = {name, settings: normalizeSettings(settings)};
        const existing = presets.findIndex(p=>p.name===name);
        const next = existing >= 0 ? presets.map((p, i) => i === existing ? preset : p) : [...presets, preset];
        await opts.savePresets(next);
        presets.splice(0, presets.length, ...next);
        selectedPreset = String(existing >= 0 ? existing : next.length - 1); render(); notify('Preset saved.');
      } catch (err) { fail(err); }
    };
    $('#reset-setup', form).onclick = () => {
      settings = defaultSettings(5); separate = false; selectedPreset = '';
      opponent = ''; color = 'random'; spectators = true; local = false;
      render();
    };
    bindForm(form, async () => {
      capture(); const setup = current();
      const {id} = await api<{id:string}>('games','POST',{settings:setup.settings, opponent:!local ? opponent || undefined : undefined, color, spectators, local, source:usingSource ? source : undefined});
      opts.onCreated(id, setup);
    });
  }
  try { render(); } catch (err) { anError(err); }
}
