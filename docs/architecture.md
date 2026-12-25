# Architecture

A small, framework-free TypeScript codebase: a Node server with built-in SQLite and a browser client built with Vite. There are no runtime dependencies.

## Source layout

| Path | Contents |
| --- | --- |
| `src/rules.ts` | Shared rules, move validation, TPS, roads and fog visibility. |
| `src/server.ts` | HTTP endpoints, accounts, lobbies, game authority, events and per-view visibility. |
| `src/store.ts` | SQLite persistence and history encoding. |
| `src/kungfu.ts` | Real-time turn order: timers, flights, cooldowns. |
| `src/embed.ts`, `src/board-image.ts` | Titles, descriptions and board pictures for link embeds. |
| `src/font.ts` | Text renderer for the embed PNGs. |
| `src/client.ts` | Browser pages. |
| `src/create.ts` | Game setup form. |
| `src/board.ts`, `src/themes.ts` | Board rendering and input, board themes. |
| `src/timeline.ts` | Review and analysis branches. |
| `src/clock.ts` | Server clock estimate and clock display. |
| `src/network.ts` | Ping probes and network statistics. |
| `src/refresh.ts` | Incremental room reads. |
| `src/rule-help.ts` | Help text for game options. |
| `src/ui.ts` | Icons and small DOM/HTML helpers. |
| `src/test/` | Tests for Node's test runner. |
| `public/index.html`, `public/*.css`, `vite.config.mjs` | Browser entry, styles and build. |
| `scripts/embed-font.mjs` | Build step: turns the bundled web fonts into outlines for `src/font.ts`, using fontkit. |
| `scripts/bench-kungfu.mjs`, `scripts/bench/` | [Kung-fu benchmark](performance.md). |

The build pipeline and release layout are described in [operations](operations.md#deploy).

## Live updates

The server is authoritative; no client predicts moves. An `/api/events` event names the rooms that changed so an open table fetches its room immediately, and the browser also reconnects and periodically refreshes. Room-only events wake only the displayed table, not every tab's lobby read.

Kung-fu runs on the server clock: room responses carry the server time and the browser animates countdowns, cooldowns and flights on its estimate of that clock, so a wrong device clock does not desynchronize play.

Room reads are serialized and always return the authoritative current position and timers. After the first read, a kung-fu client requests only the missing **viewer-visible** replay suffix (`historyKey`, `historyFrom`). A changed role, newly revealed archive, server restart or invalid cursor gets a full snapshot instead. Old clients can still fetch the full room. [Performance](performance.md) explains why.

What a fogged client is sent is covered in [variant conventions](rules.md#fog-of-war).

## Storage

Finished-game history is stored as compressed patches against the previous entry, with a complete snapshot every 64 entries so one position can still be forked without replaying the whole game. Since every committed move once carried a full board, kung-fu replays (one entry per drop) were the largest part of the store; the encoded records keep all positions, actions, clocks, flights and timestamps while typically using a fraction of the space.

SQLite commits the changed room and new replay frames before notifying clients or acknowledging a move; earlier frames are not re-encoded.

Each account stores its board preferences, presets and its latest **New** page setup in `data/store.sqlite`.

## Link embeds

The server fills in each page's title, description and link embed tags for sites like Discord. A game link shows the players, the rules and a picture of the board, drawn on request at `/embed/:id.png` (`/embed.png` for every other page). The tags hold absolute addresses built from the request's Host and forwarded protocol.

- Only games that anyone may open are described; private games, named challenges and live **Review** games get the general embed.
- The picture is square and shows the whole position, players' names and clocks as a spectator sees them. **Fog is not hidden in it**, so linking a public fog game shows the whole board.
- Sites keep the embed they first fetched, so an old message shows the game as it was when linked.
- Reading a page or a picture never makes an account; only the page's own script, through `/api/`, does.

## Board themes

The board themes follow PTN-Ninja's color model. A local checkout of PTN-Ninja is not required to build or run Variantak.

## Font

The UI and link previews use **IBM Plex Mono** (400, 600 and 700). It keeps coordinates, move lists and clocks aligned without relying on a platform-specific font. The unmodified complete WOFF2 files in `public/fonts/` come from [`@ibm/plex-mono` 2.5.0](https://www.npmjs.com/package/@ibm/plex-mono/v/2.5.0), `fonts/complete/woff2/`. Copyright © 2017 IBM Corp. The [SIL Open Font License 1.1](../public/fonts/OFL.txt) permits commercial use and bundling; keep the license with the fonts. The build includes it alongside the hashed files. There are no third-party font requests.
