# Draft

- possibly drawing in fog of war
- add option: board holes are connectors (per color)
- torus tak 2x2 sections or free pan infinite grid
- redesign the in-game sidebar (it has a lot of text, it's a bit inconsistent, and has buttons jumping around as the text updates; still figuring out how to change)
- check if the client has access to extra information that it doesn't surface to the user in any way
- figure out what to do with simultak duck
- add sounds
- review the logic for code paths that cannot possibly be reached, and simplify
- clock should turn red and start counting with accuracy to a tenth of a second when below 10 seconds left
- sidebar top area (with text, tags, undo, etc.) has a single background color on most aspect ratios/resolutions, but on some renders two different colors (one for an upper part, and a darker for the lower)
- rule explanations
- tournament (details tbd)
- fix embed it's bad (thing that pops up on discord when linked: the text is robotic, focuses on the wrong things, has no image...)
- when spectating fog game: check if there's a button to cycle between no fog, white fog, black fog; if there is not implement
- capstone can just disappear from the game when trying to place into the fog (failed probe), verified in kungfu + fog but also check non-kungfu
- alternative fog mode where probing into the fog is free (doesn't eat your move, doesn't record it, doesn't give you time, etc.)
