# Variantak

Variantak is a small, framework-free Tak server and browser client. The top bar holds every page: **Lobby** (open and live games), **New** (the game setup), **History** (finished games), **Sandbox** (an in-browser practice table) and **Settings** (account, device sync and board visuals), followed by a tab for each of your running games. **New** creates a public room, a private challenge by exact display name, or a saved local game (choose **Local game**); it remembers every change to the setup on any device, and **Reset defaults** clears it. Until someone joins, **Remove** (in the lobby or the room) withdraws your open room. In a finished game, scrub to a position and make a move to create an analysis branch; choose **Main line** in the branch selector to return to the recorded game. The game sidebar also holds **Rules**, **Help** and **Link** (for online games); board display options live in **Settings**.

## Run

Requires Node 22.13+ (with built-in SQLite) and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm dev
pnpm test
```

For deployment, use `pnpm build` followed by `pnpm start`. The service serves both the static app and the JSON/event endpoints, so it only needs one listener. Set `HOST` and `PORT` on the server; for Cloudflare Tunnel point the tunnel's HTTP origin at this listener (e.g. `http://127.0.0.1:7414`) rather than exposing Node directly. Keep the server's persistent `data/` directory across deploys and back it up, or set `DATA_DIR` to a mounted writable directory. See [operations notes](OPERATIONS.md) for proxy behavior and variant conventions. Run one server process against the data directory. Account identity is a cookie, not a password: to use a second browser, generate a code in **Your account**, enter it in the other browser, then confirm on the original one. The cookie is reissued for another year on every authenticated request, so regular use keeps it alive; only the stored session token matters, and it does not expire server-side.

## Play

- From the latest position in a live turn-based game, **Undo** takes back the last move locally. Online, choose **Request undo**; the other player can accept or decline while the clocks keep running. A takeback restores the clock balances just before the move's increment. In Simultak, it takes back a complete round and clears any choices for the next one. Moves saved before undo support, live kung-fu moves, and finished game records cannot be taken back.
- **Undo** (or `Ctrl+Z` / `Cmd+Z`) also works at the tip of the sandbox or an analysis branch without changing a recorded game. The timeline arrows only change the position you are viewing.
- **Game visibility** controls who can see a game after it starts. **Full** (default) lets anyone use **Watch** in the lobby and review the finished game in **History**. **Review** hides the live game from everyone but the players and makes it public in **History** once it ends. **Private** keeps it visible only to the players, even after it ends. Open rooms are joinable by anyone unless they name an opponent; named challenges are visible only to the two players until accepted. Local games are always private. Existing online games and saved setups with **Allow spectators** turned off now use **Review**.
- With no piece selected, left-click an empty square to place a flat or your stack to pick it up. Right-click an empty square for an available capstone, otherwise a wall. To choose a piece for your next left-click, use **Next piece** (click the selected button again to clear it) or the reserves beside the board (click the stones for a flat, again for a wall, or the capstones for a capstone).
- With **Place on own stacks** set to anything but Off, select a piece and left-click a stack you control. The setting chooses which pieces may go there: **Any piece**, **Flat or cap**, or **Flat**. Any of them can cover a flat; only a capstone can cover a wall, flattening it. Nothing can cover a capstone.
- Click your stack to lift it, then left-click to drop one piece or right-click to drop the remainder. Hover a square and use `1`-`9` for a specific count, or backtick for a pickup or drop that leaves a friendly stone on top. While a stack is in hand, clicks and keys aim the same way in every variant: the hand's own square takes more stones, and any square along the row or column of a legal drop aims that drop (on a torus, round the seam too when that is the only way open). With the pointer off the board, the keys carry the spread on the way it last stepped. A click off those lines cancels the spread, and so does a click on the square the stack came from, unless stepping back onto it is a legal snak move. `Esc` cancels a pickup. The history controls also support Left/Right and Home/End.
- On the **New** page, tick **Configure per color** for asymmetric rules; the start TPS sits with the board and the kung-fu timing appears with that turn order. `D` is the duck in TPS. Simultak and kung-fu allow the **Swap** opening or **No swap**: with swap, each player's first placement is a flat of the opposing color.
- A void spread may leave the board by one square only. The ring of void squares appears around the board while a stack is in hand. Aiming stops at the void: a hole or an off-board square with no legal step beside it cancels the spread instead of being crossed.
- In kung-fu, a move made during a cooldown is queued and shown as an outlined ghost piece (with its duck) or a thin arrow. Click the queued placement's square with the same piece to cancel it; another placement replaces it. Lift a queued spread's stack and put it all back down to cancel the spread; it is also canceled when that stack changes.
- Reviewing a kung-fu game shows the cooldowns as they stood at the position you are viewing, next to its flights. A fogged player's review of a live game shows none: that replay leaves out the changes they could not see, so it cannot say when those cooldowns started.
- In Doubled and Thue-Morse games, if duck is enabled, move it only on the action that hands play to the opponent. In Thue-Morse, read the turn strip from left to right: the outlined square is the player to move in the position you are viewing.
- Under fog, **Fog of war** can be **On** or **On (free probing)**. With free probing a blind placement that fails costs nothing: the turn, clocks, history and kung-fu placement cooldown stay unchanged. Use the **No fog / White view / Black view** button to switch fog views while watching a live fog game or reviewing a finished one.
- Board theme and style, the visual toggles (rounded corners are off by default), saved presets and the last game setup follow the account. Sandbox analysis branches are temporary browser state.
- Rule names and variant tags are explained on hover or, on a touchscreen, on a tap. There a tap on the name of a setting only explains it; use the control beside it to change it.
- Game clocks sit above the flat count bar in timed games. They show tenths below one minute, and the running clock pulses every whole second starting at ten seconds remaining unless **Clock pulse on low time** is turned off in **Settings**.
- The number next to the connection indicator is your round-trip time to Variantak. Turn on **Extended network statistics** in **Settings** to see recent average ping, jitter, failed probes, and room, server, and move timings on live online boards, including when spectating.

## Performance

For busy kung-fu rooms, see [Diagnosing kung-fu lag](OPERATIONS.md#diagnosing-kung-fu-lag) for a repeatable 9x9 benchmark (`pnpm bench:kungfu --help`) and how to distinguish server work, tunnel latency and browser rendering.

## Structure

- `src/rules.ts`: shared rules, move validation, TPS, roads and fog visibility.
- `src/server.ts`, `src/store.ts` and `src/kungfu.ts`: persistence, accounts, lobbies, game authority, timer/event handling and per-view visibility.
- `src/client.ts`, `src/create.ts`, `src/board.ts`, `src/themes.ts` and `src/timeline.ts`: pages, game setup, board rendering and input, board themes, and review.
- `src/rule-help.ts` and `src/tip.ts`: the rule explanations, and the tips that show them on hover or tap.

The local PTN-Ninja checkout is a reference for interactions and is not required to build or run Variantak. The board themes follow its color model; the interface uses the system monospace font.
