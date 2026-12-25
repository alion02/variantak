import assert from 'node:assert/strict';
import { appendFile, cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

test('embed artwork versions change when the rules renderer changes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'variantak-artwork-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const release = join(dir, 'release');
  await cp(fileURLToPath(new URL('../', import.meta.url)), release, { recursive: true });
  const entry = pathToFileURL(join(release, 'server.js')).href;
  let revision = 0;

  async function imageVersion() {
    const { createApp } = (await import(`${entry}?revision=${++revision}`)) as typeof import('../server.js');
    const server = createApp(join(dir, 'store.sqlite'));
    await new Promise<void>((done, fail) => server.listen(0, '127.0.0.1', done).once('error', fail));
    try {
      const address = server.address();
      assert(address && typeof address !== 'string');
      const response = await fetch(`http://127.0.0.1:${address.port}/`);
      assert.equal(response.status, 200);
      const html = await response.text();
      const image = /"og:image" content="([^"]+)"/.exec(html)?.[1];
      assert.ok(image, 'Expected an og:image URL');
      const url = new URL(image);
      return url.pathname + url.search;
    } finally {
      await new Promise<void>((done, fail) => server.close(error => (error ? fail(error) : done())));
    }
  }

  const before = await imageVersion();
  assert.match(before, /\/embed\.png\?v=/);
  await appendFile(join(release, 'rules.js'), '\n// Artwork cache invalidation test.\n');
  assert.notEqual(await imageVersion(), before);
});
