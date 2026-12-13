import { strict as assert } from 'node:assert';
import test from 'node:test';
import {
  parseSizeRange, presetBounds, SIZE_SLIDER_STEPS, sizeFieldValue, sizeSliderTop, sliderBytes, sliderPosition,
} from '../src/mediaFilters.js';

const MB = 1024 * 1024;
const GB = 1024 * MB;

test('the slider top is a round size at or above the largest file', () => {
  assert.equal(sizeSliderTop(undefined), 100 * MB);
  assert.equal(sizeSliderTop(3 * MB), 100 * MB);
  assert.equal(sizeSliderTop(150 * MB), 200 * MB);
  assert.equal(sizeSliderTop(700 * MB), 1000 * MB);
  assert.equal(sizeSliderTop(3.2 * GB), 5000 * MB);
});

test('handle ends mean no minimum and no maximum', () => {
  const top = sizeSliderTop(3 * GB);
  assert.equal(sliderBytes(0, top), 0);
  assert.equal(sliderBytes(SIZE_SLIDER_STEPS, top), top);
  assert.equal(sliderPosition(0, top), 0);
  assert.equal(sliderPosition(top * 2, top), SIZE_SLIDER_STEPS);
});

test('the scale is logarithmic and moves in one direction', () => {
  const top = sizeSliderTop(5 * GB);
  let previous = -1;
  for (let p = 0; p <= SIZE_SLIDER_STEPS; p += 25) {
    const bytes = sliderBytes(p, top);
    assert.ok(bytes >= previous, 'position ' + p);
    previous = bytes;
  }
  // The middle of the track is a few tens of MB, not half of 5 GB.
  const middle = sliderBytes(SIZE_SLIDER_STEPS / 2, top);
  assert.ok(middle > 5 * MB && middle < 200 * MB, String(middle));
});

test('a typed size puts its handle where that size is shown', () => {
  const top = sizeSliderTop(2 * GB);
  for (const bytes of [150 * 1024, 2.4 * MB, 37 * MB, 400 * MB, 1.2 * GB]) {
    const shown = sliderBytes(sliderPosition(bytes, top), top);
    // Two significant figures: within about 5% of the typed size.
    assert.ok(Math.abs(shown - bytes) / bytes < 0.06, bytes + ' showed as ' + shown);
  }
});

test('dragged sizes land on readable numbers that parse back to the same range', () => {
  assert.deepEqual(sizeFieldValue(2.4 * MB), { value: '2.4', unit: 'MB' });
  assert.deepEqual(sizeFieldValue(512 * 1024), { value: '512', unit: 'KB' });
  assert.deepEqual(sizeFieldValue(1.5 * GB), { value: '1.5', unit: 'GB' });
  assert.deepEqual(sizeFieldValue(250 * MB), { value: '250', unit: 'MB' });
  const top = sizeSliderTop(4 * GB);
  const lo = sizeFieldValue(sliderBytes(300, top));
  const hi = sizeFieldValue(sliderBytes(800, top));
  const range = parseSizeRange(lo.value, lo.unit, hi.value, hi.unit);
  assert.ok(typeof range === 'object' && 'minBytes' in range && range.minBytes < range.maxBytes);
});

test('quick sizes place the handles on their bounds', () => {
  const top = sizeSliderTop(4 * GB);
  assert.deepEqual(presetBounds('all', top), [0, top]);
  assert.deepEqual(presetBounds('under-10mb', top), [0, 10 * MB]);
  assert.deepEqual(presetBounds('over-1gb', top), [GB, top]);
});
