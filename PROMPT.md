Create a new server and web client for playing the board game Tak. This server will focus on Tak variants. The board looks like ptn.ninja's and roughly has feature parity with it for input and visual stylization (theming, disabling or enabling elements, etc.). The analysis features of ptn.ninja are reduced (basic exploration of alternative branches in analysis post game is ported, however).

When creating a game, the user can specify:
- opponent name (private challenge, otherwise public),
- own color (white/black/random),
- board:
    - size (3x3 to 9x9),
    - holes (squares removed from the board),
- komi (integer or half-integer),
- opening protocol:
    - swap,
    - no swap,
    - double black stack (swap, but the black stack that white places is a double stack, i.e. two black flats on one square),
    - danish sandwich (no swap, but the first piece that white places is a white flat on top of a black flat),
    - no edge (swap, but the placement of black's first flat by white cannot be adjacent to any edge of the board),
    - pie rule,
- the following settings, can be set for both colors or changed separately for each color:
    - reserves (number of starting flats),
    - capstones (same as above),
    - time control (base time + increment),
    - carry limit (how many stones you can pick up at once, up to 9),
    - end conditions (enabled/disabled):
        - road,
        - board fill,
        - flat out (out of pieces),
    - Snak (Snake Tak):
        - the restriction on changing directions during a spread are loosened,
        - drop at least one per visited square restriction is kept,
        - available modes:
            - off,
            - full (can change direction arbitrarily),
            - snake (arbitrarily without double-backing),
            - unique (arbitrarily without visiting any square more than once (start square counts as visited)),
            - stutterstep (locked into a line at the start, can move arbitrarily along it),
    - Torak (Torus Tak):
        - the board becomes a torus (horizontal and vertical wraparound), 
        - a road counts if it circumnavigates the torus (completes a horizontal, vertical, or multiple wraparound),
            - i.e., there exists at least one square such that, when you start from it, you can get back to it by traveling along a road in such a way that your cumulative translation is nonzero,
    - Crossroads Tak:
        - win if you make a road of either color on your turn,
    - Duck Tak:
        - after each action you must place the duck on an empty square,
        - the duck is a neutral total blocker (cannot be smashed or spread over),
    - Void Tak:
        - you can spread outside the edges of the board,
        - adjustable: capstones may be spread outside the board (enabled/disabled),
        - availables modes:
            - off,
            - return to hand(s),
            - remove from game,
    - Fog of War Tak:
        - todo
- turn order:
    - alternating (WBWBWB...),
    - doubled (WBBWWBBWW...),
    - Thue-Morse (WBBWBWWB...),
    - Simultak (Simultaneous Turns Tak):
        - players choose their actions simultaneously in secret,
        - both actions are revealed,
        - if the set of squares impacted by both actions is not empty, both actions are rolled back and added to the set of disallowed actions (each player has a separate set),
        - otherwise (if there is no conflict), the actions are applied and the disallowed actions are cleared,
        - if a player runs out of legal actions, they pass,
        - if both players simultaneously run out of legal actions, the game goes to a flat count,
    - Kung-Fu Tak:
        - todo

Ongoing games can be spectated. Finished games are saved on the server and can be reviewed. Accounts are based on a long-lived cookie. It can be copied to another device via a short alphanumeric temporary code + confirmation, or a large temporary QR code. Names can be chosen, with no duplicates. Players can save game presets and other customization (such as visual). They are synced.

Use pnpm and TypeScript. No framework. Neo brutalist aesthetic with thin borders. Do not over-explain every little detail in various random places on the site. Node on the backend. Few dependencies (within reason). The server will be put up behind a Cloudflare Tunnel.