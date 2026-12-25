import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import type { MediaItem } from '@4kframe/shared';

const dir = await mkdtemp(path.join(tmpdir(), 'frame-face-parallel-'));
process.env.FRAME_DATA_DIR = dir;
process.env.FRAME_ENABLE_FACE_MATCH = '1';
process.env.FRAME_AUTO_FACE_MATCH = 'new';
const store = await import('../store.js');
const index = await import('./faceIndex.js');
const { setFaceDetector } = await import('./faceMatch.js');
const jobs = await import('./faceJob.js');
await store.initStore();
await index.loadFaceIndex([]);
after(() => rm(dir, { recursive: true, force: true }));

async function makePhoto(id: string) {
  const file = id + '.jpg';
  await sharp({ create: { width: 64, height: 64, channels: 3, background: '#888' } }).jpeg()
    .toFile(path.join(dir, 'photos', file));
  const item: MediaItem = {
    id, file, thumb: file, preview: file, kind: 'photo', createdAt: 1,
    width: 64, height: 64, source: 'upload', faceScanVersion: 0,
  };
  return store.addItem(item);
}

test('several items scan at once, and a new person seen in parallel still forms one group', async () => {
  jobs.setFaceScanConcurrencyForTests(4);
  let active = 0;
  let peak = 0;
  setFaceDetector(async () => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 25));
    active--;
    // The same new face in every photo. Without serial grouping, parallel scans
    // would each mint a separate group for it.
    return [{ box: { x: 8, y: 8, width: 16, height: 16 }, embedding: [5, ...Array(127).fill(0)] }];
  });
  const photos = await Promise.all(['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].map(makePhoto));
  jobs.queueMissingScans();
  assert.equal(jobs.faceScanStatus().pending, 6);
  await jobs.drainFaceQueue();
  assert.ok(peak > 1, 'detections overlapped');
  assert.ok(peak <= 4, 'never more than the worker count');
  assert.equal(jobs.faceScanStatus().scanned, 6);
  assert.equal(jobs.faceScanStatus().pending, 0);
  const groups = new Set(photos.map(photo => photo.faces?.[0].matchId));
  assert.equal(groups.size, 1);
  assert.ok([...groups][0]);
});

test('scan progress survives a restart: finished items are not scanned again', async () => {
  let calls = 0;
  setFaceDetector(() => { calls++; return []; });
  await makePhoto('late');
  await jobs.checkpointFaceScanProgress();
  // Reload the catalog from disk, as a new container would after a redeploy.
  await store.initStore();
  await index.loadFaceIndex(store.listItems());
  jobs.queueMissingScans();
  await jobs.drainFaceQueue();
  assert.equal(calls, 1, 'only the unscanned upload ran');
  assert.equal(jobs.faceScanStatus().scanned, store.listItems().length);
});
