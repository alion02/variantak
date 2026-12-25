// Run from any directory, Node 22.13+, with dependencies already installed (no downloads).
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromiumPath, launch } from './bench/chromium.mjs';

const { values: args } = parseArgs({
  options: {
    ref: { type: 'string' },
    runs: { type: 'string', default: '1' },
    fog: { type: 'boolean' },
    limited: { type: 'boolean' },
    against: { type: 'string' },
    help: { type: 'boolean' },
  },
});
if (args.help) {
  console.log(`Usage: node scripts/bench-kungfu.mjs [--ref HEAD] [--runs 3] [--fog] [--limited] [--against before.json]

Without --ref, copy/build the current app and build files, including uncommitted changes.
With --ref, archive/build exactly that git revision. Requires Node 22.13+, git, tar,
installed project dev dependencies, and local Chrome/Chromium/Edge (BENCH_CHROME
can point to the executable). Binds only to 127.0.0.1. Uses the reserved
PASEO_PORT3 when set, otherwise BENCH_PORT or an OS-assigned free port.
Never uses a running app, existing store or browser profile. --limited emulates
80 ms latency and 10 Mbit/s in each direction for the browser, not the driver.
This tests sensitivity to transport delay and bandwidth, not a real tunnel.

JSON on stdout; --against compares medians to a previous report of the same
scenario (use same machine/browser, several runs, and avoid competing load).
Example:
  node scripts/bench-kungfu.mjs --ref HEAD --runs 3 > before.json
  node scripts/bench-kungfu.mjs --against before.json --runs 3 > after.json`);
  process.exit(0);
}
const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
// A reserved port is mandatory when supplied; never fall back on bind failure.
const reserved = process.env.PASEO_PORT3;
const rawPort = reserved ?? process.env.BENCH_PORT ?? '0';
const port = Number(rawPort);
assert(/^\d+$/.test(rawPort) && port < 65536 && (!reserved || port > 0), 'Invalid PASEO_PORT3 or BENCH_PORT');
const runs = Number(args.runs);
assert(Number.isInteger(runs) && runs >= 1 && runs <= 10, '--runs must be 1..10');
const stop = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => stop.abort(Error(`Interrupted by ${signal}`)));
const scenario = `kungfu-busy-9x9-v1${args.fog ? '-fog' : ''}${args.limited ? '-limited' : ''}`;
const against = args.against && JSON.parse(readFileSync(args.against, 'utf8'));
if (against) assert.equal(against.scenario, scenario, 'Cannot compare different workloads');
const binary = chromiumPath();
function git(...argv) {
  return execFileSync('git', argv, { cwd: root, maxBuffer: 32 << 20 });
}
async function stage(dir) {
  const sha = git('rev-parse', '--verify', '--end-of-options', `${args.ref ?? 'HEAD'}^{commit}`)
    .toString()
    .trim();
  const stageFiles = files => {
    if (args.ref !== undefined) {
      const archive = git('archive', '--format=tar', sha, '--', ...files);
      execFileSync('tar', ['-xf', '-'], { cwd: dir, input: archive });
    } else
      for (const file of files) {
        const target = join(dir, file);
        mkdirSync(dirname(target), { recursive: true });
        cpSync(join(root, file), target, { recursive: true });
      }
  };
  // Never copy data, .git, dist or an entire checkout.
  stageFiles(['src', 'public', 'tsconfig.json', 'package.json']);
  // Older benchmark refs predate the web build and serve public/ directly.
  const webBuild = !!JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).devDependencies?.vite;
  if (webBuild) {
    stageFiles(['vite.config.mjs', 'scripts/embed-font.mjs']);
    // Let the staged config and font script resolve the already-installed build dependencies.
    symlinkSync(
      join(root, 'node_modules'),
      join(dir, 'node_modules'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const { build } = await import('vite');
    await build({ configFile: join(dir, 'vite.config.mjs'), root: join(dir, 'public'), logLevel: 'warn' });
  }
  // Vite refs need only the server graph; older refs also serve the compiled browser modules.
  const project = join(dir, 'bench-tsconfig.json');
  writeFileSync(
    project,
    JSON.stringify(
      webBuild
        ? { extends: './tsconfig.json', files: ['src/server.ts'], include: [] }
        : { extends: './tsconfig.json', exclude: ['src/test'] },
    ),
    { flag: 'wx' },
  );
  execFileSync(
    process.execPath,
    [require.resolve('typescript/lib/tsc.js'), '-p', project, '--typeRoots', join(root, 'node_modules', '@types')],
    { cwd: dir, stdio: ['ignore', 2, 2] },
  );
  if (args.ref !== undefined) return sha;
  const hash = createHash('sha256');
  // Identify the actual build, not merely the last commit when benchmarking local edits.
  for (const sub of ['dist', 'public']) {
    const files = readdirSync(join(dir, sub), { recursive: true, withFileTypes: true })
      .filter(f => f.isFile() && !f.name.endsWith('.map'))
      .map(f => join(f.parentPath ?? f.path, f.name))
      .sort();
    for (const path of files) hash.update(relative(dir, path).replaceAll('\\', '/') + '\0').update(readFileSync(path));
  }
  return `worktree@${sha}/build:${hash.digest('hex').slice(0, 16)}`;
}
const round = n => Math.round(n * 100) / 100;
function percentile(samples, p) {
  assert(samples.length, 'Missing benchmark samples');
  return [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * p) - 1];
}
const p95 = samples => round(percentile(samples, 0.95));
const sleep = ms => delay(ms, undefined, { signal: stop.signal });
const until = async time => {
  if (time > performance.now()) await sleep(time - performance.now());
};
async function waitFor(predicate, what) {
  const end = performance.now() + 12000;
  do {
    if (await predicate()) return;
    await sleep(40);
  } while (performance.now() < end);
  throw Error(`Timed out waiting for ${what}`);
}
function browserAccount(origin) {
  let cookie;
  return {
    get cookie() {
      return cookie;
    },
    async request(path, payload) {
      const res = await fetch(origin + path, {
        redirect: 'error',
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(15000)]),
        headers: { ...(cookie && { Cookie: cookie }), ...(payload && { 'Content-Type': 'application/json' }) },
        ...(payload && { method: 'POST', body: JSON.stringify(payload) }),
      });
      cookie = res.headers.get('set-cookie')?.split(';')[0] ?? cookie;
      const body = await res.json();
      assert(res.ok, `Benchmark API ${res.status}: ${body.error}`);
      return body;
    },
  };
}
// Independent rows. Alternate owners so both seats launch. 72 occupied squares, 126 flats.
// Each end stack can shuttle whole or spread three stones across three squares.
function owner(y, east = false) {
  return (y % 2 === 0) !== east ? 'W' : 'B';
}
function settings() {
  const rows = Array.from({ length: 9 }, (_, y) => {
    const a = owner(y) === 'W' ? '1' : '2',
      b = a === '1' ? '2' : '1';
    return [a.repeat(3), b, a + b, a, 'x', b, b + a, a, b.repeat(3)].join(',');
  }).reverse();
  const side = { base: 0, stones: 100, road: 'off', fill: false, flatOut: false, fog: !!args.fog };
  return {
    size: 9,
    order: 'kung-fu',
    opening: 'none',
    sides: { W: side, B: side },
    placementMs: 350,
    movementMs: 180,
    travelMs: 160,
    tps: rows.join('/') + ' 1 1',
  };
}
function spread(y, wave) {
  const x = [0, 1, 0, 8][wave],
    dx = x === 0 ? 1 : -1;
  const drops = Array.from({ length: wave < 2 ? 1 : 3 }, (_, i) => ({
    at: { x: x + (i + 1) * dx, y },
    count: wave < 2 ? 3 : 1,
  }));
  return { type: 'spread', from: { x, y }, drops };
}

async function workload(origin, page, measureServer) {
  const accounts = { W: browserAccount(origin), B: browserAccount(origin) };
  const { id } = await accounts.W.request('/api/games', { settings: settings(), color: 'W' });
  assert.match(id, /^[a-zA-Z0-9_-]{24}$/);
  const room = `/api/games/${id}`;
  await accounts.B.request(`${room}/join`, {});
  const view = () => accounts.W.request(room);
  const initial = await view();
  await sleep(Math.max(0, initial.runtime.startAt - initial.now + 10));
  const post = (y, wave) => accounts[owner(y, wave === 3)].request(`${room}/action`, { action: spread(y, wave) });
  // Seed a real history via HTTP, not a persistence-format-dependent fixture. Exclude from metrics.
  for (let i = 0; i < 4; i++) {
    await Promise.all(Array.from({ length: 9 }, (_, y) => post(y, i % 2)));
    await sleep(365); // travel + movement cooldown, including on the reverse leg
  }
  const seed = await view();
  assert.equal(seed.state.ply, 36, 'Warmup did not settle');
  assert.equal(seed.status, 'live');

  await page.send('Network.enable');
  if (args.limited)
    await page.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 80,
      downloadThroughput: 1_250_000,
      uploadThroughput: 1_250_000,
    });
  await page.send('Performance.enable');
  const [name, value] = accounts.W.cookie.split('=');
  assert((await page.send('Network.setCookie', { name, value, url: origin, httpOnly: true })).success);
  await page.send('Page.navigate', { url: `${origin}/game/${id}` });
  await waitFor(
    () =>
      page.evaluate(
        `document.querySelectorAll('.tak-square').length === 81 && !!document.querySelector('#link-dot.online')`,
      ),
    'board and SSE',
  );
  await sleep(400); // drain startup requests before sampling; no reload between actions

  const perf = async () =>
    Object.fromEntries((await page.send('Performance.getMetrics')).metrics.map(m => [m.name, m.value]));
  const perfStart = await perf();
  await page.evaluate(`performance.setResourceTimingBufferSize(4096); performance.clearResourceTimings();
    window.benchFrames = []; window.benchRunning = true; let priorFrame;
    requestAnimationFrame(function frame(t) { if (!window.benchRunning) return;
      if (priorFrame !== undefined) window.benchFrames.push(t-priorFrame); priorFrame=t; requestAnimationFrame(frame); });`);
  let sseMessages = 0,
    sseDataBytes = 0;
  page.onEvent((method, params) => {
    if (method === 'Network.eventSourceMessageReceived') {
      sseMessages++;
      sseDataBytes += Buffer.byteLength(params.data);
    }
  });
  const posts = [],
    confirmations = [],
    late = [];
  await measureServer('start');
  const start = performance.now();
  for (let wave = 0; wave < 4; wave++) {
    const waveAt = start + 1050 * wave;
    await Promise.all([
      ...Array.from({ length: 9 }, async (_, y) => {
        const due = waveAt + y * 35;
        await until(due);
        const t = performance.now();
        late.push(t - due);
        await post(y, wave);
        posts.push(performance.now() - t);
      }),
      (async () => {
        await until(waveAt + 115);
        // Activate the real board button; confirm via the authoritative rendered stack,
        // not POST acknowledgement or the premove ghost. This is a frame, not physical paint.
        confirmations.push(
          await page.evaluate(`(async () => {
          const cell = () => document.querySelector('[data-key="4,${wave}"]');
          const t = performance.now(); cell().click();
          do { await new Promise(requestAnimationFrame); if (cell()?.getAttribute('aria-label')?.endsWith('White flat')) return performance.now()-t;
          } while (performance.now()-t < 10000); throw Error('Placement never rendered'); })()`),
        );
      })(),
    ]);
  }
  await until(start + 4200);
  const elapsedMs = performance.now() - start;
  const server = await measureServer('stop');
  const perfEnd = await perf();
  page.onEvent(() => {});
  const { frames, resources } = await page.evaluate(`(() => { window.benchRunning = false; return {
    frames: window.benchFrames, resources: performance.getEntriesByType('resource').map(e => ({
      path: new URL(e.name).pathname, delta: new URL(e.name).searchParams.has('historyFrom'),
      bytes: e.encodedBodySize, ms: e.duration })) }; })()`);
  const rooms = resources.filter(r => r.path === room),
    boot = resources.filter(r => r.path === '/api/bootstrap');
  const api = resources.filter(r => r.path.startsWith('/api/'));
  const bytes = list => list.reduce((sum, r) => sum + r.bytes, 0);
  assert(api.filter(r => r.path === room + '/action').length === 4, 'Expected four real client submissions');
  // Verify every submitted action actually landed, outside the measurement window.
  const final = await view();
  assert.equal(final.state.ply, 76);
  assert.equal(final.status, 'live');
  for (let y = 0; y < 4; y++) assert.equal(final.state.board[`4,${y}`]?.at(-1)?.color, 'W');
  assert.equal(final.runtime.flights.length, 0);
  if (!args.fog) assert.equal(final.history.length, 185);
  // A client which fails to update after flights land must not look faster.
  const expected = Array.from({ length: 81 }, (_, i) => {
    const key = `${i % 9},${Math.floor(i / 9)}`;
    const stack = final.state.board[key];
    const top = stack?.at(-1);
    const desc =
      final.visible && !final.visible.includes(key)
        ? 'hidden'
        : !top
          ? 'empty'
          : `${stack.length > 1 ? `${stack.length} stones, top: ` : ''}${top.color === 'W' ? 'White' : 'Black'} flat`;
    return [key, desc];
  });
  await waitFor(
    () =>
      page.evaluate(`${JSON.stringify(expected)}.every(([k,desc]) =>
    document.querySelector('[data-key="'+k+'"]')?.getAttribute('aria-label')?.endsWith(', '+desc))`),
    'client to match the settled position',
  );
  confirmations.sort((a, b) => a - b);
  return {
    elapsedMs: round(elapsedMs),
    driverLatenessP95Ms: p95(late),
    driverPostP95Ms: p95(posts),
    clickToConfirmedFrameMedianMs: round((confirmations[1] + confirmations[2]) / 2),
    clickToConfirmedFrameMaxMs: round(Math.max(...confirmations)),
    roomGets: rooms.length,
    deltaRoomGets: rooms.filter(r => r.delta).length,
    bootstrapGets: boot.length,
    roomBodyBytes: bytes(rooms),
    roomGetP95Ms: rooms.length ? p95(rooms.map(r => r.ms)) : 0,
    sseMessages,
    sseDataBytes,
    clientApiAndSseBodyBytes: bytes(api) + sseDataBytes,
    rendererTaskMs: round(1000 * (perfEnd.TaskDuration - perfStart.TaskDuration)),
    frameGapP95Ms: p95(frames),
    frameGapsOver32Ms: frames.filter(ms => ms > 32).length,
    ...Object.fromEntries(Object.entries(server).map(([k, v]) => [k, round(v)])),
    finalHistoryEntries: final.history.length,
  };
}

async function trial(dir, run) {
  const data = join(dir, `data-${run}`),
    profile = join(dir, `chrome-${run}`);
  const child = fork(new URL('./bench/server.mjs', import.meta.url), [], {
    cwd: dir,
    execArgv: [],
    env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: data },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const closed = once(child, 'close');
  let browser;
  async function ipc(command) {
    const stop = new AbortController();
    const timeout = setTimeout(() => stop.abort(), 15000);
    try {
      const reply = Promise.race([
        once(child, 'message', { signal: stop.signal }).then(([m]) => m),
        once(child, 'exit', { signal: stop.signal }).then(([code]) => {
          throw Error(`Benchmark server exited (${code})`);
        }),
      ]);
      if (command) child.send(command);
      return await reply;
    } finally {
      stop.abort();
      clearTimeout(timeout);
    }
  }
  try {
    // Never probe an occupied port. The child reports its actual listener only after binding.
    const { port: bound } = await ipc();
    assert(Number.isInteger(bound) && bound > 0 && bound < 65536 && (port === 0 || bound === port));
    const origin = `http://127.0.0.1:${bound}`;
    browser = launch(binary, profile);
    const { product } = await browser.call('Browser.getVersion');
    const metrics = await workload(origin, await browser.page(), ipc);
    return { product, metrics };
  } finally {
    try {
      await browser?.close();
    } finally {
      child.kill();
      await closed;
    }
  }
}

const dir = mkdtempSync(join(tmpdir(), 'variantak-kungfu-bench-'));
try {
  const revision = await stage(dir);
  const samples = [];
  let browser;
  for (let i = 0; i < runs; i++) {
    console.error(`Running ${scenario}, ${revision.slice(0, 20)}, ${i + 1}/${runs}`);
    const { product, metrics } = await trial(dir, i);
    browser = product;
    samples.push(metrics);
  }
  function median(values) {
    const sorted = values.toSorted((a, b) => a - b);
    return round((sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2);
  }
  const medians = Object.fromEntries(Object.keys(samples[0]).map(k => [k, median(samples.map(s => s[k]))]));
  const changePct =
    against &&
    Object.fromEntries(
      Object.entries(medians).map(([k, v]) => [
        k,
        against.medians[k] ? round(100 * (v / against.medians[k] - 1)) : null,
      ]),
    );
  console.log(
    JSON.stringify(
      {
        scenario,
        revision,
        node: process.version,
        platform: `${process.platform}/${process.arch}`,
        browser,
        samples,
        medians,
        ...(against && { against: against.revision, changePct }),
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 });
}
