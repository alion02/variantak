# Important note

The text below is the original prompt used to initialize the project. It is no longer an authoritative description of the state of the project; see the [README](../README.md) and the other documents in this directory.

# Original prompt

Create a new server and web client for playing the board game Tak. This server focuses on Tak variants. The board looks like PTN-Ninja's and roughly has feature parity with it for input and visuals (theming, disabling or enabling elements, etc.; 2D only). The analysis features of PTN-Ninja are reduced (basic exploration of alternative branches in analysis post game is ported, however). The PTN-Ninja repo is available for reference. In particular, at least these features must be reproduced:
- visuals:
    - current turn,
    - graphical reserves and capstones in reserve (not just numbers),
    - graphical flat difference,
    - stacks fully visualized, like in PTN's regular (2D) mode,
        - pieces beyhond carry limit displayed small,
    - coords,
    - last move highlight,
    - picked up pieces are hovering,
- input:
    - left click to place flat, right click to place capstone (if available) or wall (if not),
    - reserves can be clicked twice to toggle next left click piece be a wall, or capstone clicked to set it to capstone,
    - carefully replicated left/right click logic for spreads,
        - click on origin square to cancel spread is ambiguous in some snak modes,
            - tiebreak to the snak move, and also add the ability to click away from any legal squares to cancel,
    - keyboard shortcuts for spreads also carefully replicated (backtick, numbers, escape),
- analysis:
    - move backwards/forwards,
    - explore alternative branches,
    - return to main branch
    - scrub bar,
    - basic keyboard shortcuts.

When creating a game, the user can specify:
- opponent name (private challenge, otherwise public),
- spectators (allowed/disallowed),
- own color (white/black/random),
- board:
    - size (3x3 to 9x9),
    - holes (squares removed from the board),
- komi (integer or half-integer),
- opening protocol:
    - swap (first white action is place black flat, first black action is place white flat),
    - no swap (no special protocol),
    - double black stack (swap, but the first placement that white makes is two black flats on one square),
    - danish sandwich (no swap, but the first placement that white makes is a white flat on top of a black flat),
    - no edge (swap, but the placement first placement that white makes cannot be adjacent to any edge of the board),
    - pie rule (no swap),
- torus (disabled/enabled):
    - the board is a torus (horizontal and vertical wraparound),
    - a road counts if it circumnavigates the torus (completes a horizontal, vertical, or multiple wraparound, i.e., there exists at least one square such that, when you start from it, you can get back to it by traveling along a road in such a way that your cumulative translation is nonzero),
- the following settings can be set for both colors or changed separately for each color:
    - reserves (number of starting stones),
    - capstones (number of starting capstones),
    - time control (base time + increment),
    - carry limit (how many stones you can pick up at once, up to 9),
    - can place walls (enabled/disabled),
    - end conditions:
        - road (enabled/crossroads/disabled),
            - crossroads: win if you make a road of either color on your turn,
        - board fill (enabled/disabled),
        - flat out (one side out of pieces to place) (enabled/disabled),
    - snak:
        - the restriction on changing directions during a spread is relaxed,
        - drop at least one per visited square restriction is kept,
        - available modes:
            - off,
            - full (can change direction arbitrarily),
            - snake (arbitrarily without double-backing),
            - unique (arbitrarily without visiting any square more than once (start square counts as visited)),
            - stutterstep (locked into a line at the start, can move arbitrarily along it),
    - duck:
        - after each action you must place the duck on an empty square,
        - the duck is a neutral total blocker (cannot be smashed or spread over),
    - void:
        - you can spread outside the board,
        - toggle: capstones may be spread outside the board (enabled/disabled),
        - availables modes:
            - off,
            - return to hand(s),
            - remove from game,
        - compat notes:
            - board holes: can be spread into/over,
            - snak: can move arbitrarily outside the board, including coming back,
    - fog:
        - you can only see the pieces on squares that you own or can spread onto,
        - you can always try to place a piece into the fog,
            - if it's occupied, the piece returns to your hand and your turn is forfeit,
        - (technical note) secret state is not sent to clients,
- turn order:
    - alternating (WBWBWB...),
    - doubled (WBBWWBBWW...),
    - thue-morse (WBBWBWWB...),
    - simultak:
        - players choose their actions simultaneously in secret,
        - both actions are revealed,
        - if the set of squares impacted by both actions is not empty, both actions are rolled back and added to the set of disallowed actions (each player has a separate set),
        - otherwise (if there is no conflict), the actions are applied and the disallowed actions are cleared,
        - if a player runs out of legal actions, they pass,
        - if both players somehow simultaneously run out of legal actions, the game goes to a flat count,
    - kung-fu:
        - there are no turns,
        - players are free to place pieces and move stacks at any time,
        - there are two separate cooldown types and times (configurable):
            - placements (any piece type, global per player),
            - movement (spreads, separate cooldown per square, goes on cooldown every time what's on the square changes),
            - cooldowns are visualized and animated,
        - placements are applied instantly,
        - spreads are not submitted until completed,
        - spreads are not performed instantly:
            - they travel at a fixed real time speed (configurable, animated linear),
            - dropping does not take any time,
            - they reserve the next drop square as they travel in order to ensure that no illogical result happens (flat or wall on top of wall, anything on top of capstone or duck); specifically prevents:
                - capstone placements,
                - wall placements if the next drop is not a solo capstone,
                - another spread reserving this square if the drop of the current reservation would make the new drop illegal (see illogical results),
            - if a spread fails a reservation it immediately ends on the current square (drops all remaining pieces),
        - timing ties are resolved in favor of white (white is resolved first),
            - cooldown is not applied to placement if it is prevented due to tie resolution,
        - premoves are allowed (execute as soon as off cooldown),
        - countdown at the start of the game, accepts premoves,
        - compat note: duck is only moved on placements in this mode,
        - technical notes:
            - event-based system with integer timestamps,
            - no client-side prediction,
            - minimum information sent to clients (i.e., not full spreads; to prevent cheat clients),
- start position:
    - default empty,
    - can be changed to a chosen position from a previously played game (from history) or a specific TPS (Tak Positional System) (D indicates a duck).

Variants/settings can be almost arbitrarily mixed unless obviously incompatible.

Finished games are saved on the server and can be reviewed. Accounts are based on a long-lived cookie. They can be copied to another browser/device via a 4-character alphanumeric temporary code + confirmation. Names can be chosen, with no duplicates globally. Supports multiple connections and live games per account, including reconnection and game transfer. Players can save game presets and other customization (such as visual). They are synced. Wake Lock is held while playing or spectating.

Use pnpm and TypeScript. No framework. Compact neo-brutalist aesthetic with thin borders and sharp corners. Cohesive - no default browser styling. Do not over-explain every little detail in various random places on the site. Prefer minimalistic, low-text UI. Prefer writing ASCII-only (avoid Unicode). Node on the backend. Few dependencies (within reason). The server will be put up on a domain behind a Cloudflare Tunnel.
