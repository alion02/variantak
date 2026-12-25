# Performance

## Network statistics

`/api/ping` is an uncached, session-free HTTP round trip; it does not measure SSE delivery or the opponent's connection. **Extended network statistics** shows the last 12 probes (average and jitter from successful samples, plus failures), the latest successful room GET including JSON parsing, the server's `app` time for that GET, and the latest acknowledged move from this tab. Move timing starts when the action is sent, not when it is queued in the browser; it does not measure when the board renders or when a kung-fu move lands.

## Diagnosing kung-fu lag

One spread can produce several updates: queue, takeoff, intermediate drops and landing. Previously each update could download the room's *entire replay*, including old boards and all visible hands in flight at each frame. This cost grew with both game length and activity, even on loopback. Clients now read only the missing replay suffix (see [live updates](architecture.md#live-updates)). Opening a long replay still costs one full download; the optimization is for subsequent reads, not a cap on archive size.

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

The smaller replies let the browser consume **more** current snapshots (75 → 121 GETs without fog) while transferring about 97% fewer room bytes. The browser also keeps unchanged squares rather than rebuilding the grid and only animates active cooldowns/flights. On the server, idle reads no longer rescan the archive for due events.

Use `--fog` on **both** runs to compare masked views, or `--limited` on both to simulate 80 ms latency and 10 Mbit/s at the browser (not at the load driver). With `--limited` and no fog, the same move workload gave **874 → 210 ms** median click-to-confirmed-frame time across three runs per build. That remaining delay, compared with 27 ms on loopback, demonstrates sensitivity to the network even after the replay fix.

Run sequentially on the same idle machine. The recorded pre-change loopback summaries are in `scripts/bench/baseline*.json`. These are comparisons, not performance thresholds: neither loopback nor browser network emulation measures a production tunnel, another device's GPU or production storage.

### Direct origin vs tunnel

1. Use a disposable **staging** room. On the same browser/device, watch comparable play first via the loopback origin on the host and then via the tunnel. Use the same seat or spectator role and fog settings. Exclude the initial full load; compare several busy intervals. Don't expose the origin publicly for this test.
2. In DevTools **Network**, inspect `/api/events`' EventStream and the subsequent room GETs. Expect individual events during staggered moves, one room read in flight, and small `historyFrom` replies. If room reads happen only on the two-second safety poll, or events arrive in bursts **only through the tunnel**, check stream buffering, caching, compression and disconnects along that path. Simultaneous arrivals at the same game timestamp legitimately batch at the origin.
3. Compare **Timing**, body sizes and the `Server-Timing: app;dur=…` response header for room GETs and action POSTs. `app` is milliseconds from Node entering the request handler through JSON serialization, including body reads, any due ticks and synchronous saves. It excludes time queued before the handler, socket delivery, browser parsing and rendering. Small `app` with a large total through the tunnel points to transport/queueing, not necessarily Cloudflare itself. High `app` locally too warrants checking CPU, storage latency and the number of due game events.
4. Record a browser **Performance** trace with the tab visible. Check scripting, layout/paint and long frames after replies arrive. Smooth animation with late jumps to authoritative positions is different from dropped frames while positions arrive promptly. Latency still matters: notification and room fetch are two separate trips, and outgoing inputs are submitted in order.

Share aggregate timings, counts and sizes rather than cookies, a HAR with response bodies, or store files.
