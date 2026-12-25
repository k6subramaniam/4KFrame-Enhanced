import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

test('recovery never deletes an upscale output that a video already plays', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), '4kframe-upscale-recovery-kept-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.FRAME_DATA_DIR = dir;
  const [store, transcode] = await Promise.all([import('../store.js'), import('./transcode.js')]);
  await store.initStore();
  const media = path.join(dir, 'photos');
  // Already upscaled to 1080p from a 720p source; a later 4K upscale was interrupted.
  const current = 'upscaled-1080p.done.1920.1080.mp4';
  await writeFile(path.join(media, current), 'current');
  await writeFile(path.join(media, 'done.mp4'), 'source');
  await store.addItem({
    id: 'done', kind: 'video', width: 1920, height: 1080, file: current, preview: '', thumb: 'done-thumb.jpg',
    createdAt: Date.now(), source: 'upload', upscaling: true, upscaleTarget: '1080p',
    upscaleSourceFile: 'done.mp4', upscaleSourceWidth: 1280, upscaleSourceHeight: 720,
  });
  await transcode.recoverInterruptedVideoJobs();
  assert.equal(await readFile(path.join(media, current), 'utf8'), 'current');
  assert.equal(await readFile(path.join(media, 'done.mp4'), 'utf8'), 'source');
  assert.equal(store.getItem('done')?.upscaling, false);
});
