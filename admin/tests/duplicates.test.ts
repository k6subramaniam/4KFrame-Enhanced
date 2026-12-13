import { strict as assert } from 'node:assert';
import test from 'node:test';
import type { MediaItem } from '@4kframe/shared';
import { checkDuplicateSelection, duplicateNameKey, extraCopies, findDuplicateGroups } from '../src/duplicates.js';

let next = 0;
function item(name: string | undefined, partial: Partial<MediaItem> = {}): MediaItem {
  next++;
  return {
    id: partial.id ?? 'i' + next,
    kind: partial.kind ?? 'photo',
    width: 100, height: 100,
    file: next + '.100.100.jpg', preview: 'p.jpg', thumb: 't.jpg',
    createdAt: partial.createdAt ?? next,
    source: 'upload',
    originalFilename: name,
    ...partial,
  };
}

test('copy markers reduce to the same name', () => {
  const same = ['IMG_1234.JPG', 'IMG_1234 (1).jpg', 'IMG_1234(2).jpg', 'img_1234 [3].jpeg', 'IMG_1234 copy.jpg',
    'IMG_1234 - Copy.jpg', 'IMG_1234 - Copy (2).jpg', 'IMG_1234_copy.jpg', 'Copy of IMG_1234.jpg', 'IMG_1234~2.jpg',
    'IMG_1234 (1) (2).jpg', 'IMG_1234 copy 2.heic'];
  for (const name of same) assert.equal(duplicateNameKey(name)?.strong, 'img_1234', name);
  assert.equal(duplicateNameKey('IMG_1234.JPG')?.marked, false);
  assert.equal(duplicateNameKey('IMG_1234 (1).jpg')?.marked, true);
});

test('names that only look numbered are left alone', () => {
  assert.equal(duplicateNameKey('IMG_1234.jpg')?.strong, 'img_1234');
  assert.equal(duplicateNameKey('IMG_1234.jpg')?.weak, 'img_1234', 'four digits are a camera counter');
  assert.equal(duplicateNameKey('2024 (Summer).jpg')?.strong, '2024 (summer)');
  assert.equal(duplicateNameKey('(1).jpg')?.strong, '(1)', 'a name that is only a marker keeps it');
  assert.equal(duplicateNameKey(''), null);
  assert.equal(duplicateNameKey(undefined), null);
});

test('groups keep the unmarked file, then the largest, then the oldest', () => {
  const original = item('beach.jpg', { sizeBytes: 100, createdAt: 50 });
  const copy1 = item('beach (1).jpg', { sizeBytes: 100, createdAt: 10 });
  const copy2 = item('beach copy.jpg', { sizeBytes: 999, createdAt: 5 });
  const other = item('mountain.jpg');
  const [group] = findDuplicateGroups([copy1, other, copy2, original]);
  assert.equal(group.keep, original);
  assert.deepEqual(new Set(group.items), new Set([original, copy1, copy2]));
  assert.equal(group.label, 'beach.jpg');

  const a = item('x (1).jpg', { sizeBytes: 10, createdAt: 1 });
  const b = item('x (2).jpg', { sizeBytes: 20, createdAt: 2 });
  assert.equal(findDuplicateGroups([a, b])[0].keep, b, 'largest when every name is marked');
  const c = item('y (1).jpg', { sizeBytes: 20, createdAt: 9 });
  const d = item('y (2).jpg', { sizeBytes: 20, createdAt: 3 });
  assert.equal(findDuplicateGroups([c, d])[0].keep, d, 'oldest when sizes tie');
});

test('a bare trailing number counts only when the plain name exists', () => {
  const trip1 = item('trip_1.jpg');
  const trip2 = item('trip_2.jpg');
  assert.deepEqual(findDuplicateGroups([trip1, trip2]), [], 'two numbered shots are not duplicates');
  const plain = item('sunset.jpg');
  const dash = item('sunset-1.jpg');
  const under = item('sunset_2.jpg');
  const [group] = findDuplicateGroups([plain, dash, under]);
  assert.equal(group.keep, plain);
  assert.equal(group.items.length, 3);
});

test('photos and videos with one name stay apart, and files without a name are skipped', () => {
  const photo = item('IMG_0001.HEIC', { kind: 'photo' });
  const live = item('IMG_0001.MOV', { kind: 'video' });
  const anonymous = item(undefined);
  const anonymous2 = item(undefined);
  assert.deepEqual(findDuplicateGroups([photo, live, anonymous, anonymous2]), []);
  const clip = item('IMG_0001 (1).MOV', { kind: 'video' });
  const groups = findDuplicateGroups([photo, live, clip]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].kind, 'video');
});

test('selecting extras never includes the kept file, optionally only same-size copies', () => {
  const keep = item('a.jpg', { sizeBytes: 500 });
  const same = item('a (1).jpg', { sizeBytes: 500 });
  const smaller = item('a (2).jpg', { sizeBytes: 120 });
  const groups = findDuplicateGroups([keep, same, smaller]);
  assert.deepEqual(new Set(extraCopies(groups, false)), new Set([same.id, smaller.id]));
  assert.deepEqual(extraCopies(groups, true), [same.id]);
});

test('a selection that would empty a group, or names a vanished file, is refused', () => {
  const keep = item('b.jpg');
  const copy = item('b (1).jpg');
  const groups = findDuplicateGroups([keep, copy]);
  assert.equal(checkDuplicateSelection(groups, new Set([copy.id])), '');
  assert.match(checkDuplicateSelection(groups, new Set([copy.id, keep.id])), /Keep at least one/);
  assert.match(checkDuplicateSelection(groups, new Set()), /Select/);
  assert.match(checkDuplicateSelection(groups, new Set(['gone'])), /changed/);
  // After the copy is deleted elsewhere, the old selection no longer matches the library.
  assert.match(checkDuplicateSelection(findDuplicateGroups([keep]), new Set([copy.id])), /changed/);
});

test('a large library groups quickly', () => {
  const library: MediaItem[] = [];
  for (let i = 0; i < 25000; i++) library.push(item('IMG_' + String(i).padStart(5, '0') + (i % 10 === 0 ? ' (1)' : '') + '.jpg'));
  const started = Date.now();
  findDuplicateGroups(library);
  assert.ok(Date.now() - started < 1500);
});
