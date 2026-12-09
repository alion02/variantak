# Draft

- possibly drawing in fog of war
- add option: board holes are connectors (per color)
- torus tak 2x2 sections or free pan infinite grid
- redesign the in-game sidebar (it has a lot of text, it's a bit inconsistent, and has buttons jumping around as the text updates; still figuring out how to change)
- check if the client has access to extra information that it doesn't surface to the user in any way
- figure out what to do with simultak duck
- kung fu review should show cooldowns
- add sounds
- change "allow spectators" to "game visibility":
    - full (default) (like current allow spectators=on)
    - review (game can't be viewed live but after it's done can be reviewed from history) (migrate allow spectators=off to this)
    - private (like current allow spectators=off)
- optimize the db size without losing information (i heard that the kung fu records are excessively large)
- review the logic for code paths that cannot possibly be reached, and simplify
- stack movement direction ghost preview should show all the remaining pieces to drop, not just the bottommost one
