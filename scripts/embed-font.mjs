// Compile the actual web fonts into straight edges for the PNG scanline filler. Only
// names need the full character set. Neither fontkit nor a system font is needed at runtime.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { create } from 'fontkit';

function edges(glyph) {
  const out = [];
  let x, y, startX, startY;
  function line(toX, toY) {
    if (y !== toY) out.push(x, y, toX, toY); // A horizontal edge never crosses a scanline.
    x = toX;
    y = toY;
  }
  for (const { command, args } of glyph.path.commands) {
    switch (command) {
      case 'moveTo':
        [x, y] = [startX, startY] = args;
        break;
      case 'closePath':
        line(startX, startY);
        break;
      case 'lineTo':
        line(...args);
        break;
      case 'quadraticCurveTo': {
        const [ax, ay] = [x, y],
          [bx, by, cx, cy] = args;
        for (let i = 1; i <= 6; i++) {
          const t = i / 6,
            s = 1 - t;
          line(s * s * ax + 2 * s * t * bx + t * t * cx, s * s * ay + 2 * s * t * by + t * t * cy);
        }
        break;
      }
      default:
        throw Error(`Unsupported glyph command: ${command}`);
    }
  }
  return out.map(Math.round);
}

export function writeEmbedFont({ dir }, bundle) {
  function face(weight) {
    const name = `IBMPlexMono-${weight}.woff2`;
    const asset = Object.values(bundle).find(file => file.type === 'asset' && file.names.includes(name));
    if (!asset) throw Error(`Missing web font: ${name}`);
    return create(Buffer.from(asset.source));
  }
  const regular = face('Regular'),
    semibold = face('SemiBold'),
    bold = face('Bold');
  const { unitsPerEm, ascent, descent } = regular;
  const advance = regular.glyphForCodePoint(48).advanceWidth;
  function glyphs(font, characters = font.characterSet.map(code => String.fromCodePoint(code))) {
    const result = { missing: edges(font.getGlyph(0)) };
    for (const char of characters) {
      const glyph = font.glyphForCodePoint(char.codePointAt(0));
      if (glyph.advanceWidth === advance) result[char] = edges(glyph);
    }
    return result;
  }
  writeFileSync(
    join(dir, 'embed-font.json'),
    JSON.stringify({
      unitsPerEm,
      ascent,
      descent,
      advance,
      regular: glyphs(regular, '0123456789abcdefghi'),
      semibold: glyphs(semibold),
      bold: glyphs(bold, '0123456789.:+/—'),
    }),
  );
}
