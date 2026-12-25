// Text for the board picture, compiled from the browser's WOFF2 files at build time.
import { readFileSync } from 'node:fs';

export type Weight = 'regular' | 'semibold' | 'bold';
type Font = Record<Weight, Record<string, number[]>> & {
  advance: number;
  ascent: number;
  descent: number;
  unitsPerEm: number;
};
const font: Font = JSON.parse(readFileSync(new URL('./embed-font.json', import.meta.url), 'utf8'));
const { advance, ascent, descent, unitsPerEm } = font;
/** Receives every pixel of a shape with how much of the pixel it covers (0..1). */
export type Put = (x: number, y: number, cover: number) => void;
const SCANLINES = 4;
const characters = (text: string) => [...text.normalize('NFC')];
/** Every character is as wide as the others, as in any monospace font. */
const ADVANCE = advance / unitsPerEm;

/** The width of a string at a font size. */
export function textWidth(text: string, size: number): number {
  return characters(text).length * ADVANCE * size;
}

/**
 * Where a line's baseline sits below its top edge, as the browser lays the line out: the font's
 * ascender and descender are centred within the line's height.
 */
export function baseline(lineHeight: number, size: number): number {
  return (lineHeight + ((ascent + descent) / unitsPerEm) * size) / 2; // fontkit's descent is negative.
}

/**
 * Shorten a string to a width the way `text-overflow: ellipsis` does. Returns the text itself when
 * it fits and nothing when not even the ellipsis does.
 */
export function ellipsize(text: string, size: number, width: number): string {
  const chars = characters(text);
  if (chars.length * ADVANCE * size <= width) return chars.join('');
  const room = Math.floor(width / (ADVANCE * size)) - 1;
  return room > 0 ? `${chars.slice(0, room).join('')}\u2026` : '';
}

/**
 * Draw text with its left edge at `left` and its baseline at `baseline`. `put` receives every
 * pixel of it with how much of the pixel the glyphs cover (0..1).
 */
export function drawText(
  put: Put,
  text: string,
  left: number,
  baseline: number,
  size: number,
  weight: Weight = 'regular',
): void {
  const scale = size / unitsPerEm;
  const glyphs = font[weight];
  for (const char of characters(text)) {
    const edges = glyphs[char] ?? glyphs.missing;
    // Font units point up; pixel rows count down.
    if (edges.length)
      fill(
        put,
        edges.map((value, i) => (i % 2 ? baseline - value * scale : left + value * scale)),
      );
    left += ADVANCE * size;
  }
}

/**
 * Fill closed outlines given as [x0, y0, x1, y1, ...] in pixels, blending each pixel by the part
 * of it that lies inside.
 */
export function fill(put: Put, points: number[]): void {
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (let i = 0; i < points.length; i += 2) {
    minX = Math.min(minX, points[i]);
    maxX = Math.max(maxX, points[i]);
    minY = Math.min(minY, points[i + 1]);
    maxY = Math.max(maxY, points[i + 1]);
  }
  const x0 = Math.floor(minX),
    y0 = Math.floor(minY);
  const width = Math.ceil(maxX) - x0,
    height = Math.ceil(maxY) - y0;
  if (width <= 0 || height <= 0) return;
  const cover = new Float32Array(width * height);
  const hits: number[] = []; // Where the scanline crosses the outlines, each with its direction.
  for (let row = 0; row < height; row++) {
    for (let sample = 0; sample < SCANLINES; sample++) {
      const y = y0 + row + (sample + 0.5) / SCANLINES;
      hits.length = 0;
      for (let i = 0; i < points.length; i += 4) {
        const ya = points[i + 1],
          yb = points[i + 3];
        if (ya <= y === yb <= y) continue;
        hits.push(points[i] + ((y - ya) * (points[i + 2] - points[i])) / (yb - ya), yb > ya ? 1 : -1);
      }
      for (let i = 2; i < hits.length; i += 2) {
        // Order the crossings from left to right.
        const x = hits[i],
          direction = hits[i + 1];
        let j = i - 2;
        for (; j >= 0 && hits[j] > x; j -= 2) {
          hits[j + 2] = hits[j];
          hits[j + 3] = hits[j + 1];
        }
        hits[j + 2] = x;
        hits[j + 3] = direction;
      }
      // An outline winds around its inside: a span runs from where the winding leaves zero
      // until it returns, so a nested outline leaves a hole.
      let winding = 0,
        from = 0;
      for (let i = 0; i < hits.length; i += 2) {
        if (!winding) from = hits[i];
        winding += hits[i + 1];
        if (winding) continue;
        for (let x = Math.floor(from); x < hits[i]; x++) {
          const column = x - x0;
          if (column >= 0 && column < width)
            cover[row * width + column] += (Math.min(hits[i], x + 1) - Math.max(from, x)) / SCANLINES;
        }
      }
    }
  }
  for (let row = 0; row < height; row++)
    for (let column = 0; column < width; column++) {
      const amount = cover[row * width + column];
      if (amount > 0.004) put(x0 + column, y0 + row, Math.min(1, amount));
    }
}
