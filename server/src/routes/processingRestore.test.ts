import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import type { MediaItem } from '@4kframe/shared';

test('Trash restore releases stale processing flags and requeues only known work', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), '4kframe-restore-processing-'));
  process.env.FRAME_DATA_DIR = dir;
  delete process.env.FRAME_ADMIN_PASSWORD;
  const [{ registerApi }, store, video, jobs] = await Promise.all([
    import('./api.js'), import('../store.js'), import('../media/video.js'), import('../processingJobs.js'),
  ]);
  const app = Fastify();
  t.after(async () => {
    video.resetCommandRunnerForTests();
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  // A failed encoder must release both claims even when no media tools are installed.
  video.setCommandRunnerForTests(async () => ({ code: 1, stdout: Buffer.alloc(0), stderr: '' }));
  await store.initStore();
  await store.setConfig({ ...store.getConfig(), photoPeriod: 0 });
  await registerApi(app);
  const media = (id: string, extra: Partial<MediaItem>): MediaItem => ({
    id, kind: 'video', width: 640, height: 360, file: id + '.mp4',
    preview: '', thumb: '', createdAt: Date.now(), source: 'upload', ...extra,
  });
  await store.addItem(media('legacy', { upscaling: true }));
  await store.addItem(media('enhance', { upscaling: true, pendingQuality: { target: '1080p', quality: 'standard' } }));
  await store.addItem(media('convert', { transcoding: true }));
  await store.addItem(media('ready', {}));
  const ids = store.listItems().map(item => item.id);
  await store.trashItems(ids);
  const result = await app.inject({ method: 'POST', url: '/api/trash/restore', payload: { ids } });
  assert.equal(result.statusCode, 200);
  const work = jobs.listProcessingJobs();
  assert.equal(work.length, 2);
  assert.equal(work.find(job => job.mediaId === 'convert')?.kind, 'transcode');
  const enhancement = work.find(job => job.mediaId === 'enhance');
  assert.equal(enhancement?.kind, 'upscale');
  assert.equal(enhancement?.quality, 'standard');
  assert.equal(enhancement?.target, '1080p');
  for (let i = 0; i < 100 && jobs.listProcessingJobs().some(job => job.state !== 'failed'); i++) await delay(10);
  assert.ok(jobs.listProcessingJobs().every(job => job.state === 'failed'));
  assert.equal(store.listItems().length, 4);
  for (const item of store.listItems()) {
    assert.ok(!item.upscaling && !item.pendingQuality && !item.transcoding);
    assert.equal(item.file, item.id + '.mp4');
  }
});
