import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import test from 'node:test';

test('quality settings, panorama conversion, original preservation and undo', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), '4kframe-quality-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.FRAME_DATA_DIR = dir;
  const [store, media, queue, quality, jobs, { assetPath }] = await Promise.all([
    import('../store.js'), import('./images.js'), import('./transcode.js'), import('./quality.js'),
    import('../processingJobs.js'), import('./assets.js'),
  ]);
  await store.initStore();
  assert.deepEqual(await quality.getQuality(), { photos: true, videos: true, target: '4k', quality: 'high' });
  assert.equal(quality.validSettings({ photos: true, videos: true, target: '8k', quality: 'ai' }), false);
  assert.deepEqual(quality.fitBox(720, 1280, '4k', true), { width: 2160, height: 3840 });
  assert.deepEqual(quality.fitBox(720, 1280, '4k', false), { width: 720, height: 1280 });
  if (!await media.imageProcessingAvailable()) return t.skip('Sharp not installed');
  const sharp = (await import('sharp')).default;
  const raw = await sharp({ create: { width: 321, height: 108, channels: 3, background: 'teal' } }).jpeg().toBuffer();
  const { item } = await media.ingestImage(raw);
  const base = item.file;
  await store.addItem(item);
  const settings = { photos: false, videos: true, target: '1080p', quality: 'standard' } as const;
  await quality.saveQuality(settings);
  await queue.processUpload(item);
  assert.equal(jobs.listProcessingJobs().length, 0);
  await quality.saveQuality({ ...settings, photos: true });
  await queue.processUpload(item);
  assert.equal((await queue.enqueueUpscale(item, '1080p')).queued, false);
  for (let i = 0; i < 500 && jobs.listProcessingJobs()[0]?.state !== 'completed'; i++) {
    if (jobs.listProcessingJobs()[0]?.state === 'failed') break;
    await wait(20);
  }
  const job = jobs.listProcessingJobs()[0]!;
  assert.equal(job.state, 'completed', job.error);
  assert.equal(item.width, 1920);
  assert.equal(item.enhancement, 'standard');
  assert.ok(item.originalAsset && assetPath(item.originalAsset).startsWith(path.join(dir, 'originals') + path.sep));
  assert.deepEqual(await readFile(assetPath(item.originalAsset)), raw);
  assert.equal(await queue.restorePlayback(item), true);
  assert.equal(item.width, 321);
  assert.equal(item.file, base);
  assert.deepEqual(await readFile(assetPath(item.originalAsset)), raw);
});
