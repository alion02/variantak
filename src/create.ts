import { coord, defaultSettings, normalizeSettings, type Color, type Settings, type Side } from './rules.js';
import { $, anError, api, bindForm, dialog, errorText, esc, icon, notify, showDialog } from './ui.js';

export type Preset = {name: string; settings: Settings};
export type GameSource = {id: string; index: number};
const sizes = [3,4,5,6,7,8,9];
const options = (choices: [string | number, string][], current?: string | number) => choices.map(([id, label]) => `<option value="${esc(id)}" ${String(id) === String(current) ? 'selected' : ''}>${esc(label)}</option>`).join('');
const field = (label: string, inner: string, span = false) => {
  const id = `field-${inner.match(/\bname="([\w-]+)"/)?.[1] ?? label.toLowerCase().replace(/\W+/g,'-')}`;
  const control = inner.replace(/^<(input|select|textarea)\b/, `<$1 id="${id}"`);
  return `<div class="field${span ? ' span' : ''}"><label for="${id}">${label}</label>${control}</div>`;
};
const check = (name: string, label: string, checked: boolean) => `<label class="check"><input type="checkbox" name="${name}"${checked ? ' checked' : ''}>${label}</label>`;
const numSide: [keyof Side, string, number, number][] = [['stones','Stones',0,300],['caps','Capstones',0,30],['carry','Carry limit',1,9],['base','Base time (sec)',0,86400],['increment','Increment (sec)',0,3600]];
const boolSide: [keyof Side, string][] = [['walls','Allow walls'],['fill','End on full board'],['flatOut','End on empty reserve'],['duck','Duck'],['voidCaps','Capstones may enter void'],['fog','Fog of war']];
const enumsSide: [keyof Side, string, [string,string][]][] = [
  ['road','Roads',[['on','Enabled'],['crossroads','Crossroads'],['off','Disabled']]],
  ['snak','Snak spreads',[['off','Off'],['full','Full'],['snake','Snake'],['unique','Unique'],['stutterstep','Stutterstep']]],
  ['void','Void spreads',[['off','Off'],['return','Return to hand'],['remove','Remove from game']]],
];
function sideFields(s: Side, c: Color) {
  return `<section${c === 'B' ? ' id="black-settings"' : ''}><div class="separate-heading">${c === 'B' ? 'Black' : '<span id="white-label">Both colors</span>'}</div><div class="form-grid">${numSide.map(([id,label,min,max]) => field(label, `<input name="${c}-${id}" type="number" min="${min}" max="${max}" value="${s[id]}">`)).join('')}${enumsSide.map(([id,label,choices]) => field(label,`<select name="${c}-${id}">${options(choices, String(s[id]))}</select>`)).join('')}${boolSide.map(([id,label]) => check(`${c}-${id}`,label,Boolean(s[id]))).join('')}</div></section>`;
}
export function createRoom(presets: Preset[], onCreated: (id: string) => void, savePreset: (preset: Preset) => Promise<void>, source?: GameSource, startingSettings?: Settings) {
  let settings = structuredClone(startingSettings ?? defaultSettings(5));
  let usingSource = Boolean(source);
  let selectedPreset = '';
  let separate = JSON.stringify(settings.sides.W) !== JSON.stringify(settings.sides.B);
  let opponent = '', color = 'random', spectators = true, local = false;
  function render() {
    showDialog('Set up a game', 'THE VARIANT WORKSHOP', `<form class="dialog-body" id="create-form">
      ${presets.length ? `<div class="preset-row">${field('Load preset', `<select name="preset">${options([['','Choose a preset'],...presets.map((p, i): [number, string] => [i,p.name])],selectedPreset)}</select>`)}</div>` : ''}
      <div class="form-grid">
        ${field('Opponent', `<input name="opponent" maxlength="24" placeholder="Leave blank for a public room" value="${esc(opponent)}">`,true)}
        ${field('Play as',`<select name="color">${options([['random','Random'],['W','White'],['B','Black']],color)}</select>`)}${field('Board size',`<select name="size">${options(sizes.map(n=>[n,`${n} x ${n}`]),settings.size)}</select>`)}
        ${field('Turn order',`<select name="order">${options([['alternating','Alternating'],['doubled','Doubled'],['thue-morse','Thue-Morse'],['simultak','Simultak'],['kung-fu','Kung-fu']],settings.order)}</select>`)}
        ${field('Opening',`<select name="opening">${options([['swap','Swap'],['none','No swap'],['double','Double black stack'],['danish','Danish sandwich'],['noedge','No edge'],['pie','Pie rule']],settings.opening)}</select>`)}
        ${field('Komi',`<input name="komi" type="number" step="0.5" min="-300" max="300" value="${settings.komi}">`)}${check('torus','Wraparound board',settings.torus)}
        ${check('spectators','Allow spectators',spectators)}${check('local','Play both sides',local)}
      </div>
      <details class="fold"><summary>Board holes${settings.holes.length ? ` (${settings.holes.length})` : ''}</summary><div class="fold-body"><div class="form-note">Select squares to remove.</div><div class="hole-picker" style="--n:${settings.size}">${Array.from({length:settings.size ** 2}, (_,i) => { const x = i % settings.size, y = settings.size - 1 - Math.floor(i / settings.size), k = `${x},${y}`; return `<button type="button" aria-label="Toggle hole ${coord({x,y})}" aria-pressed="${settings.holes.includes(k)}" data-hole="${k}">${coord({x,y})}</button>`; }).join('')}</div></div></details>
      <details class="fold"><summary>Side rules and clocks</summary><div class="fold-body">${check('separate','Configure colors separately',separate)}${sideFields(settings.sides.W, 'W')}${sideFields(settings.sides.B, 'B')}</div></details>
      <details class="fold"${usingSource || settings.order === 'kung-fu' ? ' open' : ''}><summary>Starting position and timing</summary><div class="fold-body form-grid">
        ${source ? check('source','Use selected game position',usingSource) : ''}${field('TPS (optional)',`<textarea name="tps" rows="2" spellcheck="false" placeholder="x5/x5/x5/x5/x5 1 1">${esc(settings.tps)}</textarea>`,true)}
        <div id="kung-fields" class="span form-grid">${field('Placement cooldown (ms)',`<input name="placementMs" type="number" min="0" max="60000" value="${settings.placementMs}">`)}${field('Square cooldown (ms)',`<input name="movementMs" type="number" min="0" max="60000" value="${settings.movementMs}">`)}${field('Travel per square (ms)',`<input name="travelMs" type="number" min="20" max="10000" value="${settings.travelMs}">`)}</div>
      </div></details>
      <div class="form-bottom"><div class="form-error" role="alert"></div><button type="button" id="save-preset" class="button">Save preset</button><button type="submit" class="button primary">${icon('plus',15)}<span id="create-verb">Create room</span></button></div>
    </form>`, true);
    const form = $<HTMLFormElement>('#create-form');
    const elem = <T extends HTMLElement = HTMLInputElement>(name: string) => form.elements.namedItem(name) as unknown as T;
    const displayConditional = () => {
      elem('opponent').disabled = elem('local').checked;
      $('#create-verb', form).textContent = elem('local').checked ? 'Start local game' : 'Create room';
      $('#white-label', form).textContent = elem('separate').checked ? 'White' : 'Both colors';
      const black = $('#black-settings', form); black.hidden = !elem('separate').checked;
      black.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input,select').forEach(el => el.disabled = black.hidden);
      const order = elem<HTMLSelectElement>('order').value;
      const opening = elem<HTMLSelectElement>('opening');
      for (const option of opening.options) option.disabled = ['simultak','kung-fu'].includes(order) && option.value !== 'none';
      if (opening.selectedOptions[0]?.disabled) opening.value = 'none';
      $('#kung-fields', form).hidden = order !== 'kung-fu';
      if (source) {
        elem('tps').disabled = elem('source').checked;
        elem('size').disabled = elem('source').checked;
        form.querySelectorAll<HTMLButtonElement>('[data-hole]').forEach(b => b.disabled = elem('source').checked);
      }
    };
    function capture() {
      opponent = elem('opponent').value.trim(); color = elem('color').value; spectators = elem('spectators').checked; local = elem('local').checked;
      separate = elem('separate').checked;
      if (source) usingSource = elem('source').checked;
      const n = (name: string) => elem(name).valueAsNumber;
      const readSide = (c: Color) => {
        const values: Record<string, unknown> = {};
        numSide.forEach(([id]) => values[id] = n(`${c}-${id}`));
        boolSide.forEach(([id]) => values[id] = elem(`${c}-${id}`).checked);
        enumsSide.forEach(([id]) => values[id] = elem(`${c}-${id}`).value);
        return values as Side;
      };
      const white = readSide('W');
      settings = {...settings, size:Number(elem('size').value), order:elem('order').value as Settings['order'], opening:elem('opening').value as Settings['opening'], torus:elem('torus').checked, komi:n('komi'), tps:usingSource ? '' : elem('tps').value.trim(), sides:{W:white,B:separate ? readSide('B') : {...white}}, placementMs:n('placementMs'), movementMs:n('movementMs'), travelMs:n('travelMs')};
    }
    function rebuild() {
      const folds = Array.from(form.querySelectorAll('details'), f=>f.open);
      render();
      $<HTMLFormElement>('#create-form').querySelectorAll('details').forEach((f, i) => f.open = folds[i]);
    }
    displayConditional();
    for (const name of ['order','local','separate',...(source ? ['source'] : [])]) elem(name).onchange = displayConditional;
    elem<HTMLSelectElement>('size').onchange = () => {
      const previous = settings.size;
      capture();
      const oldDefault = defaultSettings(previous), newDefault = defaultSettings(settings.size);
      for (const c of ['W','B'] as const) for (const f of ['stones','caps','carry'] as const) if (settings.sides[c][f] === oldDefault.sides[c][f]) settings.sides[c][f] = newDefault.sides[c][f];
      settings.holes = settings.holes.filter(k => k.split(',').every(v => Number(v) < settings.size));
      rebuild(); $<HTMLSelectElement>('[name=size]').focus();
    };
    form.querySelectorAll<HTMLButtonElement>('[data-hole]').forEach(b => b.onclick = () => {
      const k = b.dataset.hole!;
      const on = b.getAttribute('aria-pressed') === 'true';
      b.setAttribute('aria-pressed', String(!on));
      settings.holes = on ? settings.holes.filter(v=>v!==k) : [...settings.holes,k];
      b.closest('details')!.querySelector('summary')!.textContent = `Board holes${settings.holes.length ? ` (${settings.holes.length})` : ''}`;
    });
    if (presets.length) elem<HTMLSelectElement>('preset').onchange = () => {
      capture(); selectedPreset = elem('preset').value;
      if (selectedPreset === '') return;
      settings = structuredClone(presets[Number(selectedPreset)].settings);
      separate = JSON.stringify(settings.sides.W) !== JSON.stringify(settings.sides.B);
      usingSource = false; render();
    };
    bindForm(form, async () => {
      capture(); const verified = normalizeSettings(settings);
      const {id} = await api<{id:string}>('games','POST',{settings:verified, opponent:!local ? opponent || undefined : undefined, color, spectators, local, source:usingSource ? source : undefined});
      dialog.close(); onCreated(id);
    });
    $('#save-preset',form).onclick = () => {
      if (!form.reportValidity()) return;
      capture();
      let verified: Settings;
      try { verified = normalizeSettings(settings); } catch (err) { $('.form-error',form).textContent = errorText(err); return; }
      showDialog('Save preset','VARIANT WORKSHOP',`<form class="dialog-body" id="preset-form">${field('Preset name','<input name="name" required maxlength="40" autofocus placeholder="e.g. Torus night">')}<div class="form-bottom"><div class="form-error" role="alert"></div><button class="button" type="button" id="preset-back">Back</button><button class="button primary" type="submit">Save</button></div></form>`);
      $('#preset-back').onclick = render;
      bindForm($<HTMLFormElement>('#preset-form'), async fd => {
        const name = String(fd.get('name')).trim(); if (!name) throw new Error('Enter a name for the preset.');
        await savePreset({name,settings:verified}); const existing = presets.findIndex(p=>p.name===name);
        if (existing >= 0) presets[existing] = {name,settings:verified}; else presets.push({name,settings:verified});
        selectedPreset = String(existing >= 0 ? existing : presets.length - 1); render(); notify('Preset saved.');
      });
    };
  }
  try { render(); } catch (err) { anError(err); }
}
