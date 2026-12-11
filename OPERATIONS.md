# Variantak operations

The application is a single Node process. It stores data in `data/store.sqlite`, or in `DATA_DIR` if set. On first start it imports an existing `store.json` once, leaving that file unchanged. Use SQLite's online backup API (e.g. `sqlite3 data/store.sqlite ".backup backup.sqlite"`) or stop the server before copying the data directory. Don't copy just the live `.sqlite` file: committed changes can still be in the WAL. Store files and backups contain session tokens; do not publish them.

Finished-game history is stored as compressed patches against the previous entry, with a complete snapshot every 64 entries so one position can still be forked without replaying the whole game. Since every committed move once carried a full board, kung-fu replays (one entry per drop) were the largest part of the store; the encoded records keep all positions, actions, clocks, flights and timestamps while typically using a fraction of the space. On the first start after upgrading, plain-JSON history rows are rewritten in place and SQLite runs `VACUUM` once to return their old pages to the filesystem. Back up the data directory before the first upgraded start; the rewrite is lossless and idempotent, but `VACUUM` temporarily needs free disk space comparable to the store.

HTTPS should terminate at the tunnel. The application relies on the forwarded HTTPS protocol to issue a Secure cookie, and the request Host should remain the public hostname so same-origin form/API requests pass validation. The `/api/events` response must not be cached or buffered; an event names the rooms that changed so an open table fetches its room immediately, and the browser also reconnects and periodically refreshes. Kung-fu runs on the server clock: room responses carry the server time and the browser animates countdowns, cooldowns and flights on its estimate of that clock, so a wrong device clock does not desynchronize play.

The archive keeps authoritative game positions. The browser's analysis branches are deliberately local and do not modify the archive. For Simultak, the archive records the two actions together at the resolved position (or unchanged on a clash); branch exploration in Simultak and Kung-fu applies individual legal moves rather than simulating a secret round or real-time opponent. If two compatible Simultak actions both move the single duck to different squares, White's duck placement takes precedence. In fog rooms unrevealed player pieces, hidden opponent flight segments and the duck are not sent while the game is live: a player sees the duck only on a square they can see or where they put it themselves, and placing onto an unseen duck is a blind probe like one onto a hidden stack. History hides where an unseen duck went. Reserve counts are not sent either: the browser derives the viewer's own from the placements it knows about, so only the opponent's stays a guess, and any count the viewer cannot know — including the flat totals of the side that is not its seat — is printed with a question mark. A placement into an empty reserve is still accepted and wastes the turn, like any other blind probe. Fog only ever covers a fogged player's own view: spectators are sent the whole board, history and counts, so a fog room that should stay blind to its players needs **Review** or **Private** visibility.

Browser routes are `/` (lobby), `/new`, `/history`, `/sandbox`, `/settings` and `/game/:id`; every one of them serves the same `index.html`, so a proxy only has to forward to the listener. Each account stores its board preferences, presets and its latest **New** page setup in `data/store.sqlite`. In Kung-fu the swap opening is tracked per player in the game state (`swap`), because there is no turn count to derive it from; a position loaded from TPS at move 1 with Black to play leaves only Black owing the swapped flat.

## Diagnosing kung-fu lag

One spread can produce several updates: queue, takeoff, intermediate drops and landing. Previously each update could download the room's *entire replay*, including old boards and all visible hands in flight at each frame. This cost grew with both game length and activity, even on loopback. Room-only events now wake only the displayed table, not every tab's lobby read. Room reads are serialized and still return the authoritative current position and timers. After the first read, a kung-fu client requests only the missing **viewer-visible** replay suffix (`historyKey`, `historyFrom`). A changed role, newly revealed archive, server restart or invalid cursor gets a full snapshot instead. Old clients can still fetch the full room. No client predicts moves. Opening a long replay still costs one full download; the optimization is for subsequent reads, not a cap on archive size.

Live spread animation targets the median delivery lag of the last five fresh visible updates (event timestamp to parsed room reply), with no minimum buffer and a 250 ms cap. Only the moving hand uses this trailing clock. Confirmed drops, placements, new legs and premoves are displayed as soon as received; input, clocks, cooldowns and replay timestamps are unchanged. With steady delivery the hand reaches a square just as its update arrives. An unusually early update can cut a leg short, and an unusually late one can still leave a pause. The client never waits to show a known drop or guesses whether a spread will continue.

### Reproduce on loopback

`pnpm bench:kungfu --help` describes the isolated, real-browser workload. It starts its own Node process, temporary store and fresh Chromium profile. It exercises a populated 9x9 with concurrent multi-leg spreads, checks that moves actually reached the displayed board, and reports room traffic, Node CPU/event-loop delay, renderer work and input-to-confirmed-frame latency. With project dependencies installed and Chrome/Chromium/Edge available (`BENCH_CHROME` can point to the executable):

```sh
# d6f0baf is the pre-optimization revision. Run the same driver against both builds.
node scripts/bench-kungfu.mjs --ref d6f0baf --runs 3 > before.json
node scripts/bench-kungfu.mjs --runs 3 --against before.json > after.json
```

Example results from the replay-transfer optimization (before the SQLite migration) on Windows x64, Node 22.17, Chrome 138, unthrottled loopback: medians of three 4.2-second measurement windows per build. Each window starts after a 36-move warmup, adds 36 spreads and four browser placements, and ends with 185 replay entries. The benchmark verifies every action and the displayed final position.

| Per window | Before → after, no fog | Before → after, fog |
| --- | ---: | ---: |
| Room response bodies (MB, decimal) | 41.77 → 1.26 | 33.94 → 1.25 |
| Room GET duration (p95) | 17.5 → 2.7 ms | 77.3 → 3.3 ms |
| Placement click to confirmed board frame (median) | 65.5 → 26.7 ms | 86.0 → 34.4 ms |
| Node process CPU time | 1,266 → 313 ms | 2,328 → 250 ms |

The smaller replies let the browser consume **more** current snapshots (75 → 121 GETs without fog) while transferring about 97% fewer room bytes. The browser also keeps unchanged squares rather than rebuilding the grid and only animates active cooldowns/flights. On the server, idle reads no longer rescan the archive for due events. SQLite now commits the changed room and new replay frames before notifying clients or acknowledging a move; earlier frames are not re-encoded.

Use `--fog` on **both** runs to compare masked views, or `--limited` on both to simulate 80 ms latency and 10 Mbit/s at the browser (not at the load driver). With `--limited` and no fog, the same move workload gave **874 → 210 ms** median click-to-confirmed-frame time across three runs per build. That remaining delay, compared with 27 ms on loopback, demonstrates sensitivity to the network even after the replay fix.

Run sequentially on the same idle machine. The recorded pre-change loopback summaries are in `scripts/bench/baseline*.json`. These are comparisons, not performance thresholds: neither loopback nor browser network emulation measures a production tunnel, another device's GPU or production storage.

### Direct origin vs tunnel

1. Use a disposable **staging** room. On the same browser/device, watch comparable play first via the loopback origin on the host and then via the tunnel. Use the same seat or spectator role and fog settings. Exclude the initial full load; compare several busy intervals. Don't expose the origin publicly for this test.
2. In DevTools **Network**, inspect `/api/events`' EventStream and the subsequent room GETs. Expect individual events during staggered moves, one room read in flight, and small `historyFrom` replies. If room reads happen only on the two-second safety poll, or events arrive in bursts **only through the tunnel**, check stream buffering, caching, compression and disconnects along that path. Simultaneous arrivals at the same game timestamp legitimately batch at the origin.
3. Compare **Timing**, body sizes and the `Server-Timing: app;dur=…` response header for room GETs and action POSTs. `app` is milliseconds from Node entering the request handler through JSON serialization, including body reads, any due ticks and synchronous saves. It excludes time queued before the handler, socket delivery, browser parsing and rendering. Small `app` with a large total through the tunnel points to transport/queueing, not necessarily Cloudflare itself. High `app` locally too warrants checking CPU, storage latency and the number of due game events.
4. Record a browser **Performance** trace with the tab visible. Check scripting, layout/paint and long frames after replies arrive. Smooth animation with late jumps to authoritative positions is different from dropped frames while positions arrive promptly. Latency still matters: notification and room fetch are two separate trips, and outgoing inputs are submitted in order.

`/api/ping` is an uncached, session-free HTTP round trip; it does not measure SSE delivery or the opponent's connection. **Extended network statistics** shows the last 12 probes (average and jitter from successful samples, plus failures), the latest successful room GET including JSON parsing, the server's `app` time for that GET, and the latest acknowledged move from this tab. Move timing starts when the action is sent, not when it is queued in the browser; it does not measure when the board renders or when a kung-fu move lands.

Share aggregate timings, counts and sizes rather than cookies, a HAR with response bodies, or store files.
