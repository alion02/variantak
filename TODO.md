# Draft

- possibly drawing in fog of war
- add option: board holes are connectors (per color)
- torus tak 2x2 sections or free pan infinite grid
- redesign the in-game sidebar (it has a lot of text, it's a bit inconsistent, and has buttons jumping around as the text updates; still figuring out how to change)
- check if the client has access to extra information that it doesn't surface to the user in any way
- make the rules modal in game fully be a table, with shared data crossing white/black columns
- undo function
- fix wall placement hover (it's offset)
- thue-morse should have an indicator of the upcoming turn order (horizontal bar with many black/white squares)
- duck should only be moved once at the end of two turns (in turn order doubled or thue morse)
- figure out what to do with simultak duck
- kung fu review should show cooldowns
- kung fu bug: while you're inputting a spread some board updates cause the partially input spread to be canceled erroneously (verified example: when a piece enters or exit the existing path of the spread)
- remove (spread stopped)
- switch "..." to "…" in all user-facing text
- concerned about performance of sidebar with extremely long-running games - i believe it is re-rendered in its entirety on update? verify and fix if so (but no virtual scrolling)
- fix turn counter on doubled/thue and maybe others
