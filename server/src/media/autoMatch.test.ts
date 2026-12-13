import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import type { MediaItem } from '@4kframe/shared';

const dir = await mkdtemp(path.join(tmpdir(), 'frame-auto-match-'));
process.env.FRAME_DATA_DIR = dir;
process.env.FRAME_ENABLE_FACE_MATCH = '1';
process.env.FRAME_AUTO_FACE_MATCH = 'new';
const store = await import('../store.js');
const index = await import('./faceIndex.js');
const { setFaceDetector } = await import('./faceMatch.js');
const jobs = await import('./faceJob.js');
const { deleteAssetsForItems } = await import('./assets.js');
const { hub } = await import('../hub.js');
await store.initStore();
await index.loadFaceIndex([]);
after(() => rm(dir, { recursive: true, force: true }));

const detection = (n: number) => ({
  box: { x: 10, y: 10, width: 20, height: 20 },
  embedding: [n, ...Array(127).fill(0)],
});
async function makePhoto(id: string, legacy = false) {
  const file = id + '.jpg';
  await sharp({ create: { width: 100, height: 100, channels: 3, background: '#888' } }).jpeg()
    .toFile(path.join(dir, 'photos', file));
  const item: MediaItem = {
    id, file, thumb: file, preview: file, kind: 'photo', createdAt: 1,
    width: 100, height: 100, source: 'upload', faceScanVersion: legacy ? 1 : 0,
  };
  return store.addItem(item);
}

test('scan mode, queue deduplication, progress, no-face persistence and private matches', async () => {
  const first = await makePhoto('first', true);
  first.faces = [{ box: { x: .1, y: .1, width: .2, height: .2 }, label: 'Test label' }];
  const second = await makePhoto('second');
  const third = await makePhoto('third');
  assert.equal(jobs.faceScanStatus().state, 'starting');
  const events: unknown[] = [];
  const off = hub.onEvent(e => events.push(e));
  let calls = 0;
  setFaceDetector(() => [[], [detection(1)], [detection(1.1)]][calls++]);
  await jobs.controlFaceScan('pause');
  jobs.queueMissingScans();
  jobs.enqueueFaceDetection(third);
  jobs.enqueueFaceDetection(third);
  assert.equal(jobs.faceScanStatus().pending, 2);
  assert.equal(jobs.faceScanStatus().state, 'paused');
  await jobs.controlFaceScan('resume');
  await jobs.drainFaceQueue();
  assert.equal(calls, 2);
  assert.equal(third.faceScanVersion, 2);
  assert.equal(third.faces, undefined);
  assert.equal(first.faceScanVersion, 1);
  await jobs.controlFaceScan('scan');
  await jobs.drainFaceQueue();
  assert.equal(calls, 3);
  assert.equal(jobs.faceScanStatus().scanned, 3);
  assert.ok(second.faces?.[0].matchId);
  assert.equal(second.faces[0].matchId, first.faces[0].matchId);
  assert.equal(first.faces[0].label, 'Test label');
  assert.equal(second.faces[0].label, undefined);
  assert.doesNotMatch(JSON.stringify(events), /embedding|"library"|"show"/);
  assert.doesNotMatch(JSON.stringify(store.createSafeBackup()), /embedding/);
  assert.doesNotMatch(await readFile(path.join(dir, 'frame.json'), 'utf8'), /embedding/);
  await store.initStore();
  await index.loadFaceIndex(store.listItems());
  jobs.queueMissingScans();
  await jobs.drainFaceQueue();
  assert.equal(calls, 3);
  const fourth = await makePhoto('fourth');
  setFaceDetector(() => [detection(1.1), detection(1.12), detection(2.1)]);
  jobs.enqueueFaceDetection(fourth);
  await jobs.drainFaceQueue();
  assert.equal(fourth.faces?.[0].matchId, second.faces[0].matchId);
  assert.equal(new Set(fourth.faces?.map(f => f.matchId)).size, 3);
  off();
  await store.trashItems([fourth.id]);
  const privateFiles = () => readdir(path.join(dir, 'face-index-v1'));
  assert.equal((await privateFiles()).length, 3);
  await deleteAssetsForItems(await store.removeTrashItems([fourth.id]));
  assert.equal((await privateFiles()).length, 2);
});

test('failures are retryable and a deleted item cannot return during inference', async () => {
  const item = await makePhoto('retry');
  setFaceDetector(() => { throw new Error('decoder failed'); });
  jobs.enqueueFaceDetection(item);
  await jobs.drainFaceQueue();
  assert.equal(jobs.faceScanStatus().failed, 1);
  assert.equal(item.faceScanVersion, 0);
  setFaceDetector(() => []);
  await jobs.controlFaceScan('scan');
  await jobs.drainFaceQueue();
  assert.equal(jobs.faceScanStatus().failed, 0);
  assert.equal(item.faceScanVersion, 2);
  setFaceDetector(async () => {
    await store.trashItems([item.id]);
    return [detection(2)];
  });
  jobs.enqueueFaceDetection(item);
  await jobs.drainFaceQueue();
  assert.equal(store.getItem(item.id), undefined);
  assert.equal(store.getTrashItem(item.id)?.faces, undefined);
});
