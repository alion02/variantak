# Variant conventions

How this server resolves cases that variant descriptions often leave open. The rules themselves live in `src/rules.ts`, and the in-app help text for each option in `src/rule-help.ts`. See [playing](playing.md) for controls.

## Simultak

- The archive records the two actions together at the resolved position (or unchanged on a clash).
- If two compatible actions both move the single duck to different squares, White's duck placement takes precedence.
- A takeback removes a complete round and clears any choices for the next one.

## Kung-fu

- The swap opening is tracked per player in the game state (`swap`), because there is no turn count to derive it from. A position loaded from TPS at move 1 with Black to play leaves only Black owing the swapped flat.
- The game runs on the server clock; see [architecture](architecture.md#live-updates).

## Fog of war

Hidden information is never sent to a fogged client while the game is live.

What a player receives:

- Unrevealed player pieces and the duck are not sent.
- A player always sees their own airborne stacks, and an opponent's only during a leg that leaves or enters a square they currently see (just that leg, never the rest of the spread), so gaining or losing sight of a square shows or hides the legs touching it.
- A player sees the duck only on a square they can see or where they put it themselves, and placing onto an unseen duck is a blind probe like one onto a hidden stack. History hides where an unseen duck went.
- Reserve counts are not sent either: the browser derives the viewer's own from the placements it knows about, so only the opponent's stays a guess. Any count the viewer cannot know, including the flat totals of the side that is not its seat, is printed with a question mark.

Blind placements:

- A placement into an empty reserve is still accepted and wastes the turn, like any other blind probe.
- With **On (free probing)**, a failed blind placement refuses the action without spending the turn, clock increment, reserve piece, history entry or kung-fu placement cooldown. A hidden duck and a hidden stack refuse with the same message.

Who is fogged:

- Fog only ever covers a fogged view. Spectators are sent the whole board, history and counts by default.
- Spectators (while live) or anyone reviewing a finished game can ask to view it through White's or Black's fog with `?fog=W` or `?fog=B`. A chosen fog colour stays fixed across a pie swap.
- So a fog room that should stay blind to its players needs **Review** or **Private** [visibility](playing.md#game-visibility).
- [Link embed pictures](architecture.md#link-embeds) do not apply fog.

## Analysis branches

The archive keeps authoritative game positions. The browser's analysis branches are deliberately local and do not modify the archive. In Simultak and kung-fu, branch exploration applies individual legal moves rather than simulating a secret round or a real-time opponent.
