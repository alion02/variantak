// Draws the board as a PNG for link embeds, which take neither SVG nor script. It is the browser
// board (src/board.ts and public/board.css) as a spectator sees it with the default settings,
// laid out for the square host that the picture shows at twice its size.
import { promisify } from 'node:util';
import { crc32, deflate } from 'node:zlib';
import type { Weight } from './font.js';
import { baseline, drawText, ellipsize, fill, textWidth } from './font.js';
import type { Color, Piece, Pos, Settings, State } from './rules.js';
import { coord, flatCount, hasRoad, key, opposite, scheduledTurn } from './rules.js';
import type { BoardStyle } from './themes.js';
import { compositeColors, isDarkColor, parseHexRgba, resolveTheme } from './themes.js';

export const imageSize = { width: 1200, height: 1200 };
/** A clock as the browser shows it: whole seconds, plus a tenth once under a minute. */
export type Clock = { secs: number; tenth?: number };
export type Scene = {
  settings: Settings;
  state: State;
  names?: Partial<Record<Color, string>>;
  /** Present only once a game has clocks. */
  clocks?: Partial<Record<Color, Clock>>;
};

const { width, height } = imageSize;
/** Picture pixels per CSS pixel, as on a high-density screen. */
const SCALE = 2;
/** What public/styles.css gives the board's host. */
const HOST_PADDING = 12;
// Stack geometry in percent of a square and in squares, as in the browser board.
const SPACING = 7;
const STONE = 0.5;
const RAISE = 0.21;
const MAX_FLATS = 35;
const MAX_CAPS = 8;
const DIRS: Pos[] = [
  { x: 1, y: 0 },
  { x: 0, y: 1 },
  { x: -1, y: 0 },
  { x: 0, y: -1 },
];
const COLORS: Record<Color, string> = { W: 'White', B: 'Black' };
const theme = resolveTheme();
const { colors, vars } = theme;
const pack = promisify(deflate);

type Paint = { r: number; g: number; b: number; a: number };
const paint = (hex: string, opacity = 1): Paint => {
  const { r, g, b, a } = parseHexRgba(hex);
  return { r, g, b, a: a * opacity };
};
const mix = (one: Paint, two: Paint, part: number): Paint => ({
  r: one.r + (two.r - one.r) * part,
  g: one.g + (two.g - one.g) * part,
  b: one.b + (two.b - one.b) * part,
  a: one.a + (two.a - one.a) * part,
});

/** The error function, to within 1.5e-7. */
function erf(x: number): number {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const rest =
    t *
    (0.254829592 + t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429)))) *
    Math.exp(-x * x);
  return x < 0 ? rest - 1 : 1 - rest;
}

class Canvas {
  private readonly pixels: Buffer;

  constructor({ r, g, b }: Paint) {
    this.pixels = Buffer.alloc(width * height * 3, Buffer.from([r, g, b]));
  }

  private blend(x: number, y: number, { r, g, b, a }: Paint, cover: number) {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const at = (y * width + x) * 3,
      k = a * cover,
      px = this.pixels;
    // Each layer rounds to the nearest 8-bit value, as a browser's canvas does.
    px[at] = Math.round(px[at] + (r - px[at]) * k);
    px[at + 1] = Math.round(px[at + 1] + (g - px[at + 1]) * k);
    px[at + 2] = Math.round(px[at + 2] + (b - px[at + 2]) * k);
  }

  /** Fill a box on whole pixels, as a browser snaps the boxes it lays out; the colour may depend on the position. */
  rect(left: number, top: number, w: number, h: number, color: Paint | ((x: number, y: number) => Paint)) {
    const x0 = Math.max(0, Math.round(left)),
      y0 = Math.max(0, Math.round(top));
    const right = Math.min(width, Math.round(left + w)),
      bottom = Math.min(height, Math.round(top + h));
    for (let y = y0; y < bottom; y++)
      for (let x = x0; x < right; x++) {
        this.blend(x, y, typeof color === 'function' ? color(x + 0.5, y + 0.5) : color, 1);
      }
  }

  /** Fill a polygon given as a percentage box: [x0, y0, x1, y1, ...] of a square at a position. */
  polygon(left: number, top: number, size: number, percent: number[], color: Paint) {
    const points: number[] = [];
    percent.forEach((value, i) =>
      points.push(left + (size * value) / 100, top + (size * percent[(i + 2) % percent.length]) / 100),
    );
    fill((x, y, cover) => this.blend(x, y, color, cover), points);
  }

  /**
   * A box around a centre that can be turned, rounded up to a circle, or blurred into a shadow
   * (`blur` is the standard deviation, as a browser's `box-shadow` blur radius is twice that).
   */
  box(cx: number, cy: number, w: number, h: number, color: Paint, { turn = 0, radius = 0, blur = 0 } = {}) {
    const cos = Math.cos(turn),
      sin = Math.sin(turn);
    const reach = Math.hypot(w, h) / 2 + (blur ? 3 * blur : 1);
    const bottom = Math.min(height - 1, Math.ceil(cy + reach)),
      right = Math.min(width - 1, Math.ceil(cx + reach));
    for (let y = Math.max(0, Math.floor(cy - reach)); y <= bottom; y++) {
      for (let x = Math.max(0, Math.floor(cx - reach)); x <= right; x++) {
        const dx = x + 0.5 - cx,
          dy = y + 0.5 - cy;
        const qx = Math.abs(dx * cos + dy * sin) - w / 2 + radius,
          qy = Math.abs(dy * cos - dx * sin) - h / 2 + radius;
        // Math.hypot would take most of the drawing time.
        const distance = (qx > 0 && qy > 0 ? Math.sqrt(qx * qx + qy * qy) : Math.max(qx, qy)) - radius;
        const cover = blur ? 0.5 * (1 - erf(distance / (blur * Math.SQRT2))) : 0.5 - distance;
        if (cover > 0) this.blend(x, y, color, Math.min(1, cover));
      }
    }
  }

  /** Text with its left edge, centre or right edge at `x`, and its baseline at `y`. */
  text(
    value: string,
    x: number,
    y: number,
    size: number,
    color: Paint,
    align: 'left' | 'center' | 'right' = 'left',
    weight: Weight = 'regular',
    from = 0,
    to = width,
  ) {
    const edge =
      align === 'left' ? x : align === 'center' ? x - textWidth(value, size) / 2 : x - textWidth(value, size);
    drawText(
      (px, py, cover) => {
        if (px + 1 > from && px < to) this.blend(px, py, color, cover);
      },
      value,
      edge,
      y,
      size,
      weight,
    );
  }

  async png(): Promise<Buffer> {
    const stride = width * 3;
    const rows = Buffer.alloc((stride + 1) * height); // Each row starts with filter type 0.
    for (let y = 0; y < height; y++) this.pixels.copy(rows, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
    const chunk = (type: string, data: Buffer) => {
      const out = Buffer.alloc(data.length + 12);
      out.writeUInt32BE(data.length);
      out.write(type, 4, 'latin1');
      data.copy(out, 8);
      out.writeUInt32BE(crc32(out.subarray(4, -4)), data.length + 8);
      return out;
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width);
    header.writeUInt32BE(height, 4);
    header.set([8, 2], 8); // 8-bit RGB
    return Buffer.concat([
      Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
      chunk('IHDR', header),
      chunk('IDAT', await pack(rows)),
      chunk('IEND', Buffer.alloc(0)),
    ]);
  }
}

function drawPiece(canvas: Canvas, piece: Piece | 'duck', cx: number, cy: number, unit: number, small = false) {
  const n = piece !== 'duck' && piece.color === 'B' ? 2 : 1;
  const stroke = Math.max(1.5, vars['piece-border-width'] * 0.015 * unit);
  let w = 0.5 * unit,
    h = w,
    turn = 0,
    radius = 0;
  let fill = '#f2c94c',
    border = '#3a2b00';
  if (piece === 'duck') {
    w = h = 0.38 * unit;
    turn = Math.PI / 4;
  } else {
    fill = colors[`player${n}${piece.kind === 'F' ? 'flat' : 'special'}`];
    border = colors[`player${n}border`];
    if (piece.kind === 'S') {
      w = 0.1875 * unit;
      turn = ((n === 1 ? -1 : 1) * Math.PI) / 4;
    }
    if (piece.kind === 'C') radius = w / 2;
    if (small) {
      cx += 0.325 * unit;
      cy += 0.21 * unit;
      w = 0.15 * unit;
      h = 0.08 * unit;
    }
  }
  const shadow = { turn, radius };
  canvas.box(cx, cy + stroke / 2 + 0.02 * unit, w, h, paint(colors.umbra), {
    ...shadow,
    blur: (stroke + 0.03 * unit) / 2,
  });
  canvas.box(cx, cy, w, h, paint(border), shadow);
  canvas.box(cx, cy, w - 2 * stroke, h - 2 * stroke, paint(fill), { turn, radius: Math.max(0, radius - stroke) });
}

/** Road links of every square in screen directions, and the squares of a winning road. */
function roads(state: State, settings: Settings) {
  const { size } = settings;
  const colorAt = (p: Pos): Color | undefined => {
    const piece = state.board[key(p)]?.at(-1);
    return piece && piece.kind !== 'S' ? piece.color : undefined;
  };
  const inside = (p: Pos) => p.x >= 0 && p.y >= 0 && p.x < size && p.y < size;
  const wrap = (v: number) => (v + size) % size;
  const out = new Map<string, { color: Color; n: boolean; e: boolean; s: boolean; w: boolean; win: boolean }>();
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const p = { x, y },
        color = colorAt(p);
      if (!color) continue;
      const { torus } = settings.sides[color];
      const link = (vector: Pos) => {
        const q = { x: p.x + vector.x, y: p.y + vector.y };
        // Past the edge of the board the link wraps, or, on a plain board, simply runs to the edge.
        return inside(q) ? colorAt(q) === color : !torus || colorAt({ x: wrap(q.x), y: wrap(q.y) }) === color;
      };
      out.set(key(p), {
        color,
        n: link({ x: 0, y: 1 }),
        e: link({ x: 1, y: 0 }),
        s: link({ x: 0, y: -1 }),
        w: link({ x: -1, y: 0 }),
        win: false,
      });
    }
  const { result } = state;
  if (result?.reason === 'road' && result.winner) {
    const mark = (color: Color) => {
      if (settings.sides[color].torus) return hasRoad(state, settings, color);
      let found = false;
      const seen = new Set<string>();
      for (const [start, info] of out) {
        if (seen.has(start) || info.color !== color) continue;
        const [sx, sy] = start.split(',').map(Number);
        const group: Pos[] = [{ x: sx, y: sy }];
        seen.add(start);
        for (const p of group)
          for (const vector of DIRS) {
            const q = { x: p.x + vector.x, y: p.y + vector.y },
              id = key(q);
            if (!seen.has(id) && out.get(id)?.color === color) {
              seen.add(id);
              group.push(q);
            }
          }
        const touches = (edge: (p: Pos) => boolean) => group.some(edge);
        if (
          (touches(p => p.x === 0) && touches(p => p.x === size - 1)) ||
          (touches(p => p.y === 0) && touches(p => p.y === size - 1))
        ) {
          found = true;
          for (const p of group) out.get(key(p))!.win = true;
        }
      }
      return found;
    };
    if (!mark(result.winner) && settings.sides[result.winner].road === 'crossroads') mark(opposite(result.winner));
  }
  return out;
}

function ringOf(p: Pos, size: number): number {
  const offset = (size - 1) / 2;
  const depth = (v: number) => 1 + Math.round(offset - Math.abs(v - offset));
  let ring = Math.min(depth(p.x), depth(p.y));
  if (theme.fromCenter) ring = Math.round(size / 2) - ring + 1;
  return ring > theme.rings || ring < 1 ? 0 : ring;
}

/** Text colour that reads on a square, given everything painted on it. */
function inkOn(p: Pos, ring: number, last: number): string {
  const checkerDark = theme.boardChecker && (p.x + p.y) % 2 === 0;
  const diamonds = theme.boardStyle === 'diamonds3';
  let base = colors[checkerDark !== diamonds ? 'board2' : 'board1'];
  if (!diamonds) {
    if (ring) base = compositeColors(base, colors[`ring${ring}` as 'ring1'], vars['rings-opacity']);
    if (last) base = compositeColors(base, colors.primary, last);
  }
  return isDarkColor(base) ? colors.textLight : colors.textDark;
}

function komiText(komi: number): string {
  const abs = Math.abs(komi);
  return Number.isInteger(abs) ? String(abs) : abs < 1 ? '1/2' : `${Math.floor(abs)}.5`;
}

/** The corner a style cuts off a square, and how far it insets the square's face, in fractions of the square. */
const FACETS: Partial<Record<BoardStyle, number[]>> = {
  diamonds1: [10, 0, 90, 0, 100, 10, 100, 90, 90, 100, 10, 100, 0, 90, 0, 10],
  diamonds2: [30, 0, 70, 0, 100, 30, 100, 70, 70, 100, 30, 100, 0, 70, 0, 30],
  diamonds3: [50, 0, 100, 50, 50, 100, 0, 50],
};
const INSETS: Record<BoardStyle, number> = {
  blank: 0,
  diamonds1: 0,
  diamonds2: 0,
  diamonds3: 0,
  grid1: 0.01,
  grid2: 0.03,
  grid3: 0.06,
};

export function boardImage({ settings, state, names, clocks }: Scene): Promise<Buffer> {
  const { size, holes } = settings;
  const canvas = new Canvas(paint(colors.secondary));
  // Size the board for its host the way Board.fit() does, then halve the picture to get CSS pixels.
  const host = height / SCALE - 2 * HOST_PADDING;
  const chrome = (board: number) => {
    const font = Math.min(26, board * 0.04375),
      label = 1.4 * font;
    const clockHeight = clocks ? Math.max(18, 1.15 * font) : 0;
    return {
      font,
      label,
      clockHeight,
      left: label,
      right: (1.75 * board) / size,
      top: clockHeight + font * 2.2 + (settings.order === 'thue-morse' ? board / 20 : 0),
      bottom: label,
    };
  };
  let board = host;
  for (let i = 0; i < 4; i++) {
    const c = chrome(board);
    board *= Math.min(1, host / (c.left + board + c.right), host / (c.top + board + c.bottom));
  }
  const { sides } = settings;
  if ([sides.W, sides.B].some(side => side.void !== 'off' && !side.torus)) {
    // A void spread steps one square off the board, so that ring has to fit on every side.
    for (let i = 0; i < 40; i++) {
      const c = chrome(board);
      const x = (host - c.left - board - c.right) / 2,
        y = (host - c.top - board - c.bottom) / 2;
      if (Math.min(x + c.left, x + c.right, y + c.top, y + c.bottom) >= board / size) break;
      board *= 0.98;
    }
  }
  board = Math.max(96, Math.floor(board));
  const { font, label, clockHeight, top, bottom } = chrome(board);
  // Everything below is in picture pixels, from the top left corner of the board's own layout.
  const F = font * SCALE,
    L = label * SCALE,
    S = (board * SCALE) / size,
    B = board * SCALE;
  const x = (width - (label + board + (1.75 * board) / size) * SCALE) / 2,
    y = (height - (top + board + bottom) * SCALE) / 2;
  // The turn strip and the grid share the middle column, which starts after the rank labels.
  const column = x + L,
    gridTop = y + top * SCALE;
  // The Thue-Morse order sits between the flat counts and the grid, so everything above makes way.
  const order = settings.order === 'thue-morse' && !state.result ? B / 20 : 0;
  const namesTop = gridTop - 2.2 * F - order,
    clocksTop = namesTop - clockHeight * SCALE;
  const axisPaint = paint(theme.secondaryDark ? colors.textLight : colors.textDark);
  const turnless = settings.order === 'simultak' || settings.order === 'kung-fu';

  if (clocks) {
    const em = Math.max(11, 0.72 * font) * SCALE;
    for (const color of ['W', 'B'] as const) {
      const n = color === 'W' ? 1 : 2,
        display = clocks[color];
      const whole = !display
        ? '\u2014'
        : display.tenth !== undefined
          ? `${display.secs}.`
          : `${Math.floor(display.secs / 60)}:${String(display.secs % 60).padStart(2, '0')}`;
      const tenth = display?.tenth === undefined ? '' : String(display.tenth);
      const textPaint = paint(theme[`player${n}Dark`] ? colors.textLight : colors.textDark);
      const boxWidth = 1.1 * em + textWidth(whole, em) + textWidth(tenth, 0.72 * em);
      const left = color === 'W' ? column : column + B - boxWidth;
      const textY = clocksTop + (clockHeight * SCALE - em) / 2 + baseline(em, em);
      canvas.rect(left, clocksTop, boxWidth, clockHeight * SCALE, paint(colors[`player${n}`]));
      canvas.text(whole, left + 0.55 * em, textY, em, textPaint, 'left', 'bold');
      canvas.text(tenth, left + 0.55 * em + textWidth(whole, em), textY, 0.72 * em, textPaint, 'left', 'bold');
    }
  }

  // The flat count splits the bar between the players; its underline marks whose turn it is.
  const score = flatCount(state, settings);
  const flats = { W: score.W, B: score.B - settings.komi };
  const bonus = { W: Math.max(0, -settings.komi), B: Math.max(0, settings.komi) };
  const sum = score.W + bonus.W + flats.B + bonus.B;
  const share = sum > 0 ? Math.max(100 / size, Math.min(100 - 100 / size, (100 * (flats.W + bonus.W)) / sum)) : 50;
  const small = 0.85 * F,
    namesY = namesTop + baseline(1.75 * F, small);
  const labelY = (top: number) => top + baseline(small, small);
  for (const color of ['W', 'B'] as const) {
    const n = color === 'W' ? 1 : 2,
      white = color === 'W';
    const width = (B * (white ? share : 100 - share)) / 100,
      left = white ? column : column + B - width;
    const textPaint = paint(theme[`player${n}Dark`] ? colors.textLight : colors.textDark);
    canvas.rect(left, namesTop, width, 1.75 * F, paint(colors[`player${n}`]));
    const total = flats[color] + bonus[color];
    if (bonus[color] && total > 0) {
      const strip = (width * bonus[color]) / total;
      canvas.rect(
        white ? left + width - strip : left,
        namesTop,
        strip,
        1.75 * F,
        paint(theme[`player${n}Dark`] ? '#ffffff' : '#000000', 0.16),
      );
    }
    const extra = bonus[color] ? komiText(bonus[color]) : '';
    const count = !extra ? String(flats[color]) : white ? `${extra}+${flats.W}` : `${flats.B}+${extra}`;
    const countWidth = textWidth(count, small);
    canvas.text(
      ellipsize(names?.[color] || COLORS[color], small, width - 0.9 * F - 0.5 * F - countWidth),
      white ? left + 0.45 * F : left + width - 0.45 * F,
      namesY,
      small,
      textPaint,
      white ? 'left' : 'right',
      'semibold',
      left,
      left + width,
    );
    canvas.text(
      count,
      white ? left + width - 0.45 * F : left + 0.45 * F,
      namesY,
      small,
      textPaint,
      white ? 'right' : 'left',
      'bold',
      left,
      left + width,
    );
  }
  const lit = (color: Color) => (state.result ? 0 : turnless ? 0.7 : state.turn === color ? 1 : 0);
  canvas.rect(column, namesTop + 1.75 * F, (B * share) / 100, 0.45 * F, paint(colors.primary, lit('W')));
  canvas.rect(
    column + (B * share) / 100,
    namesTop + 1.75 * F,
    (B * (100 - share)) / 100,
    0.45 * F,
    paint(colors.primary, lit('B')),
  );
  if (order) {
    for (let offset = 0; offset < 20; offset++) {
      const color = scheduledTurn(state.ply, state.turn, 'thue-morse', offset);
      canvas.rect(
        column + (offset * B) / 20,
        namesTop + 2.2 * F,
        B / 20,
        order,
        paint(colors[color === 'W' ? 'player1' : 'player2']),
      );
    }
  }
  canvas.text(
    `${Math.floor(state.ply / 2) + 1}.`,
    column + B + 0.875 * S,
    (gridTop - clocksTop - 1.3 * F) / 2 + labelY(clocksTop),
    small,
    axisPaint,
    'center',
    'semibold',
  );

  // Coordinates: ranks down the left edge, files along the bottom.
  for (let i = 0; i < size; i++) {
    canvas.text(String(size - i), x + L / 2, labelY(gridTop + (i + 0.5) * S - small / 2), small, axisPaint, 'center');
    canvas.text(
      coord({ x: i, y: 0 })[0],
      column + (i + 0.5) * S,
      labelY(gridTop + B + L / 2 - small / 2),
      small,
      axisPaint,
      'center',
    );
  }

  // Reserves: one strip per colour next to the grid, capstones at the far end, flats in a pile,
  // and the count of stones below. Slots follow the starting reserve, so pieces keep their place.
  // Drawn before the grid, which lies over them: the torus outline reaches into this area.
  const reservesLeft = column + B,
    cardWidth = 0.875 * S;
  canvas.rect(reservesLeft, gridTop, 2 * cardWidth, B, paint(colors.board3));
  for (const color of ['W', 'B'] as const) {
    const n = color === 'W' ? 1 : 2,
      start = sides[color];
    const reserve = state.reserves?.[color] ?? { stones: 0, caps: 0 };
    const capSlots = Math.min(MAX_CAPS, Math.max(reserve.caps, start.caps));
    const capStep = capSlots > 1 ? Math.min(0.32, 1 / (capSlots - 1)) : 0;
    const capZone = capSlots ? 0.1 + (capSlots - 1) * capStep + STONE + RAISE + 0.09 : 0;
    const flatSlots = Math.min(MAX_FLATS, Math.max(reserve.stones, start.stones));
    const room = size - capZone - STONE - (0.12 + RAISE + 0.14);
    const flatStep = flatSlots > 1 ? Math.min(0.11, Math.max(0, room) / (flatSlots - 1)) : 0;
    const cx = reservesLeft + (color === 'W' ? 0.5 : 1.5) * cardWidth;
    const shownCap = Math.min(reserve.caps, MAX_CAPS),
      shownFlat = Math.min(reserve.stones, MAX_FLATS);
    for (let i = 0; i < shownFlat; i++)
      drawPiece(canvas, { color, kind: 'F' }, cx, gridTop + B - (0.12 + i * flatStep + STONE / 2) * S, S);
    for (let i = 0; i < shownCap; i++)
      drawPiece(canvas, { color, kind: 'C' }, cx, gridTop + (capZone - 0.1 - i * capStep - STONE / 2) * S, S);
    if (reserve.caps > 3) {
      const size = Math.min(0.16 * S, 15 * SCALE),
        cy = gridTop + (capZone - 0.1 - (shownCap - 1) * capStep - STONE / 2) * S;
      canvas.text(
        String(reserve.caps),
        cx,
        cy - size / 2 + baseline(size, size),
        size,
        paint(theme[`player${n}SpecialDark`] ? colors.textLight : colors.textDark),
        'center',
        'bold',
      );
    }
    canvas.text(String(reserve.stones), cx, labelY(gridTop + B + L / 2 - small / 2), small, axisPaint, 'center');
  }

  canvas.rect(column, gridTop, B, B, paint(colors.board1));
  if (sides.W.torus || sides.B.torus) {
    const gap = 2 * SCALE,
      edge = 1 * SCALE,
      dash = 3 * SCALE,
      step = 5 * SCALE,
      color = paint(colors.primary);
    const far = B + 2 * (gap + edge);
    for (let at = 0; at < far; at += step) {
      const run = Math.min(dash, far - at);
      canvas.rect(column - gap - edge + at, gridTop - gap - edge, run, edge, color);
      canvas.rect(column - gap - edge + at, gridTop + B + gap, run, edge, color);
      canvas.rect(column - gap - edge, gridTop - gap - edge + at, edge, run, color);
      canvas.rect(column + B + gap, gridTop - gap - edge + at, edge, run, color);
    }
  }

  // Squares: a face inset in a darker gap, the ring colour, and the highlight on the last move.
  const inset = INSETS[theme.boardStyle] * S,
    facet = FACETS[theme.boardStyle];
  const face = (left: number, top: number, color: Paint) =>
    facet
      ? canvas.polygon(left + inset, top + inset, S - 2 * inset, facet, color)
      : canvas.rect(left + inset, top + inset, S - 2 * inset, S - 2 * inset, color);
  const holePaint = [paint('#0c0c0c'), paint('#1c1c1c')];
  const hole = (left: number, top: number) =>
    canvas.rect(left, top, S, S, (px, py) => {
      // Two bands of a -45 degree gradient, each 0.07 of the square wide.
      const band = 0.07 * S,
        along = (((Math.SQRT2 * S - (px - left + py - top) / Math.SQRT2) % (2 * band)) + 2 * band) % (2 * band);
      const inner = along < band ? along : along - 2 * band; // Signed distance to the band's nearer edge.
      return mix(holePaint[1], holePaint[0], Math.max(0, Math.min(1, 0.5 + inner)));
    });
  const last = new Set(state.last.map(key)),
    primary = state.last.at(-1);
  const lastInk = new Map<string, number>();
  for (let row = 0; row < size; row++)
    for (let col = 0; col < size; col++) {
      const p = { x: col, y: size - 1 - row },
        id = key(p);
      const left = column + col * S,
        top = gridTop + row * S;
      if (holes.includes(id)) {
        hole(left, top);
        continue;
      }
      const dark = theme.boardChecker && (col + size - 1 - row) % 2 === 0;
      if (theme.boardStyle !== 'blank' || dark) canvas.rect(left, top, S, S, paint(colors.board2));
      if (theme.boardStyle !== 'blank') face(left, top, paint(colors[dark ? 'board2' : 'board1']));
      const ring = ringOf(p, size);
      if (ring) face(left, top, paint(colors[`ring${ring}` as 'ring1'], vars['rings-opacity']));
      if (last.has(id)) {
        const main = primary && primary.x === p.x && primary.y === p.y;
        face(left, top, paint(colors.primary, main ? 0.72 : 0.4));
        lastInk.set(id, main ? 0.72 : 0.4);
      }
    }

  // Roads: a centre and a link towards each neighbour of the same colour. Each link covers the
  // third of its square nearest the neighbour, and a northern or eastern one reaches on into the
  // neighbour, so where both squares link the strip is painted twice. A link past the board edge
  // would reach round the torus, so it stops at the edge of the grid.
  const third = S / 3;
  for (const [id, road] of roads(state, settings)) {
    if (!road.n && !road.e && !road.s && !road.w) continue;
    const [col, row] = id.split(',').map(Number);
    const left = column + col * S,
      top = gridTop + (size - 1 - row) * S;
    const color = paint(colors[road.color === 'W' ? 'player1road' : 'player2road'], road.win ? 0.82 : 0.22);
    if (road.n)
      canvas.rect(
        left + third,
        row === size - 1 ? top : top - third,
        third,
        row === size - 1 ? third : 2 * third,
        color,
      );
    if (road.s) canvas.rect(left + third, top + 2 * third, third, third, color);
    if (road.e) canvas.rect(left + 2 * third, top + third, col === size - 1 ? third : 2 * third, third, color);
    if (road.w) canvas.rect(left, top + third, third, third, color);
    canvas.rect(left + third, top + third, third, third, color);
  }

  // Pieces: lower pieces first across the whole board, since a stack may reach over the square behind it.
  const placed: { piece: Piece | 'duck'; z: number; x: number; y: number; small: boolean }[] = [];
  const counts: { p: Pos; n: number; ink: string }[] = [];
  // Squares go in the browser's order, not the board's, as that settles which of two equal layers is on top.
  for (let row = 0; row < size; row++)
    for (let col = 0; col < size; col++) {
      const page = { x: col, y: row },
        id = key(page),
        stack = state.board[id];
      if (!stack?.length) continue;
      const left = column + col * S,
        top = gridTop + (size - 1 - row) * S;
      const carry = Math.max(1, sides[stack[stack.length - 1].color].carry),
        buried = Math.max(0, stack.length - carry);
      const overflow = Math.max(0, stack.length - 10 - carry);
      stack.forEach((piece, z) => {
        if (z < overflow) return;
        const small = z < buried,
          level = small ? z - overflow : z - buried;
        const rise = ((SPACING * (piece.kind === 'S' && stack.length > 1 ? level - 1 : level)) / 100) * S;
        placed.push({ piece, z, small, x: left + S / 2, y: top + S / 2 - rise });
      });
      if (stack.length > 1) {
        const main = lastInk.get(id);
        counts.push({ p: page, n: stack.length, ink: inkOn(page, ringOf(page, size), main ?? 0) });
      }
    }
  if (state.duck) {
    const left = column + state.duck.x * S,
      top = gridTop + (size - 1 - state.duck.y) * S;
    placed.push({ piece: 'duck', z: 14, small: false, x: left + S / 2, y: top + S / 2 });
  }
  placed.sort((a, b) => a.z - b.z);
  for (const { piece, x: cx, y: cy, small } of placed) drawPiece(canvas, piece, cx, cy, S, small);

  // The number of stones in a stack, over its own pieces.
  const countSize = Math.min(0.16 * S, 14 * SCALE);
  for (const { p, n, ink } of counts) {
    const left = column + p.x * S,
      top = gridTop + (size - 1 - p.y) * S;
    const bottom = top + S - inset - 0.25 * countSize;
    canvas.text(
      String(n),
      left + S - inset - 0.3 * countSize,
      bottom - countSize + baseline(countSize, countSize),
      countSize,
      paint(ink),
      'right',
      'bold',
    );
  }

  return canvas.png();
}
