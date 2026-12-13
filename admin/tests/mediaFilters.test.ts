import { strict as assert } from 'node:assert';
import test from 'node:test';
import type { MediaItem } from '@4kframe/shared';
import {
  DEFAULT_MEDIA_FILTERS,
  datePresetRange,
  filterLibraryItems,
  formatBytes,
  parseSizeRange,
  sizeLabel,
  type MediaFilterState,
  type SizeFilter,
} from '../src/mediaFilters.js';

function item(partial: Partial<MediaItem> = {}): MediaItem {
  return {
    id: partial.id ?? '1',
    kind: partial.kind ?? 'photo',
    width: 100,
    height: 100,
    file: partial.file ?? 'a.jpg',
    preview: partial.preview ?? 'a.jpg',
    thumb: partial.thumb ?? 'a.jpg',
    createdAt: partial.createdAt ?? new Date('2026-09-01T12:00:00').getTime(),
    source: partial.source ?? 'upload',
    ...partial,
  };
}

test('filters by upload date range and media type', () => {
  const filters: MediaFilterState = {
    ...DEFAULT_MEDIA_FILTERS,
    startDate: '2026-09-01',
    endDate: '2026-09-03',
    kind: 'video',
  };
  const result = filterLibraryItems([
    item({ id: 'photo', kind: 'photo', uploadedAt: new Date('2026-09-02T10:00:00').getTime() }),
    item({ id: 'video', kind: 'video', uploadedAt: new Date('2026-09-02T10:00:00').getTime() }),
    item({ id: 'old', kind: 'video', uploadedAt: new Date('2026-08-31T23:00:00').getTime() }),
  ], filters);
  assert.deepEqual(result.map((entry) => entry.id), ['video']);
});

test('created date uses originalCreatedAt when available', () => {
  const filters: MediaFilterState = {
    ...DEFAULT_MEDIA_FILTERS,
    dateField: 'created',
    startDate: '2024-01-01',
    endDate: '2024-12-31',
  };
  assert.equal(filterLibraryItems([
    item({ originalCreatedAt: new Date('2024-06-01T12:00:00').getTime(), uploadedAt: Date.now() }),
  ], filters).length, 1);
});

test('filters uploader, storage and file size', () => {
  const filters: MediaFilterState = {
    ...DEFAULT_MEDIA_FILTERS,
    uploader: 'Google Photos',
    storage: 'Frame storage',
    size: '100mb-1gb',
  };
  const result = filterLibraryItems([
    item({ id: 'match', uploader: 'Google Photos', storageLocation: 'Frame storage', sizeBytes: 250 * 1024 * 1024 }),
    item({ id: 'small', uploader: 'Google Photos', storageLocation: 'Frame storage', sizeBytes: 2 * 1024 * 1024 }),
    item({ id: 'admin', uploader: 'Admin', storageLocation: 'Frame storage', sizeBytes: 250 * 1024 * 1024 }),
  ], filters);
  assert.deepEqual(result.map((entry) => entry.id), ['match']);
});

test('date presets are inclusive calendar ranges', () => {
  assert.deepEqual(
    datePresetRange('last-month', new Date(2026, 8, 5, 12, 0, 0)),
    { startDate: '2026-08-01', endDate: '2026-08-31' },
  );
  assert.deepEqual(
    datePresetRange('7-days', new Date(2026, 8, 5, 12, 0, 0)),
    { startDate: '2026-08-30', endDate: '2026-09-05' },
  );
});

test('formats useful file sizes', () => {
  assert.equal(formatBytes(1536), '2 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
  assert.equal(formatBytes(undefined), 'Size unknown');
});

const kb = 1024;
const mb = 1024 * kb;
const gb = 1024 * mb;
const sizes = [undefined, NaN, -1, 0, 1535, 1536, mb / 2, mb / 2 + 1, 10 * mb, 100 * mb, gb, 2 * gb];
const sizeResults = (size: SizeFilter) => filterLibraryItems(
  sizes.map((sizeBytes) => item({ sizeBytes })), { ...DEFAULT_MEDIA_FILTERS, size },
).map((entry) => entry.sizeBytes);

test('custom file sizes include both limits, decimal values, mixed units and equal limits', () => {
  const range = parseSizeRange('1.5', 'KB', '0.5', 'MB');
  assert.equal(sizeLabel(range), '1.5 KB – 0.5 MB');
  assert.deepEqual(sizeResults(range), [1536, mb / 2]);
  assert.deepEqual(sizeResults(parseSizeRange('0,5', 'MB', '512', 'KB')), [mb / 2]);
  assert.deepEqual(sizeResults(parseSizeRange('1024', 'MB', '1', 'GB')), [gb]);
});

test('each file size bound is optional and only clearing both restores unknown sizes', () => {
  assert.deepEqual(sizeResults(parseSizeRange('', 'MB', '0', 'KB')), [0]);
  assert.deepEqual(sizeResults(parseSizeRange('1', 'GB', '', 'MB')), [gb, 2 * gb]);
  assert.deepEqual(sizeResults(parseSizeRange(' ', 'GB', '', 'KB')), sizes);
  assert.equal(sizeLabel(parseSizeRange('1', 'GB', '', 'MB')), 'At least 1 GB');
  assert.equal(sizeLabel(parseSizeRange('', 'GB', '5', 'KB')), 'Up to 5 KB');
});

test('invalid and reversed file sizes never widen the results for cleanup', () => {
  for (const input of ['-1', '1.2.3', '.', 'NaN', 'Infinity', '1e6', '900000000', '1']) {
    const size = parseSizeRange(input, 'GB', '2', 'MB');
    assert.ok(typeof size === 'object' && 'error' in size);
    assert.deepEqual(sizeResults(size), []);
  }
  assert.deepEqual(sizeResults(parseSizeRange('', 'KB', '-1', 'MB')), []);
});

test('size presets are non-overlapping and preserve threshold boundaries', () => {
  assert.deepEqual(sizeResults('unknown'), [undefined, NaN, -1]);
  assert.deepEqual(sizeResults('under-10mb'), [0, 1535, 1536, mb / 2, mb / 2 + 1]);
  assert.deepEqual(sizeResults('10-100mb'), [10 * mb]);
  assert.deepEqual(sizeResults('100mb-1gb'), [100 * mb]);
  assert.deepEqual(sizeResults('over-1gb'), [gb, 2 * gb]);
});

test('custom file sizes narrow date-based cleanup across all pages', () => {
  const library = [
    ...Array.from({ length: 160 }, (_, i) => item({ id: String(i), sizeBytes: (i + 1) * mb })),
    item({ id: 'other-date', createdAt: new Date('2025-09-01').getTime(), sizeBytes: 2 * mb }),
    item({ id: 'unknown' }),
  ];
  const result = filterLibraryItems(library, {
    ...DEFAULT_MEDIA_FILTERS, startDate: '2026-09-01', endDate: '2026-09-01',
    size: parseSizeRange('2', 'MB', '125', 'MB'),
  });
  assert.equal(result.length, 124);
  assert.equal(result[0].sizeBytes, 2 * mb);
  assert.equal(result.at(-1)?.sizeBytes, 125 * mb);
});

test('count ranges combine with search and existing media-kind filters', () => {
  const activity = { viewCount: 0, playCount: 3, clickCount: 5, selectionCount: 1 };
  const library = [item({ id: 'match', kind: 'video', originalFilename: 'Trip.mp4', activity }), item({ id: 'other', kind: 'photo' })];
  assert.deepEqual(filterLibraryItems(library, { ...DEFAULT_MEDIA_FILTERS, query: 'TRIP', kind: 'video', minViews: 3, maxViews: 3, minClicks: 5 }).map(i=>i.id), ['match']);
  assert.deepEqual(filterLibraryItems(library, { ...DEFAULT_MEDIA_FILTERS, maxViews: 0, maxSelections: 0 }).map(i=>i.id), ['other']);
});
