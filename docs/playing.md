# Playing

## Pages

The top bar holds every page, followed by a tab for each of your running games:

- **Lobby**: open and live games.
- **New**: the game setup.
- **History**: finished games.
- **Sandbox**: an in-browser practice table.
- **Settings**: account, device sync and board visuals.

The game sidebar also holds **Rules**, **Help** and **Link** (for online games).

## Creating a game

- **New** creates a public room, a private challenge by exact display name, or a saved local game (choose **Local game**).
- It remembers every change to the setup on any device, and **Reset defaults** clears it.
- Until someone joins, **Remove** (in the lobby or the room) withdraws your open room.
- Tick **Configure per color** for asymmetric rules.
- The start TPS sits with the board and sets the board size to match. `D` is the duck in TPS.
- Kung-fu timing appears with that turn order.
- Simultak and kung-fu allow the **Swap** opening or **No swap**: with swap, each player's first placement is a flat of the opposing color.

### Game visibility

This controls who can see a game after it starts.

| Setting | While live | After it ends |
| --- | --- | --- |
| **Full** (default) | Anyone can use **Watch** in the lobby | Public in **History** |
| **Review** | Players only | Public in **History** |
| **Private** | Players only | Players only |

Open rooms are joinable by anyone unless they name an opponent; named challenges are visible only to the two players until accepted. Local games are always private. Existing online games and saved setups with **Allow spectators** turned off now use **Review**.

## Placing and moving

- With no piece selected, left-click an empty square to place a flat, or your stack to pick it up. Right-click an empty square for an available capstone, otherwise a wall.
- To choose a piece for your next left-click, use **Next piece** (click the selected button again to clear it) or the reserves beside the board (click the stones for a flat, again for a wall, or the capstones for a capstone).
- With **Place on own stacks** set to anything but Off, select a piece and left-click a stack you control. The setting chooses which pieces may go there: **Any piece**, **Flat or cap**, or **Flat**. Any of them can cover a flat; only a capstone can cover a wall, flattening it. Nothing can cover a capstone.

### Spreads

- Click your stack to lift it, then left-click to drop one piece or right-click to drop the remainder.
- Hover a square and use `1`-`9` for a specific count, or backtick for a pickup or drop that leaves a friendly stone on top.
- While a stack is in hand, clicks and keys aim the same way in every variant: the hand's own square takes more stones, and any square along the row or column of a legal drop aims that drop (on a torus, round the seam too when that is the only way open).
- With the pointer off the board, the keys carry the spread on the way it last stepped.
- A click off those lines cancels the spread, and so does a click on the square the stack came from, unless stepping back onto it is a legal snak move. `Esc` cancels a pickup.

## Variants in play

- **Void**: a spread may leave the board by one square only. The ring of void squares appears around the board while a stack is in hand. Aiming stops at the void: a hole or an off-board square with no legal step beside it cancels the spread instead of being crossed.
- **Doubled and Thue-Morse**: if duck is enabled, move it only on the action that hands play to the opponent. In Thue-Morse, read the turn strip from left to right: the outlined square is the player to move in the position you are viewing.
- **Kung-fu**: a move made during a cooldown is queued and shown as an outlined ghost piece (with its duck) or a thin arrow. Click the queued placement's square with the same piece to cancel it; another placement replaces it. Lift a queued spread's stack and put it all back down to cancel the spread; it is also canceled when that stack changes.
- **Fog of war**: can be **On** or **On (free probing)**. With free probing a blind placement that fails costs nothing: the turn, clocks, history and kung-fu placement cooldown stay unchanged. Use the **No fog / White view / Black view** button to switch fog views while watching a live fog game or reviewing a finished one.

[Variant conventions](rules.md) covers the finer points.

## Undo

- From the latest position in a live turn-based game, **Undo** takes back the last move locally. Online, choose **Request undo**; the other player can accept or decline while the clocks keep running.
- A takeback restores the clock balances just before the move's increment. In Simultak, it takes back a complete round and clears any choices for the next one.
- Moves saved before undo support, live kung-fu moves, and finished game records cannot be taken back.
- **Undo** (or `Ctrl+Z` / `Cmd+Z`) also works at the tip of the sandbox or an analysis branch without changing a recorded game. The timeline arrows only change the position you are viewing.

## Review and analysis

- The history controls also support Left/Right and Home/End.
- In a finished game, scrub to a position and make a move to create an analysis branch; choose **Main line** in the branch selector to return to the recorded game. Sandbox analysis branches are temporary browser state.
- Reviewing a kung-fu game shows the cooldowns as they stood at the position you are viewing, next to its flights. A fogged player's review of a live game shows none: that replay leaves out the changes they could not see, so it cannot say when those cooldowns started.

## Clocks and connection

- Game clocks sit above the flat count bar in timed games. They show tenths below one minute, and the running clock pulses every whole second starting at ten seconds remaining unless **Clock pulse on low time** is turned off in **Settings**.
- The number next to the connection indicator is your round-trip time to Variantak. Turn on **Extended network statistics** in **Settings** to see recent average ping, jitter, failed probes, and room, server, and move timings on live online boards, including when spectating. [Performance](performance.md#network-statistics) explains the figures.

## Settings and accounts

- Board display options live in **Settings**. Board theme and style, the visual toggles (rounded corners are off by default), saved presets and the last game setup follow the account.
- Accounts are cookies, with no password. To [use a second browser](operations.md#accounts), generate a code in **Your account**.
