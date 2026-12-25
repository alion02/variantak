# Operations

The application is a single Node process (22.13+, for built-in SQLite). It serves both the static app and the JSON/event endpoints, so it only needs one listener.

## Deploy

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm start
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Listen address. |
| `PORT` | `7414` | Listen port. |
| `DATA_DIR` | `data/` | Writable directory for the store. |

Run one server process against the data directory.

If you host a modified version, point `SOURCE_URL` in `src/client.ts` (the **Source code** link in **Settings**) at your source, as the [AGPL](../LICENSE) requires.

`pnpm build` cleans `dist/`, bundles the browser with Vite, generates the embed font and compiles only the server dependency graph (`tsconfig.server.json`). `pnpm test` additionally compiles the browser modules and tests into the ignored `dist/` for Node's test runner, so run `pnpm build` again before deploying.

Deploy the complete `dist/` (including `manifest.json`, `assets/` and `embed-font.json`) as one release and restart Node. No `node_modules`, installed fonts or source tree are needed at runtime. The server loads the release at startup. An already open tab needs a reload to switch versions.

## Proxy and tunnel

- For Cloudflare Tunnel, point the tunnel's HTTP origin at the Node listener (e.g. `http://127.0.0.1:7414`) rather than exposing Node directly.
- HTTPS should terminate at the tunnel. The application relies on the forwarded HTTPS protocol to issue a Secure cookie, and the request Host should remain the public hostname so same-origin form/API requests pass validation. Link embed tags hold absolute addresses built from the same two values.
- The `/api/events` response must not be cached or buffered.
- Keep HTML and the legacy `/dist/client.js` redirect uncached; only hashed `/assets/` URLs are immutable for a year. If a proxy previously forced caching, purge old HTML and unversioned assets once and remove that override.
- Browser routes are `/` (lobby), `/new`, `/history`, `/sandbox`, `/settings` and `/game/:id`. Forward all requests to Node.
- Do not expose `dist/` as a static directory: it also contains server code. `public/` is build input, not a document root.

## Data and backups

Data is stored in `data/store.sqlite`, or in `DATA_DIR` if set. Keep the directory persistent across deploys and back it up.

- Use SQLite's online backup API (e.g. `sqlite3 data/store.sqlite ".backup backup.sqlite"`) or stop the server before copying the data directory. Don't copy just the live `.sqlite` file: committed changes can still be in the WAL.
- **Store files and backups contain session tokens; do not publish them.**

### Upgrading older stores

- On first start the server imports an existing `store.json` once, leaving that file unchanged.
- On the first start after upgrading from plain-JSON history rows, they are rewritten in place and SQLite runs `VACUUM` once to return their old pages to the filesystem. Back up the data directory before the first upgraded start; the rewrite is lossless and idempotent, but `VACUUM` temporarily needs free disk space comparable to the store.

The history format itself is described in [architecture](architecture.md#storage).

## Accounts

Account identity is a cookie, not a password. To use a second browser, generate a code in **Your account**, enter it in the other browser, then confirm on the original one. The cookie is reissued for another year on every authenticated request, so regular use keeps it alive; only the stored session token matters, and it does not expire server-side.
