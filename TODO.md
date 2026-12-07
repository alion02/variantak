# Draft

- possibly drawing in fog of war
- add option: board holes are connectors (per color)
- torus tak 2x2 sections or free pan infinite grid
- redesign the in-game sidebar (it has a lot of text, it's a bit inconsistent, and has buttons jumping around as the text updates; still figuring out how to change)
- render kung fu stack movement in sidebar like so:
    - spread is shown as soon as it's started
    - while it's in flight it looks like 5b3>…
    - as it drops pieces the spread continues to resolve, e.g. 5b3>2-…, 5b3>2-1…, 5b3>2-12
- make it so that a partially completed spread that triggers an end condition immediately ends the game
- check if the client has access to extra information that it doesn't surface to the user in any way
- make the rules modal in game fully be a table, with shared data crossing white/black columns
- undo function
- fix wall placement hover (it's offset)
- fix the "6b1<1+1+1+1+1+1" so it doesn't repeat the same symbol when direction doesn't change
- thue-morse should have an indicator of the upcoming turn order (horizontal bar with black/white squares)
- duck should only be moved once at the end of two turns (in turn order doubled or thue morse)
- laggy kung fu
- kung fu review should show cooldowns