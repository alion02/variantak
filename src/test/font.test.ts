import assert from 'node:assert/strict';
import { test } from 'node:test';
import { drawText, ellipsize, textWidth, type Weight } from '../font.js';

test('the embed font renders board labels, names and clocks with their own glyphs', () => {
  function pixels(char: string, weight: Weight) {
    const result: number[] = [];
    drawText((x, y, coverage) => result.push(x, y, coverage), char, 0, 30, 32, weight);
    return result;
  }
  for (const [weight, chars] of [
    ['regular', 'abcdefghi0123456789'],
    ['semibold', 'ÉéБ…0123456789.'],
    ['bold', '0123456789.:+/—'],
  ] as const) {
    const missing = pixels('\uFFFE', weight);
    for (const char of chars) {
      const drawn = pixels(char, weight);
      assert.ok(drawn.length > 0, char);
      assert.notDeepEqual(drawn, missing, char);
    }
  }
  assert.notDeepEqual(pixels('é', 'semibold'), pixels('e', 'semibold'));
  assert.deepEqual(pixels('é', 'semibold'), pixels('e\u0301', 'semibold'));
  assert.equal(ellipsize('E\u0301lodie', 20, textWidth('abc', 20)), 'Él…');
});
