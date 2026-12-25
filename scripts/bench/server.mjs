// Isolated server process for bench-kungfu.mjs. No default store or port.
import { mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const dir = process.cwd(),
  data = process.env.DATA_DIR;
if (
  !process.send ||
  !data ||
  !process.env.PORT ||
  realpathSync(dirname(dir)) !== realpathSync(tmpdir()) ||
  !basename(dir).startsWith('variantak-kungfu-bench-') ||
  realpathSync(dirname(data)) !== realpathSync(dir) ||
  !/^data-\d+$/.test(basename(data))
) {
  throw Error('Start via bench-kungfu.mjs');
}
mkdirSync(data, { mode: 0o700 }); // Fail closed if even this private per-run directory already exists.
const { createApp } = await import(pathToFileURL(resolve('dist/server.js')));
const server = createApp(join(data, 'store.json'));
const lag = monitorEventLoopDelay({ resolution: 10 });
let cpu;
process.on('disconnect', () => process.exit());
process.on('message', message => {
  if (message === 'start') {
    cpu = process.cpuUsage();
    lag.enable();
    lag.reset();
    process.send({ ok: true });
  } else if (message === 'stop') {
    const { user, system } = process.cpuUsage(cpu);
    lag.disable();
    process.send({ serverCpuMs: (user + system) / 1000, serverLoopMaxMs: lag.max / 1e6 });
  }
});
server.listen(Number(process.env.PORT), '127.0.0.1', () => process.send({ port: server.address().port }));
