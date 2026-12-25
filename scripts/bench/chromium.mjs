// Minimal Chromium DevTools pipe client. No debugger TCP port, profile reuse or downloads.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

export function chromiumPath() {
  if (process.env.BENCH_CHROME) return process.env.BENCH_CHROME;
  const dirs = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)']].filter(Boolean);
  const binary = [
    ...dirs.map(d => join(d, 'Google/Chrome/Application/chrome.exe')),
    ...dirs.map(d => join(d, 'Microsoft/Edge/Application/msedge.exe')),
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find(existsSync);
  if (!binary) throw Error('Set BENCH_CHROME to an installed Chrome/Chromium/Edge executable');
  return binary;
}

export function launch(binary, profile) {
  const child = spawn(
    binary,
    [
      '--headless',
      '--remote-debugging-pipe',
      `--user-data-dir=${profile}`,
      '--window-size=1200,900',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      '--disable-extensions',
      '--disable-component-update',
      '--disable-sync',
      '--disable-breakpad',
      '--no-proxy-server',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
      'about:blank',
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
  );
  const pending = new Map();
  let id = 0,
    buffer = '',
    onEvent;
  const closed = new Promise(done => child.once('close', done));
  function fail(error) {
    for (const task of pending.values()) task.reject(error);
    pending.clear();
  }
  child.once('error', fail);
  child.once('exit', code => fail(Error(`Chromium exited (${code})`)));
  const [, , , input, output] = child.stdio;
  input.on('error', fail);
  output.setEncoding('utf8');
  output.on('data', data => {
    buffer += data;
    for (let end; (end = buffer.indexOf('\0')) !== -1; ) {
      const msg = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (!msg.id) {
        onEvent?.(msg);
        continue;
      }
      const task = pending.get(msg.id);
      if (!task) continue;
      if (msg.error) task.reject(Error(msg.error.message));
      else task.resolve(msg.result);
    }
  });
  function call(method, params = {}, sessionId) {
    const key = ++id;
    const request = Promise.withResolvers();
    const timer = setTimeout(() => request.reject(Error(`${method} timed out`)), 15000);
    pending.set(key, request);
    input.write(JSON.stringify({ id: key, method, params, sessionId }) + '\0');
    return request.promise.finally(() => {
      clearTimeout(timer);
      pending.delete(key);
    });
  }
  async function page() {
    const { targetInfos } = await call('Target.getTargets');
    const targetId = targetInfos.find(t => t.type === 'page')?.targetId;
    if (!targetId) throw Error('Chromium did not open a benchmark tab');
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params) => call(method, params, sessionId);
    return {
      send,
      onEvent(listener) {
        onEvent = msg => {
          if (msg.sessionId === sessionId) listener(msg.method, msg.params);
        };
      },
      async evaluate(expression) {
        const res = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
        if (res.exceptionDetails) throw Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
        return res.result.value;
      },
    };
  }
  async function close() {
    if (child.exitCode === null && !child.signalCode && child.pid) {
      await call('Browser.close').catch(() => {});
      if (!(await Promise.race([closed.then(() => true), sleep(2500, false, { ref: false })]))) child.kill();
    }
    await closed;
  }
  return { call, page, close };
}
