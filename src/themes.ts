// Board themes in the PTN Ninja colour model.
// The theme definitions and colour helpers are adapted (2026) from PTN-Ninja by gruppler and contributors,
// https://github.com/gruppler/PTN-Ninja, AGPL-3.0-or-later.
export type BoardStyle = 'blank' | 'diamonds1' | 'diamonds2' | 'diamonds3' | 'grid1' | 'grid2' | 'grid3';
export interface ThemeOverride {
  boardStyle?: BoardStyle;
  boardChecker?: boolean;
}

export interface ThemeColors {
  primary: string;
  secondary: string;
  ui: string;
  accent: string;
  panel: string;
  board1: string;
  board2: string;
  board3: string;
  player1: string;
  player1road: string;
  player1flat: string;
  player1special: string;
  player1border: string;
  player2: string;
  player2road: string;
  player2flat: string;
  player2special: string;
  player2border: string;
  ring1: string;
  ring2: string;
  ring3: string;
  ring4: string;
  textLight: string;
  textDark: string;
  umbra: string;
  player1clear: string;
  player2clear: string;
}

export interface BoardTheme {
  id: string;
  name: string;
  boardStyle: BoardStyle;
  boardChecker: boolean;
  fromCenter: boolean;
  rings: number;
  vars: {
    'piece-border-width': number;
    'rings-opacity': number;
  };
  colors: ThemeColors;
  player1Dark: boolean;
  player2Dark: boolean;
  player1FlatDark: boolean;
  player1SpecialDark: boolean;
  player2FlatDark: boolean;
  player2SpecialDark: boolean;
  secondaryDark: boolean;
}

interface RawTheme {
  id: string;
  name: string;
  boardStyle: BoardStyle;
  boardChecker: boolean;
  fromCenter?: boolean;
  rings?: number;
  vars?: {
    'piece-border-width'?: number;
    'rings-opacity'?: number;
  };
  colors: Omit<ThemeColors, 'player1clear' | 'player2clear' | 'ring1' | 'ring2' | 'ring3' | 'ring4'> & {
    ring1?: string;
    ring2?: string;
    ring3?: string;
    ring4?: string;
  };
}

export function parseHexRgba(hex: string): { r: number; g: number; b: number; a: number } {
  let clean = hex.trim().replace(/^#/, '');
  if (clean.length === 3) {
    clean = clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2];
  } else if (clean.length === 4) {
    clean = clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2] + clean[3] + clean[3];
  }
  const num = parseInt(clean, 16);
  if (Number.isNaN(num)) return { r: 128, g: 128, b: 128, a: 1 };
  if (clean.length > 6) {
    return {
      r: (num >>> 24) & 255,
      g: (num >>> 16) & 255,
      b: (num >>> 8) & 255,
      a: (num & 255) / 255,
    };
  }
  return { r: (num >>> 16) & 255, g: (num >>> 8) & 255, b: num & 255, a: 1 };
}

export function luminosity(hex: string): number {
  const { r, g, b } = parseHexRgba(hex);
  const chan = [r, g, b].map(v => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
}

export function isDarkColor(hex: string): boolean {
  return luminosity(hex) <= 0.4;
}

export function changeAlpha(hex: string, alpha: number): string {
  const { r, g, b } = parseHexRgba(hex);
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

export function compositeColors(bgHex: string, fgHex: string, fgOpacity = 1): string {
  const bg = parseHexRgba(bgHex);
  const fg = parseHexRgba(fgHex);
  const a = fg.a * fgOpacity;
  const r = Math.round(fg.r * a + bg.r * (1 - a));
  const g = Math.round(fg.g * a + bg.g * (1 - a));
  const b = Math.round(fg.b * a + bg.b * (1 - a));
  return '#' + ((1 << 24) | (r << 16) | (g << 8) | b).toString(16).slice(1);
}

export const BOARD_STYLES: BoardStyle[] = ['blank', 'diamonds1', 'diamonds2', 'diamonds3', 'grid1', 'grid2', 'grid3'];

function hydrateTheme(raw: RawTheme): BoardTheme {
  const isUiDark = isDarkColor(raw.colors.ui);
  const colors: ThemeColors = {
    ...raw.colors,
    ring1: raw.colors.ring1 ?? (isUiDark ? '#ffffff44' : '#000000aa'),
    ring2: raw.colors.ring2 ?? (isUiDark ? '#ffffff88' : '#00000077'),
    ring3: raw.colors.ring3 ?? (isUiDark ? '#ffffffcc' : '#00000044'),
    ring4: raw.colors.ring4 ?? (isUiDark ? '#ffffffff' : '#00000011'),
    player1clear: changeAlpha(raw.colors.player1, 0),
    player2clear: changeAlpha(raw.colors.player2, 0),
  };
  return {
    id: raw.id,
    name: raw.name,
    boardStyle: raw.boardStyle,
    boardChecker: raw.boardChecker,
    fromCenter: raw.fromCenter ?? false,
    rings: raw.rings ?? 0,
    vars: {
      'piece-border-width': raw.vars?.['piece-border-width'] ?? 1,
      'rings-opacity': raw.vars?.['rings-opacity'] ?? 0.25,
    },
    colors,
    player1Dark: isDarkColor(colors.player1),
    player2Dark: isDarkColor(colors.player2),
    player1FlatDark: isDarkColor(colors.player1flat),
    player1SpecialDark: isDarkColor(colors.player1special),
    player2FlatDark: isDarkColor(colors.player2flat),
    player2SpecialDark: isDarkColor(colors.player2special),
    secondaryDark: isDarkColor(colors.secondary),
  };
}

const RAW_THEMES: RawTheme[] = [
  {
    id: 'aaron',
    name: 'Aaron',
    boardStyle: 'grid2',
    boardChecker: false,
    fromCenter: true,
    rings: 4,
    vars: { 'piece-border-width': 1, 'rings-opacity': 0.42 },
    colors: {
      primary: '#59cce3',
      secondary: '#353947',
      ui: '#363636',
      accent: '#212121',
      panel: '#727a94cc',
      board1: '#806e66',
      board2: '#2d303b',
      board3: '#4c536b',
      player1: '#ffffff',
      player1road: '#ffffff',
      player1flat: '#f2f2f2',
      player1special: '#e6e6e6',
      player1border: '#707070',
      player2: '#2f323d',
      player2road: '#1c1c1c',
      player2flat: '#4e515a',
      player2special: '#4e515a',
      player2border: '#000000',
      ring1: '#5a4256',
      ring2: '#bf917a',
      ring3: '#874837',
      ring4: '#55211a',
      textLight: '#e8e8e8cc',
      textDark: '#0a0a0acc',
      umbra: '#00000033',
    },
  },
  {
    id: 'aer',
    name: 'Aer',
    boardStyle: 'grid2',
    boardChecker: true,
    fromCenter: true,
    rings: 3,
    vars: { 'piece-border-width': 1, 'rings-opacity': 0.47 },
    colors: {
      primary: '#edc695',
      secondary: '#cadede',
      ui: '#728185',
      accent: '#3c4447',
      panel: '#acbdbdcc',
      board1: '#b8d1d1',
      board2: '#b4cccc',
      board3: '#b6cdcf88',
      player1: '#e9ecd1',
      player1road: '#e6e6c3',
      player1flat: '#f5eec6',
      player1special: '#f7edb5',
      player1border: '#6c8481',
      player2: '#485755',
      player2road: '#526e6b',
      player2flat: '#6c8481',
      player2special: '#779995',
      player2border: '#242c2b',
      ring1: '#cadedeff',
      ring2: '#aecfcf87',
      ring3: '#cae3e3cc',
      ring4: '#ffffffff',
      textLight: '#fafafacd',
      textDark: '#212121cd',
      umbra: '#00000054',
    },
  },
  {
    id: 'aether',
    name: 'Aether',
    boardStyle: 'grid1',
    boardChecker: false,
    vars: { 'piece-border-width': 1 },
    colors: {
      primary: '#ffffffcc',
      secondary: '#000000',
      ui: '#000000cc',
      accent: '#303030',
      panel: '#5c5c5ccc',
      board1: '#000000',
      board2: '#333333',
      board3: '#111111',
      player1: '#ffffff',
      player1road: '#ffffffcc',
      player1flat: '#dddddd',
      player1special: '#e8e8e8',
      player1border: '#545454',
      player2: '#333333',
      player2road: '#ffffffcc',
      player2flat: '#222222',
      player2special: '#181818',
      player2border: '#fcfcfc',
      textLight: '#ffffff',
      textDark: '#000000',
      umbra: '#00000066',
    },
  },
  {
    id: 'aqua',
    name: 'Aqua',
    boardStyle: 'diamonds1',
    boardChecker: true,
    rings: 4,
    vars: { 'piece-border-width': 2, 'rings-opacity': 0.5 },
    colors: {
      primary: '#0a9396',
      secondary: '#001219',
      ui: '#0f2933',
      accent: '#1b343d',
      panel: '#3c6f77cc',
      board1: '#004351',
      board2: '#004f60',
      board3: '#3c6f77',
      player1: '#94d2bd',
      player1road: '#94d2bd',
      player1flat: '#8dc8b4',
      player1special: '#a4d9c7',
      player1border: '#001219',
      player2: '#0f2933',
      player2road: '#0a9396',
      player2flat: '#08858a',
      player2special: '#17979c',
      player2border: '#001219',
      ring1: '#00424fff',
      ring2: '#006275ff',
      ring3: '#2f8799ff',
      ring4: '#379cb0ff',
      textLight: '#fff5dbcc',
      textDark: '#001219cc',
      umbra: '#00000033',
    },
  },
  {
    id: 'atlas',
    name: 'Atlas',
    boardStyle: 'grid2',
    boardChecker: false,
    fromCenter: true,
    rings: 4,
    vars: { 'piece-border-width': 1, 'rings-opacity': 0.4 },
    colors: {
      primary: '#baa254',
      secondary: '#d9cfad',
      ui: '#e8e2d8',
      accent: '#537094',
      panel: '#bab2a4cc',
      board1: '#537094',
      board2: '#3d5878',
      board3: '#3d5878',
      player1: '#fff7e8',
      player1road: '#ffffff',
      player1flat: '#fff7e8',
      player1special: '#fff7e8',
      player1border: '#634831',
      player2: '#709c81',
      player2road: '#abd6bb',
      player2flat: '#709c81',
      player2special: '#709c81',
      player2border: '#112e03',
      ring1: '#00000011',
      ring2: '#00000044',
      ring3: '#00000077',
      ring4: '#000000aa',
      textLight: '#ffffffff',
      textDark: '#634831',
      umbra: '#453c3455',
    },
  },
  {
    id: 'backlit',
    name: 'Backlit',
    boardStyle: 'grid2',
    boardChecker: false,
    vars: { 'piece-border-width': 2 },
    colors: {
      primary: '#6a3582',
      secondary: '#777777cc',
      ui: '#888888',
      accent: '#cacaca',
      panel: '#b8b8b8cc',
      board1: '#888888',
      board2: '#777777',
      board3: '#999999',
      player1: '#eeeeee',
      player1road: '#ffffff',
      player1flat: '#999999',
      player1special: '#999999',
      player1border: '#ffffff',
      player2: '#444444',
      player2road: '#000000',
      player2flat: '#777777',
      player2special: '#777777',
      player2border: '#000000',
      textLight: '#fafafacd',
      textDark: '#212121cd',
      umbra: '#00000022',
    },
  },
  {
    id: 'bubbletron',
    name: 'Bubbletron',
    boardStyle: 'diamonds3',
    boardChecker: false,
    rings: 4,
    vars: { 'piece-border-width': 2, 'rings-opacity': 0.25 },
    colors: {
      primary: '#1b47f5',
      secondary: '#282033',
      ui: '#202b59',
      accent: '#141d42',
      panel: '#202b59cc',
      board1: '#202b59',
      board2: '#282033',
      board3: '#282033',
      player1: '#e055c3',
      player1road: '#e055c3',
      player1flat: '#202b59cc',
      player1special: '#e055c3',
      player1border: '#e055c3cc',
      player2: '#50ffe1',
      player2road: '#50ffe1',
      player2flat: '#202b59cc',
      player2special: '#50ffe1',
      player2border: '#50ffe1',
      ring1: '#202b5944',
      ring2: '#9b4fff88',
      ring3: '#f7be2dcc',
      ring4: '#c0e055ff',
      textLight: '#fafafacd',
      textDark: '#282033cc',
      umbra: '#28203354',
    },
  },
  {
    id: 'classic',
    name: 'Classic',
    boardStyle: 'blank',
    boardChecker: true,
    vars: { 'piece-border-width': 1 },
    colors: {
      primary: '#8bc34a',
      secondary: '#607d8b',
      ui: '#263238',
      accent: '#202a2f',
      panel: '#78909cc0',
      board1: '#90a4ae',
      board2: '#8a9faa',
      board3: '#78909c',
      player1: '#cfd8dc',
      player1road: '#cfd8dc',
      player1flat: '#cfd8dc',
      player1special: '#eceff1',
      player1border: '#546e7a',
      player2: '#263238',
      player2road: '#455a64',
      player2flat: '#546e7a',
      player2special: '#455a64',
      player2border: '#263238',
      textLight: '#fafafacd',
      textDark: '#212121cd',
      umbra: '#00000033',
    },
  },
  {
    id: 'discord',
    name: 'Discord',
    boardStyle: 'grid1',
    boardChecker: false,
    rings: 0,
    vars: { 'piece-border-width': 2 },
    colors: {
      primary: '#d1a362',
      secondary: '#313338',
      ui: '#292b2f',
      accent: '#202225',
      panel: '#40444bcc',
      board1: '#65676b',
      board2: '#5b5e63',
      board3: '#54575c',
      player1: '#d6d6d6',
      player1road: '#d6d6d6',
      player1flat: '#cbcbcb',
      player1special: '#c1c1c1',
      player1border: '#363434',
      player2: '#080808',
      player2road: '#2d2d2d',
      player2flat: '#404040',
      player2special: '#333333',
      player2border: '#000000',
      ring1: '#ffffff38',
      ring2: '#ffffff88',
      ring3: '#ffffffcc',
      ring4: '#ffffffff',
      textLight: '#fafafac0',
      textDark: '#212121cd',
      umbra: '#00000033',
    },
  },
  {
    id: 'essence',
    name: 'Essence',
    boardStyle: 'grid2',
    boardChecker: false,
    fromCenter: false,
    rings: 4,
    vars: { 'piece-border-width': 1, 'rings-opacity': 0.33 },
    colors: {
      primary: '#42a0b3',
      secondary: '#61535f',
      ui: '#dbcfbd',
      accent: '#c4b59f',
      panel: '#7d6a7acc',
      board1: '#947b70',
      board2: '#cac1b0',
      board3: '#7d6a7a',
      player1: '#ffffff',
      player1road: '#ffffff',
      player1flat: '#f2f2f2',
      player1special: '#e6e6e6',
      player1border: '#707070',
      player2: '#2f323d',
      player2road: '#1c1c1c',
      player2flat: '#4e515a',
      player2special: '#4e515a',
      player2border: '#000000',
      ring1: '#5a4256',
      ring2: '#bf917a',
      ring3: '#874837',
      ring4: '#55211a',
      textLight: '#e8e8e8cc',
      textDark: '#0a0a0acc',
      umbra: '#00000033',
    },
  },
  {
    id: 'fresh',
    name: 'Fresh',
    boardStyle: 'diamonds1',
    boardChecker: false,
    rings: 0,
    vars: { 'piece-border-width': 2 },
    colors: {
      primary: '#37adc4',
      secondary: '#55929e',
      ui: '#eeeeee',
      accent: '#d1ebf0',
      panel: '#2b7887cc',
      board1: '#99bfc7',
      board2: '#318c9e',
      board3: '#629aa6',
      player1: '#ffffff',
      player1road: '#ffffff',
      player1flat: '#f2f2f2',
      player1special: '#e6e6e6',
      player1border: '#183136',
      player2: '#183136',
      player2road: '#448794',
      player2flat: '#37adc4',
      player2special: '#37adc4',
      player2border: '#183136',
      ring1: '#00000011',
      ring2: '#00000044',
      ring3: '#00000077',
      ring4: '#000000aa',
      textLight: '#fafafacd',
      textDark: '#183136cd',
      umbra: '#00000033',
    },
  },
  {
    id: 'ignis',
    name: 'Ignis',
    boardStyle: 'diamonds1',
    boardChecker: true,
    rings: 4,
    vars: { 'piece-border-width': 2, 'rings-opacity': 0.4 },
    colors: {
      primary: '#fedcbc',
      secondary: '#330721',
      ui: '#2c112b',
      accent: '#371d36',
      panel: '#52083345',
      board1: '#b81f34aa',
      board2: '#ab1d30aa',
      board3: '#c72a4088',
      player1: '#f0bc5b',
      player1road: '#f1ae4b',
      player1flat: '#f1ae4b',
      player1special: '#f6bd6f',
      player1border: '#14000cff',
      player2: '#210114',
      player2road: '#520833',
      player2flat: '#830f45',
      player2special: '#680132',
      player2border: '#14000cff',
      ring1: '#52083345',
      ring2: '#ff6c4087',
      ring3: '#fde577cc',
      ring4: '#fde577ff',
      textLight: '#fff7d1cc',
      textDark: '#212121cd',
      umbra: '#00000033',
    },
  },
  {
    id: 'luna',
    name: 'Luna',
    boardStyle: 'grid2',
    boardChecker: false,
    rings: 4,
    vars: { 'piece-border-width': 1, 'rings-opacity': 0.28 },
    colors: {
      primary: '#dbbd60',
      secondary: '#24292f',
      ui: '#353535',
      accent: '#2b2a2c',
      panel: '#8a95908a',
      board1: '#888888',
      board2: '#666666',
      board3: '#857f79',
      player1: '#ffffff',
      player1road: '#ffffff',
      player1flat: '#e6e4ca',
      player1special: '#e6e4ca',
      player1border: '#302923',
      player2: '#3c464b',
      player2road: '#39474d',
      player2flat: '#39474d',
      player2special: '#39474d',
      player2border: '#0f161f',
      ring1: '#000000ff',
      ring2: '#000000cc',
      ring3: '#302923cc',
      ring4: '#7a6c5dff',
      textLight: '#fafafa99',
      textDark: '#212121cd',
      umbra: '#00000066',
    },
  },
  {
    id: 'paper',
    name: 'Paper',
    boardStyle: 'grid1',
    boardChecker: false,
    vars: { 'piece-border-width': 2 },
    colors: {
      primary: '#68c0e3',
      secondary: '#ffffff',
      ui: '#eeeeee',
      accent: '#cacaca',
      panel: '#8a8a8acc',
      board1: '#c8c8c8',
      board2: '#b8b8b8',
      board3: '#b8b8b8',
      player1: '#eeeeee',
      player1road: '#ffffff',
      player1flat: '#e8e8e8',
      player1special: '#ffffff',
      player1border: '#333333',
      player2: '#444444',
      player2road: '#606060',
      player2flat: '#606060',
      player2special: '#707070',
      player2border: '#000000',
      textLight: '#fafafacd',
      textDark: '#212121cd',
      umbra: '#00000022',
    },
  },
  {
    id: 'retro',
    name: 'Retro',
    boardStyle: 'grid1',
    boardChecker: false,
    vars: { 'piece-border-width': 2 },
    colors: {
      primary: '#a87419',
      secondary: '#4d4d4d',
      ui: '#212121',
      accent: '#2c2c2c',
      panel: '#686868cc',
      board1: '#858585cc',
      board2: '#686868',
      board3: '#686868',
      player1: '#d1d1d1',
      player1road: '#d1d1d1',
      player1flat: '#c7c7c7',
      player1special: '#bcbcbc',
      player1border: '#424242',
      player2: '#212121',
      player2road: '#424242',
      player2flat: '#424242',
      player2special: '#373737',
      player2border: '#c7c7c7',
      textLight: '#fafafacd',
      textDark: '#212121cd',
      umbra: '#00000033',
    },
  },
  {
    id: 'stealth',
    name: 'Stealth',
    boardStyle: 'blank',
    boardChecker: true,
    rings: 0,
    vars: { 'piece-border-width': 1, 'rings-opacity': 0.25 },
    colors: {
      primary: '#800000',
      secondary: '#111111',
      ui: '#111111',
      accent: '#0d0d0d',
      panel: '#454545cc',
      board1: '#585858',
      board2: '#515151',
      board3: '#303030',
      player1: '#ababab',
      player1road: '#ababab',
      player1flat: '#b3b3b3',
      player1special: '#a2a2a2',
      player1border: '#262626',
      player2: '#000000',
      player2road: '#262626',
      player2flat: '#363636',
      player2special: '#1a1a1a',
      player2border: '#000000',
      ring1: '#ffffff44',
      ring2: '#ffffff88',
      ring3: '#ffffffcc',
      ring4: '#ffffffff',
      textLight: '#fafafa99',
      textDark: '#212121cd',
      umbra: '#00000066',
    },
  },
  {
    id: 'terra',
    name: 'Terra',
    boardStyle: 'grid3',
    boardChecker: true,
    rings: 0,
    vars: { 'piece-border-width': 1, 'rings-opacity': 0.2 },
    colors: {
      primary: '#edcc55',
      secondary: '#50628c',
      ui: '#5a6975',
      accent: '#4d5963',
      panel: '#6a7a9dcc',
      board1: '#95ad66',
      board2: '#88a356',
      board3: '#877863',
      player1: '#ddf0dd',
      player1road: '#ddf0dd',
      player1flat: '#d2e4d2',
      player1special: '#e1f2e1',
      player1border: '#545e54',
      player2: '#364136',
      player2road: '#545e54',
      player2flat: '#545e54',
      player2special: '#363d36',
      player2border: '#101210',
      ring1: '#00000099',
      ring2: '#00000033',
      ring3: '#ffffffaa',
      ring4: '#ffffffff',
      textLight: '#fafafacd',
      textDark: '#212121cd',
      umbra: '#00000033',
    },
  },
  {
    id: 'zen',
    name: 'Zen',
    boardStyle: 'grid3',
    boardChecker: false,
    vars: { 'piece-border-width': 1 },
    colors: {
      primary: '#6ca130',
      secondary: '#dddddd',
      ui: '#eeeeee',
      accent: '#cacaca',
      panel: '#bcbcbccc',
      board1: '#decb9e',
      board2: '#d1bc8a',
      board3: '#d1bc8a',
      player1: '#ffffff',
      player1road: '#ffffff',
      player1flat: '#f2f2f2',
      player1special: '#ffffff',
      player1border: '#c7c7c7',
      player2: '#444444',
      player2road: '#606060',
      player2flat: '#606060',
      player2special: '#454444',
      player2border: '#171717',
      textLight: '#fafafacd',
      textDark: '#212121cd',
      umbra: '#00000055',
    },
  },
];

export const THEMES: BoardTheme[] = RAW_THEMES.map(hydrateTheme);

export function resolveTheme(themeId?: string, override?: ThemeOverride): BoardTheme {
  const base = THEMES.find(t => t.id === themeId) ?? THEMES[0];
  if (!override) return base;
  return {
    ...base,
    boardStyle: override.boardStyle ?? base.boardStyle,
    boardChecker: override.boardChecker ?? base.boardChecker,
  };
}
