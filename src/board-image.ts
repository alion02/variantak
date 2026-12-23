// Draws the board as a PNG for link embeds, which take neither SVG nor script.
import { promisify } from 'node:util';
import { crc32, deflate } from 'node:zlib';
import { hasRoad, key, opposite, type Color, type Piece, type Pos, type Settings, type State } from './rules.js';
import { parseHexRgba, resolveTheme } from './themes.js';

export const imageSize = { width: 1200, height: 630 };
/** Without a state the whole board is drawn under fog. */
export type Scene = { settings: Settings; state?: State };

const { width, height } = imageSize;
const BOARD = 576;
/** Square size that the reserve piles are drawn at, whatever the board size. */
const PILE = 120;
const MAX_PILE = 50;
const MAX_CAPS = 8;
/** As in the browser: how far each piece of a stack is raised, in squares. */
const SPACING = 0.07;
const theme = resolveTheme();
const { colors } = theme;
const pack = promisify(deflate);

type Paint = { r: number; g: number; b: number; a: number };
const paint = (hex: string, opacity = 1): Paint => {
  const { r, g, b, a } = parseHexRgba(hex);
  return { r, g, b, a: a * opacity };
};

class Canvas {
  private readonly pixels: Buffer;

  constructor({ r, g, b }: Paint) { this.pixels = Buffer.alloc(width * height * 3, Buffer.from([r, g, b])); }

  private blend(x: number, y: number, { r, g, b, a }: Paint, cover: number) {
    const at = (y * width + x) * 3, k = a * cover, px = this.pixels;
    px[at] += (r - px[at]) * k;
    px[at + 1] += (g - px[at + 1]) * k;
    px[at + 2] += (b - px[at + 2]) * k;
  }

  /** Fill whole pixels; the colour may depend on the position. */
  rect(left: number, top: number, w: number, h: number, color: Paint | ((x: number, y: number) => Paint)) {
    const right = Math.min(width, Math.round(left + w)), bottom = Math.min(height, Math.round(top + h));
    for (let y = Math.max(0, Math.round(top)); y < bottom; y++) {
      for (let x = Math.max(0, Math.round(left)); x < right; x++) this.blend(x, y, typeof color === 'function' ? color(x, y) : color, 1);
    }
  }

  /** A smooth-edged box around a centre. It can be turned, rounded up to a circle, or blurred into a shadow. */
  box(cx: number, cy: number, w: number, h: number, color: Paint, { turn = 0, radius = 0, blur = 1 } = {}) {
    const cos = Math.cos(turn), sin = Math.sin(turn);
    const reach = Math.hypot(w, h) / 2 + blur;
    const bottom = Math.min(height - 1, Math.ceil(cy + reach)), right = Math.min(width - 1, Math.ceil(cx + reach));
    for (let y = Math.max(0, Math.floor(cy - reach)); y <= bottom; y++) {
      for (let x = Math.max(0, Math.floor(cx - reach)); x <= right; x++) {
        const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
        const qx = Math.abs(dx * cos + dy * sin) - w / 2 + radius, qy = Math.abs(dy * cos - dx * sin) - h / 2 + radius;
        // Math.hypot would take most of the drawing time.
        const distance = (qx > 0 && qy > 0 ? Math.sqrt(qx * qx + qy * qy) : Math.max(qx, qy)) - radius;
        const cover = 0.5 - distance / blur;
        if (cover > 0) this.blend(x, y, color, Math.min(1, cover));
      }
    }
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
      Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', header), chunk('IDAT', await pack(rows)), chunk('IEND', Buffer.alloc(0)),
    ]);
  }
}

function drawPiece(canvas: Canvas, piece: Piece | 'duck', cx: number, cy: number, unit: number, small = false) {
  const n = piece !== 'duck' && piece.color === 'B' ? 2 : 1;
  const stroke = Math.max(1.5, theme.vars['piece-border-width'] * 0.015 * unit);
  let w = 0.5 * unit, h = w, turn = 0, radius = 0;
  let fill = '#f2c94c', border = '#3a2b00';
  if (piece === 'duck') {
    w = h = 0.38 * unit;
    turn = Math.PI / 4;
  } else {
    fill = colors[`player${n}${piece.kind === 'F' ? 'flat' : 'special'}`];
    border = colors[`player${n}border`];
    if (piece.kind === 'S') { w = 0.1875 * unit; turn = (n === 1 ? -1 : 1) * Math.PI / 4; }
    if (piece.kind === 'C') radius = w / 2;
    if (small) { cx += 0.325 * unit; cy += 0.21 * unit; w = 0.15 * unit; h = 0.08 * unit; }
  }
  canvas.box(cx, cy + 0.0275 * unit, w, h, paint(colors.umbra, 1.5), { turn, radius, blur: 0.09 * unit });
  canvas.box(cx, cy, w, h, paint(border), { turn, radius });
  canvas.box(cx, cy, w - 2 * stroke, h - 2 * stroke, paint(fill), { turn, radius: Math.max(0, radius - stroke) });
}

const dirs = [{ x: 1, y: 0 }, { x: 0, y: 1 }, { x: -1, y: 0 }, { x: 0, y: -1 }];
/** The connected squares that won the game, if a road did. */
function winningRoad(state: State, settings: Settings): { color: Color; squares: Set<string> } | undefined {
  const { result } = state;
  if (result?.reason !== 'road' || !result.winner) return;
  const { size } = settings;
  for (const color of [result.winner, opposite(result.winner)]) { // Crossroads can be won on the other player's road.
    const seen = new Set<string>();
    const wrap = (v: number) => settings.sides[color].torus ? (v + size) % size : v;
    for (const start of Object.keys(state.board)) {
      const squares = new Set<string>(), queue = [start];
      for (const k of queue) {
        const piece = state.board[k]?.at(-1);
        if (seen.has(k) || piece?.color !== color || piece.kind === 'S') continue;
        seen.add(k);
        squares.add(k);
        const [x, y] = k.split(',').map(Number);
        for (const d of dirs) queue.push(key({ x: wrap(x + d.x), y: wrap(y + d.y) }));
      }
      const board = Object.fromEntries([...squares].map(k => [k, state.board[k]]));
      if (squares.size && hasRoad({ ...state, board }, settings, color)) return { color, squares };
    }
  }
}

function ringOf(p: Pos, size: number): number {
  const offset = (size - 1) / 2;
  const depth = (v: number) => 1 + Math.round(offset - Math.abs(v - offset));
  const ring = Math.round(size / 2) - Math.min(depth(p.x), depth(p.y)) + 1;
  return ring > theme.rings || ring < 1 ? 0 : ring;
}

const hatch = (one: Paint, two: Paint, band: number, slope: number) => (x: number, y: number) => Math.floor((x + slope * y + height) / band) % 2 ? one : two;

export function boardImage({ settings, state }: Scene): Promise<Buffer> {
  const { size, holes } = settings;
  const canvas = new Canvas(paint(colors.secondary));
  const unit = Math.floor(BOARD / size), board = unit * size;
  const left = (width - board) / 2, top = (height - board) / 2;
  const corner = (p: Pos) => ({ x: left + p.x * unit, y: top + (size - 1 - p.y) * unit });

  const { W, B } = settings.sides;
  if (W.torus || B.torus) {
    const color = paint(colors.primary), gap = 7;
    for (let i = -gap; i < board + gap; i += 16) {
      for (const edge of [-gap, board + gap - 3]) {
        canvas.rect(left + i, top + edge, Math.min(9, board + gap - i), 3, color);
        canvas.rect(left + edge, top + i, 3, Math.min(9, board + gap - i), color);
      }
    }
  }

  const last = new Set(state?.last.map(key));
  const road = state && winningRoad(state, settings);
  const hole = hatch(paint('#0c0c0c'), paint('#1c1c1c'), unit * 0.1, 1);
  const fog = hatch(paint('#0c0e12', 0.7), paint('#1a1e26', 0.5), unit * 0.11, -1);
  const inset = Math.max(1, Math.round(unit * 0.03));
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const at = corner({ x, y }), k = key({ x, y });
    if (holes.includes(k)) { canvas.rect(at.x, at.y, unit, unit, hole); continue; }
    const face = (color: Paint) => canvas.rect(at.x + inset, at.y + inset, unit - 2 * inset, unit - 2 * inset, color);
    canvas.rect(at.x, at.y, unit, unit, paint(colors.board2));
    face(paint(colors.board1));
    const ring = ringOf({ x, y }, size);
    if (ring) face(paint(colors[`ring${ring}` as 'ring1'], theme.vars['rings-opacity']));
    if (last.has(k)) face(paint(colors.primary, 0.5));
    if (!state) canvas.rect(at.x, at.y, unit, unit, fog);
  }
  if (!state) return canvas.png();

  if (road) {
    const color = paint(colors[road.color === 'W' ? 'player1road' : 'player2road'], 0.82);
    const third = Math.round(unit / 3), far = unit - third, { torus } = settings.sides[road.color];
    for (const k of road.squares) {
      const [x, y] = k.split(',').map(Number), at = corner({ x, y });
      canvas.rect(at.x + third, at.y + third, far - third, far - third, color);
      for (const d of dirs) {
        const nx = x + d.x, ny = y + d.y;
        const inside = nx >= 0 && nx < size && ny >= 0 && ny < size;
        const linked = inside ? road.squares.has(key({ x: nx, y: ny }))
          : !torus || road.squares.has(key({ x: (nx + size) % size, y: (ny + size) % size }));
        if (!linked) continue;
        if (d.x) canvas.rect(at.x + (d.x > 0 ? far : 0), at.y + third, third, far - third, color);
        else canvas.rect(at.x + third, at.y + (d.y < 0 ? far : 0), far - third, third, color);
      }
    }
  }

  // Lower pieces first across the whole board, since a stack may reach over the square behind it.
  const pieces: { piece: Piece; z: number; x: number; y: number; small: boolean }[] = [];
  for (const [k, stack] of Object.entries(state.board)) {
    if (!stack.length) continue;
    const [x, y] = k.split(',').map(Number), at = corner({ x, y });
    const carry = Math.max(1, settings.sides[stack[stack.length - 1].color].carry);
    const buried = Math.max(0, stack.length - carry), overflow = Math.max(0, buried - 10);
    stack.forEach((piece, z) => {
      if (z < overflow) return;
      const small = z < buried;
      const level = (small ? z - overflow : z - buried) - (piece.kind === 'S' && stack.length > 1 ? 1 : 0);
      pieces.push({ piece, z, small, x: at.x + unit / 2, y: at.y + unit / 2 - level * SPACING * unit });
    });
  }
  pieces.sort((a, b) => a.z - b.z);
  for (const { piece, x, y, small } of pieces) drawPiece(canvas, piece, x, y, unit, small);
  if (state.duck) {
    const at = corner(state.duck);
    drawPiece(canvas, 'duck', at.x + unit / 2, at.y + unit / 2, unit);
  }

  // What each side has left: capstones on top, flats below, and a bar under the winner or the player to move.
  const floor = top + board;
  const turnless = settings.order === 'simultak' || settings.order === 'kung-fu';
  const marked = state.result ? state.result.winner : turnless ? undefined : state.turn;
  for (const color of ['W', 'B'] as const) {
    const cx = color === 'W' ? left / 2 : width - left / 2;
    const { stones, caps } = state.reserves?.[color] ?? { stones: 0, caps: 0 };
    const pile = (kind: 'F' | 'C', count: number, bottom: number, room: number) => {
      const step = Math.min(SPACING * PILE, room / count);
      for (let i = 0; i < count; i++) drawPiece(canvas, { color, kind }, cx, bottom - PILE / 4 - i * step, PILE);
    };
    pile('F', Math.min(stones, MAX_PILE), floor - 24, 330);
    pile('C', Math.min(caps, MAX_CAPS), top + PILE / 2 + 60, 60);
    if (marked === color) canvas.rect(cx - PILE / 2, floor - 8, PILE, 8, paint(colors.primary));
  }
  return canvas.png();
}
