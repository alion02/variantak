# Variantak

Variantak is a small, framework-free Tak server and browser client. The front page is an interactive, in-browser practice table. Use **New game** for a public room, a private challenge by exact display name, or a saved local game (choose **Play both sides**). The **Archive** lists finished games. In a finished game, scrub to a position and make a move to create an analysis branch; **Main line** returns to the recorded game.

## Run

Requires Node 22+ and pnpm.

```sh
pnpm install --frozen-lockfile
pnpm dev
pnpm test
```

For deployment, use `pnpm build` followed by `pnpm start`. The service serves both the static app and the JSON/event endpoints, so it only needs one listener. Set `HOST` and `PORT` on the server; for Cloudflare Tunnel point the tunnel's HTTP origin at this listener (e.g. `http://127.0.0.1:3000`) rather than exposing Node directly. Keep the server's persistent `data/` directory across deploys and back it up, or set `DATA_DIR` to a mounted writable directory. See [operations notes](OPERATIONS.md) for proxy behavior and variant conventions. Run one server process against the data directory. Account identity is a cookie, not a password: to use a second browser, generate a code in **Your account**, enter it in the other browser, then confirm on the original one.

## Play

- Left-click an empty square for a flat. Right-click for an available capstone, otherwise a wall. Use **Next piece** or click the graphical reserves to change placement type.
- Click your stack to lift it, then left-click to drop one piece or right-click to drop the remainder. Hover a square and use `1`-`9` for a specific count, or backtick for a pickup or drop that leaves a friendly stone on top. `Esc` cancels a pickup. The history controls also support Left/Right and Home/End.
- In the variant workshop, open **Side rules and clocks** for asymmetric rules and **Starting position and timing** for TPS or kung-fu timing. `D` is the duck in TPS. For simultaneous or real-time games, use **No swap**.
- Board appearance, toggles, and saved game presets follow the account. Sandbox analysis branches are temporary browser state.

## Structure

- `src/rules.ts`: shared rules, move validation, TPS, roads and fog visibility.
- `src/server.ts` and `src/kungfu.ts`: persistence, accounts, lobbies, game authority, timer/event handling and per-view visibility.
- `src/client.ts`, `src/board.ts` and `src/timeline.ts`: browser table, input, and review.

The local PTN-Ninja checkout is a reference for interactions and is not required to build or run Variantak. Fonts are bundled with their respective licenses in `public/fonts/`.
