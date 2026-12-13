import test from 'node:test';
import assert from 'node:assert/strict';
import type { MediaItem } from '@4kframe/shared';
import { reviewedIds } from '../src/dateCleanup.js';
import { dateMatcher, monthRange, canReviewDates, type CalendarFilter } from '../src/mediaFilters.js';
import { deleteItems, purgeTrashItems, fetchItems } from '../src/api.js';

function photo(id: string, date = '2024-02-29T23:59:59.999'): MediaItem {
  return { id, file: id, width: 1, height: 1, source: 'upload', kind: 'photo', thumb: '', preview: '',
    createdAt: new Date(date).getTime(), trashedAt: 1000 + Number(id) };
}

const feb: CalendarFilter = { dateField: 'uploaded', startDate: '2024-02-01', endDate: '2024-02-29' };

test('whole months include leap days and stop at the next local midnight', () => {
  assert.deepEqual(monthRange('2024-02'), { startDate: feb.startDate, endDate: feb.endDate });
  assert.equal(monthRange('2025-02')?.endDate, '2025-02-28');
  assert.equal(monthRange('2026-12')?.endDate, '2026-12-31');
  for (const invalid of ['', '2026', '0000-01', '2026-00', '2026-13', '2026-1']) assert.equal(monthRange(invalid), null);
  const within = dateMatcher(feb);
  assert.ok(within(photo('1', '2024-02-01T00:00:00')));
  assert.ok(within(photo('2')));
  assert.ok(!within(photo('3', '2024-03-01T00:00:00')));
});

test('calendar days include the entire day across clock changes', () => {
  for (const day of ['2026-03-08', '2026-11-01']) {
    const match = dateMatcher({ dateField: 'uploaded', startDate: day, endDate: day });
    const next = new Date(day + 'T00:00:00');
    next.setDate(next.getDate() + 1);
    assert.ok(match({ ...photo('1'), uploadedAt: next.getTime() - 1 }));
    assert.ok(!match({ ...photo('2'), uploadedAt: next.getTime() }));
  }
});

test('upload, original and removal dates stay distinct and missing removal dates never match', () => {
  const one = { ...photo('1'), uploadedAt: 0, originalCreatedAt: photo('1').createdAt, trashedAt: undefined };
  assert.ok(!dateMatcher(feb)(one));
  assert.ok(dateMatcher({ ...feb, dateField: 'created' })(one));
  const byRemoval = dateMatcher({ ...feb, dateField: 'trashed' });
  assert.ok(!byRemoval(one));
  assert.ok(byRemoval({ ...one, trashedAt: one.createdAt }));
});

test('cleanup never widens to a blank, invalid, reversed, one-sided or changed set', () => {
  const a = photo('1'), b = photo('2');
  for (const filter of [{ ...feb, startDate: '' }, { ...feb, endDate: '' },
    { ...feb, startDate: '2024-03-01' }, { ...feb, endDate: '2024-02-30' }]) {
    assert.ok(!canReviewDates(filter));
    assert.deepEqual(reviewedIds(filter, [a], [a]), []);
  }
  for (const changed of [[a], [a, a], [a, photo('3')], [a, { ...b, uploadedAt: 0 }], [a, b, photo('3')]]) {
    assert.deepEqual(reviewedIds(feb, [a, b], changed), []);
  }
  assert.deepEqual(reviewedIds(feb, [a, b], [b, a]), ['1', '2']);
});

test('date cleanup batches only reviewed IDs and sends original Trash timestamps', async t => {
  const rows = Array.from({ length: 1001 }, (_, i) => photo(String(i)));
  const calls: { url: string; ids: string[]; expectedTrashedAt?: number[] }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.method, 'DELETE');
    calls.push({ url, ...JSON.parse(String(init.body)) });
    return Response.json({ ok: true });
  });
  const ids = rows.map(item => item.id);
  const done: number[] = [];
  await deleteItems(ids, n => done.push(n));
  assert.deepEqual(done, [500, 1000, 1001]);
  assert.ok(calls.every(call => call.url === '/api/items'));
  assert.deepEqual(calls.flatMap(call => call.ids), ids);
  calls.length = 0;
  await purgeTrashItems(rows);
  assert.ok(calls.every(call => call.url === '/api/trash/items'));
  assert.deepEqual(calls.map(call => call.ids.length), [500, 500, 1]);
  assert.deepEqual(calls.flatMap(call => call.ids), ids);
  assert.deepEqual(calls.flatMap(call => call.expectedTrashedAt), rows.map(row => row.trashedAt));
});

test('failed file cleanup stops subsequent batches and a failed refresh never returns an empty library', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1
    ? Response.json({ failures: ['file'] }, { status: 207 }) : Response.json({}, { status: 500 }));
  await assert.rejects(purgeTrashItems(Array.from({ length: 501 }, (_, i) => photo(String(i)))), /failed/);
  assert.equal(calls, 1);
  await assert.rejects(fetchItems(), /500/);
});
