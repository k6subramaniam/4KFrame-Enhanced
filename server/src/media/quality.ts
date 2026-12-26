import { promises as fs } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import type { MediaItem, VideoUpscaleTarget } from '@4kframe/shared';
import { DATA_DIR, MEDIA_DIR } from '../env.js';
import { probe, run } from './video.js';
import { assetPath } from './assets.js';

export type Quality = NonNullable<MediaItem['enhancement']>;
export type QualitySettings = { photos: boolean; videos: boolean; target: VideoUpscaleTarget; quality: Quality };
const defaults: QualitySettings = { photos: true, videos: true, target: '4k', quality: 'high' };
const settingsPath = path.join(DATA_DIR, 'optimization.json');
const python = process.env.FRAME_AI_PYTHON;
const script = fileURLToPath(new URL('../../models/enhance/restore.py', import.meta.url));
// Load the model and run a tiny inference once per server, even outside Docker.
// Concurrent health checks share the same process.
let checkedAI: Promise<boolean> | undefined;
export function aiAvailable(): Promise<boolean> {
  if (!python) return Promise.resolve(false);
  return checkedAI ??= run(python, [script, 'check']).then(result => result.code === 0, () => false);
}

export function validSettings(value: unknown): value is QualitySettings {
  const s = value as Partial<QualitySettings> | null;
  return typeof s?.photos === 'boolean' && typeof s.videos === 'boolean'
    && (s.target === '1080p' || s.target === '4k')
    && (s.quality === 'ai' || s.quality === 'standard' || s.quality === 'high');
}

export async function getQuality(): Promise<QualitySettings> {
  try {
    const value = JSON.parse(await fs.readFile(settingsPath, 'utf8'));
    if (validSettings(value)) return value;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return defaults;
  }
  // An unreadable policy must not enable expensive work.
  return { ...defaults, photos: false, videos: false };
}

export async function saveQuality({ photos, videos, target, quality }: QualitySettings): Promise<void> {
  const tmp = settingsPath + '.' + crypto.randomUUID();
  await fs.writeFile(tmp, JSON.stringify({ photos, videos, target, quality }));
  await fs.rename(tmp, settingsPath);
}

export function fitBox(width: number, height: number, target: VideoUpscaleTarget, enlarge: boolean) {
  const long = target === '4k' ? 3840 : 1920;
  const short = target === '4k' ? 2160 : 1080;
  const scale = Math.min(long / Math.max(width, height), short / Math.min(width, height));
  const even = (v: number) => Math.max(2, Math.floor(v * (enlarge ? scale : Math.min(scale, 1)) / 2) * 2);
  return { width: even(width), height: even(height) };
}

export async function checkSpace(item: MediaItem, target: VideoUpscaleTarget): Promise<void> {
  const { bavail, bsize } = await fs.statfs(MEDIA_DIR);
  // Leave room for catalog writes, uploads and running playback.
  const estimate = item.kind === 'photo' ? 32e6 : Math.max(64e6, (item.durationSec || 60) * (target === '4k' ? 6e6 : 2e6));
  if (bavail * bsize < 512e6 + estimate) throw new Error('Insufficient storage for an additional playback copy.');
}

/** Produce a new file and verify it before changing any catalog pointer. */
export async function enhance(item: MediaItem, source: string, out: string, target: VideoUpscaleTarget,
  dims: { width: number; height: number }, quality: Quality): Promise<number> {
  await checkSpace(item, target);
  const { width, height } = dims;
  if (quality === 'ai') {
    if (!python) throw new Error('The local AI processor is unavailable.');
    const result = await run(python, [script, item.kind, source, out, String(width), String(height)]);
    if (result.code !== 0) throw new Error('Local AI processing failed. Try High quality.');
  } else if (item.kind === 'photo') {
    const sharp = (await import('sharp')).default;
    const file = item.originalAsset ? assetPath(item.originalAsset) : source;
    let image = sharp(file).rotate().resize(width, height, { fit: 'fill', kernel: 'lanczos3' });
    if (quality === 'high') image = image.median(3).sharpen({ sigma: 1, m1: .45, m2: 1 });
    await image.jpeg({ quality: 93, mozjpeg: true }).toFile(out);
  } else {
    const filters = ['scale=' + width + ':' + height + ':flags=lanczos'];
    if (quality === 'high') {
      filters.unshift('hqdn3d=1.2:1.2:3:3');
      filters.push('unsharp=5:5:0.35:3:3:0.0');
    }
    const result = await run('ffmpeg', ['-y', '-nostdin', '-v', 'error', '-threads', '2', '-i', source,
      '-c:v', 'libx264', '-threads', '2', '-filter_threads', '2', '-preset', 'veryfast', '-crf', '18',
      '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-vf', filters.join(','), '-c:a', 'aac',
      '-b:a', '192k', '-movflags', '+faststart', out]);
    if (result.code !== 0) throw new Error('Video enhancement failed.');
  }
  if (item.kind === 'video') {
    const video = await probe(out);
    if (!video || video.width !== width || video.height !== height || !video.durationSec ||
      (item.durationSec && Math.abs(video.durationSec - item.durationSec) > Math.max(.5, item.durationSec * .005))) {
      throw new Error('Could not verify the enhanced video.');
    }
  } else {
    const sharp = (await import('sharp')).default;
    const image = await sharp(out).metadata();
    if (!image.width || !image.height || Math.abs(image.width - width) > 2 || Math.abs(image.height - height) > 2) {
      throw new Error('Could not verify the enhanced image.');
    }
    dims.width = image.width;
    dims.height = image.height;
  }
  return (await fs.stat(out)).size;
}
