// Bucket hues (src/state/hues.ts): each new one as far round the wheel as it can be from those already in use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HUES, pickHue } from '../src/state/hues.ts';

test('the first eight hues spread out over the whole wheel, never closer than 45 degrees', () => {
  const used: number[] = [];
  for (let i = 0; i < 8; i++) used.push(pickHue(used));
  assert.deepEqual(used, [250, 70, 340, 160, 295, 25, 115, 205]);
});

test('a gap is filled in the middle, wherever it is', () => {
  assert.equal(pickHue([0, 10, 20, 200]), 109);   // the middle of 20..200 is 110, which is not in HUES; 109 is the closest that is
  assert.equal(pickHue([359]), 178);   // 179 is not in HUES (it runs 250, 253, ... 358, 1, 4, ...)
});

test('with every hue in use there is still an answer, and every pick is one of HUES', () => {
  assert.equal(HUES.length, 120);
  assert.equal(new Set(HUES).size, 120);
  assert.equal(pickHue(HUES), 250);
  for (let n = 0, used: number[] = []; n < 200; n++) {
    const h = pickHue(used);
    assert.ok(HUES.includes(h));
    used.push(h);
  }
});
