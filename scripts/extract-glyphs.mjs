// Writes src/font-glyphs.ts: the outlines of the characters a board shows, taken from two font
// files so that the server needs neither a font nor a canvas to draw them.
//
//   node scripts/extract-glyphs.mjs path/to/DejaVuSansMono.ttf path/to/DejaVuSansMono-Bold.ttf
//
// Only TrueType outlines of single (non-composite) glyphs are read.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz-_';
// Printable ASCII, plus the dashes, quotes and ellipsis that a name or a truncated label can end in.
const CHARS = [
  ...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)),
  ...[0x2013, 0x2014, 0x2018, 0x2019, 0x201c, 0x201d, 0x2026].map(code => String.fromCodePoint(code)),
];
const UNITS_PER_EM = 2048;
/** Four digits hold a number in -2048..2047, which covers every coordinate of these glyphs. */
const BIAS = 2048;

function readFont(file) {
  const b = readFileSync(file);
  const tables = {};
  for (let i = 0, n = b.readUInt16BE(4); i < n; i++) {
    const at = 12 + i * 16;
    tables[b.toString('latin1', at, at + 4)] = b.readUInt32BE(at + 8);
  }
  const { head, hhea, hmtx, maxp, loca, glyf, cmap } = tables;
  if (b.readUInt16BE(head + 18) !== UNITS_PER_EM) throw new Error(`${file} is not ${UNITS_PER_EM} units per em`);
  const longLoca = b.readInt16BE(head + 50) === 1;
  const numGlyphs = b.readUInt16BE(maxp + 4);
  const numHMetrics = b.readUInt16BE(hhea + 34);
  const advance = (glyph) => b.readUInt16BE(hmtx + 4 * Math.min(glyph, numHMetrics - 1));

  // Code points to glyph numbers, from the format 4 table that Windows (platform 3, encoding 1)
  // or Unicode (platform 0) uses for the Basic Multilingual Plane.
  let sub = -1;
  for (let i = 0, n = b.readUInt16BE(cmap + 2); i < n && sub < 0; i++) {
    const at = cmap + 4 + i * 8;
    const platform = b.readUInt16BE(at), encoding = b.readUInt16BE(at + 2);
    if (platform === 3 && encoding === 1 || platform === 0) {
      const offset = cmap + b.readUInt32BE(at + 4);
      if (b.readUInt16BE(offset) === 4) sub = offset;
    }
  }
  if (sub < 0) throw new Error(`${file} has no format 4 character map`);
  const segCount = b.readUInt16BE(sub + 6) / 2;
  const endAt = sub + 14, startAt = endAt + 2 * segCount + 2, deltaAt = startAt + 2 * segCount, rangeAt = deltaAt + 2 * segCount;
  const glyphOf = (code) => {
    for (let i = 0; i < segCount; i++) {
      if (code > b.readUInt16BE(endAt + 2 * i)) continue;
      if (code < b.readUInt16BE(startAt + 2 * i)) return 0;
      const start = b.readUInt16BE(startAt + 2 * i), delta = b.readInt16BE(deltaAt + 2 * i), range = b.readUInt16BE(rangeAt + 2 * i);
      if (!range) return (code + delta) & 0xffff;
      const glyph = b.readUInt16BE(rangeAt + 2 * i + range + 2 * (code - start));
      return glyph ? (glyph + delta) & 0xffff : 0;
    }
    return 0;
  };

  /** The points of a glyph as contours of [x, y, onCurve]. */
  const outline = (glyph) => {
    if (glyph >= numGlyphs) return [];
    const offset = (index) => longLoca ? b.readUInt32BE(loca + 4 * index) : 2 * b.readUInt16BE(loca + 2 * index);
    if (offset(glyph) === offset(glyph + 1)) return [];
    const at = glyf + offset(glyph);
    const contours = b.readInt16BE(at);
    if (contours < 0) throw new Error(`${file} has a composite glyph where a simple one was expected`);
    const ends = Array.from({ length: contours }, (_, i) => b.readUInt16BE(at + 10 + 2 * i));
    // The hinting instructions follow the contour ends.
    let pos = at + 12 + 2 * contours + b.readUInt16BE(at + 10 + 2 * contours);
    const flags = [];
    while (flags.length <= ends.at(-1)) {
      const flag = b[pos++];
      flags.push(flag);
      if (flag & 8) for (let repeat = b[pos++]; repeat > 0; repeat--) flags.push(flag);
    }
    // Every coordinate is the difference from the one before it, in one byte or in two.
    const axis = (shortBit, sameBit) => {
      const values = [];
      let value = 0;
      for (let i = 0; i < flags.length; i++) {
        if (flags[i] & shortBit) value += (flags[i] & sameBit ? 1 : -1) * b[pos++];
        else if (!(flags[i] & sameBit)) { value += b.readInt16BE(pos); pos += 2; }
        values.push(value);
      }
      return values;
    };
    const xs = axis(2, 16), ys = axis(4, 32);
    return ends.map((end, i) => {
      const from = i ? ends[i - 1] + 1 : 0;
      return Array.from({ length: end - from + 1 }, (_, k) => [xs[from + k], ys[from + k], (flags[from + k] & 1) !== 0]);
    });
  };
  return {
    ascent: b.readInt16BE(hhea + 4), descent: -b.readInt16BE(hhea + 6), advance: advance(glyphOf(65)),
    glyph: (char) => outline(glyphOf(char.codePointAt(0))),
    missing: outline(0),
  };
}

const digit = (value) => ALPHABET[value >> 6] + ALPHABET[value & 63];
const encode = (contours) => contours
  .map(contour => contour.map(([x, y, on]) => digit(x + BIAS) + digit(y + BIAS) + (on ? '1' : '0')).join('')).join(' ');
/** Source stays ASCII: characters outside it are written as escapes. */
const key = (char) => JSON.stringify(char).replace(/[\u0080-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const table = (font) => CHARS.map(char => `  ${key(char)}: ${JSON.stringify(encode(font.glyph(char)))},`).join('\n');

const [regular, bold] = process.argv.slice(2).map(file => readFont(resolve(file)));
if (!regular || !bold) throw new Error('Usage: node scripts/extract-glyphs.mjs regular.ttf bold.ttf');
const output = `// Generated by scripts/extract-glyphs.mjs; do not edit.
//
// Outlines of the characters a board shows, so that link previews need neither a font nor a
// canvas. A point is five digits: x and then y, each plus ${BIAS} and written as two base-64 digits
// (0-9A-Za-z-_), then 1 for a point on the outline and 0 for a control point. Contours are
// separated by spaces.
//
// DejaVu Sans Mono is (c) Bitstream, Inc.; the DejaVu changes are in the public domain.
// The Bitstream Vera Fonts Copyright, https://dejavu-fonts.github.io/License.html
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of the fonts
// accompanying this license ("Fonts") and associated documentation files (the "Font Software"),
// to reproduce and distribute the Font Software, including without limitation the rights to use,
// copy, merge, publish, distribute, and/or sell copies of the Font Software, and to permit persons
// to whom the Font Software is furnished to do so, subject to the following conditions:
//
// The above copyright and trademark notices and this permission notice shall be included in all
// copies of one or more of the Font Software typefaces.
//
// The Font Software may be modified, altered, or added to, and in particular the designs of glyphs
// or characters in the Fonts may be modified and additional glyphs or characters may be added to
// the Fonts, only if the fonts are renamed to names not containing either the words "Bitstream" or
// the word "Vera".
//
// This License becomes null and void to the extent applicable to Fonts or Font Software that has
// been modified and is distributed under the "Bitstream Vera" names.
//
// The Font Software may be sold as part of a larger software package but no copy of one or more of
// the Font Software typefaces may be sold by itself.
//
// THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE
// AND NONINFRINGEMENT OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL BITSTREAM
// OR THE COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, INCLUDING ANY
// GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL DAMAGES, WHETHER IN AN ACTION OF
// CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE
// OR FROM OTHER DEALINGS IN THE FONT SOFTWARE.
export const unitsPerEm = ${UNITS_PER_EM};
export const ascent = ${regular.ascent};
export const descent = ${regular.descent};
/** The width of every character. */
export const advance = ${regular.advance};
export const regular: Record<string, string> = {
${table(regular)}
};
export const bold: Record<string, string> = {
${table(bold)}
};
/** What a weight shows for a character it has no outline for. */
export const missing: Record<'regular' | 'bold', string> = {
  regular: ${JSON.stringify(encode(regular.missing))},
  bold: ${JSON.stringify(encode(bold.missing))},
};
`;
writeFileSync(resolve(import.meta.dirname, '../src/font-glyphs.ts'), output);
console.log(`Wrote src/font-glyphs.ts (${output.length} bytes): advance ${regular.advance}/${bold.advance}, ascent ${regular.ascent}/${bold.ascent}, descent ${regular.descent}/${bold.descent}`);
