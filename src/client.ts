import { Board, type BoardOptions } from './board.js';
import { applyAction, type Action, type Color, type Kind, type Settings, type State } from './rules.js';
import { createRoom, type GameSource, type Preset } from './create.js';
import { notation, openingDemo, resultText, sandboxSettings, Timeline, type Entry } from './timeline.js';
import { $, anError, api, bindForm, dialog, esc, icon, notify, showDialog } from './ui.js';

type Prefs = NonNullable<BoardOptions['prefs']>;
type GameSummary = {id:string; players:Partial<Record<Color,string>>; settings:Settings; status:'open'|'live'|'finished'; result?:State['result']; created:number; local?:boolean};
type GameView = GameSummary & {state:State; role:Color|'spectator'|'local'; actor?:Color; history:Entry[]; clocks?:Record<Color,number>; clockAt?:number; running?:Color[]; ready?:boolean; submitted?:boolean; banned?:Action[]; visible?:string[]; runtime?:BoardOptions['runtime']; spectators?:boolean};
type Account = {name:string; prefs?:Prefs; presets?:Preset[]; transfer?:{code:string;claimed:boolean}};
type Bootstrap = {account:Account; open:GameSummary[]; active:GameSummary[]; finished:GameSummary[]};
type Page = 'play'|'lobby'|'archive'|'game';
const roles: Record<Color,string> = {W:'White',B:'Black'};
const orderLabels: Record<Settings['order'],string> = {alternating:'Alternating',doubled:'Doubled','thue-morse':'Thue-Morse',simultak:'Simultak','kung-fu':'Kung-fu'};
const openingLabels: Record<Settings['opening'],string> = {swap:'Swap opening',none:'No swap',double:'Double black stack',danish:'Danish sandwich',noedge:'No edge',pie:'Pie rule'};
const defaultPrefs: Prefs = {theme:'mint',coords:true,lastMove:true,reserves:true,flatDiff:true,flip:false};
const hero = (kicker:string, title:string, desc:string, actions = '') => `<section class="hero"><div><div class="eyebrow hero-kicker">${kicker}</div><h1>${title}<span class="period">.</span></h1><p>${desc}</p></div>${actions ? `<div class="hero-actions">${actions}</div>` : ''}</section>`;
const newButton = (text='New game') => `<button type="button" class="button primary" data-create>${icon('plus',17)}${text}</button>`;
const tool = (id:string, name:string, svg:string) => `<button type="button" class="button square" id="${id}" aria-label="${name}" title="${name}">${icon(svg,16)}</button>`;
const link = (href:string,text:string) => `<a class="button secondary" href="${href}" data-link>${text}${icon('arrow',16)}</a>`;
const main = $('#main');
let bootstrap: Bootstrap | undefined;
let prefs: Prefs = {...defaultPrefs};
let page: Page = 'play';
let gameId = '';
let game: GameView | undefined;
let board: Board | undefined;
let timeline: Timeline;
let sandbox = new Timeline(openingDemo());
let pending = false;
let localKungColor: Color = 'W';
let analysisColor: Color | undefined;
let statusText = '';
let focusHistory = '';
let replayHTML = '';
let clockJob: ReturnType<typeof setTimeout> | undefined;
let wakeLock: WakeLockSentinel | undefined;
let wakePending = false;
let requested = 0;
let bootstrapSeq = 0;
let refreshJob: ReturnType<typeof setTimeout> | undefined;
let lastListKey = '';
let accountReady: Promise<void> = Promise.resolve();

function boardSettings(): Settings { return page === 'play' ? sandboxSettings : game!.settings; }
function actor(): Color | undefined {
  if (page === 'play') return timeline.current.state.turn;
  if (game?.status === 'finished') return analysisColor ?? timeline.current.state.turn;
  if (!game) return undefined;
  if (game.role === 'local') return game.settings.order === 'kung-fu' ? localKungColor : (game.actor ?? game.state.turn);
  if (game.role === 'W' || game.role === 'B') return game.role;
  return undefined;
}
function interactive(): boolean {
  if (pending || timeline.current.state.result) return false;
  if (page === 'play' || game?.status === 'finished') return true;
  if (!game || !timeline.atLive || game.status !== 'live' || !actor() || game.submitted || game.ready === false) return false;
  return ['simultak','kung-fu'].includes(game.settings.order) || actor() === game.state.turn;
}
function bindCreate(root: ParentNode) { root.querySelectorAll<HTMLButtonElement>('[data-create]').forEach(b => b.onclick = () => openCreate()); }
function openCreate(source?: GameSource, settings?: Settings) {
  if (!bootstrap) { void accountReady.then(() => { if (bootstrap) openCreate(source,settings); else notify('Could not connect. Try again.'); }); return; }
  createRoom([...(bootstrap.account.presets ?? [])], id=>navigate(`/game/${encodeURIComponent(id)}`), async preset=>{
    const next = [...(bootstrap?.account.presets ?? []).filter(p=>p.name!==preset.name),preset];
    await api('account','PATCH',{presets:next});
    if (bootstrap) bootstrap.account.presets = next;
    void fetchBootstrap();
  }, source, settings);
}
function tags(settings: Settings) {
  return [`${settings.size} x ${settings.size}`, settings.order === 'alternating' ? openingLabels[settings.opening] : orderLabels[settings.order], ...(settings.torus ? ['Torus'] : []), ...(settings.holes.length ? ['Holes'] : []), ...(['snak','duck','void','fog'] as const).filter(k => [settings.sides.W[k],settings.sides.B[k]].some(v=>v && v!=='off')).map(s=>s[0].toUpperCase()+s.slice(1))].map(s=>`<span class="tag">${esc(s)}</span>`).join('');
}
function gameTitle(g: GameSummary) {
  if (g.local) return 'Local game';
  if (g.players.W && g.players.B) return `${g.players.W} vs ${g.players.B}`;
  return `${g.players.W || g.players.B || 'Open'}'s room`;
}
function roomSection(label: string, games: GameSummary[], empty: string) {
  return `<section class="card list-section"><div class="panel-head"><h2>${label}</h2><span class="tag">${games.length} ${games.length === 1 ? 'game' : 'games'}</span></div>${games.length ? games.map(g=>`<div class="room-row"><div><h3>${esc(gameTitle(g))}</h3>${g.result ? `<span class="muted">${esc(resultText(g.result,g.players))}</span>` : ''}</div><div class="tags">${tags(g.settings)}</div><a class="button row-action" data-link href="/game/${encodeURIComponent(g.id)}">${g.status==='finished' ? 'Review' : 'Open'}${icon('arrow',15)}</a></div>`).join('') : `<div class="list-empty">${empty}</div>`}</section>`;
}
function renderList(force = false) {
  const isArchive = page === 'archive';
  const dataKey = isArchive ? JSON.stringify(bootstrap?.finished) : JSON.stringify([bootstrap?.active,bootstrap?.open]);
  const nextKey = page + dataKey;
  if (!force && lastListKey === nextKey) return;
  lastListKey = nextKey;
  main.innerHTML = isArchive
    ? hero('THE GAME LIBRARY','Archive','Replay finished games or branch off from any position.',link('/','Back to table')) + roomSection('Finished games',bootstrap?.finished ?? [],bootstrap ? 'No finished games yet.' : 'Loading games...')
    : hero('OPEN TABLES','Lobby','Open a public table, accept a challenge, or watch a game.',newButton()) + roomSection('In progress',bootstrap?.active ?? [],bootstrap ? 'No games in progress.' : 'Loading games...') + roomSection('Open rooms',bootstrap?.open ?? [],bootstrap ? 'No open rooms. Start one to play.' : 'Loading rooms...');
  bindCreate(main);
}
function setStatus(text: string) {
  statusText = text;
  const element = main.querySelector('#board-note');
  if (element) element.textContent = text || defaultStatus();
  syncPieces();
}
function defaultStatus() {
  if (timeline?.current?.state.result) return 'Review with the move list';
  if (game?.status === 'open') return 'Waiting for a player';
  if (game?.role === 'spectator' && game.status === 'live') return 'Spectating';
  if (game?.submitted) return 'Action locked in';
  if (game?.settings.order === 'kung-fu') return 'Moves queue during cooldown';
  if (game?.settings.order === 'simultak') return 'Actions are picked in secret';
  return 'Click to place / Right-click for capstone or wall';
}
function shell() {
  const isPlay = page === 'play';
  statusText = ''; replayHTML = ''; focusHistory = '';
  main.innerHTML = (isPlay
    ? hero('THE TAK VARIANT CLUB','A different kind of Tak','Classic stacks. Uncommon rules. Your table.',`${link('/lobby','Browse lobby')}${newButton()}`)
    : hero(game?.status === 'finished' ? 'GAME ARCHIVE' : 'THE GAME ROOM',esc(gameTitle(game!)),game?.status === 'finished' ? 'Replay the main line or try a different move.' : `${game!.settings.size} x ${game!.settings.size} / ${orderLabels[game!.settings.order]} rules`,`${link('/lobby','Lobby')}${newButton()}`)) + `
    <div class="table-layout">
      <section class="card board-card" aria-label="Tak table"><div class="board-bar">
        <div class="board-heading"><span class="mark">${icon('board',21)}</span><div><h2>${isPlay ? 'The sandbox' : 'Game board'}</h2><div class="eyebrow" id="board-kicker">${isPlay ? 'LOCAL PLAY / STANDARD TAK' : 'VARIANTAK / GAME TABLE'}</div></div></div>
        <div class="board-tools"><span class="tag" id="board-size">${boardSettings().size} x ${boardSettings().size}</span>${tool('flip-board','Flip board','flip')}${isPlay ? tool('reset-board','Reset sandbox','reset') : tool('copy-room','Copy room link','copy')}</div>
      </div><div class="board-host" id="board-host"></div><div class="board-footer"><span><span class="hint-icon" aria-hidden="true">+</span><span id="board-note" aria-live="polite"></span></span><button type="button" id="table-help">How to play</button></div></section>
      <aside class="sidebar" aria-label="Table information"><section class="card" aria-label="Game record">
        <div class="panel-head"><div><div class="eyebrow" id="record-kicker">01 / GAME RECORD</div><h2>Move log</h2></div>${icon('history',22)}</div>
        <div class="live-turn" id="turn-state"></div><div class="live-clocks" id="clocks" hidden></div>
        <div class="move-table" id="move-table"></div>
        <div class="replay"><label class="scrub-label" for="scrubber"><span>Timeline</span><span id="scrub-count"></span></label><input class="scrubber" id="scrubber" type="range" min="0" max="0" value="0" aria-label="Review position"><div class="replay-actions">${tool('first','First position','first')}${tool('prev','Previous position','prev')}${tool('next','Next position','next')}${tool('last','Latest position','last')}</div><div class="branch-manager" id="branch-manager" hidden></div></div>
        <div class="piece-panel" id="piece-panel"><span class="eyebrow">Next piece</span><div class="piece-switch" role="group" aria-label="Next piece">${[['F','Flat','flat'],['S','Wall','wall'],['C','Cap','cap']].map(([k,l,i])=>`<button type="button" data-kind="${k}" aria-pressed="${k==='F'}">${icon(i,14)}${l}</button>`).join('')}</div></div>
      </section>
      ${isPlay ? `<section class="promo"><div class="eyebrow">02 / VARIANT WORKSHOP</div><h2>Make it yours.</h2><p>New board. New rules. Same good game.</p><button class="button" type="button" data-create>Configure a game ${icon('northeast',14)}</button></section>` : `<section class="card" id="room-meta"></section>`}
      </aside>
    </div>`;
  board = new Board($('#board-host'), action => void submit(action),setStatus);
  $('#table-help').onclick = help;
  $('#flip-board').onclick = () => { setPrefs({...prefs,flip:!prefs.flip}); };
  if (isPlay) $('#reset-board').onclick = resetSandbox;
  else $('#copy-room').onclick = () => void copyLocation();
  const range = $<HTMLInputElement>('#scrubber');
  range.oninput = () => selectPosition(range.valueAsNumber);
  for (const [id,delta] of [['first',-Infinity],['prev',-1],['next',1],['last',Infinity]] as const) $(`#${id}`).onclick = () => selectPosition(timeline.cursor + delta);
  main.querySelectorAll<HTMLButtonElement>('[data-kind]').forEach(b => b.onclick = () => {
    const kind = b.dataset.kind as Kind;
    board!.setKind(kind);
    syncPieces();
  });
  bindCreate(main);
  renderTable();
}
function resetSandbox() {
  board?.cancel();
  sandbox = new Timeline(openingDemo()); timeline = sandbox; focusHistory = ''; replayHTML = ''; renderTable();
  notify('Sandbox reset.');
}
function syncPieces() {
  const panel = main.querySelector<HTMLElement>('#piece-panel'); if (!panel || !timeline || !board) return;
  const display = page === 'play' || game?.status === 'finished' || (game?.status === 'live' && game.role !== 'spectator');
  panel.hidden = !display;
  const who = actor(); const can = interactive();
  const state = timeline.current.state;
  const setting = boardSettings();
  const actualKind = board.selectedKind;
  const opening = state.ply < 2 && ['swap','double','noedge'].includes(setting.opening) || state.ply === 0 && setting.opening === 'danish';
  panel.querySelectorAll<HTMLButtonElement>('[data-kind]').forEach(b => {
    const k = b.dataset.kind as Kind;
    b.setAttribute('aria-pressed',String(k===actualKind));
    b.disabled = !can || !who || (k !== 'F' && opening) || (k === 'C' ? !state.reserves[who!]?.caps : k === 'S' && !setting.sides[who!]?.walls);
  });
}
function selectPosition(index: number) {
  const previous = timeline.cursor;
  timeline.move(index);
  if (previous !== timeline.cursor) { board?.cancel(); statusText = ''; }
  renderTable();
}
function renderMoves(entries: Entry[]) {
  const rows: {W?:number;B?:number}[] = [];
  let row: {W?:number;B?:number} = {};
  for (let i=1;i<entries.length;i++) {
    const color = entries[i].actor ?? entries[i-1].state.turn;
    if (row[color] || (color === 'W' && row.B)) { rows.push(row); row = {}; }
    row[color] = i;
    if (row.W && row.B) { rows.push(row); row = {}; }
  }
  if (row.W || row.B) rows.push(row);
  const cell = (i?: number) => i === undefined ? '<td>-</td>' : `<td><button type="button" data-step="${i}"${timeline.cursor === i ? ' aria-current="step"' : ''}>${esc(entries[i].label ?? (entries[i].action ? notation(entries[i].action,boardSettings()) : 'Hidden move'))}</button></td>`;
  const contents = `<table><thead><tr><th scope="col">#</th><th scope="col">White</th><th scope="col">Black</th></tr></thead><tbody>${rows.length ? rows.map((r,i)=>`<tr><td>${String(i+1).padStart(2,'0')}</td>${cell(r.W)}${cell(r.B)}</tr>`).join('') : '<tr><td colspan="3" class="empty muted">No moves yet.</td></tr>'}</tbody></table>`;
  const table = $('#move-table');
  if (contents !== replayHTML) {
    const oldScroll = table.scrollTop;
    const focus = table.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.step : undefined;
    table.innerHTML = replayHTML = contents;
    table.scrollTop = oldScroll;
    if (focus) table.querySelector<HTMLButtonElement>(`[data-step="${focus}"]`)?.focus({preventScroll:true});
    table.querySelectorAll<HTMLButtonElement>('[data-step]').forEach(b => b.onclick = () => selectPosition(Number(b.dataset.step)));
  }
  const cursorKey = `${timeline.selected}:${timeline.cursor}:${entries.length}`;
  if (cursorKey !== focusHistory) {
    focusHistory = cursorKey;
    const current = table.querySelector<HTMLElement>('[aria-current]');
    if (current) {
      const diff = current.getBoundingClientRect().top - table.getBoundingClientRect().top;
      if (diff < 28) table.scrollTop += diff - 28;
      else if (diff + current.offsetHeight > table.clientHeight) table.scrollTop += diff + current.offsetHeight - table.clientHeight;
    } else if (timeline.cursor === 0) table.scrollTop = 0;
  }
}
function renderTable() {
  if (!board || (page !== 'play' && !game)) return;
  const isDemo = page === 'play';
  const { state } = timeline.current;
  const who = actor();
  const entries = timeline.entries;
  const settings = boardSettings();
  const reviewing = !timeline.atLive;
  const currentResult = state.result ?? (!reviewing ? game?.result : undefined);
  const turn = state.turn;
  const prestart = game?.runtime && game.runtime.startAt > Date.now() && !reviewing && game.status === 'live';
  const name = currentResult ? resultText(currentResult, !game?.local ? game?.players : undefined)
    : game?.status === 'open' ? 'Waiting for opponent'
    : reviewing && !isDemo && game?.status === 'live' ? `Reviewing position ${timeline.cursor}`
    : settings.order === 'kung-fu' && game?.status === 'live' ? (prestart ? 'Starting shortly' : 'Both players active')
    : settings.order === 'simultak' && game?.status === 'live' ? (game.submitted ? 'Waiting for opponent' : game.local && who ? `${roles[who]} chooses a move` : 'Both players choose a move')
    : `${roles[turn]} to move`;
  const badge = currentResult ? 'Finished' : game?.status === 'open' ? 'Open' : timeline.selected ? 'Branch' : reviewing ? 'Review' : isDemo ? 'Local play' : game?.role === 'spectator' ? 'Spectating' : who && !['simultak','kung-fu'].includes(settings.order) && who !== turn ? 'Opponent turn' : prestart ? 'Countdown' : 'Your move';
  const turnHtml = `<div class="turn-name"><span class="turn-stone ${turn==='B' ? 'black' : ''}"></span>${esc(name)}</div><span class="pill turn">${badge}</span>`;
  const turnState = $('#turn-state'); if (turnState.innerHTML !== turnHtml) turnState.innerHTML = turnHtml;
  renderMoves(entries);
  const range = $<HTMLInputElement>('#scrubber'); range.max = String(entries.length-1); range.value = String(timeline.cursor); range.disabled = entries.length < 2;
  $('#scrub-count').textContent = `${timeline.cursor} / ${entries.length-1}`;
  for (const id of ['first','prev']) $<HTMLButtonElement>(`#${id}`).disabled = timeline.cursor === 0;
  for (const id of ['next','last']) $<HTMLButtonElement>(`#${id}`).disabled = timeline.cursor >= entries.length-1;
  const branch = $('#branch-manager'); branch.hidden = timeline.branches.length === 0;
  if (!branch.hidden) {
    const inner = `<select id="branch-list" aria-label="Analysis branch"><option value="0">Main line</option>${timeline.branches.map(b=>`<option value="${b.id}">${esc(b.head)}</option>`).join('')}</select><button type="button" id="main-line" class="button"${timeline.selected ? '' : ' disabled'}>Main line</button>`;
    if (branch.dataset.content !== inner) {
      branch.innerHTML = inner; branch.dataset.content = inner;
      $('#main-line').onclick = () => pickBranch(0);
      $<HTMLSelectElement>('#branch-list').onchange = event => pickBranch(Number((event.currentTarget as HTMLSelectElement).value));
    }
    $<HTMLSelectElement>('#branch-list').value = String(timeline.selected);
  }
  const viewLive = !isDemo && game!.status !== 'finished';
  board.update({state,settings,actor:who,interactive:interactive(),prefs,visible:viewLive ? game?.visible : undefined,runtime:!reviewing && viewLive ? game?.runtime : undefined,banned:!reviewing && viewLive ? game?.banned : undefined});
  $('#board-note').textContent = statusText || defaultStatus();
  syncPieces();
  if (game) renderMeta();
  updateClocks();
}
function pickBranch(id: number) { board?.cancel(); timeline.choose(id); statusText=''; renderTable(); }
function updateClocks() {
  clearTimeout(clockJob);
  const element = main.querySelector<HTMLElement>('#clocks');
  if (!element) return;
  const countdown = game?.status === 'live' && game.runtime?.startAt;
  const remaining = Number(countdown || 0) - Date.now();
  element.hidden = !game?.clocks && remaining <= 0;
  if (element.hidden) return;
  const g = game!;
  if (remaining > 0) element.textContent = `Starting in ${Math.ceil(remaining/1000)}...`;
  else if (g.clocks) {
    const active = g.status === 'live' ? (g.running ?? (['simultak','kung-fu'].includes(g.settings.order) ? ['W','B'] : [g.state.turn])) : [];
    element.innerHTML = (['W','B'] as const).map(c=>{
      const clock = g.clocks![c];
      const timed = g.settings.sides[c].base > 0;
      const secs = Math.max(0,Math.ceil((clock-(timed && active.includes(c) && g.clockAt ? Math.max(0,Date.now()-g.clockAt) : 0))/1000));
      return `<span${timed && active.includes(c) ? ' class="counting"' : ''}>${c==='W' ? 'W' : 'B'} ${esc(timed ? `${Math.floor(secs/60)}:${String(secs%60).padStart(2,'0')}` : '--:--')}</span>`;
    }).join('');
  }
  if (g.status==='live') clockJob = setTimeout(updateClocks,250);
}
function renderMeta() {
  const g = game!;
  const box = $('#room-meta');
  const joinable = g.status === 'open' && g.role === 'spectator';
  const player = ['W','B','local'].includes(g.role);
  const freeOrder = ['simultak','kung-fu'].includes(g.settings.order);
  const switchRole = g.status==='finished' && freeOrder ? actor() : g.status==='live' && g.role==='local' && g.settings.order==='kung-fu' ? localKungColor : undefined;
  const controls = `${joinable ? '<button type="button" class="button primary" id="join-room">Join game</button>' : ''}
    ${g.status==='open' && player ? '<button type="button" class="button" id="share-room">Share invitation</button>' : ''}
    ${g.status==='live' && player ? `<button type="button" class="button" id="resign">${icon('flag',14)} Resign</button>` : ''}
    ${g.status==='live' && g.settings.opening==='pie' && g.state.ply===1 && interactive() && actor()==='B' ? '<button type="button" class="button" id="swap">Swap colors</button>' : ''}
    ${switchRole ? `<button type="button" class="button" id="switch-local">Play as ${switchRole==='W' ? 'Black' : 'White'}</button>`:''}
    ${g.status==='finished' && !timeline.selected ? '<button type="button" class="button" id="reuse-position">Use this position</button>' : ''}
    <button type="button" class="button" id="room-rules">Rules</button>`;
  const content = `<div class="panel-head"><div><div class="eyebrow">02 / GAME SETTINGS</div><h2>Room details</h2></div>${icon('sliders',20)}</div><div class="room-meta"><div class="tags">${tags(g.settings)}</div><p class="muted">${g.status==='finished' ? 'Play a different move to create an analysis branch.' : esc(g.local ? 'Both sides are played on this device.' : g.status==='open' ? 'Invite another player to start the game.' : `White: ${g.players.W ?? '-'} / Black: ${g.players.B ?? '-'}`)}</p>${controls}</div>`;
  if (box.dataset.content === content) return;
  box.dataset.content = content; box.innerHTML = content;
  box.querySelector<HTMLButtonElement>('#join-room')?.addEventListener('click', async event=>{
    const button = event.currentTarget as HTMLButtonElement; button.disabled = true;
    try { await api(`games/${encodeURIComponent(g.id)}/join`,'POST',{}); await fetchGame(true); void fetchBootstrap(); } catch (err) { anError(err); button.disabled = false; }
  });
  box.querySelector('#share-room')?.addEventListener('click',()=>void copyLocation());
  box.querySelector('#switch-local')?.addEventListener('click',()=>{
    const next = switchRole==='W' ? 'B' : 'W';
    if (g.status==='finished') analysisColor = next; else localKungColor = next;
    board?.cancel(); renderTable();
  });
  box.querySelector('#swap')?.addEventListener('click',()=>void submit({type:'pie'}));
  box.querySelector('#reuse-position')?.addEventListener('click',()=>openCreate({id:g.id,index:timeline.cursor},g.settings));
  box.querySelector('#room-rules')?.addEventListener('click',()=>showRules(g.settings));
  box.querySelector('#resign')?.addEventListener('click',()=>{
    showDialog('Resign this game?', 'GAME ROOM', `<form id="resign-form" class="dialog-body"><p>This ends the game immediately.</p><div class="form-bottom"><p class="form-error" role="alert"></p><button type="button" class="button" id="cancel-resign">Cancel</button><button type="submit" class="button primary">Resign</button></div></form>`);
    $('#cancel-resign').onclick = () => dialog.close();
    bindForm($<HTMLFormElement>('#resign-form'), async ()=> { await api(`games/${encodeURIComponent(g.id)}/resign`,'POST',{actor:actor()}); dialog.close(); await fetchGame(true); void fetchBootstrap(); });
  });
}
async function submit(action: Action) {
  if (!interactive()) return;
  const c = actor()!;
  const settings = boardSettings();
  if (page==='play' || game?.status==='finished') {
    try {
      const state = applyAction(timeline.current.state, settings, action, c, {ignoreTurn:true});
      timeline.append({state,action,actor:c},notation(action,settings),page==='play'); statusText=''; renderTable();
    } catch (err) { anError(err); }
    return;
  }
  const id = game!.id;
  pending = true;
  syncPieces();
  try { await api(`games/${encodeURIComponent(id)}/action`,'POST',{action,actor:c}); if (page==='game' && gameId===id) await fetchGame(true); }
  catch (err) { anError(err); }
  finally { if (page==='game' && gameId===id) { pending=false; renderTable(); } }
}
async function copyLocation() {
  try { await navigator.clipboard.writeText(location.href); notify('Room link copied.'); }
  catch { showDialog('Room link','SHARE INVITATION',`<div class="dialog-body"><input aria-label="Room URL" readonly value="${esc(location.href)}"></div>`); $<HTMLInputElement>('[aria-label="Room URL"]').select(); }
}

function updateHeader() {
  const name = bootstrap?.account.name ?? 'Guest';
  const accountBtn = $('#account-button');
  const content = `${icon('user',16)}<span>${esc(name)}</span>`;
  if (accountBtn.innerHTML !== content) accountBtn.innerHTML = content;
  const active = page === 'game' ? (game?.status === 'finished' ? 'archive':'lobby') : page;
  document.querySelectorAll<HTMLElement>('[data-nav]').forEach(a=>a.dataset.nav === active ? a.setAttribute('aria-current','page') : a.removeAttribute('aria-current'));
}
function setPrefs(next: Prefs, sync = true) {
  const changed = JSON.stringify(prefs) !== JSON.stringify(next);
  prefs = {...next}; document.documentElement.dataset.theme = prefs.theme ?? 'mint';
  if (changed) renderTable();
  if (sync) void api('account','PATCH',{prefs}).then(()=>fetchBootstrap()).catch(anError);
}
function showRules(s: Settings) {
  const rows = ['Stones','Capstones','Carry','Clock','Walls','Roads','Board fill','Flat out','Snak','Duck','Void','Fog'];
  const columns = (c: Color) => {
    const v = s.sides[c];
    return [v.stones,v.caps,v.carry,v.base ? `${v.base}s + ${v.increment}s` : 'Untimed',v.walls,v.road,v.fill,v.flatOut,v.snak,v.duck,v.void,v.fog].map(x=>typeof x==='boolean' ? (x ? 'On':'Off') : String(x));
  };
  const w=columns('W'), b=columns('B');
  const mainRules = `${s.size} x ${s.size} / ${orderLabels[s.order]} / ${openingLabels[s.opening]} / Komi ${s.komi}${s.torus ? ' / Torus' : ''}`;
  showDialog('Game rules','ROOM DETAILS',`<div class="dialog-body"><p class="form-note">${esc(mainRules)}</p><table class="rule-table"><thead><tr><th>Rule</th><th>White</th><th>Black</th></tr></thead><tbody>${rows.map((label,i)=>`<tr><th scope="row">${label}</th><td>${esc(w[i])}</td><td>${esc(b[i])}</td></tr>`).join('')}</tbody></table>${s.order==='kung-fu' ? `<p class="form-note">Placement ${s.placementMs} ms / Square ${s.movementMs} ms / Travel ${s.travelMs} ms</p>` : ''}</div>`);
}
function appearance() {
  const controls: [keyof Prefs,string][] = [['coords','Board coordinates'],['lastMove','Last move highlight'],['reserves','Piece reserves'],['flatDiff','Flat difference'],['flip','Flip board']];
  showDialog('Appearance','YOUR TABLE',`<form class="dialog-body" id="appearance-form"><label class="field" for="theme-select">Theme</label><select id="theme-select" name="theme">${[['mint','Club mint'],['clay','Warm clay'],['night','Night table']].map(([v,l])=>`<option value="${v}"${prefs.theme===v ? ' selected' : ''}>${l}</option>`).join('')}</select>${controls.map(([key,label])=>`<label class="check"><input type="checkbox" name="${key}" ${prefs[key] ? 'checked' : ''}>${label}</label>`).join('')}<div class="form-bottom"><p class="form-error" role="alert"></p><button class="button primary" type="submit">Apply</button></div></form>`);
  bindForm($<HTMLFormElement>('#appearance-form'),async data=>{
    const next: Prefs = {theme:String(data.get('theme')), coords:data.has('coords'),lastMove:data.has('lastMove'),reserves:data.has('reserves'),flatDiff:data.has('flatDiff'),flip:data.has('flip')};
    await api('account','PATCH',{prefs:next}); setPrefs(next,false); if (bootstrap) bootstrap.account.prefs=next; void fetchBootstrap(); dialog.close();
  });
}
function help() {
  showDialog('At the table','QUICK REFERENCE',`<div class="dialog-body"><p>Connect opposite edges with your flats and capstones. Walls block a road; a lone capstone can flatten a wall. A full board or exhausted reserve can end the game on flats.</p><h3>Controls</h3><dl class="shortcut-grid"><dt><kbd>Click</kbd></dt><dd>Place a flat, pick up a stack, or drop one carried piece.</dd><dt><kbd>Right click</kbd></dt><dd>Place a capstone or wall, pick up one piece, or drop the carried stack.</dd><dt><kbd>1</kbd> <kbd>...</kbd> <kbd>9</kbd></dt><dd>Set the number of pieces to pick up or drop.</dd><dt><kbd>&#96;</kbd> <kbd>Esc</kbd></dt><dd>Leave a friendly stone showing; cancel a spread.</dd><dt><kbd>Left</kbd> <kbd>Right</kbd></dt><dd>Previous or next position.</dd><dt><kbd>Home</kbd> <kbd>End</kbd></dt><dd>First or latest position.</dd></dl></div>`);
}
function account() {
  const current = bootstrap?.account;
  const transfer = current?.transfer;
  showDialog('Your account','CLUB MEMBERSHIP',`<div class="dialog-body">
    <form id="name-form"><label class="field">Display name<input name="name" value="${esc(current?.name ?? '')}" required maxlength="24" autocomplete="nickname"></label><div class="form-bottom"><div class="form-error" role="alert"></div><button class="button" type="submit">Save name</button></div></form>
    <details class="fold"${transfer ? ' open' : ''}><summary>Copy account to another device</summary><div class="fold-body"><p class="form-note">Enter this code on the other device, then confirm here.</p><div id="transfer-owner">${transfer ? `<div class="transfer-code">${esc(transfer.code)}</div>` : ''}<div class="form-bottom"><button class="button" type="button" id="new-transfer">${transfer ? 'New code':'Get code'}</button><button class="button primary" type="button" id="confirm-transfer" ${transfer?.claimed ? '' : 'hidden'}>Confirm transfer</button></div></div></div></details>
    <details class="fold"><summary>Receive an account</summary><form class="fold-body" id="claim-transfer"><label class="field">Transfer code<input name="code" required minlength="4" maxlength="4" pattern="[A-Za-z0-9]{4}" autocomplete="one-time-code"></label><div class="form-bottom"><div class="form-error" role="alert"></div><button class="button" type="submit">Request account</button></div></form></details></div>`);
  bindForm($<HTMLFormElement>('#name-form'),async data=>{
    await api('account','PATCH',{name:String(data.get('name')).trim()}); await fetchBootstrap(); notify('Name saved.');
  });
  $('#new-transfer').onclick = async () => {
    try {
      const {code} = await api<{code:string}>('transfer/start','POST',{});
      if (bootstrap) bootstrap.account.transfer = {code,claimed:false};
      account();
    } catch (err) { anError(err); }
  };
  $('#confirm-transfer').onclick = async () => {
    const code = bootstrap?.account.transfer?.code;
    if (!code) return;
    try { await api('transfer/confirm','POST',{code}); if (bootstrap) delete bootstrap.account.transfer; account(); notify('Account copied.'); }
    catch (err) { anError(err); }
  };
  bindForm($<HTMLFormElement>('#claim-transfer'),async data=>{
    await api('transfer/claim','POST',{code:String(data.get('code')).toUpperCase()});
    notify('Request sent. Confirm on the original device.');
  });
}
async function fetchBootstrap() {
  const seq = ++bootstrapSeq;
  try {
    const next = await api<Bootstrap>('bootstrap'); if (seq !== bootstrapSeq) return;
    const prevTransfer = bootstrap?.account.transfer;
    bootstrap = next;
    setPrefs({...defaultPrefs,...(next.account.prefs ?? {})},false);
    updateHeader();
    if (page==='lobby' || page==='archive') renderList();
    const confirm = dialog.querySelector<HTMLElement>('#confirm-transfer');
    if (confirm && dialog.open && prevTransfer?.code === next.account.transfer?.code) confirm.hidden = !next.account.transfer?.claimed;
  } catch { /* SSE or the safety poll will retry. */ }
}
async function fetchGame(report = false) {
  if (page !== 'game') return;
  const id = gameId;
  const request = ++requested;
  try {
    const next = await api<GameView>(`games/${encodeURIComponent(id)}`);
    if (page !== 'game' || id !== gameId || request !== requested) return;
    const previous = game;
    game = next;
    const history = [...next.history];
    if (!history.length) history.push({state:next.state});
    else history[history.length - 1] = {...history.at(-1)!,state:next.state};
    if (!previous || !board) { timeline = new Timeline(history); shell(); }
    else {
      if (previous.status==='live' && next.status==='finished') { const heading = main.querySelector('.hero .eyebrow'); if (heading) heading.textContent = 'GAME ARCHIVE'; }
      if (previous.role === 'spectator' && next.role !== previous.role) timeline.index = -1;
      timeline.main = history; renderTable();
      const h = main.querySelector('.hero h1'); const title=gameTitle(next);
      if (h && h.textContent !== `${title}.`) h.innerHTML=`${esc(title)}<span class="period">.</span>`;
    }
    updateHeader(); void adjustWake();
  } catch (err) {
    if (page!=='game'||id!==gameId||request!==requested) return;
    if (!game) {
      main.innerHTML = hero('THE GAME ROOM','Room unavailable','This room may be private or no longer exist.',link('/lobby','Back to lobby'))+`<div class="card loading" role="alert">${esc(err instanceof Error ? err.message : err)}</div>`;
    } else if (report) anError(err);
  }
}
function refresh() {
  if (refreshJob) return;
  refreshJob = setTimeout(()=>{ refreshJob=undefined; void fetchBootstrap(); if (page==='game') void fetchGame(); },100);
}
async function adjustWake() {
  const keep = game?.status==='live' && page==='game' && !document.hidden;
  if (!keep) { if (wakeLock && !wakeLock.released) void wakeLock.release().catch(()=>{}); return; }
  if (!('wakeLock' in navigator) || wakeLock && !wakeLock.released || wakePending) return;
  wakePending = true;
  try {
    wakeLock = await navigator.wakeLock.request('screen');
    if (document.hidden || page!=='game' || game?.status!=='live') await wakeLock.release();
  } catch { /* Screen wake locks are optional on the current device. */ }
  finally { wakePending = false; }
}
function route() {
  board?.destroy(); board = undefined; game = undefined; gameId=''; pending = false; localKungColor='W'; analysisColor=undefined; ++requested; clearTimeout(clockJob);
  const match = location.pathname.match(/^\/(?:game|games)\/([a-z\d_-]+)\/?$/i);
  if (match) { page='game'; gameId=match[1]; main.innerHTML='<div class="loading" role="status">Opening table...</div>'; void accountReady.then(() => fetchGame(true)); }
  else if (/^\/(lobby|archive)\/?$/.test(location.pathname)) { page=location.pathname.split('/')[1] as Page; renderList(true); }
  else { page='play'; timeline=sandbox; shell(); }
  updateHeader(); void adjustWake();
}
function navigate(to: string) {
  if (location.pathname !== to) history.pushState(null,'',to);
  route(); window.scrollTo({top:0});
}
$('#appearance-button').innerHTML = icon('sliders',17);
$('#appearance-button').onclick = appearance;
$('#account-button').onclick = account;
$('#shortcut-button').onclick = help;
document.addEventListener('click',event=>{
  const target = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>('[data-link], [data-nav], .brand') : null;
  if (!target || event.defaultPrevented || event.button!==0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || target.origin!==location.origin) return;
  event.preventDefault(); navigate(target.pathname);
});
window.addEventListener('popstate',route);
document.addEventListener('visibilitychange',()=>{ void adjustWake(); if (!document.hidden) refresh(); });
document.addEventListener('keydown',event=>{
  if (!board || dialog.open || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || (event.target instanceof Element && event.target.closest('input,select,textarea,[contenteditable]'))) return;
  const delta: Record<string,number> = {ArrowLeft:-1,ArrowRight:1,Home:-Infinity,End:Infinity};
  if (Object.hasOwn(delta,event.key)) { event.preventDefault(); selectPosition(timeline.cursor+delta[event.key]); }
});
const initialAccount = fetchBootstrap();
accountReady = initialAccount;
route();
void initialAccount.then(() => {
  const events = new EventSource('/api/events'); events.addEventListener('update',refresh); events.onopen=refresh; events.onerror=refresh;
  setInterval(refresh,2000);
});