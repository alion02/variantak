import { Board, type BoardOptions, type BoardPrefs } from './board.js';
import { type ClockSample, clockDelay, clockDisplay, FlightClock, recordClockSample } from './clock.js';
import { enumsSide, type GameSource, mountCreate, type Preset } from './create.js';
import { monitorPing, summarizePings } from './network.js';
import { coalesceRefresh, type HistoryPage, readRoom, refreshTargets } from './refresh.js';
import {
  clockDescription,
  clockHelp,
  holeNames,
  komiDescription,
  matchHelp,
  openingHelp,
  orderHelp,
  sideEnumHelp,
  sideFieldHelp,
  sideRuleNames,
} from './rule-help.js';
import {
  type Action,
  applyAction,
  type Color,
  defaultSettings,
  formatTPS,
  type Kind,
  type Settings,
  type Side,
  type State,
  settleFlights,
} from './rules.js';
import type { GameVisibility, Setup } from './store.js';
import { BOARD_STYLES, resolveTheme, THEMES } from './themes.js';
import {
  type Entry,
  entryLabel,
  KungFuReplay,
  moveRows,
  notation,
  openingDemo,
  ownReserves,
  resultText,
  sandboxSettings,
  Timeline,
} from './timeline.js';
import {
  $,
  ApiError,
  type ApiTiming,
  anError,
  api,
  bindForm,
  dialog,
  errorText,
  esc,
  type HelpItem,
  type HelpSpec,
  helpTrigger,
  hideHelp,
  icon,
  notify,
  showDialog,
} from './ui.js';

type Prefs = BoardPrefs & { timerHeartbeat: boolean; networkStats: boolean };
type GameSummary = {
  id: string;
  players: Partial<Record<Color, string>>;
  settings: Settings;
  status: 'open' | 'live' | 'finished';
  result?: State['result'];
  created: number;
  local?: boolean;
  mine?: boolean;
  invited?: boolean;
};
type UndoView = { token: string; request?: { by: Color; id: string } };
type GameView = GameSummary &
  HistoryPage<Entry> & {
    undo?: UndoView;
    state: State;
    role: Color | 'spectator' | 'local';
    actor?: Color;
    clocks?: Record<Color, number>;
    clockAt?: number;
    running?: Color[];
    ready?: boolean;
    submitted?: boolean;
    banned?: Action[];
    visible?: string[];
    fog?: Color;
    runtime?: BoardOptions['runtime'];
    visibility: GameVisibility;
    now?: number;
  };
type Account = {
  name: string;
  prefs?: Prefs;
  presets?: Preset[];
  setup?: Setup;
  transfer?: { code: string; claimed: boolean };
};
type Bootstrap = { account: Account; open: GameSummary[]; active: GameSummary[] };
type ArchivePage = { games: GameSummary[]; total: number; hasMore: boolean };
type Page = 'lobby' | 'new' | 'history' | 'sandbox' | 'settings' | 'game';
// The AGPL requires offering users of a hosted copy its source. Forks: point this at yours.
const SOURCE_URL = 'https://github.com/alion02/variantak';
const roles: Record<Color, string> = { W: 'White', B: 'Black' };
const orderLabels: Record<Settings['order'], string> = {
  alternating: 'Alternating',
  doubled: 'Doubled',
  'thue-morse': 'Thue-Morse',
  simultak: 'Simultak',
  'kung-fu': 'Kung-fu',
};
const openingLabels: Record<Settings['opening'], string> = {
  swap: 'Swap opening',
  none: 'No swap',
  double: 'Double black stack',
  danish: 'Danish sandwich',
  noedge: 'No edge',
  pie: 'Pie rule',
};
const openingTags: Record<Settings['opening'], string> = {
  swap: 'swap',
  none: 'no-swap',
  double: 'double',
  danish: 'danish',
  noedge: 'no-edge',
  pie: 'pie',
};
const defaultPrefs: Prefs = {
  theme: 'aaron',
  style: '',
  rounded: false,
  coords: true,
  lastMove: true,
  reserves: true,
  flatDiff: true,
  flip: false,
  turn: true,
  counts: true,
  roads: true,
  moveNumber: true,
  timerHeartbeat: true,
  networkStats: false,
};
const toggles: [keyof Prefs, string][] = [
  ['turn', 'Turn indicator'],
  ['flatDiff', 'Flat counts'],
  ['reserves', 'Piece reserves'],
  ['coords', 'Coordinates'],
  ['counts', 'Stack counts'],
  ['roads', 'Road connections'],
  ['lastMove', 'Last move highlight'],
  ['moveNumber', 'Move number'],
  ['rounded', 'Rounded corners'],
  ['flip', 'Flip board'],
  ['timerHeartbeat', 'Clock pulse on low time'],
  ['networkStats', 'Extended network statistics'],
];
const tool = (id: string, name: string, svg: string) =>
  `<button type="button" id="${id}" aria-label="${name}" title="${name}">${icon(svg)}</button>`;
const empty = (text: string) => `<div class="panel-body muted">${text}</div>`;
const main = $('#main');
const demo = openingDemo();
let bootstrap: Bootstrap | undefined;
let prefs: Prefs = { ...defaultPrefs };
let page: Page = 'lobby';
let gameId = '';
let game: GameView | undefined;
let board: Board | undefined;
let preview: Board | undefined;
let timeline: Timeline;
let sandbox = new Timeline(openingDemo());
const gameTimelines = new Map<string, Timeline>();
const gameTimelineFog = new Map<string, Color | undefined>();
let seed: { source?: GameSource; settings?: Settings } | undefined;
/** A move or undo on its way to the server, and the history length it was sent at. */
let pending: { at: number } | undefined;
let sending: Promise<void> = Promise.resolve();
let online = false;
let pingStats = summarizePings([]);
let roomTiming: ApiTiming | undefined;
let moveTiming: number | undefined;
let localKungColor: Color = 'W';
let spectatorFog: Color | 'off' = 'off';
let analysisColor: Color | undefined;
let renderMoves: ReturnType<typeof mountMoves> | undefined;
let historyQuery = '';
let historyMine = false;
const historyPageSize = 50;
let refreshHistory: (() => Promise<void>) | undefined;
let clockJob: ReturnType<typeof setTimeout> | undefined;
let wakeLock: WakeLockSentinel | undefined;
let wakePending = false;
let routeVersion = 0;
let listJob: ReturnType<typeof setTimeout> | undefined;
let fetchGame: (report?: boolean) => Promise<void> = async () => {};
// Server clock estimate: the offset seen by the fastest recent room request.
let clockSamples: ClockSample[] = [];
let clockOffset = 0;
let flightClock = new FlightClock();
const flightNow = () => flightClock.time();
const kungFuReplay = new KungFuReplay();
const serverNow = () => Date.now() + clockOffset;
function sampleClock(server: number | undefined, sent: number, received: number) {
  const next = recordClockSample(clockSamples, server, sent, received);
  clockSamples = next.samples;
  if (next.offset !== undefined) clockOffset = next.offset;
}
let lastListKey = '';
let accountReady: Promise<void> = Promise.resolve();

function boardSettings(): Settings {
  return page === 'sandbox' ? sandboxSettings : game!.settings;
}
function currentState(): State {
  const live = page === 'game' && !!game && game.status !== 'finished' && timeline.atLive;
  return live ? game!.state : timeline.current.state;
}
function actor(): Color | undefined {
  if (page === 'sandbox') return timeline.current.state.turn;
  if (game?.status === 'finished') return analysisColor ?? timeline.current.state.turn;
  if (!game) return undefined;
  if (game.role === 'local')
    return game.settings.order === 'kung-fu' ? localKungColor : (game.actor ?? game.state.turn);
  if (game.role === 'W' || game.role === 'B') return game.role;
  return undefined;
}
/** Input waits for the position it leads to. The controls keep their look meanwhile, or they would blink on every move. */
const waiting = () => !!pending && pending.at === game?.history.length;
function interactive(): boolean {
  if (currentState().result) return false;
  if (page === 'sandbox' || game?.status === 'finished') return true;
  if (!game || !timeline.atLive || game.status !== 'live' || !actor() || game.submitted || game.ready === false)
    return false;
  return ['simultak', 'kung-fu'].includes(game.settings.order) || actor() === game.state.turn;
}
function openCreate(source?: GameSource, settings?: Settings) {
  seed = { source, settings };
  navigate('/new', true);
}
function buildRuleHelp(
  title: string,
  body: string | undefined,
  wLabel: string,
  bLabel: string,
  wHelp?: string,
  bHelp: string | undefined = wHelp,
  code?: string,
): HelpSpec {
  const spec: HelpSpec = { title, body, code };
  if (wHelp || bHelp) {
    let items: HelpItem[];
    if (wLabel === bLabel && wHelp === bHelp) {
      items = wHelp ? [{ label: wLabel, text: wHelp, active: true }] : [];
    } else {
      items = [
        ...(wHelp ? [{ label: `White (${wLabel})`, text: wHelp, active: true }] : []),
        ...(bHelp ? [{ label: `Black (${bLabel})`, text: bHelp, active: true }] : []),
      ];
    }
    if (items.length) spec.items = items;
  }
  return spec;
}
function tagEntries(s: Settings): { label: string; help: HelpSpec }[] {
  const { W, B } = s.sides;
  const active = (side: Side) =>
    s.order === 'kung-fu' ? side : { ...side, placementMs: 0, movementMs: 0, travelMs: 0 };
  const wActive = active(W),
    bActive = active(B);
  const diffs = (Object.keys(wActive) as (keyof Side)[])
    .filter(k => wActive[k] !== bActive[k])
    .map(k => sideRuleNames[k]);
  const either = <K extends 'snak' | 'void' | 'placeOnOwnStacks'>(k: K) => (W[k] !== 'off' ? W[k] : B[k]);
  const choiceLabel = (id: keyof typeof sideEnumHelp, value: string) =>
    enumsSide.find(([k]) => k === id)?.[2].find(([v]) => v === value)?.[1] ?? value;
  const enumTag = <K extends 'placeOnOwnStacks' | 'snak' | 'void' | 'fog'>(id: K, title: string, label: string) => {
    const opts = sideEnumHelp[id].options as Record<string, string>;
    return {
      label,
      help: buildRuleHelp(
        title,
        sideEnumHelp[id].label,
        choiceLabel(id, W[id]),
        choiceLabel(id, B[id]),
        opts[W[id]],
        opts[B[id]],
      ),
    };
  };
  const boolTag = (label: string, title: string, field: 'torus' | 'duck') => ({
    label,
    help: buildRuleHelp(
      title,
      sideFieldHelp[field],
      W[field] ? 'On' : 'Off',
      B[field] ? 'On' : 'Off',
      W[field] === B[field] ? undefined : W[field] ? 'Enabled' : 'Disabled',
      W[field] === B[field] ? undefined : B[field] ? 'Enabled' : 'Disabled',
    ),
  });
  const clock = (base: number, inc: number) => (base ? `${base % 60 ? `${base}s` : base / 60}+${inc}` : 'untimed');
  const clockLabel = (base: number, inc: number) => (base ? `${base}s + ${inc}s` : 'Untimed');
  const list: { label: string; help: HelpSpec }[] = [
    { label: `${s.size}x${s.size}`, help: { title: 'Board size', body: `${s.size}x${s.size} board.` } },
  ];
  if (s.holes.length)
    list.push({
      label: `holes:${s.holes.length}`,
      help: { title: 'Holes', body: matchHelp.holes, code: holeNames(s.holes).join(', ') },
    });
  if (s.komi)
    list.push({
      label: `komi:${s.komi > 0 ? '+' : ''}${s.komi}`,
      help: {
        title: 'Komi',
        body: matchHelp.komi,
        items: [{ label: `${s.komi > 0 ? '+' : ''}${s.komi}`, text: komiDescription(s.komi), active: true }],
      },
    });
  if (s.order !== 'alternating')
    list.push({
      label: s.order,
      help: buildRuleHelp(
        'Turn order',
        orderHelp.label,
        orderLabels[s.order],
        orderLabels[s.order],
        orderHelp.options[s.order],
      ),
    });
  if (s.opening !== 'swap')
    list.push({
      label: openingTags[s.opening],
      help: buildRuleHelp(
        'Opening',
        openingHelp.label,
        openingLabels[s.opening],
        openingLabels[s.opening],
        openingHelp.options[s.opening],
      ),
    });
  if (W.torus || B.torus) list.push(boolTag('torus', 'Torus', 'torus'));
  if (diffs.length)
    list.push({
      label: 'asym',
      help: { title: 'Asymmetric rules', body: `White and Black have different rules (${diffs.join(', ')}).` },
    });
  const stackPlace = either('placeOnOwnStacks');
  if (stackPlace !== 'off') list.push(enumTag('placeOnOwnStacks', 'Place on own stacks', `stackplace:${stackPlace}`));
  const snak = either('snak');
  if (snak !== 'off') list.push(enumTag('snak', 'Snak spreads', `snak:${snak}`));
  if (W.duck || B.duck) list.push(boolTag('duck', 'Duck', 'duck'));
  const voidMode = either('void');
  if (voidMode !== 'off') list.push(enumTag('void', 'Void spreads', `void:${voidMode}`));
  if (W.fog !== 'off' || B.fog !== 'off') {
    const free = W.fog === 'free' || B.fog === 'free';
    list.push(enumTag('fog', 'Fog of war', `fog${free ? ':free' : ''}`));
  }
  if (s.tps) list.push({ label: 'tps', help: { title: 'Start TPS', body: 'Starts from a custom TPS position.' } });
  const sameClock = W.base === B.base && W.increment === B.increment;
  list.push({
    label: sameClock ? clock(W.base, W.increment) : `${clock(W.base, W.increment)} / ${clock(B.base, B.increment)}`,
    help: buildRuleHelp(
      'Clock',
      clockHelp,
      clockLabel(W.base, W.increment),
      clockLabel(B.base, B.increment),
      clockDescription(W.base, W.increment),
      clockDescription(B.base, B.increment),
    ),
  });
  return list;
}
const tagButton = (label: string, help: string | HelpSpec, title?: string, variant = '') =>
  helpTrigger(label, typeof help === 'string' ? { title: title ?? label, body: help } : help, {
    className: variant ? `tag ${variant}` : 'tag',
  });
const tags = (settings: Settings) =>
  `<div class="tags">${tagEntries(settings)
    .map(t => tagButton(t.label, t.help))
    .join('')}</div>`;
function gameTitle(g: GameSummary) {
  if (g.local) return 'Local game';
  if (g.players.W && g.players.B) return `${g.players.W} vs ${g.players.B}`;
  return `${g.players.W || g.players.B || 'Open'}'s room`;
}
const gameLink = (g: GameSummary, text: string, primary = false) =>
  `<a class="button sm${primary ? ' primary' : ''}" data-link href="/game/${encodeURIComponent(g.id)}">${text}</a>`;
function renderLobby(force = false) {
  const open = bootstrap?.open ?? [],
    active = bootstrap?.active ?? [];
  const nextKey = page + JSON.stringify([!!bootstrap, active, open]);
  if (!force && lastListKey === nextKey) return;
  lastListKey = nextKey;
  if (page === 'lobby') hideHelp();
  const waiting = bootstrap ? '' : 'Loading…';
  const openRows = open
    .map(
      g =>
        `<tr><td>${esc(g.players.W || g.players.B || '-')}${g.mine ? ` ${tagButton('you', 'Your open game.', 'Your game', 'accent')}` : g.invited ? ` ${tagButton('invite', 'Direct invite for you.', 'Invite', 'warn')}` : ''}</td><td>${g.players.W ? 'White' : 'Black'}</td><td>${tags(g.settings)}</td><td class="actions">${g.mine ? `${gameLink(g, 'Open')}<button type="button" class="sm danger" data-remove="${esc(g.id)}">Remove</button>` : `${gameLink(g, 'View')}<button type="button" class="sm primary" data-join="${esc(g.id)}">Join</button>`}</td></tr>`,
    )
    .join('');
  const liveRows = active
    .map(
      g =>
        `<tr><td>${esc(gameTitle(g))}</td><td>${tags(g.settings)}</td><td class="actions">${gameLink(g, g.mine ? 'Open' : 'Watch', !!g.mine)}</td></tr>`,
    )
    .join('');
  main.innerHTML = `<div class="page-wrap">
    <div class="row-between"><a class="button primary" href="/new" data-link>+ New game</a></div>
    <div class="grid-2">
      <section class="panel"><h2 class="panel-head">Open games (${open.length})</h2>${open.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>Player</th><th>Color</th><th>Variants</th><th></th></tr></thead><tbody>${openRows}</tbody></table></div>` : empty(waiting || 'No open games. Create one to play.')}</section>
      <section class="panel"><h2 class="panel-head">Live games (${active.length})</h2>${active.length ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>Players</th><th>Variants</th><th></th></tr></thead><tbody>${liveRows}</tbody></table></div>` : empty(waiting || 'No active games.')}</section>
    </div></div>`;
  main.querySelectorAll<HTMLButtonElement>('[data-join]').forEach(
    b =>
      (b.onclick = async () => {
        b.disabled = true;
        try {
          const id = b.dataset.join!;
          await api(`games/${encodeURIComponent(id)}/join`, 'POST', {});
          void fetchBootstrap();
          navigate(`/game/${encodeURIComponent(id)}`);
        } catch (err) {
          anError(err);
          b.disabled = false;
        }
      }),
  );
  main.querySelectorAll<HTMLButtonElement>('[data-remove]').forEach(
    b =>
      (b.onclick = async () => {
        b.disabled = true;
        try {
          await removeRoom(b.dataset.remove!);
        } catch (err) {
          anError(err);
          b.disabled = false;
        }
      }),
  );
}
async function removeRoom(id: string) {
  await api(`games/${encodeURIComponent(id)}`, 'DELETE');
  if (bootstrap) bootstrap.open = bootstrap.open.filter(g => g.id !== id);
  if (page === 'lobby') renderLobby();
  else navigate('/new');
  updateHeader();
  void fetchBootstrap();
}
function mountHistory() {
  const version = routeVersion;
  let selection = 0;
  let debounce: ReturnType<typeof setTimeout> | undefined;
  main.innerHTML = `<div class="page-wrap"><div class="row"><input id="history-filter" type="text" maxlength="64" placeholder="Filter player…" aria-label="Filter by player" value="${esc(historyQuery)}"><label class="check"><input type="checkbox" id="history-mine"${historyMine ? ' checked' : ''}>My games only</label></div><section class="panel"><h2 class="panel-head" id="history-head"></h2><div id="history-list"></div></section></div>`;
  const head = $('#history-head'),
    list = $('#history-list');
  $<HTMLInputElement>('#history-filter').oninput = event => {
    historyQuery = (event.currentTarget as HTMLInputElement).value;
    selectPage(0, true);
  };
  $<HTMLInputElement>('#history-mine').onchange = event => {
    historyMine = (event.currentTarget as HTMLInputElement).checked;
    selectPage(0);
  };
  function showResult({ games, total, hasMore }: ArchivePage, offset: number) {
    hideHelp();
    head.textContent = `Finished games (${total})`;
    const pages =
      offset || hasMore
        ? `<div class="panel-body row"><button type="button" id="history-prev"${offset ? '' : ' disabled'}>Previous</button><span>${offset + 1}–${offset + games.length} of ${total}</span><button type="button" id="history-next"${hasMore ? '' : ' disabled'}>Next</button></div>`
        : '';
    list.innerHTML = games.length
      ? `<div class="table-wrap"><table class="data-table"><thead><tr><th>Date</th><th>White</th><th>Black</th><th>Result</th><th>Variants</th><th></th></tr></thead><tbody>${games.map(g => `<tr><td class="nowrap">${new Date(g.created).toISOString().slice(0, 10)}</td><td>${esc(g.local ? 'Local' : (g.players.W ?? '-'))}</td><td>${esc(g.local ? 'Local' : (g.players.B ?? '-'))}</td><td>${esc(resultText(g.result, g.local ? undefined : g.players))}</td><td>${tags(g.settings)}</td><td class="actions">${gameLink(g, 'Review')}</td></tr>`).join('')}</tbody></table></div>${pages}`
      : empty(historyMine || historyQuery.trim() ? 'No games match.' : 'No finished games yet.');
    list.querySelector('#history-prev')?.addEventListener('click', () => selectPage(offset - historyPageSize));
    list.querySelector('#history-next')?.addEventListener('click', () => selectPage(offset + historyPageSize));
  }
  // Refresh a single offset window, not an ever-growing prefix assembled from different snapshots.
  function selectPage(offset: number, delay = false) {
    clearTimeout(debounce);
    const id = ++selection;
    const current = () => version === routeVersion && id === selection;
    const params = new URLSearchParams({ limit: String(historyPageSize), offset: String(offset) });
    if (historyMine) params.set('mine', '1');
    if (historyQuery.trim()) params.set('q', historyQuery.trim());
    head.textContent = 'Finished games';
    list.innerHTML = empty('Loading…');
    let lastKey = '';
    const read = coalesceRefresh(async () => {
      await accountReady;
      if (!current()) return;
      try {
        const next = await api<ArchivePage>(`history?${params}`);
        if (!current()) return;
        if (offset && offset >= next.total) {
          const lastPage = Math.max(0, Math.ceil(next.total / historyPageSize) - 1);
          selectPage(lastPage * historyPageSize);
          return;
        }
        const key = JSON.stringify(next);
        if (key !== lastKey) {
          showResult(next, offset);
          lastKey = key;
        }
      } catch {
        if (current() && !lastKey) list.innerHTML = empty('Could not load history. Retrying…');
      }
    });
    const start = () => {
      if (current()) {
        refreshHistory = read;
        void read();
      }
    };
    refreshHistory = undefined; // Invalidate the old query immediately, even during the debounce.
    if (delay) debounce = setTimeout(start, 150);
    else start();
  }
  selectPage(0);
}
function transferHTML(transfer: Account['transfer']) {
  return `${transfer ? `<span class="transfer-code">${esc(transfer.code)}</span>` : ''}<button type="button" id="new-transfer">${transfer ? 'New code' : 'Generate code'}</button><button type="button" class="primary" id="confirm-transfer"${transfer?.claimed ? '' : ' hidden'}>Confirm transfer</button>`;
}
function bindTransfer() {
  $('#new-transfer').onclick = async () => {
    try {
      const { code } = await api<{ code: string }>('transfer/start', 'POST', {});
      if (bootstrap) bootstrap.account.transfer = { code, claimed: false };
      showTransfer();
    } catch (err) {
      anError(err);
    }
  };
  $('#confirm-transfer').onclick = async () => {
    const code = bootstrap?.account.transfer?.code;
    if (!code) return;
    try {
      await api('transfer/confirm', 'POST', { code });
      if (bootstrap) delete bootstrap.account.transfer;
      showTransfer();
      notify('Account copied.');
    } catch (err) {
      anError(err);
    }
  };
}
function showTransfer() {
  const box = main.querySelector<HTMLElement>('#transfer-owner');
  const content = transferHTML(bootstrap?.account.transfer);
  if (!box || box.dataset.content === content) return;
  box.dataset.content = content;
  box.innerHTML = content;
  bindTransfer();
}
function renderSettings() {
  const current = bootstrap?.account;
  const theme = resolveTheme(prefs.theme).id;
  main.innerHTML = `<div class="page-wrap"><div class="grid-2">
    <div class="stack">
      <section class="panel"><h2 class="panel-head">Account &amp; device sync</h2><div class="panel-body">
        <form id="name-form" class="field"><label for="name-input">Display name (unique)</label><div class="row"><input id="name-input" name="name" class="grow" value="${esc(current?.name ?? '')}" required maxlength="24" autocomplete="nickname"><button class="primary" type="submit">Set name</button></div><div class="form-error" role="alert"></div></form>
        <div class="field divided"><span class="label">Copy this account to another device</span><div class="row" id="transfer-owner"></div><p class="muted">Enter the code on the other device, then confirm here.</p></div>
        <form id="claim-transfer" class="field divided"><label for="claim-input">Import account from another device</label><div class="row"><input id="claim-input" name="code" class="code-input" required minlength="4" maxlength="4" pattern="[A-Za-z0-9]{4}" placeholder="CODE" autocomplete="one-time-code"><button class="primary" type="submit">Request link</button></div><div class="form-error" role="alert"></div></form>
      </div></section>
      <section class="panel"><h2 class="panel-head">Preview</h2><div class="preview-host" id="preview-host"></div></section>
    </div>
    <section class="panel"><h2 class="panel-head">Board visuals &amp; theme</h2><div class="panel-body" id="visuals">
      <div class="field-inline"><label for="theme-select">Theme</label><select id="theme-select">${THEMES.map(t => `<option value="${t.id}"${t.id === theme ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select></div>
      <div class="field-inline"><label for="style-select">Board style</label><select id="style-select"><option value="">Theme default</option>${BOARD_STYLES.map(s => `<option value="${s}"${s === prefs.style ? ' selected' : ''}>${s}</option>`).join('')}</select></div>
      <div class="toggle-grid divided">${toggles.map(([key, label]) => `<label class="check"><input type="checkbox" data-pref="${key}"${prefs[key] ? ' checked' : ''}>${label}</label>`).join('')}</div>
    </div></section>
  </div><div class="row"><a class="button" href="${SOURCE_URL}" target="_blank" rel="noreferrer">Source code (AGPL)</a></div></div>`;
  showTransfer();
  bindForm($<HTMLFormElement>('#name-form'), async data => {
    await api('account', 'PATCH', { name: String(data.get('name')).trim() });
    await fetchBootstrap();
    notify('Name saved.');
  });
  bindForm($<HTMLFormElement>('#claim-transfer'), async data => {
    await api('transfer/claim', 'POST', { code: String(data.get('code')).toUpperCase() });
    notify('Request sent. Confirm on the original device.');
  });
  $<HTMLSelectElement>('#theme-select').onchange = event =>
    setPrefs({ ...prefs, theme: (event.currentTarget as HTMLSelectElement).value });
  $<HTMLSelectElement>('#style-select').onchange = event =>
    setPrefs({ ...prefs, style: (event.currentTarget as HTMLSelectElement).value });
  main
    .querySelectorAll<HTMLInputElement>('[data-pref]')
    .forEach(input => (input.onchange = () => setPrefs({ ...prefs, [input.dataset.pref!]: input.checked })));
  preview = new Board($('#preview-host'), () => {});
  showPreview();
}
function showPreview() {
  preview?.update({ state: demo.at(-1)!.state, settings: sandboxSettings, interactive: false, prefs });
}
function renderCreate() {
  const account = bootstrap?.account;
  if (!account) {
    main.innerHTML = `<div class="page-wrap"><div class="panel">${empty('Could not connect. Try again.')}</div></div>`;
    return;
  }
  mountCreate(main, {
    presets: account.presets ?? [],
    setup: account.setup,
    source: seed?.source,
    settings: seed?.settings,
    onCreated: (id, setup) => {
      if (bootstrap) bootstrap.account.setup = setup;
      seed = undefined;
      void fetchBootstrap();
      navigate(`/game/${encodeURIComponent(id)}`);
    },
    savePresets: async presets => {
      await api('account', 'PATCH', { presets });
      if (bootstrap) bootstrap.account.presets = presets;
      void fetchBootstrap();
    },
    saveSetup: async setup => {
      await api('account', 'PATCH', { setup });
      if (bootstrap) bootstrap.account.setup = setup;
    },
  });
}
function shell() {
  const isSandbox = page === 'sandbox';
  main.innerHTML = `<div class="game-layout">
    <section class="board-stage" aria-label="Tak table"><div class="board-host" id="board-host"></div>
      <dl class="board-network" id="board-network" aria-label="Extended network statistics" hidden>
        <div><dt>Avg<span class="visually-hidden"> ping</span></dt><dd data-stat="average">—</dd></div>
        <div><dt>Jitter</dt><dd data-stat="jitter">—</dd></div>
        <div><dt>Failed<span class="visually-hidden"> probes</span></dt><dd data-stat="failed">—</dd></div>
        <div><dt>Room<span class="visually-hidden"> request</span></dt><dd data-stat="room">—</dd></div>
        <div><dt>Server<span class="visually-hidden"> processing</span></dt><dd data-stat="server">—</dd></div>
        <div><dt>Move<span class="visually-hidden"> acknowledgement</span></dt><dd data-stat="move">—</dd></div>
      </dl>
    </section>
    <aside class="sidebar" aria-label="Table information">
      <section class="sidebar-section room-meta" aria-label="Game settings">
        <div class="table-tools">
        ${!isSandbox && !game?.local ? '<button type="button" id="copy-room" aria-label="Copy game link" title="Copy game link">Link</button>' : ''}
          <button type="button" id="room-rules" title="View game rules">Rules</button>
          <button type="button" id="table-help" aria-label="How to play" title="How to play">Help</button>
        </div>
        <div id="room-tags"></div>
      </section>
      <section class="sidebar-section room-actions" id="room-actions" aria-label="Game actions" hidden>
        <div class="table-context" id="table-context" hidden>
          <button type="button" class="primary" id="join-room" hidden>Join game</button>
          <button type="button" id="swap" title="Swap seats with White instead of placing a stone." hidden>Swap colors</button>
          <button type="button" id="spectator-fog" title="Cycle fog view" hidden>No fog</button>
          <button type="button" id="switch-local" hidden></button>
          <button type="button" id="reuse-position" hidden>New game from here</button>
        </div>
        <div class="table-actions" id="table-actions" hidden>
          <div class="undo-controls" id="undo-controls" role="group" aria-label="Undo" hidden>
            <button type="button" id="undo-main" data-undo="undo">Undo</button>
            <button type="button" data-undo="accept" hidden>Accept undo</button>
            <button type="button" data-undo="decline" title="Keep playing from this position" hidden>Decline</button>
          </div>
          <button type="button" class="danger" id="remove-room" hidden>Remove room</button>
          <button type="button" class="danger" id="resign" hidden>Resign</button>
          <button type="button" id="reset-board"${isSandbox ? '' : ' hidden'}>Reset sandbox</button>
        </div>
      </section>
      <div class="move-table" id="move-table"></div>
      <section class="sidebar-section replay" aria-label="Timeline">
        <label class="scrub-label" for="scrubber"><span>Timeline</span><span id="scrub-count"></span></label>
        <input id="scrubber" type="range" min="0" max="0" value="0" aria-label="Review position">
        <div class="replay-actions">
          ${tool('first', 'First position', 'first')}
          ${tool('prev', 'Previous position', 'prev')}
          ${tool('next', 'Next position', 'next')}
          ${tool('last', 'Latest position', 'last')}
        </div>
        <div class="branch-manager" id="branch-manager" hidden>
          <select id="branch-list" aria-label="Analysis branch"></select>
          <button type="button" class="danger" id="delete-branch">Delete branch</button>
        </div>
      </section>
      <section class="sidebar-section piece-panel" id="piece-panel" aria-label="Next piece">
        <span class="label">Next piece</span>
        <div class="piece-switch">
          ${[
            ['F', 'Flat', 'flat'],
            ['S', 'Wall', 'wall'],
            ['C', 'Cap', 'cap'],
          ]
            .map(
              ([k, l, i]) => `<button type="button" data-kind="${k}" aria-pressed="false">${icon(i, 12)}${l}</button>`,
            )
            .join('')}
        </div>
      </section>
    </aside>
  </div>`;
  board = new Board(
    $('#board-host'),
    action => void submit(action),
    syncPieces,
    action => cancelQueued(action),
  );
  renderMoves = mountMoves($('#move-table'));
  $('#table-help').onclick = help;
  $('#room-rules').onclick = () => showRules(boardSettings());
  $('#undo-controls').addEventListener('click', event => {
    const button = event.target instanceof Element && event.target.closest<HTMLButtonElement>('button[data-undo]');
    if (button && !button.disabled) void takeBack(button.dataset.undo!);
  });
  if (isSandbox) $('#reset-board').onclick = resetSandbox;
  else {
    main.querySelector<HTMLButtonElement>('#copy-room')?.addEventListener('click', () => void copyLocation());
    bindRoomControls();
  }
  $<HTMLSelectElement>('#branch-list').onchange = event =>
    pickBranch(Number((event.currentTarget as HTMLSelectElement).value));
  $('#delete-branch').onclick = () => deleteBranch(timeline.selected);
  const range = $<HTMLInputElement>('#scrubber');
  range.oninput = () => {
    const tr = timeline.timeRange(kungFuEnd());
    if (tr) scrubTime(tr.start + range.valueAsNumber, tr.end);
    else {
      const steps = timeline.stepIndices;
      selectPosition(steps[range.valueAsNumber] ?? 0);
    }
  };
  for (const [id, delta] of [
    ['first', -Infinity],
    ['prev', -1],
    ['next', 1],
    ['last', Infinity],
  ] as const)
    $(`#${id}`).onclick = () => stepTimeline(delta);
  main.querySelectorAll<HTMLButtonElement>('#piece-panel [data-kind]').forEach(b => {
    b.onclick = () => board!.toggleKind(b.dataset.kind as Kind);
  });
  renderTable();
}
function resetSandbox() {
  board?.cancel();
  sandbox = new Timeline(openingDemo());
  timeline = sandbox;
  renderTable();
  notify('Sandbox reset.');
}
function syncPieces() {
  const panel = main.querySelector<HTMLElement>('#piece-panel');
  if (!panel || !timeline || !board) return;
  const display =
    page === 'sandbox' || game?.status === 'finished' || (game?.status === 'live' && game.role !== 'spectator');
  panel.hidden = !display;
  const table = board;
  const can = interactive();
  panel.querySelectorAll<HTMLButtonElement>('[data-kind]').forEach(b => {
    const kind = b.dataset.kind as Kind;
    b.setAttribute('aria-pressed', String(kind === table.selectedKind));
    b.disabled = !can || !table.canSelectKind(kind);
  });
}
function kungFuEnd(): number | undefined {
  if (game?.settings.order !== 'kung-fu') return undefined;
  const lastAt = timeline.entries.at(-1)?.at;
  if (game.status !== 'live' || lastAt === undefined) return lastAt;
  const flightEnd = Math.max(lastAt, ...(timeline.entries.at(-1)?.flights?.map(f => f.arrive) ?? []));
  return flightEnd > lastAt ? Math.min(flightEnd, Math.max(lastAt, Math.round(serverNow()))) : lastAt;
}
function formatScrubTime(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped < 60_000) return `${(clamped / 1000).toFixed(1)}s`;
  const mins = Math.floor(clamped / 60_000);
  const secs = ((clamped % 60_000) / 1000).toFixed(1).padStart(4, '0');
  return `${mins}:${secs}`;
}
function selectPosition(index: number) {
  const prevCursor = timeline.cursor,
    prevTime = timeline.time;
  timeline.move(index);
  if (prevCursor !== timeline.cursor || prevTime !== timeline.time) board?.cancel();
  renderTable();
}
function stepTimeline(delta: number) {
  const prevCursor = timeline.cursor,
    prevTime = timeline.time;
  timeline.stepBy(delta);
  if (prevCursor !== timeline.cursor || prevTime !== timeline.time) board?.cancel();
  renderTable();
}
function scrubTime(at: number, endAt: number) {
  const prevCursor = timeline.cursor,
    prevTime = timeline.time;
  timeline.seekTime(at, endAt);
  if (prevCursor !== timeline.cursor || prevTime !== timeline.time) board?.cancel();
  renderTable();
}
function mountMoves(table: HTMLElement) {
  table.innerHTML =
    '<table><thead><tr><th scope="col">#</th><th scope="col">White</th><th scope="col">Black</th></tr></thead><tbody></tbody></table>';
  const body = table.querySelector('tbody')!;
  table.onclick = event => {
    const button = event.target instanceof Element && event.target.closest<HTMLButtonElement>('button[data-step]');
    if (button) selectPosition(Number(button.dataset.step));
  };
  let previous: Entry[] | undefined, tip: Entry | undefined;
  let rows: string[] = [];
  let current: HTMLButtonElement[] = [];
  let cursorKey = '';
  return (entries: Entry[], active: readonly number[]) => {
    // Scrubbing and no-change room updates only move the highlight. Sandbox and
    // analysis can append/pop on the same array, so check its tip as well.
    if (entries !== previous || entries.at(-1) !== tip) {
      const settings = boardSettings();
      const cell = (i?: number, step = i, span = false) =>
        i === undefined
          ? '<td>-</td>'
          : `<td${span ? ' colspan="2"' : ''}><button type="button" data-step="${step}" data-entry="${i}">${esc(entryLabel(entries[i], settings))}</button></td>`;
      let prevNum = 0;
      const next = moveRows(entries, settings.order).map(r => {
        const label = r.moveNum !== prevNum ? `${r.moveNum}.` : '';
        prevNum = r.moveNum;
        const paired = settings.order === 'simultak' && r.W !== undefined && r.B !== undefined;
        const step = paired ? Math.max(r.W!, r.B!) : undefined;
        return `<tr${paired ? ' class="paired"' : ''}><td>${label}</td>${r.span !== undefined ? cell(r.span, r.span, true) : cell(r.W, step ?? r.W) + cell(r.B, step ?? r.B)}</tr>`;
      });
      if (!next.length) next.push('<tr><td colspan="3" class="empty muted">No moves yet.</td></tr>');
      const focus =
        table.contains(document.activeElement) && document.activeElement?.matches(':focus-visible')
          ? (document.activeElement as HTMLElement)
          : undefined;
      // A flight can resolve in an earlier row. Patch those rows and the tail,
      // without replacing the rest of the scrollable, keyboard-accessible list.
      for (let i = 0; i < Math.min(rows.length, next.length); i++) {
        if (rows[i] !== next[i]) body.rows[i].outerHTML = next[i];
      }
      while (body.rows.length > next.length) body.deleteRow(-1);
      if (next.length > rows.length) body.insertAdjacentHTML('beforeend', next.slice(rows.length).join(''));
      if (focus && !focus.isConnected) {
        const selector = focus.dataset.entry
          ? `[data-entry="${focus.dataset.entry}"]`
          : focus.dataset.step
            ? `[data-step="${focus.dataset.step}"]`
            : '';
        if (selector) table.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true });
      }
      previous = entries;
      tip = entries.at(-1);
      rows = next;
    }
    const key = `${timeline.selected}:${active.join(',')}:${entries.length}`;
    if (cursorKey === key && current.length === active.length && current.every(b => b.isConnected)) return;
    cursorKey = key;
    for (const b of current) b.removeAttribute('aria-current');
    current = active
      .map(i => table.querySelector<HTMLButtonElement>(`[data-entry="${i}"]`))
      .filter((b): b is HTMLButtonElement => !!b);
    if (current.length) {
      for (const b of current) b.setAttribute('aria-current', 'step');
      const first = current[0];
      const diff = first.getBoundingClientRect().top - table.getBoundingClientRect().top;
      if (diff < 26) table.scrollTop += diff - 26;
      else if (diff + first.offsetHeight > table.clientHeight)
        table.scrollTop += diff + first.offsetHeight - table.clientHeight;
    } else if (!active.length) table.scrollTop = 0;
  };
}
function renderTable() {
  if (!board || (page !== 'sandbox' && !game)) return;
  const isDemo = page === 'sandbox';
  const viewLive = !isDemo && game!.status !== 'finished';
  const reviewing = !timeline.atLive;
  const live = !reviewing && viewLive;
  const entry = timeline.current;
  const state = live ? game!.state : entry.state;
  const who = actor();
  const entries = timeline.entries;
  const settings = boardSettings();
  const now = serverNow();
  const steps = timeline.stepIndices;
  const stepPos = timeline.stepPosition(steps);
  renderMoves?.(entries, timeline.activeEntries);
  const range = $<HTMLInputElement>('#scrubber');
  const tr = timeline.timeRange(kungFuEnd());
  if (tr) {
    const duration = tr.end - tr.start;
    range.max = String(duration);
    range.value = String(tr.current - tr.start);
    range.disabled = duration <= 0;
    $('#scrub-count').textContent = `${formatScrubTime(tr.current - tr.start)} / ${formatScrubTime(duration)}`;
  } else {
    const maxStep = Math.max(0, steps.length - 1);
    range.max = String(maxStep);
    range.value = String(stepPos);
    range.disabled = steps.length < 2;
    $('#scrub-count').textContent = `${stepPos} / ${maxStep}`;
  }
  const atStart = timeline.cursor === 0 && (!tr || tr.current <= tr.start);
  const atEnd = timeline.index < 0 && timeline.time === undefined;
  for (const id of ['first', 'prev']) $<HTMLButtonElement>(`#${id}`).disabled = atStart;
  for (const id of ['next', 'last']) $<HTMLButtonElement>(`#${id}`).disabled = atEnd || entries.length < 2;
  $('#branch-manager').hidden = timeline.branches.length === 0;
  const branchList = $<HTMLSelectElement>('#branch-list');
  const options = `<option value="0">Main line</option>${timeline.branches.map(b => `<option value="${b.id}">${esc(b.head)}</option>`).join('')}`;
  if (branchList.dataset.content !== options) {
    branchList.innerHTML = options;
    branchList.dataset.content = options;
  }
  branchList.value = String(timeline.selected);
  $<HTMLButtonElement>('#delete-branch').disabled = !timeline.selected;
  const scrubAt = tr ? tr.current : entry.at;
  // A reviewed kung-fu position freezes its flights and the cooldowns its entries charged at that moment.
  const runtime = live
    ? game?.runtime
    : settings.order === 'kung-fu' && scrubAt !== undefined
      ? {
          startAt: 0,
          ...kungFuReplay.at(entries, timeline.cursor, settings),
          flights: entry.flights ?? [],
          at: scrubAt,
        }
      : undefined;
  renderBoardNetwork();
  // A chosen fog view (spectator or review) masks the server's positions and history. The board
  // keeps `actor` for whose turn it is, while `viewer` controls fog-dependent counts and marks.
  const viewer = game?.fog;
  const mask = viewer ? (live ? game!.visible : (entry.visible ?? game!.visible)) : undefined;
  const boardActor = who ?? (viewer && viewLive ? viewer : undefined);
  board.update({
    state,
    settings,
    actor: boardActor,
    interactive: interactive(),
    prefs,
    names: game && !game.local ? game.players : undefined,
    hasClocks: !!game?.clocks,
    visible: mask,
    viewer,
    ownReserves: mask && viewer ? ownReserves(settings, entries, timeline.cursor, viewer) : undefined,
    runtime,
    banned: live ? game?.banned : undefined,
    now: serverNow,
    flightNow: live ? flightNow : undefined,
  });
  syncPieces();
  renderRoomControls();
  updateClocks(now);
}
function pickBranch(id: number) {
  board?.cancel();
  timeline.choose(id);
  renderTable();
}
function deleteBranch(id: number) {
  if (!id) return;
  board?.cancel();
  timeline.remove(id);
  renderTable();
}
function updateClocks(now = serverNow()) {
  clearTimeout(clockJob);
  const g = game;
  if (!g?.clocks || !board) return;
  const reviewing = !timeline.atLive;
  const live = g.status === 'live' && !reviewing;
  const startAt = live ? g.runtime?.startAt : undefined;
  const starting = startAt !== undefined && startAt > now;
  let nextIn = starting ? startAt - now : Infinity;
  const clocks = live ? g.clocks : timeline.clocks(g.settings, reviewing ? undefined : g.clocks, kungFuEnd());
  const active =
    live && !starting
      ? (g.running ?? (['simultak', 'kung-fu'].includes(g.settings.order) ? ['W', 'B'] : [g.state.turn]))
      : [];
  for (const c of ['W', 'B'] as const) {
    const balance = g.settings.sides[c].base ? clocks?.[c] : undefined;
    const display =
      balance === undefined
        ? undefined
        : clockDisplay(balance, g.clockAt, now, active.includes(c), prefs.timerHeartbeat);
    if (display) nextIn = Math.min(nextIn, display.nextIn);
    board.setClock(c, display);
  }
  if (Number.isFinite(nextIn)) clockJob = setTimeout(() => updateClocks(), clockDelay(nextIn - (serverNow() - now)));
}
function renderUndo() {
  const isSandbox = page === 'sandbox';
  const analysis = isSandbox || game?.status === 'finished';
  const group = $('#undo-controls');
  group.hidden =
    !analysis && (game?.status !== 'live' || game.role === 'spectator' || game.settings.order === 'kung-fu');
  if (group.hidden) return;
  const available = analysis ? timeline.canUndo(isSandbox) : !!game?.undo && timeline.atLive;
  const unit = !analysis && game?.settings.order === 'simultak' ? 'round' : 'move';
  const request = !analysis ? game?.undo?.request : undefined;
  const incoming = !!request && request.by !== game?.role;
  const mainButton = $<HTMLButtonElement>('#undo-main');
  const accept = $<HTMLButtonElement>('[data-undo="accept"]', group);
  const decline = $<HTMLButtonElement>('[data-undo="decline"]', group);
  const mode = request ? 'cancel' : !analysis && !game?.local ? 'request' : 'undo';
  const label =
    mode === 'cancel' ? 'Cancel undo' : mode === 'request' ? 'Request undo' : unit === 'round' ? 'Undo round' : 'Undo';
  mainButton.dataset.undo = mode;
  if (mainButton.textContent !== label) mainButton.textContent = label;
  mainButton.title =
    mode === 'cancel'
      ? 'Undo requested — withdraw request'
      : mode === 'request'
        ? `Ask to take back the last ${unit}`
        : `Undo the last ${unit} (Ctrl/Cmd+Z)`;
  accept.title = `Take back the last ${unit}`;
  mainButton.hidden = incoming;
  accept.hidden = decline.hidden = !incoming;
  mainButton.disabled = accept.disabled = decline.disabled = !available;
}
async function takeBack(operation: string) {
  if (waiting()) return;
  if (page === 'sandbox' || game?.status === 'finished') {
    if (operation !== 'undo' || !timeline.canUndo(page === 'sandbox')) return;
    board?.cancel();
    timeline.undo(page === 'sandbox');
    renderTable();
    return;
  }
  if (!game?.undo || !timeline.atLive) return;
  const { id, undo } = game,
    version = routeVersion;
  const sent = (pending = { at: game.history.length });
  try {
    await api(`games/${encodeURIComponent(id)}/undo`, 'POST', {
      operation,
      token: undo.token,
      requestId: undo.request?.id,
    });
  } catch (err) {
    if (routeVersion === version) anError(err);
  } finally {
    if (routeVersion === version) await fetchGame(true);
    if (pending === sent) pending = undefined;
  }
}
function switchColor(g: GameView): Color | undefined {
  if (g.status === 'finished' && ['simultak', 'kung-fu'].includes(g.settings.order)) return actor();
  if (g.status === 'live' && g.role === 'local' && g.settings.order === 'kung-fu') return localKungColor;
  return undefined;
}
function renderRoomControls() {
  const meta = $('#room-tags');
  const summary = tags(boardSettings());
  if (meta.dataset.content !== summary) {
    if (meta.querySelector('[aria-expanded="true"]')) hideHelp();
    meta.innerHTML = summary;
    meta.dataset.content = summary;
  }
  renderUndo();
  const g = game;
  if (g) {
    const player = g.role !== 'spectator';
    const switched = switchColor(g);
    const fog = $('#spectator-fog');
    const view = spectatorFog === 'off' ? 'No fog' : `${roles[spectatorFog]} view`;
    fog.hidden =
      !(g.status === 'finished' || (g.status === 'live' && !player)) ||
      (g.settings.sides.W.fog === 'off' && g.settings.sides.B.fog === 'off');
    if (fog.textContent !== view) fog.textContent = view;
    const switchPlayer = $('#switch-local');
    switchPlayer.hidden = !switched;
    if (switched) {
      const label = `Play as ${switched === 'W' ? 'Black' : 'White'}`;
      if (switchPlayer.textContent !== label) switchPlayer.textContent = label;
    }
    const swap = $<HTMLButtonElement>('#swap');
    swap.hidden = !(g.status === 'live' && g.settings.opening === 'pie' && g.state.ply === 1 && actor() === 'B');
    swap.disabled = !interactive();
    $('#join-room').hidden = !(g.status === 'open' && !player);
    $('#remove-room').hidden = !(g.status === 'open' && player);
    $('#resign').hidden = !(g.status === 'live' && player);
    $('#reuse-position').hidden = g.status !== 'finished';
  }
  const context = $('#table-context'),
    actions = $('#table-actions');
  context.hidden = !context.querySelector(':scope > :not([hidden])');
  actions.hidden = !actions.querySelector(':scope > :not([hidden])');
  $('#room-actions').hidden = context.hidden && actions.hidden;
}
function bindRoomControls() {
  $<HTMLButtonElement>('#join-room').onclick = async event => {
    const button = event.currentTarget as HTMLButtonElement,
      id = game!.id;
    button.disabled = true;
    try {
      await api(`games/${encodeURIComponent(id)}/join`, 'POST', {});
      if (game?.id === id) await fetchGame(true);
      void fetchBootstrap();
    } catch (err) {
      anError(err);
    } finally {
      button.disabled = false;
    }
  };
  $<HTMLButtonElement>('#remove-room').onclick = async event => {
    const button = event.currentTarget as HTMLButtonElement;
    button.disabled = true;
    try {
      await removeRoom(game!.id);
    } catch (err) {
      anError(err);
      button.disabled = false;
    }
  };
  $('#switch-local').onclick = () => {
    const g = game!,
      next = switchColor(g) === 'W' ? 'B' : 'W';
    if (g.status === 'finished') analysisColor = next;
    else localKungColor = next;
    board?.cancel();
    renderTable();
  };
  $('#spectator-fog').onclick = () => {
    // Cycle only through the fogged sides, then back to the clear board.
    const choices: (Color | 'off')[] = [
      'off',
      ...(['W', 'B'] as const).filter(c => game!.settings.sides[c].fog !== 'off'),
    ];
    spectatorFog = choices[(choices.indexOf(spectatorFog) + 1) % choices.length];
    renderRoomControls();
    void fetchGame(true);
  };
  $('#swap').onclick = () => void submit({ type: 'pie' });
  $('#reuse-position').onclick = () => {
    const g = game!;
    if (timeline.selected) {
      const current = timeline.current;
      const settled = settleFlights(current.state, g.settings, current.flights);
      const sides = structuredClone(g.settings.sides);
      const stock = settled.reserves!;
      for (const c of ['W', 'B'] as const) {
        let stones = stock[c].stones,
          caps = stock[c].caps;
        for (const stack of Object.values(settled.board))
          for (const p of stack) {
            if (p.color === c) {
              if (p.kind === 'C') caps++;
              else stones++;
            }
          }
        sides[c].stones = stones;
        sides[c].caps = caps;
      }
      const branchSettings = { ...g.settings, sides };
      openCreate(undefined, { ...branchSettings, tps: formatTPS(settled, branchSettings) });
    } else {
      openCreate({ id: g.id, index: timeline.cursor }, g.settings);
    }
  };
  $('#resign').onclick = () => {
    const g = game!;
    showDialog(
      'Resign this game?',
      `<form id="resign-form" class="dialog-body"><p>This ends the game immediately.</p><div class="row-between form-bottom"><p class="form-error" role="alert"></p><div class="row"><button type="button" id="cancel-resign">Cancel</button><button type="submit" class="danger">Resign</button></div></div></form>`,
    );
    $('#cancel-resign').onclick = () => dialog.close();
    bindForm($<HTMLFormElement>('#resign-form'), async () => {
      await api(`games/${encodeURIComponent(g.id)}/resign`, 'POST', { actor: actor() });
      dialog.close();
      await fetchGame(true);
      void fetchBootstrap();
    });
  };
}
function moveError(action: Action, err: unknown) {
  // A refused placement belongs to the square that was clicked, floating above it.
  if (action.type === 'place' && board) board.flashMessage(action.at, errorText(err));
  else anError(err);
}
async function submit(action: Action) {
  if (waiting() || !interactive()) return;
  const c = actor()!;
  const settings = boardSettings();
  if (page === 'sandbox' || game?.status === 'finished') {
    try {
      const current = timeline.current;
      const base = settleFlights(current.state, settings, current.flights);
      const state = applyAction(base, settings, action, c, { ignoreTurn: true, strictFog: true });
      timeline.append({ state, action, actor: c }, notation(action, settings, c), page === 'sandbox', settings);
      renderTable();
    } catch (err) {
      moveError(action, err);
    }
    return;
  }
  const id = game!.id,
    version = routeVersion;
  const onTiming =
    !game!.local && prefs.networkStats === true
      ? ({ elapsed }: ApiTiming) => {
          if (version === routeVersion) {
            moveTiming = elapsed;
            renderBoardNetwork();
          }
        }
      : undefined;
  const send = () => api(`games/${encodeURIComponent(id)}/action`, 'POST', { action, actor: c }, onTiming);
  if (game!.settings.order === 'kung-fu') {
    // Real time play does not wait for the server: later input stays live and is sent in order.
    sending = sending.then(async () => {
      try {
        await send();
        if (page === 'game' && gameId === id) void fetchGame(true);
      } catch (err) {
        moveError(action, err);
      }
    });
    return;
  }
  const sent = (pending = { at: game!.history.length });
  try {
    await send();
    if (version === routeVersion) await fetchGame(true);
  } catch (err) {
    if (version === routeVersion) moveError(action, err);
  } finally {
    if (pending === sent) pending = undefined;
  }
}
/** Withdraw a queued kung-fu move; sent in order with the moves themselves. */
function cancelQueued(action: Action) {
  if (!game || !interactive()) return;
  const id = game.id,
    c = actor();
  sending = sending.then(async () => {
    try {
      await api(`games/${encodeURIComponent(id)}/cancel`, 'POST', { action, actor: c });
      if (page === 'game' && gameId === id) void fetchGame(true);
    } catch (err) {
      anError(err);
    }
  });
}
async function copyLocation() {
  try {
    await navigator.clipboard.writeText(location.href);
    notify('Room link copied.');
  } catch {
    showDialog(
      'Room link',
      `<div class="dialog-body"><input type="text" class="grow" aria-label="Room URL" readonly value="${esc(location.href)}"></div>`,
    );
    $<HTMLInputElement>('[aria-label="Room URL"]').select();
  }
}

const formatMs = (ms: number | null | undefined) =>
  ms == null ? '—' : ms > 0 && ms < 1 ? '<1 ms' : `${Math.round(ms)} ms`;
function renderBoardNetwork() {
  const panel = main.querySelector<HTMLElement>('#board-network');
  if (!panel) return;
  const show = page === 'game' && game?.status === 'live' && !game.local && prefs.networkStats === true;
  panel.toggleAttribute('hidden', !show);
  if (!show) return;
  const { average, jitter, failed, probes } = pingStats;
  const values = {
    average: formatMs(average),
    jitter: formatMs(jitter),
    failed: probes ? `${failed}/${probes}` : '—',
    room: formatMs(roomTiming?.elapsed),
    server: formatMs(roomTiming?.server),
    move: formatMs(moveTiming),
  };
  for (const [key, value] of Object.entries(values)) {
    const cell = $(`[data-stat="${key}"]`, panel);
    if (cell.textContent !== value) cell.textContent = value;
  }
}

function updateHeader() {
  const account = bootstrap?.account;
  const pill = $('#account-button');
  const name = account?.name ?? 'Guest';
  if (pill.textContent !== name) pill.textContent = name;
  const dot = $('#link-dot');
  dot.classList.toggle('online', online);
  dot.title = online ? 'Connected' : 'Reconnecting';
  dot.setAttribute('aria-label', dot.title);
  const mine = [...(bootstrap?.active ?? []), ...(bootstrap?.open ?? [])].filter(g => g.mine).slice(0, 4);
  const label = (g: GameSummary) =>
    g.local
      ? 'Local'
      : g.status === 'open'
        ? 'Waiting'
        : `vs ${(g.players.W === account?.name ? g.players.B : g.players.W) ?? '-'}`;
  const tabs = mine
    .map(
      g =>
        `<a class="nav-btn" href="/game/${encodeURIComponent(g.id)}" data-link data-game="${esc(g.id)}">${esc(label(g))}</a>`,
    )
    .join('');
  const box = $('#game-tabs');
  if (box.dataset.content !== tabs) {
    box.dataset.content = tabs;
    box.innerHTML = tabs;
  }
  const tabbed = page === 'game' && mine.some(g => g.id === gameId);
  const active = page !== 'game' ? page : tabbed ? '' : game?.status === 'finished' ? 'history' : 'lobby';
  document
    .querySelectorAll<HTMLElement>('[data-nav]')
    .forEach(a =>
      a.dataset.nav === active ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'),
    );
  box
    .querySelectorAll<HTMLElement>('[data-game]')
    .forEach(a =>
      tabbed && a.dataset.game === gameId ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'),
    );
  document.title = `${page === 'game' && game ? gameTitle(game) : { lobby: 'Lobby', new: 'New game', history: 'History', sandbox: 'Sandbox', settings: 'Settings', game: 'Game' }[page]} - Variantak`;
}
function setPrefs(next: Prefs, sync = true) {
  const changed = JSON.stringify(prefs) !== JSON.stringify(next);
  prefs = { ...next };
  main.querySelectorAll<HTMLInputElement>('[data-pref]').forEach(input => {
    input.checked = prefs[input.dataset.pref as keyof Prefs] === true;
  });
  if (changed) {
    renderTable();
    showPreview();
  }
  if (sync) {
    if (bootstrap) bootstrap.account.prefs = prefs;
    void api('account', 'PATCH', { prefs })
      .then(() => fetchBootstrap())
      .catch(anError);
  }
}
function showRules(s: Settings) {
  type Value = string | number | boolean;
  const standard = defaultSettings(s.size);
  const display = (v: Value) =>
    typeof v === 'boolean' ? (v ? 'On' : 'Off') : String(v).replace(/^[a-z]/, c => c.toUpperCase());
  const cell = (value: Value, nonStandard: boolean, span = false) => {
    const text = esc(display(value));
    return `<td${span ? ' colspan="2"' : ''}>${nonStandard ? `<strong>${text}</strong>` : text}</td>`;
  };
  const row = (
    label: string,
    white: Value,
    black: Value = white,
    help?: string,
    wHelp?: string,
    bHelp: string | undefined = wHelp,
    whiteNonStd = false,
    blackNonStd = whiteNonStd,
    code?: string,
  ) => {
    const cells =
      white === black && wHelp === bHelp && whiteNonStd === blackNonStd
        ? cell(white, whiteNonStd, true)
        : `${cell(white, whiteNonStd)}${cell(black, blackNonStd)}`;
    const hasHelp = Boolean(help || wHelp || bHelp || code);
    const labelHtml = hasHelp
      ? helpTrigger(label, buildRuleHelp(label, help, display(white), display(black), wHelp, bHelp, code), {
          className: 'rule-row-trigger',
          anchor: 'tr',
        })
      : esc(label);
    return `<tr${hasHelp ? ' data-help-row' : ''}><th scope="row">${labelHtml}</th>${cells}</tr>`;
  };
  const perSide = (
    label: string,
    value: (side: Side) => Value,
    help?: string,
    cellHelp?: (side: Side) => string | undefined,
    highlight = true,
  ) => {
    const white = value(s.sides.W),
      black = value(s.sides.B);
    return row(
      label,
      white,
      black,
      help,
      cellHelp?.(s.sides.W),
      cellHelp?.(s.sides.B),
      highlight && white !== value(standard.sides.W),
      highlight && black !== value(standard.sides.B),
    );
  };
  const rows = [
    row('Board size', `${s.size}x${s.size}`, undefined, matchHelp.size),
    ...(s.holes.length
      ? [row('Holes', holeNames(s.holes).join(', '), undefined, matchHelp.holes, undefined, undefined, true)]
      : []),
    ...(s.tps ? [row('Start TPS', 'Custom', undefined, matchHelp.tps, undefined, undefined, true, true, s.tps)] : []),
    row(
      'Turn order',
      orderLabels[s.order],
      undefined,
      orderHelp.label,
      orderHelp.options[s.order],
      undefined,
      s.order !== standard.order,
    ),
    row(
      'Opening',
      openingLabels[s.opening],
      undefined,
      openingHelp.label,
      openingHelp.options[s.opening],
      undefined,
      s.opening !== standard.opening,
    ),
    row('Komi', s.komi, undefined, matchHelp.komi, komiDescription(s.komi), undefined, s.komi !== standard.komi),
    perSide('Stones', v => v.stones, sideFieldHelp.stones),
    perSide('Capstones', v => v.caps, sideFieldHelp.caps),
    perSide('Carry', v => v.carry, sideFieldHelp.carry),
    perSide(
      'Clock',
      v => (v.base ? `${v.base}s + ${v.increment}s` : 'Untimed'),
      clockHelp,
      v => clockDescription(v.base, v.increment),
      false,
    ),
    ...(s.order === 'kung-fu'
      ? [
          perSide('Placement cooldown', v => `${v.placementMs} ms`, sideFieldHelp.placementMs),
          perSide('Stack cooldown', v => `${v.movementMs} ms`, sideFieldHelp.movementMs),
          perSide('Travel per square', v => `${v.travelMs} ms`, sideFieldHelp.travelMs),
        ]
      : []),
    ...enumsSide.map(([id, label, choices]) =>
      perSide(
        label,
        side => choices.find(([value]) => value === side[id])?.[1] ?? side[id],
        sideEnumHelp[id].label,
        side => (sideEnumHelp[id].options as Record<string, string>)[side[id]],
      ),
    ),
    perSide('Walls', v => v.walls, sideFieldHelp.walls),
    perSide('Board fill', v => v.fill, sideFieldHelp.fill),
    perSide('Flat out', v => v.flatOut, sideFieldHelp.flatOut),
    perSide('Torus', v => v.torus, sideFieldHelp.torus),
    perSide('Duck', v => v.duck, sideFieldHelp.duck),
    perSide('Void caps', v => v.voidCaps, sideFieldHelp.voidCaps),
  ];
  showDialog(
    'Game rules',
    `<div class="dialog-body"><table class="data-table rules-table"><thead><tr><th scope="col">Rule</th><th scope="col">White</th><th scope="col">Black</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>`,
  );
}
function help() {
  const order = boardSettings().order;
  const variantTip =
    order === 'simultak'
      ? '<p>Choose your move in secret. Both moves resolve once both players submit.</p>'
      : order === 'kung-fu'
        ? '<p>Moves made during a cooldown are queued. Repeat a queued placement or lift and return a queued stack to cancel it.</p>'
        : '';
  const reviewTip =
    game?.status === 'finished'
      ? '<p>Play a move from any non-final position to start an analysis branch. Choose <strong>Main line</strong> to return to the recorded game.</p>'
      : '';
  showDialog(
    'How to play',
    `<div class="dialog-body"><p>Connect opposite edges with your flats and capstones. Walls block a road; a lone capstone can flatten a wall. A full board or exhausted reserve can end the game on flats.</p>${variantTip}${reviewTip}<dl class="shortcut-grid"><dt><kbd>Click</kbd></dt><dd>Place a flat, pick up a stack, or drop one carried piece. While carrying, any square along the row or column of a legal drop aims that drop, for a click or a number key alike.</dd><dt><kbd>Right click</kbd></dt><dd>Place a capstone or wall, pick up one piece, or drop the carried stack.</dd><dt><kbd>Next piece</kbd></dt><dd>Select a piece for your next click; click the button again to clear it. With Place on own stacks, a selected piece can go onto a stack you control; the setting chooses which pieces: Any piece, Flat or cap, or Flat. Any of them can cover a flat; only a capstone can cover a wall, flattening it. Nothing can cover a capstone.</dd><dt><kbd>Reserve</kbd></dt><dd>Click the flats for a flat, again for a wall; click the capstones for a capstone.</dd><dt><kbd>1</kbd> <kbd>…</kbd> <kbd>9</kbd></dt><dd>Set the number of pieces to pick up or drop.</dd><dt><kbd>&#96;</kbd> <kbd>Esc</kbd></dt><dd>Leave a friendly stone showing; cancel a spread.</dd><dt><kbd>Left</kbd> <kbd>Right</kbd></dt><dd>Previous or next position.</dd><dt><kbd>Home</kbd> <kbd>End</kbd></dt><dd>First or latest position.</dd><dt><kbd>Ctrl/Cmd+Z</kbd></dt><dd>Undo at the latest local, sandbox or analysis position.</dd></dl></div>`,
  );
}
const fetchBootstrap = coalesceRefresh(async () => {
  try {
    const next = await api<Bootstrap>('bootstrap?finished=0');
    bootstrap = next;
    const { blinkingTimer, ...saved } = (next.account.prefs ?? {}) as Partial<Prefs> & { blinkingTimer?: boolean };
    setPrefs(
      { ...defaultPrefs, ...(typeof blinkingTimer === 'boolean' ? { timerHeartbeat: blinkingTimer } : {}), ...saved },
      false,
    );
    updateHeader();
    if (page === 'lobby') renderLobby();
    if (page === 'settings') showTransfer();
  } catch {
    /* SSE or the safety poll will retry. */
  }
});
// SSE, action acknowledgements and the safety poll share a single in-flight room read.
// Navigation gets a fresh queue so a slow answer cannot overwrite or delay the next table.
function roomRefresher(id: string, version: number) {
  let reportNext = false;
  const refresh = coalesceRefresh(async () => {
    const report = reportNext;
    reportNext = false;
    if (version === routeVersion) await loadGame(id, version, report);
  });
  return (report = false) => {
    reportNext ||= report;
    return refresh();
  };
}
async function loadGame(id: string, version: number, report: boolean) {
  const fog = spectatorFog;
  try {
    const previous = game;
    let timing: ApiTiming | undefined;
    const onTiming =
      prefs.networkStats === true && !previous?.local
        ? (sample: ApiTiming) => {
            timing = sample;
          }
        : undefined;
    const next = await readRoom(async query => {
      const sent = Date.now();
      const view = await api<GameView>(
        `games/${encodeURIComponent(id)}${fog === 'off' ? query : `${query ? `${query}&` : '?'}fog=${fog}`}`,
        'GET',
        undefined,
        onTiming,
      );
      if (version === routeVersion) sampleClock(view.now, sent, Date.now());
      return view;
    }, previous);
    // A room read for an older fog selection must not overwrite a newer one.
    if (version !== routeVersion || fog !== spectatorFog) return;
    roomTiming = timing;
    game = next;
    if (next.status === 'live' && next.runtime && next.now !== undefined) {
      // A full read (join, new role, restart) is not a live delivery of old replay events.
      const from = next.historyFrom;
      if (from === undefined) flightClock = new FlightClock();
      const eventAt = from !== undefined && next.history.length > from ? next.history.at(-1)?.at : undefined;
      flightClock.observe(next.runtime.flights, serverNow(), next.now, eventAt);
    }
    const history = next.history.length
      ? next.history
      : [{ state: next.state, visible: next.visible, clocks: next.clocks }];
    if (!previous || !board) {
      const saved = gameTimelineFog.get(id) === next.fog ? gameTimelines.get(id) : undefined;
      if (saved) {
        timeline = saved;
        timeline.syncMain(history, next.status === 'finished');
      } else {
        if (gameTimelines.size >= 32) {
          const oldest = gameTimelines.keys().next().value!;
          gameTimelines.delete(oldest);
          gameTimelineFog.delete(oldest);
        }
        timeline = new Timeline(history, next.settings.order);
        gameTimelines.set(id, timeline);
        gameTimelineFog.set(id, next.fog);
      }
      shell();
    } else {
      if (previous.role === 'spectator' && next.role !== previous.role) {
        timeline.selected = 0;
        timeline.index = -1;
        timeline.time = undefined;
      }
      if (previous.fog !== next.fog) {
        // Different fog views send different history pages (hidden moves and flight frames differ),
        // so rebuild the main line without tearing down the board, keeping the reviewed position.
        const wasLive = timeline.atLive,
          cursor = timeline.cursor,
          time = timeline.time;
        const fresh = new Timeline(history, next.settings.order);
        if (!wasLive) {
          if (time !== undefined && fresh.isTimed) fresh.seekTime(time);
          else fresh.move(Math.min(cursor, fresh.entries.length - 1));
        }
        timeline = fresh;
        gameTimelines.set(id, fresh);
        gameTimelineFog.set(id, next.fog);
      } else {
        timeline.syncMain(history, previous.status !== 'finished' && next.status === 'finished');
      }
      renderTable();
    }
    updateHeader();
    void adjustWake();
  } catch (err) {
    if (version !== routeVersion || fog !== spectatorFog) return;
    if (game && err instanceof ApiError && err.status === 404) {
      // The room was removed while it was shown.
      board?.destroy();
      board = undefined;
      renderMoves = undefined;
      game = undefined;
    }
    if (!game) {
      main.innerHTML = `<div class="page-wrap"><section class="panel"><h2 class="panel-head">Room unavailable</h2><div class="panel-body" role="alert"><p>${esc(err instanceof Error ? err.message : err)}. This room may be private or no longer exist.</p><a class="button" href="/" data-link>Back to lobby</a></div></section></div>`;
    } else if (report) anError(err);
  }
}
function refresh(update: { games?: string[]; lists?: boolean } = {}) {
  const targets = refreshTargets(update, page === 'game' ? gameId : undefined);
  if (targets.room) void fetchGame();
  if (targets.lists && !listJob)
    listJob = setTimeout(() => {
      listJob = undefined;
      void fetchBootstrap();
      void refreshHistory?.();
    }, 100);
}
function onUpdate(event: MessageEvent) {
  let update: Parameters<typeof refresh>[0];
  try {
    update = JSON.parse(event.data);
  } catch {
    /* Older servers send no details. */
  }
  refresh(update ?? {});
}
async function adjustWake() {
  const keep = game?.status === 'live' && page === 'game' && !document.hidden;
  if (!keep) {
    if (wakeLock && !wakeLock.released) void wakeLock.release().catch(() => {});
    return;
  }
  if (!('wakeLock' in navigator) || (wakeLock && !wakeLock.released) || wakePending) return;
  wakePending = true;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    if (document.hidden || page !== 'game' || game?.status !== 'live') await wakeLock.release();
  } catch {
    /* Screen wake locks are optional on the current device. */
  } finally {
    wakePending = false;
  }
}
function route() {
  hideHelp();
  board?.destroy();
  board = undefined;
  preview?.destroy();
  preview = undefined;
  renderMoves = undefined;
  refreshHistory = undefined;
  game = undefined;
  gameId = '';
  pending = undefined;
  localKungColor = 'W';
  spectatorFog = 'off';
  analysisColor = undefined;
  ++routeVersion;
  clearTimeout(clockJob);
  roomTiming = moveTiming = undefined;
  const path = location.pathname.replace(/\/+$/, '') || '/';
  const match = path.match(/^\/(?:game|games)\/([a-z\d_-]+)$/i);
  const loading = (text: string) => {
    main.innerHTML = `<div class="page-wrap muted" role="status">${text}</div>`;
  };
  if (match) {
    page = 'game';
    gameId = match[1];
    loading('Opening table…');
    const refreshRoom = (fetchGame = roomRefresher(gameId, routeVersion));
    void accountReady.then(() => refreshRoom(true));
  } else if (path === '/sandbox') {
    page = 'sandbox';
    timeline = sandbox;
    shell();
  } else if (path === '/new') {
    page = 'new';
    loading('Loading…');
    void accountReady.then(() => {
      if (page === 'new') renderCreate();
    });
  } else if (path === '/settings') {
    page = 'settings';
    loading('Loading…');
    void accountReady.then(() => {
      if (page === 'settings') renderSettings();
    });
  } else if (path === '/history' || path === '/archive') {
    page = 'history';
    mountHistory();
  } else {
    page = 'lobby';
    renderLobby(true);
  }
  if (page !== 'new') seed = undefined;
  updateHeader();
  void adjustWake();
}
function navigate(to: string, force = false) {
  if (location.pathname !== to) history.pushState(null, '', to);
  else if (!force && page !== 'game') return;
  route();
  main.scrollTo({ top: 0 });
}
document.addEventListener('click', event => {
  const target =
    event.target instanceof Element
      ? event.target.closest<HTMLAnchorElement>('a[data-link], a[data-nav], a.brand')
      : null;
  if (
    !target ||
    event.defaultPrevented ||
    event.button !== 0 ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    target.origin !== location.origin
  )
    return;
  event.preventDefault();
  navigate(target.pathname, target.pathname === '/new');
});
window.addEventListener('popstate', route);
document.addEventListener('visibilitychange', () => {
  void adjustWake();
  if (!document.hidden) {
    renderTable();
    refresh();
  }
});
document.addEventListener('keydown', event => {
  if (
    !board ||
    dialog.open ||
    event.defaultPrevented ||
    event.altKey ||
    (event.target instanceof Element && event.target.closest('input,select,textarea,[contenteditable]'))
  )
    return;
  if (event.ctrlKey || event.metaKey) {
    const undo = main.querySelector<HTMLButtonElement>(
      '#undo-controls:not([hidden]) button[data-undo="undo"]:enabled:not([hidden])',
    );
    if (undo && !event.shiftKey && event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (!event.repeat) undo.click();
    }
    return;
  }
  const delta: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, Home: -Infinity, End: Infinity };
  if (Object.hasOwn(delta, event.key)) {
    event.preventDefault();
    stepTimeline(delta[event.key]);
  }
});
const initialAccount = fetchBootstrap();
accountReady = initialAccount;
route();
monitorPing(stats => {
  pingStats = stats;
  $('#link-ping').textContent = stats.ping === null ? '— ms' : formatMs(stats.ping);
  renderBoardNetwork();
});
void initialAccount.then(() => {
  const events = new EventSource('/api/events');
  const link = (state: boolean) => () => {
    online = state;
    updateHeader();
    refresh();
  };
  events.addEventListener('update', onUpdate);
  events.onopen = link(true);
  events.onerror = link(false);
  setInterval(refresh, 2000);
});
