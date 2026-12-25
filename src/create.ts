import {
  matchHelp,
  type OptionHelp,
  openingHelp,
  orderHelp,
  sideEnumHelp,
  sideFieldHelp,
  visibilityHelp,
} from './rule-help.js';
import {
  type Color,
  coord,
  defaultSettings,
  normalizeSettings,
  type Settings,
  type Side,
  tpsBoardSize,
} from './rules.js';
import type { GameVisibility, Setup } from './store.js';
import {
  $,
  anError,
  api,
  bindForm,
  errorText,
  esc,
  type HelpSpec,
  helpTrigger,
  notify,
  refreshHelp,
  syncHelp,
} from './ui.js';

export type Preset = { name: string; settings: Settings };
export type GameSource = { id: string; index: number };
export type CreateOptions = {
  presets: Preset[];
  setup?: Setup;
  source?: GameSource;
  settings?: Settings;
  onCreated: (id: string, setup: Setup) => void;
  savePresets: (presets: Preset[]) => Promise<void>;
  /** Remember the setup; called after every change. */
  saveSetup: (setup: Setup) => Promise<void>;
};

const sizes = [3, 4, 5, 6, 7, 8, 9];
const turnless = (order: string) => order === 'simultak' || order === 'kung-fu';
const options = (choices: [string | number, string][], current?: string | number) =>
  choices
    .map(
      ([id, label]) =>
        `<option value="${esc(id)}" ${String(id) === String(current) ? 'selected' : ''}>${esc(label)}</option>`,
    )
    .join('');
const field = (label: string, inner: string, attr = '', help?: string | HelpSpec, forSelect?: string) => {
  const name = inner.match(/\bname="([\w-]+)"/)?.[1] ?? label.toLowerCase().replace(/\W+/g, '-');
  const id = `field-${name}`;
  const labelId = `label-${name}`;
  const control = help
    ? inner.replace(/<(input|select|textarea)\b/, `<$1 id="${id}" aria-labelledby="${labelId}"`)
    : inner.replace(/<(input|select|textarea)\b/, `<$1 id="${id}"`);
  const labelHtml = help
    ? helpTrigger(label, help, { id: labelId, className: 'field-label', forSelect })
    : `<label for="${id}">${label}</label>`;
  return `<div class="field-inline"${attr}>${labelHtml}${control}</div>`;
};
const selectField = <T extends string>(
  label: string,
  name: string,
  choices: [T, string][],
  current: T,
  help: OptionHelp<T>,
  attr = '',
) => {
  const spec: HelpSpec = {
    title: label,
    body: help.label,
    items: choices.map(([value, text]) => ({ value, label: text, text: help.options[value] })),
  };
  return field(label, `<select name="${name}">${options(choices, current)}</select>`, attr, spec, `field-${name}`);
};
/** A number input with its own stepper buttons. The native spinners are hidden by the shared stylesheet. */
const numberField = (
  label: string,
  name: string,
  value: number,
  min: number,
  max: number,
  step?: number,
  attr = '',
  help?: string,
  unit?: string,
) =>
  field(
    label,
    `<span class="number-stepper"><input name="${name}" type="number" min="${min}" max="${max}"${step ? ` step="${step}"` : ''} value="${value}">${unit ? `<span class="number-unit" aria-hidden="true">${esc(unit)}</span>` : ''}<button type="button" class="step" data-step="-1" aria-label="Decrease ${esc(label)}" tabindex="-1">&minus;</button><button type="button" class="step" data-step="1" aria-label="Increase ${esc(label)}" tabindex="-1">+</button></span>`,
    attr,
    help,
  );
function bindSteppers(form: HTMLFormElement) {
  const sync = (input: HTMLInputElement) => {
    const value = input.valueAsNumber;
    const min = input.min === '' ? -Infinity : Number(input.min);
    const max = input.max === '' ? Infinity : Number(input.max);
    input.parentElement?.querySelectorAll<HTMLButtonElement>('[data-step]').forEach(button => {
      button.disabled = Number.isFinite(value) && (Number(button.dataset.step) < 0 ? value <= min : value >= max);
    });
  };
  form.querySelectorAll<HTMLInputElement>('.number-stepper input').forEach(input => {
    sync(input);
    input.addEventListener('input', () => sync(input));
    input.parentElement?.querySelectorAll<HTMLButtonElement>('[data-step]').forEach(button =>
      button.addEventListener('click', () => {
        const direction = Number(button.dataset.step);
        try {
          if (direction > 0) input.stepUp();
          else input.stepDown();
        } catch {
          const fallback = direction > 0 ? input.min : input.max;
          if (fallback !== '' && Number.isFinite(Number(fallback))) input.value = fallback;
        }
        sync(input);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }),
    );
  });
}
const check = (name: string, label: string, checked: boolean, help?: string) =>
  field(label, `<input type="checkbox" name="${name}"${checked ? ' checked' : ''}>`, '', help);
const numSide: [keyof Side, string, number, number, string?][] = [
  ['stones', 'Stones', 0, 300],
  ['caps', 'Capstones', 0, 30],
  ['carry', 'Carry limit', 1, 9],
  ['base', 'Base time', 0, 86400, 's'],
  ['increment', 'Increment', 0, 3600, 's'],
];
const kungSide: [keyof Side, string, number, number, string?][] = [
  ['placementMs', 'Placement cooldown', 0, 60000, 'ms'],
  ['movementMs', 'Stack cooldown', 0, 60000, 'ms'],
  ['travelMs', 'Travel per square', 20, 10000, 'ms'],
];
const boolSide: [keyof Side, string][] = [
  ['walls', 'Walls'],
  ['fill', 'Board fill'],
  ['flatOut', 'Flat out'],
  ['torus', 'Torus (wraparound)'],
  ['duck', 'Duck'],
  ['voidCaps', 'Void capstones'],
];
export const enumsSide: [keyof typeof sideEnumHelp, string, [string, string][]][] = [
  [
    'placeOnOwnStacks',
    'Place on own stacks',
    [
      ['off', 'Off'],
      ['any', 'Any piece'],
      ['flat-or-cap', 'Flat or cap'],
      ['flat', 'Flat'],
    ],
  ],
  [
    'road',
    'Roads',
    [
      ['on', 'Enabled'],
      ['crossroads', 'Crossroads'],
      ['off', 'Disabled'],
    ],
  ],
  [
    'snak',
    'Snak spreads',
    [
      ['off', 'Off'],
      ['full', 'Full'],
      ['snake', 'Snake'],
      ['unique', 'Unique'],
      ['stutterstep', 'Stutterstep'],
    ],
  ],
  [
    'void',
    'Void spreads',
    [
      ['off', 'Off'],
      ['return', 'Return to reserve'],
      ['remove', 'Remove from game'],
    ],
  ],
  [
    'fog',
    'Fog of war',
    [
      ['off', 'Off'],
      ['on', 'On'],
      ['free', 'On (free probing)'],
    ],
  ],
];
const fieldHelp = (id: keyof Side): string =>
  id in sideEnumHelp
    ? sideEnumHelp[id as keyof typeof sideEnumHelp].label
    : sideFieldHelp[id as keyof typeof sideFieldHelp];
function sideFields(s: Side, c: Color, title: string) {
  return `<section class="side-rules" data-side="${c}"><div class="side-title">${title}</div>${numSide.map(([id, label, min, max, unit]) => numberField(label, `${c}-${id}`, Number(s[id]), min, max, undefined, '', fieldHelp(id), unit)).join('')}${kungSide.map(([id, label, min, max, unit]) => numberField(label, `${c}-${id}`, Number(s[id]), min, max, undefined, ' data-kung', fieldHelp(id), unit)).join('')}${enumsSide.map(([id, label, choices]) => selectField(label, `${c}-${id}`, choices, String(s[id]), sideEnumHelp[id] as OptionHelp<string>)).join('')}${boolSide.map(([id, label]) => check(`${c}-${id}`, label, Boolean(s[id]), fieldHelp(id))).join('')}</section>`;
}

export function mountCreate(host: HTMLElement, opts: CreateOptions) {
  const { source } = opts;
  const presets = [...opts.presets];
  let remembered: Setup | undefined;
  try {
    if (opts.setup) remembered = { ...opts.setup, settings: normalizeSettings(opts.setup.settings) };
  } catch {
    /* Rules changed since; start fresh. */
  }
  let settings = structuredClone(
    opts.settings ? normalizeSettings(opts.settings) : (remembered?.settings ?? defaultSettings(5)),
  );
  // A position taken from a game replaces any remembered TPS.
  if (source) settings.tps = '';
  let usingSource = Boolean(source);
  let selectedPreset = '';
  let separate = JSON.stringify(settings.sides.W) !== JSON.stringify(settings.sides.B);
  let opponent = '',
    color: Setup['color'] = remembered?.color ?? 'random',
    local = remembered?.local ?? false;
  let visibility: GameVisibility = remembered && !remembered.local ? remembered.visibility : 'full';
  // Every change is remembered right away, in order, skipping repeats and incomplete input.
  let lastSaved: string | undefined;
  let saveJob: ReturnType<typeof setTimeout> | undefined;
  let saving: Promise<void> = Promise.resolve();
  const store = (setup: Setup) => {
    const text = JSON.stringify(setup);
    if (text !== lastSaved) {
      lastSaved = text;
      saving = saving
        .then(() => opts.saveSetup(setup))
        .catch(() => {
          lastSaved = undefined;
        });
    }
    return saving;
  };
  function render(error = '') {
    clearTimeout(saveJob);
    const n = settings.size;
    host.innerHTML = `<form class="page-wrap" id="create-form">
      <div class="panel"><div class="panel-head">Presets</div><div class="panel-body row">
        <select name="preset" aria-label="Preset">${options([['', '-- Select preset --'], ...presets.map((p, i): [number, string] => [i, p.name])], selectedPreset)}</select>
        <button type="button" class="danger" id="delete-preset"${selectedPreset === '' ? ' disabled' : ''}>Delete preset</button>
        <input name="presetName" maxlength="40" placeholder="Preset name…" aria-label="Preset name" value="${esc(selectedPreset === '' ? '' : presets[Number(selectedPreset)]?.name)}">
        <button type="button" id="save-preset">Save preset</button>
      </div></div>
      <div class="grid-2">
        <div class="panel"><div class="panel-head">Match &amp; rules</div><div class="panel-body">
          ${field('Opponent', `<input name="opponent" maxlength="24" placeholder="Anyone" value="${esc(opponent)}">`)}
          ${field(
            'Your color',
            `<select name="color">${options(
              [
                ['random', 'Random'],
                ['W', 'White'],
                ['B', 'Black'],
              ],
              color,
            )}</select>`,
          )}
          ${selectField(
            'Game visibility',
            'visibility',
            [
              ['full', 'Full'],
              ['review', 'Review'],
              ['private', 'Private'],
            ],
            local ? 'private' : visibility,
            visibilityHelp,
          )}
          ${check('local', 'Local game', local, matchHelp.local)}
          ${numberField('Komi', 'komi', settings.komi, -300, 300, 0.5, '', matchHelp.komi)}
          ${selectField(
            'Turn order',
            'order',
            [
              ['alternating', 'Alternating'],
              ['doubled', 'Doubled'],
              ['thue-morse', 'Thue-Morse'],
              ['simultak', 'Simultak'],
              ['kung-fu', 'Kung-fu'],
            ],
            settings.order,
            orderHelp,
          )}
          ${selectField(
            'Opening',
            'opening',
            [
              ['swap', 'Swap'],
              ['none', 'No swap'],
              ['double', 'Double black stack'],
              ['danish', 'Danish sandwich'],
              ['noedge', 'No edge'],
              ['pie', 'Pie rule'],
            ],
            settings.opening,
            openingHelp,
          )}
        </div></div>
        <div class="panel"><div class="panel-head">Board &amp; start position</div><div class="panel-body">
          ${field(
            'Board size',
            `<select name="size">${options(
              sizes.map(s => [s, `${s}x${s}`]),
              n,
            )}</select>`,
            '',
            matchHelp.size,
          )}
          <div class="hole-row"><div class="hole-side">${helpTrigger(`Holes (${settings.holes.length})`, { title: 'Holes', body: matchHelp.holes }, { id: 'hole-count', className: 'field-label' })}<button type="button" class="sm" id="clear-holes" aria-label="Clear holes">Clear</button></div>
            <div class="hole-grid" role="group" aria-labelledby="hole-count" style="--n:${n}">${Array.from(
              { length: n ** 2 },
              (_, i) => {
                const x = i % n,
                  y = n - 1 - Math.floor(i / n),
                  k = `${x},${y}`;
                return `<button type="button" class="hole-cell" title="${coord({ x, y })}" aria-label="Hole ${coord({ x, y })}" aria-pressed="${settings.holes.includes(k)}" data-hole="${k}"></button>`;
              },
            ).join('')}</div></div>
          ${source ? check('source', 'Start from the selected game position', usingSource, matchHelp.source) : ''}
          <div class="field">${helpTrigger('Start TPS', matchHelp.tps, { id: 'label-tps', className: 'field-label' })}<input id="field-tps" name="tps" aria-labelledby="label-tps" spellcheck="false" autocomplete="off" placeholder="x${n}${`/x${n}`.repeat(n - 1)} 1 1" value="${esc(settings.tps)}"></div>
        </div></div>
      </div>
      <div class="panel"><div class="panel-head"><span>Player rules</span><span class="head-check-wrap"><input id="field-separate" type="checkbox" name="separate" aria-labelledby="label-separate"${separate ? ' checked' : ''}>${helpTrigger('Configure per color', matchHelp.separate, { id: 'label-separate', className: 'head-check' })}</span></div>
        <div class="panel-body ${separate ? 'grid-2' : ''}">${sideFields(settings.sides.W, 'W', separate ? 'White' : 'White &amp; Black')}${separate ? sideFields(settings.sides.B, 'B', 'Black') : ''}</div></div>
      <div class="row-between form-bottom"><div class="form-error" role="alert">${esc(error)}</div><div class="row"><button type="button" id="reset-setup">Reset defaults</button><button type="submit" class="primary" id="create-verb">Create game</button></div></div>
    </form>`;
    const form = $<HTMLFormElement>('#create-form', host);
    const elem = <T extends HTMLElement = HTMLInputElement>(name: string) =>
      form.elements.namedItem(name) as unknown as T;
    const fail = (err: unknown) => {
      $('.form-error', form).textContent = errorText(err);
    };
    const visibilitySelect = elem<HTMLSelectElement>('visibility');
    const holeCells = form.querySelectorAll<HTMLButtonElement>('[data-hole]');
    const holeCount = $('#hole-count', form);
    const clearHoles = $<HTMLButtonElement>('#clear-holes', form);
    const syncHoles = () => {
      const locked = !!source && elem('source').checked;
      const holes = new Set(settings.holes);
      for (const cell of holeCells) {
        cell.disabled = locked;
        cell.setAttribute('aria-pressed', String(holes.has(cell.dataset.hole!)));
      }
      holeCount.textContent = `Holes (${holes.size})`;
      clearHoles.disabled = locked || holes.size === 0;
    };
    const displayConditional = () => {
      const isLocal = elem('local').checked;
      elem('opponent').disabled = isLocal;
      visibilitySelect.value = isLocal ? 'private' : visibility;
      visibilitySelect.disabled = isLocal;
      $('#create-verb', form).textContent = isLocal ? 'Start local game' : 'Create game';
      const order = elem<HTMLSelectElement>('order').value;
      const opening = elem<HTMLSelectElement>('opening');
      // Without turns only the swapped first flat still makes sense as an opening.
      for (const option of opening.options)
        option.disabled = turnless(order) && option.value !== 'none' && option.value !== 'swap';
      if (opening.selectedOptions[0]?.disabled) opening.value = 'none';
      form.querySelectorAll<HTMLElement>('[data-kung]').forEach(el => {
        el.hidden = order !== 'kung-fu';
      });
      // Capstones can only be voided by a void spread.
      for (const c of ['W', 'B'] as const) {
        if (elem(`${c}-void`)) elem(`${c}-voidCaps`).disabled = elem(`${c}-void`).value === 'off';
      }
      if (source) {
        elem('tps').disabled = elem('source').checked;
        elem('size').disabled = elem('source').checked;
      }
      syncHoles();
    };
    function capture() {
      opponent = elem('opponent').value.trim();
      color = elem('color').value as Setup['color'];
      local = elem('local').checked;
      separate = elem('separate').checked;
      if (source) usingSource = elem('source').checked;
      const num = (name: string) => elem(name).valueAsNumber;
      const readSide = (c: Color) => {
        const values: Record<string, unknown> = {};
        for (const [id] of [...numSide, ...kungSide]) values[id] = num(`${c}-${id}`);
        boolSide.forEach(([id]) => (values[id] = elem(`${c}-${id}`).checked));
        enumsSide.forEach(([id]) => (values[id] = elem(`${c}-${id}`).value));
        return values as Side;
      };
      const white = readSide('W');
      settings = {
        ...settings,
        size: Number(elem('size').value),
        order: elem('order').value as Settings['order'],
        opening: elem('opening').value as Settings['opening'],
        komi: num('komi'),
        tps: usingSource ? '' : elem('tps').value.trim(),
        sides: { W: white, B: elem('B-stones') ? readSide('B') : structuredClone(white) },
      };
    }
    // Keep default reserves and in-range holes when the board size changes.
    function adoptSize(previous: number) {
      if (settings.size === previous) return;
      const oldDefault = defaultSettings(previous),
        newDefault = defaultSettings(settings.size);
      for (const c of ['W', 'B'] as const)
        for (const f of ['stones', 'caps', 'carry'] as const)
          if (settings.sides[c][f] === oldDefault.sides[c][f]) settings.sides[c][f] = newDefault.sides[c][f];
      settings.holes = settings.holes.filter(k => k.split(',').every(v => Number(v) < settings.size));
    }
    function applyTpsSize() {
      // A source position owns the size; the TPS field is disabled in that mode.
      if (elem('tps').disabled) return false;
      const next = tpsBoardSize(elem('tps').value);
      if (next === undefined || next === settings.size) return false;
      const previous = settings.size;
      capture();
      settings.size = next;
      adoptSize(previous);
      return true;
    }
    const current = (): Setup => ({
      settings: normalizeSettings(settings),
      color,
      visibility: local ? 'private' : visibility,
      local,
    });
    const snapshot = (): Setup | undefined => {
      try {
        capture();
        return current();
      } catch {
        return undefined;
      }
    };
    function persist() {
      // A change that re-rendered the form bubbles to the replaced form too; the new form saves.
      if (!form.isConnected) return;
      clearTimeout(saveJob);
      saveJob = setTimeout(() => {
        const setup = snapshot();
        if (setup) void store(setup);
      }, 300);
    }
    bindSteppers(form);
    displayConditional();
    visibilitySelect.onchange = () => {
      visibility = visibilitySelect.value as GameVisibility;
    };
    for (const name of ['local', 'order', 'W-void', 'B-void', ...(source ? ['source'] : [])])
      if (elem(name)) elem(name).onchange = displayConditional;
    elem('separate').onchange = () => {
      capture();
      render();
      $<HTMLInputElement>('[name=separate]', host).focus();
    };
    elem<HTMLSelectElement>('size').onchange = () => {
      const previous = settings.size;
      capture();
      adoptSize(previous);
      render();
      $<HTMLSelectElement>('[name=size]', host).focus();
    };
    elem('tps').oninput = () => {
      const input = elem('tps');
      const start = input.selectionStart;
      const end = input.selectionEnd;
      if (!applyTpsSize()) return;
      render();
      const field = $<HTMLInputElement>('[name=tps]', host);
      field.focus();
      if (start !== null && end !== null) field.setSelectionRange(start, end);
    };
    holeCells.forEach(
      b =>
        (b.onclick = () => {
          const k = b.dataset.hole!;
          settings.holes = settings.holes.includes(k) ? settings.holes.filter(v => v !== k) : [...settings.holes, k];
          syncHoles();
          persist();
        }),
    );
    clearHoles.onclick = () => {
      const selected = Array.from(holeCells).find(cell => cell.getAttribute('aria-pressed') === 'true');
      settings.holes = [];
      if (document.activeElement === clearHoles) selected?.focus();
      syncHoles();
      persist();
    };
    elem<HTMLSelectElement>('preset').onchange = () => {
      capture();
      selectedPreset = elem('preset').value;
      if (selectedPreset !== '') {
        settings = normalizeSettings(presets[Number(selectedPreset)].settings);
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
      try {
        await opts.savePresets(next);
      } catch (err) {
        fail(err);
        return;
      }
      presets.splice(0, presets.length, ...next);
      selectedPreset = '';
      render();
      notify('Preset deleted.');
    };
    $('#save-preset', form).onclick = async () => {
      capture();
      const name = elem('presetName').value.trim();
      try {
        if (!name) throw new Error('Enter a name for the preset.');
        const preset = { name, settings: normalizeSettings(settings) };
        const existing = presets.findIndex(p => p.name === name);
        const next = existing >= 0 ? presets.map((p, i) => (i === existing ? preset : p)) : [...presets, preset];
        await opts.savePresets(next);
        presets.splice(0, presets.length, ...next);
        selectedPreset = String(existing >= 0 ? existing : next.length - 1);
        render();
        notify('Preset saved.');
      } catch (err) {
        fail(err);
      }
    };
    $('#reset-setup', form).onclick = () => {
      settings = defaultSettings(5);
      separate = false;
      selectedPreset = '';
      opponent = '';
      color = 'random';
      visibility = 'full';
      local = false;
      render();
    };
    bindForm(form, async () => {
      capture();
      // Pasting a TPS resizes immediately; this covers a submit that raced that update.
      applyTpsSize();
      const setup = current();
      clearTimeout(saveJob);
      await store(setup);
      const { id } = await api<{ id: string }>('games', 'POST', {
        ...setup,
        opponent: !local ? opponent || undefined : undefined,
        source: usingSource ? source : undefined,
      });
      opts.onCreated(id, setup);
    });
    form.addEventListener('input', () => persist());
    form.addEventListener('change', () => {
      refreshHelp();
      persist();
    });
    syncHelp();
    // The first render only records the starting point; it is not a change.
    if (lastSaved === undefined) {
      const setup = snapshot();
      lastSaved = setup && JSON.stringify(setup);
    } else persist();
  }
  try {
    render();
  } catch (err) {
    anError(err);
  }
}
