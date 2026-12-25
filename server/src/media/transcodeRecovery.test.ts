import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { MediaItem } from '@4kframe/shared';

test('a restart mid-upscale leaves the video playable and upscalable again', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), '4kframe-upscale-recovery-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.FRAME_DATA_DIR = dir;
  const [store, transcode, shared] = await Promise.all([
    import('../store.js'), import('./transcode.js'), import('@4kframe/shared'),
  ]);
  await store.initStore();
  const media = path.join(dir, 'photos');
  const video = (id: string, extra: Partial<MediaItem> = {}): MediaItem => ({
    id, kind: 'video', width: 1280, height: 720, file: `${id}.mp4`, preview: '', thumb: `${id}-thumb.jpg`,
    durationSec: 5, createdAt: Date.now(), source: 'upload', ...extra,
  });
  await writeFile(path.join(media, 'stuck.mp4'), 'original');
  // What the interrupted ffmpeg run left behind for each possible target.
  await writeFile(path.join(media, 'upscaled-1080p.stuck.1920.1080.mp4'), 'partial');
  await writeFile(path.join(media, 'upscaled-4k.stuck.3840.2160.mp4'), 'partial');
  await store.addItem(video('stuck', { upscaling: true }));
  await store.addItem(video('trashed', { upscaling: true }));
  await store.trashItems(['trashed']);
  await store.addItem(video('fine'));

  const result = await transcode.recoverInterruptedVideoJobs();
  assert.deepEqual(result.upscales.sort(), ['stuck', 'trashed']);
  assert.equal(store.getItem('stuck')?.upscaling, false);
  assert.equal(store.getTrashItem('trashed')?.upscaling, false);
  const playable = shared.playableFavorites(store.listItems(), 'both', store.getConfig().favoritesSort);
  assert.deepEqual(playable.map(item => item.id).sort(), ['fine', 'stuck']);

  assert.equal(await readFile(path.join(media, 'stuck.mp4'), 'utf8'), 'original');
  await assert.rejects(readFile(path.join(media, 'upscaled-1080p.stuck.1920.1080.mp4')), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(media, 'upscaled-4k.stuck.3840.2160.mp4')), { code: 'ENOENT' });

  // Recovery is idempotent and leaves untouched catalogs alone.
  assert.deepEqual(await transcode.recoverInterruptedVideoJobs(), { upscales: [], transcodes: [] });
});
