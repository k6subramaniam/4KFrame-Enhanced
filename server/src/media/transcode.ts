/**
 * Background video transcoding and quality upscaling.
 *
 * Jobs run one-at-a-time so a 4K encode cannot saturate the frame server alongside
 * another transcode. Upscaling preserves the pre-upscale source file so changing from
 * 1080p to 4K always starts from the best available source rather than scaling an upscale.
 */

import path from 'node:path';
import { promises as fs } from 'node:fs';
import { buildFilename, VIDEO_UPSCALE_TARGETS, type MediaItem, type VideoUpscaleTarget } from '@4kframe/shared';
import { assetPath } from './assets.js';
import { enhance, fitBox, getQuality, type Quality } from './quality.js';
import { MEDIA_DIR } from '../env.js';
import { probe, run, videoProcessingAvailable } from './video.js';
import { clearInterruptedUpscales, getItem, listItems, listTrashItems, updateItem } from '../store.js';
import { hub } from '../hub.js';
import { getCurrent, refresh } from '../slideshow.js';
import {
  cancelQueuedProcessingJob,
  createProcessingJob,
  getProcessingJob,
  setProcessingJobState,
} from '../processingJobs.js';
import { invalidateStorageCache } from '../storage.js';

let chain: Promise<void> = Promise.resolve();
// Trash restoration creates a new record with the same id. An old job must never
// commit its result or cancel the replacement's work.
const queuedOwners = new Map<string, MediaItem>();

/** Queue a flagged video for background compatibility transcoding (no-op otherwise). */
export function enqueueTranscode(item: MediaItem): string | null {
  if (!item.transcoding) return null;
  const job = createProcessingJob('transcode', item.id, item.originalFilename ?? item.file);
  queuedOwners.set(job.id, item);
  chain = chain.then(async () => {
    queuedOwners.delete(job.id);
    if (job.state !== 'queued') return;
    if (getItem(item.id) !== item) {
      setProcessingJobState(job.id, 'failed', 'Media removed or replaced.');
      return;
    }
    setProcessingJobState(job.id, 'running');
    try {
      const error = await transcodeOne(item);
      if (!error && getItem(item.id) === item) await queueAutomaticQuality(item);
      setProcessingJobState(job.id, error ? 'failed' : 'completed', error ?? undefined);
    } catch (error) {
      if (getItem(item.id) === item) await updateItem(item.id, { transcoding: false });
      setProcessingJobState(job.id, 'failed', (error as Error).message);
    }
  }).catch(() => undefined);
  return job.id;
}

async function transcodeOne(item: MediaItem): Promise<string | null> {
  if (!(await videoProcessingAvailable())) {
    if (getItem(item.id) === item) await updateItem(item.id, { transcoding: false });
    return 'ffmpeg video processing is unavailable';
  }

  const srcPath = assetPath(item.file);
  const { width, height } = fitBox(item.width, item.height, '4k', false);
  const outName = 'h264.' + buildFilename(item.id, width, height, 'mp4');
  const outPath = assetPath(outName);
  if (srcPath === outPath) throw new Error('Cannot overwrite the source video.');
  const scale = item.width && item.height ? 'scale=' + width + ':' + height : 'scale=trunc(iw/2)*2:trunc(ih/2)*2';

  hub.emitEvent({ type: 'log', level: 'info', message: `Transcoding ${item.file}…` });
  const { code } = await run('ffmpeg', [
    '-y', '-nostdin', '-v', 'error', '-threads', '2', '-i', srcPath, '-threads', '2', '-filter_threads', '2',
    '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-vf', scale,
    '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart',
    outPath,
  ]);

  const encoded = code === 0 ? await probe(outPath) : null;
  if (!encoded?.width || !encoded.height || !encoded.durationSec) {
    await fs.rm(outPath).catch(() => undefined);
    if (getItem(item.id) === item) await updateItem(item.id, { transcoding: false });
    hub.emitEvent({ type: 'log', level: 'warn', message: `Transcode failed for ${item.file}; serving original.` });
    return 'transcode failed';
  }

  const playbackBytes = (await fs.stat(outPath)).size;
  if (getItem(item.id) !== item) {
    await fs.rm(outPath, { force: true });
    return 'video removed during conversion';
  }
  await updateItem(item.id, {
    originalAsset: item.originalAsset ?? item.file,
    sourceWidth: item.sourceWidth ?? item.width, sourceHeight: item.sourceHeight ?? item.height,
    width: encoded.width, height: encoded.height, durationSec: encoded.durationSec,
    file: outName, playbackBytes, transcoding: false,
  });

  refresh();
  invalidateStorageCache();
  hub.emitEvent({ type: 'library', items: listItems() });
  hub.emitEvent({ type: 'log', level: 'info', message: `Transcoded ${item.file} → ${outName}.` });
  return null;
}

function targetDimensions(
  width: number,
  height: number,
  target: VideoUpscaleTarget,
): { width: number; height: number } | null {
  if (!(width > 0) || !(height > 0)) return null;
  const dims = fitBox(width, height, target, true);
  return dims.width > width && dims.height > height ? dims : null;
}

function upscaleOutputName(id: string, target: VideoUpscaleTarget, dims: { width: number; height: number }): string {
  return `upscaled-${target}.${buildFilename(id, dims.width, dims.height, 'mp4')}`;
}

/**
 * Video jobs and their queue live only in memory, so a restart mid-job used to leave the
 * video flagged as processing forever: left out of the slideshow and refusing a new upscale.
 * Run once at startup, before anything queues new work:
 *  - interrupted enhancements resume from their saved recipe. Older ones without settings are cleared
 *    and any half-written output file of theirs is removed; the video keeps its current file
 *    and can be upscaled again;
 *  - interrupted compatibility transcodes are queued again, since they always use one recipe.
 */
export async function recoverInterruptedVideoJobs(): Promise<{ upscales: string[]; transcodes: string[] }> {
  const interrupted = await clearInterruptedUpscales();
  if (interrupted.length) {
    const referenced = new Set([...listItems(), ...listTrashItems()].flatMap((item) => [
      item.file, item.preview, item.thumb, item.poster, item.upscaleSourceFile, item.originalAsset,
    ].filter(Boolean) as string[]));
    for (const item of interrupted) {
      if (item.pendingQuality) {
        await fs.rm(assetPath(temporaryName(item)), { force: true });
        const active = getItem(item.id);
        if (active) await enqueueUpscale(active, item.pendingQuality.target, item.pendingQuality.quality);
      }
      for (const name of partialUpscaleNames(item)) {
        if (referenced.has(name)) continue;
        await fs.rm(path.join(MEDIA_DIR, name), { force: true }).catch(() => undefined);
      }
    }
    hub.emitEvent({ type: 'library', items: listItems() });
    hub.emitEvent({
      type: 'log',
      level: 'warn',
      message: `Recovered ${interrupted.length} interrupted enhancement(s).`,
    });
  }
  const transcodes = listItems().filter((item) => item.kind === 'video' && item.transcoding);
  for (const item of transcodes) enqueueTranscode(item);
  return { upscales: interrupted.map((item) => item.id), transcodes: transcodes.map((item) => item.id) };
}

/** Every output name an interrupted upscale of this item could have been writing. */
function partialUpscaleNames(item: MediaItem): string[] {
  const sources = [
    { width: item.upscaleSourceWidth ?? item.width, height: item.upscaleSourceHeight ?? item.height },
    { width: item.width, height: item.height },
  ];
  const names = new Set<string>();
  for (const target of VIDEO_UPSCALE_TARGETS) {
    for (const source of sources) {
      const dims = targetDimensions(source.width, source.height, target);
      if (dims) names.add(upscaleOutputName(item.id, target, dims));
    }
  }
  return [...names];
}

export interface UpscaleQueueResult {
  queued: boolean;
  error?: string;
}

export async function queueAutomaticQuality(item: MediaItem): Promise<void> {
  const settings = await getQuality();
  if (item.kind === 'photo' ? settings.photos : settings.videos) {
    await enqueueUpscale(item, settings.target, settings.quality);
  }
}

export async function processUpload(item: MediaItem): Promise<void> {
  if (item.transcoding) enqueueTranscode(item);
  else await queueAutomaticQuality(item);
}

export function eligibleForQuality(item: MediaItem, target: VideoUpscaleTarget): boolean {
  return !item.transcoding && !item.upscaling && !!targetDimensions(item.width, item.height, target);
}

function temporaryName(item: MediaItem): string {
  return '.enhancing-' + item.id + (item.kind === 'photo' ? '.jpg' : '.mp4');
}

export async function enqueueUpscale(
  item: MediaItem,
  target: VideoUpscaleTarget,
  quality: Quality = 'high',
  announce = true,
): Promise<UpscaleQueueResult> {
  if (item.transcoding || item.upscaling) return { queued: false, error: 'media already processing' };
  if (item.upscaleTarget === target && item.enhancement === quality) return { queued: false, error: 'already enhanced' };
  const width = item.upscaleSourceWidth ?? item.width;
  const height = item.upscaleSourceHeight ?? item.height;
  const dims = targetDimensions(width, height, target);
  if (!dims) return { queued: false, error: 'source already meets the target' };
  const sourceFile = item.upscaleSourceFile ?? item.file;
  // Store the intent before queuing so a restart can recreate this exact job.
  if (getItem(item.id) !== item || !await updateItem(item.id, { upscaling: true, pendingQuality: { target, quality } })) {
    return { queued: false, error: 'media no longer exists' };
  }
  const job = createProcessingJob('upscale', item.id, item.originalFilename ?? item.file, target);
  job.quality = quality;
  if (announce) hub.emitEvent({ type: 'library', items: listItems() });
  queuedOwners.set(job.id, item);
  chain = chain.then(async () => {
    queuedOwners.delete(job.id);
    if (job.state !== 'queued') return;
    if (getItem(item.id) !== item) {
      setProcessingJobState(job.id, 'failed', 'Media removed or replaced.');
      return;
    }
    setProcessingJobState(job.id, 'running');
    try {
      const outPath = assetPath(temporaryName(item));
      const bytes = await enhance(item, assetPath(sourceFile), outPath, target, dims, quality);
      const latest = getItem(item.id);
      if (latest !== item || !latest.upscaling) throw new Error('Media changed during processing.');
      const name = 'enhanced-' + target + '-' + quality + '.' + buildFilename(item.id, dims.width, dims.height,
        item.kind === 'photo' ? 'jpg' : 'mp4');
      const old = latest.file;
      await fs.rename(outPath, assetPath(name));
      const committed = getItem(item.id) === item && await updateItem(item.id, {
        file: name, width: dims.width, height: dims.height, playbackBytes: bytes,
        upscaling: false, pendingQuality: undefined, upscaleTarget: target, enhancement: quality,
        upscaleSourceFile: sourceFile, upscaleSourceWidth: width, upscaleSourceHeight: height,
      });
      if (!committed) {
        await fs.rm(assetPath(name), { force: true });
        throw new Error('Media was removed.');
      }
      await discardDerivative(old, item);
      setProcessingJobState(job.id, 'completed');
    } catch (error) {
      // A failed job is retryable immediately. Release its claim before publishing that state.
      await fs.rm(assetPath(temporaryName(item)), { force: true }).catch(() => undefined);
      if (getItem(item.id) === item) await updateItem(item.id, { upscaling: false, pendingQuality: undefined });
      setProcessingJobState(job.id, 'failed', (error as Error).message);
    } finally {
      invalidateStorageCache();
      hub.emitEvent({ type: 'library', items: listItems() });
    }
  }).catch(error => setProcessingJobState(job.id, 'failed', String(error))).then(() => undefined);
  return { queued: true };
}

// A running player can still request additional byte ranges from its previous URL.
const retiredVideos = new Set<string>();
hub.onEvent(event => {
  if (event.type !== 'show' || !retiredVideos.size) return;
  for (const name of retiredVideos) {
    retiredVideos.delete(name);
    void discardDerivative(name);
  }
});

async function discardDerivative(name: string, item?: MediaItem) {
  if (!name.startsWith('enhanced-') && !name.startsWith('upscaled-')) return;
  if (item?.kind === 'video' && getCurrent().some(current => current.id === item.id)) {
    retiredVideos.add(name);
    return;
  }
  if ([...listItems(), ...listTrashItems()].some(row =>
    [row.file, row.thumb, row.poster, row.preview, row.upscaleSourceFile, row.originalAsset].includes(name))) return;
  await fs.rm(assetPath(name), { force: true }).catch(() => undefined);
}

export async function restorePlayback(item: MediaItem): Promise<boolean> {
  if (!item.upscaleSourceFile || item.upscaling || item.transcoding) return false;
  const old = item.file;
  const base = item.upscaleSourceFile;
  const { size } = await fs.stat(assetPath(base));
  if (item.file !== old || item.upscaling || getItem(item.id) !== item) return false;
  await updateItem(item.id, {
    file: base, width: item.upscaleSourceWidth ?? item.width, height: item.upscaleSourceHeight ?? item.height,
    playbackBytes: size, upscaleTarget: undefined, enhancement: undefined,
    upscaleSourceFile: undefined, upscaleSourceWidth: undefined, upscaleSourceHeight: undefined,
  });
  await discardDerivative(old, item);
  invalidateStorageCache();
  hub.emitEvent({ type: 'library', items: listItems() });
  return true;
}

export async function cancelVideoProcessingJob(jobId: string): Promise<{ ok: boolean; error?: string }> {
  const job = cancelQueuedProcessingJob(jobId);
  if (!job) return { ok: false, error: 'only queued jobs can be cancelled' };
  const item = getItem(job.mediaId);
  if (item && queuedOwners.get(jobId) === item) {
    await updateItem(job.mediaId, job.kind === 'transcode' ? { transcoding: false } : { upscaling: false, pendingQuality: undefined });
    hub.emitEvent({ type: 'library', items: listItems() });
  }
  return { ok: true };
}

export async function retryVideoProcessingJob(jobId: string): Promise<{ ok: boolean; error?: string }> {
  const previous = getProcessingJob(jobId);
  if (!previous || (previous.state !== 'failed' && previous.state !== 'cancelled')) {
    return { ok: false, error: 'only failed or cancelled jobs can be retried' };
  }
  const item = getItem(previous.mediaId);
  if (!item || item.upscaling || item.transcoding) return { ok: false, error: 'Media unavailable or busy' };

  if (previous.kind === 'transcode') {
    const updated = await updateItem(item.id, { transcoding: true });
    if (!updated) return { ok: false, error: 'video no longer exists' };
    enqueueTranscode(updated);
    hub.emitEvent({ type: 'library', items: listItems() });
    return { ok: true };
  }

  if (!previous.target) return { ok: false, error: 'upscale target is missing' };
  const result = await enqueueUpscale(item, previous.target, previous.quality);
  return result.queued ? { ok: true } : { ok: false, error: result.error };
}
