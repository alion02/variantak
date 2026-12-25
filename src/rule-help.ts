import { coord, type Settings, type Side } from './rules.js';

export type OptionHelp<T extends string> = { label: string; options: Record<T, string> };

export const visibilityHelp: OptionHelp<'full' | 'review' | 'private'> = {
  label: 'Who can watch live or find the game in History.',
  options: {
    full: 'Public while live and in History afterward.',
    review: 'Players only while live. Public in History once finished.',
    private: 'Players only, during and after the game.',
  },
};

export const orderHelp: OptionHelp<Settings['order']> = {
  label: 'How turns pass between White and Black.',
  options: {
    alternating: 'White and Black trade single turns.',
    doubled: 'White moves once, then each player gets two turns in a row (W, B, B, W, W…).',
    'thue-morse': 'Turns follow the Thue-Morse sequence (W, B, B, W, B, W, W, B…).',
    simultak:
      "Pick moves secretly and reveal them together. Overlapping moves bounce back and can't be repeated next round.",
    'kung-fu': 'Real-time play with no turns. Placements and stack moves have cooldowns.',
  },
};

export const openingHelp: OptionHelp<Settings['opening']> = {
  label: 'How the opening moves work.',
  options: {
    swap: 'Each player opens by placing a flat of the other color.',
    none: 'Both sides start with their own pieces.',
    double: 'White places a stack of two Black flats, then Black places a White flat.',
    danish: 'White places a Black flat with a White flat on top.',
    noedge: "Like Swap, except White can't place on the outer border.",
    pie: 'White plays a White flat first. Black can answer normally or swap seats.',
  },
};

export const sideEnumHelp: {
  placeOnOwnStacks: OptionHelp<Side['placeOnOwnStacks']>;
  road: OptionHelp<Side['road']>;
  snak: OptionHelp<Side['snak']>;
  void: OptionHelp<Side['void']>;
  fog: OptionHelp<Side['fog']>;
} = {
  placeOnOwnStacks: {
    label: 'Place new pieces straight onto stacks you control.',
    options: {
      off: 'New pieces only go on empty squares.',
      any: 'Flats, walls, or capstones can go on your own stacks.',
      'flat-or-cap': 'Flats and capstones can go on your own stacks.',
      flat: 'Only flats can go on your own stacks.',
    },
  },
  road: {
    label: 'Adjust how road wins are handled.',
    options: {
      on: 'A road of your color wins you the game.',
      crossroads: 'On your turn finish a road of either color to win the game.',
      off: "Roads don't win. Try a different win condition.",
    },
  },
  snak: {
    label: 'Let spreads bend instead of moving in a straight line.',
    options: {
      off: 'Spreads stay in a straight line.',
      full: 'Turn any direction each step, even straight back.',
      snake: 'Turn clockwise or counterclockwise each step, never straight back.',
      unique: 'Turn freely, without visiting the same square twice in one spread.',
      stutterstep: 'Stay on one row or column, doubling back if you want.',
    },
  },
  void: {
    label: 'Drop pieces off the board edge or into holes while spreading.',
    options: {
      off: 'Spreads stay on playable squares.',
      return: "Pieces dropped in the void return to their owner's reserve.",
      remove: 'Pieces dropped in the void are out of the game.',
    },
  },
  fog: {
    label: "Hide squares your stacks can't reach.",
    options: {
      off: 'The whole board is visible.',
      on: 'Unreachable squares are in the fog. A blind placement onto an occupied square wastes your turn.',
      free: "Unreachable squares are in the fog. A blocked blind placement doesn't cost a turn.",
    },
  },
};

export const matchHelp = {
  local: 'Play both sides on this device. Always private.',
  komi: "Flats added to Black's final count. Negative values favor White.",
  size: 'Board width and height, from 3x3 to 9x9.',
  holes: 'Squares missing from board.',
  source: 'Start from the board position you were viewing.',
  tps: 'Starting position in TPS notation. Leave blank for an empty board; use D for the duck. Board size follows the TPS.',
  separate: 'Give White and Black different piece counts, clocks, or rules.',
} as const;

export const sideFieldHelp: Record<Exclude<keyof Side, keyof typeof sideEnumHelp>, string> = {
  stones: 'Starting flats and walls.',
  caps: 'Starting capstones. They count for roads and flatten walls.',
  carry: 'Most pieces you can lift from a stack at once.',
  base: 'Starting clock time in seconds. Zero means untimed.',
  increment: 'Seconds added after each move.',
  placementMs: 'Wait after placing a piece, in milliseconds.',
  movementMs: 'Wait before a changed stack can move again, in milliseconds.',
  travelMs: 'How long a moving stack takes to cross a square, in milliseconds.',
  walls: 'Standing stones that block roads and stacks until flattened by a capstone.',
  fill: 'End on a flat count once the whole board is filled.',
  flatOut: 'End on a flat count when a player runs out of pieces.',
  torus: 'Opposite edges connect. A road wins by looping all the way around the board.',
  duck: 'A shared blocker. Place it on a new empty square after playing. Nothing can spread over it.',
  voidCaps: 'Void spreads can drop capstones too.',
};

export const sideRuleNames: Record<keyof Side, string> = {
  stones: 'stones',
  caps: 'capstones',
  base: 'clock',
  increment: 'increment',
  placementMs: 'placement cooldown',
  movementMs: 'stack cooldown',
  travelMs: 'travel time',
  carry: 'carry',
  walls: 'walls',
  placeOnOwnStacks: 'stack placement',
  road: 'roads',
  fill: 'board fill',
  flatOut: 'flat out',
  torus: 'torus',
  snak: 'snak',
  duck: 'duck',
  void: 'void',
  voidCaps: 'void caps',
  fog: 'fog',
};

export function komiDescription(komi: number): string {
  if (!komi) return 'No flat count adjustment.';
  const amount = Math.abs(komi);
  const unit = amount === 1 ? 'flat' : 'flats';
  return komi > 0
    ? `Black gets +${amount} ${unit} in the final count.`
    : `White gets +${amount} ${unit} in the final count.`;
}

export function holeNames(holes: readonly string[]): string[] {
  return holes
    .map(k => {
      const [x, y] = k.split(',').map(Number);
      return coord({ x, y });
    })
    .sort((a, b) => a.localeCompare(b));
}

export const clockHelp = 'Starting time and the increment added after each move.';

export function clockDescription(base: number, increment: number): string {
  if (!base) return 'No game clock.';
  const start = base % 60 ? `${base}s` : `${base / 60} min`;
  return increment ? `${start}, plus ${increment}s per move.` : `${start}, no increment.`;
}
