import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MediaItem } from '@4kframe/shared';
import { faceGroups, matchedItems } from '../src/faceGroups.js';

function item(id: string, kind: 'photo' | 'video', keys: string[]): MediaItem {
  return { id, kind, width: 100, height: 100, file: id, thumb: id, preview: id, source: 'upload', createdAt: 1,
    faces: keys.map((matchId, timestampSec) => ({ box: { x: 0, y: 0, width: .5, height: .5 }, matchId, timestampSec })) };
}

test('only distinct files count as automatic matches, with a photo preferred for the cover', () => {
  const clip = item('video', 'video', ['a', 'a', 'b', 'b', 'c']);
  const first = item('photo1', 'photo', ['a']);
  const second = item('photo2', 'photo', ['c']);
  const noMatch = item('photo3', 'photo', ['d']);
  const source = [clip, first, second, noMatch];
  const groups = faceGroups(source);
  assert.equal(groups.size, 2);
  assert.equal(groups.get('a')?.count, 2);
  assert.equal(groups.get('a')?.cover.id, first.id);
  assert.deepEqual(matchedItems(source, groups, ''), [clip, first, second]);
  assert.deepEqual(matchedItems(source, groups, 'a'), [clip, first]);
  assert.deepEqual(matchedItems([first], groups, 'a'), [first]);
  assert.deepEqual(matchedItems(source, groups, 'unknown'), []);
});
