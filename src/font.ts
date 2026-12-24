// Text for the board picture: fills the outlines in ./font-glyphs.ts, one scanline at a time.
import { advance, ascent, bold, descent, missing, regular, unitsPerEm } from './font-glyphs.js';

export type Weight = 'regular' | 'bold';
/** Receives every pixel of a shape with how much of the pixel it covers (0..1). */
export type Put = (x: number, y: number, cover: number) => void;
/** Straight pieces per curve, and scanlines per pixel row. */
const CURVE_STEPS = 6;
const SCANLINES = 4;
const BIAS = 2048;
const DIGIT = new Map([...'0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_'].map((char, i) => [char, i]));
const GLYPHS: Record<Weight, Record<string, string>> = { regular, bold };
/** Every character is as wide as the others, as in any monospace font. */
const ADVANCE = advance / unitsPerEm;

/** The width of a string at a font size. */
export function textWidth(text: string, size: number): number {
  return fold(text).length * ADVANCE * size;
}

/**
 * Where a line's baseline sits below its top edge, as the browser lays the line out: the font's
 * ascender and descender are centred within the line's height.
 */
export function baseline(lineHeight: number, size: number): number {
  return (lineHeight - (ascent + descent) / unitsPerEm * size) / 2 + ascent / unitsPerEm * size;
}

/**
 * Shorten a string to a width the way `text-overflow: ellipsis` does. Returns the text itself when
 * it fits and nothing when not even the ellipsis does.
 */
export function ellipsize(text: string, size: number, width: number): string {
  const chars = fold(text);
  if (chars.length * ADVANCE * size <= width) return chars.join('');
  const room = Math.floor(width / (ADVANCE * size)) - 1;
  return room > 0 ? `${chars.slice(0, room).join('')}\u2026` : '';
}

/**
 * Draw text with its left edge at `left` and its baseline at `baseline`. `put` receives every
 * pixel of it with how much of the pixel the glyphs cover (0..1).
 */
export function drawText(put: Put, text: string, left: number, baseline: number, size: number, weight: Weight = 'regular'): void {
  const scale = size / unitsPerEm;
  for (const char of fold(text)) {
    const edges = outline(GLYPHS[weight][char] ?? missing[weight]);
    // Font units point up; pixel rows count down.
    if (edges.length) fill(put, edges.map((value, i) => i % 2 ? baseline - value * scale : left + value * scale));
    left += ADVANCE * size;
  }
}

/**
 * The characters to draw. Accented letters fall back to the plain letter they are built on, since
 * the outlines hold only the characters a board needs; anything else shows as the font's own
 * missing-glyph box.
 */
function fold(text: string): string[] {
  return [...text].map(char => char in regular ? char : [...char.normalize('NFKD')].find(base => base in regular && base !== char) ?? char);
}

const outlines = new Map<string, number[]>();
/** A glyph's edges as [x0, y0, x1, y1, ...] in font units, with every curve cut into short lines. */
function outline(source: string): number[] {
  const cached = outlines.get(source);
  if (cached) return cached;
  const edges: number[] = [];
  type Point = { x: number; y: number; on: boolean };
  for (const contour of source.split(' ')) {
    if (!contour) continue;
    const points: Point[] = [];
    for (let i = 0; i < contour.length; i += 5) {
      const number = (at: number) => DIGIT.get(contour[at])! * 64 + DIGIT.get(contour[at + 1])!;
      points.push({ x: number(i) - BIAS, y: number(i + 2) - BIAS, on: contour[i + 4] === '1' });
    }
    const n = points.length;
    const at = (i: number) => points[((i % n) + n) % n];
    const midpoint = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, on: true });
    // Walk the contour from a point on it. When every point is a control point, start halfway
    // between the last and the first, which is where the outline passes.
    const start = points.findIndex(point => point.on);
    let current: Point = start < 0 ? midpoint(at(-1), at(0)) : points[start];
    const to = (x: number, y: number) => {
      if (current.x !== x || current.y !== y) edges.push(current.x, current.y, x, y);
      current = { x, y, on: true };
    };
    for (let k = 1, last = start < 0 ? n - 1 : n; k <= last; k++) {
      const point = at(start + k);
      if (point.on) { to(point.x, point.y); continue; }
      // A curve bends towards the control point, ending on the next point on the outline, or
      // halfway to the next control point when that one is not on the outline either.
      const next = at(start + k + 1);
      const end = next.on ? next : midpoint(point, next);
      const { x: ax, y: ay } = current;
      for (let step = 1; step <= CURVE_STEPS; step++) {
        const t = step / CURVE_STEPS, s = 1 - t;
        to(s * s * ax + 2 * s * t * point.x + t * t * end.x, s * s * ay + 2 * s * t * point.y + t * t * end.y);
      }
      if (next.on) k++;
    }
  }
  outlines.set(source, edges);
  return edges;
}

/**
 * Fill closed outlines given as [x0, y0, x1, y1, ...] in pixels, blending each pixel by the part
 * of it that lies inside.
 */
export function fill(put: Put, points: number[]): void {
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < points.length; i += 2) {
    minX = Math.min(minX, points[i]); maxX = Math.max(maxX, points[i]);
    minY = Math.min(minY, points[i + 1]); maxY = Math.max(maxY, points[i + 1]);
  }
  const x0 = Math.floor(minX), y0 = Math.floor(minY);
  const width = Math.ceil(maxX) - x0, height = Math.ceil(maxY) - y0;
  if (width <= 0 || height <= 0) return;
  const cover = new Float32Array(width * height);
  const hits: number[] = []; // Where the scanline crosses the outlines, each with its direction.
  for (let row = 0; row < height; row++) {
    for (let sample = 0; sample < SCANLINES; sample++) {
      const y = y0 + row + (sample + 0.5) / SCANLINES;
      hits.length = 0;
      for (let i = 0; i < points.length; i += 4) {
        const ya = points[i + 1], yb = points[i + 3];
        if ((ya <= y) === (yb <= y)) continue;
        hits.push(points[i] + (y - ya) * (points[i + 2] - points[i]) / (yb - ya), yb > ya ? 1 : -1);
      }
      for (let i = 2; i < hits.length; i += 2) { // Order the crossings from left to right.
        const x = hits[i], direction = hits[i + 1];
        let j = i - 2;
        for (; j >= 0 && hits[j] > x; j -= 2) { hits[j + 2] = hits[j]; hits[j + 3] = hits[j + 1]; }
        hits[j + 2] = x; hits[j + 3] = direction;
      }
      // An outline winds around its inside: a span runs from where the winding leaves zero
      // until it returns, so a nested outline leaves a hole.
      let winding = 0, from = 0;
      for (let i = 0; i < hits.length; i += 2) {
        if (!winding) from = hits[i];
        winding += hits[i + 1];
        if (winding) continue;
        for (let x = Math.floor(from); x < hits[i]; x++) {
          const column = x - x0;
          if (column >= 0 && column < width) cover[row * width + column] += (Math.min(hits[i], x + 1) - Math.max(from, x)) / SCANLINES;
        }
      }
    }
  }
  for (let row = 0; row < height; row++) for (let column = 0; column < width; column++) {
    const amount = cover[row * width + column];
    if (amount > 0.004) put(x0 + column, y0 + row, Math.min(1, amount));
  }
}
