/** Timestamped local face sampling for videos. */

import path from 'node:path';
import type { FaceBox, FaceMetadata, MediaItem } from '@4kframe/shared';
import { MEDIA_DIR } from '../env.js';
import { run } from './video.js';
import { detectFacesInGeneratedVideoPosterImage, detectFacesInVideoFrame } from './faceMatch.js';

interface Track {
  id: string;
  anchor: number[];
  latest: number[];
  lastTime: number;
}

const DEFAULT_INTERVAL_SEC = 5;
const DEFAULT_MAX_SAMPLES = 30;
const TRACK_DISTANCE = 0.47;

/**
 * Sample a video locally with ffmpeg and return normalized face boxes tagged with timestamps
 * and best-effort track ids. The caller consumes descriptors privately before persisting boxes.
 */
export async function detectFacesAcrossVideo(
  item: MediaItem,
  existingFaces: FaceMetadata[] = item.faces ?? [],
): Promise<FaceMetadata[]> {
  if (item.kind !== 'video') return [];
  const duration = Number.isFinite(item.durationSec) ? Math.max(0, Number(item.durationSec)) : 0;
  const configuredInterval = clampNumber(process.env.FRAME_FACE_VIDEO_INTERVAL_SEC, DEFAULT_INTERVAL_SEC, 1, 30);
  const maxSamples = Math.round(clampNumber(process.env.FRAME_FACE_VIDEO_MAX_SAMPLES, DEFAULT_MAX_SAMPLES, 1, 180));
  const interval = Math.max(configuredInterval, duration / maxSamples);
  const timestamps = sampleTimes(duration, interval, maxSamples, existingFaces);

  const sharpModule = await import('sharp');
  const sharp = sharpModule.default ?? sharpModule;
  const tracks: Track[] = [];
  const output: FaceMetadata[] = [];
  let nextTrack = 1;
  let readable = false;

  async function scan(frame: Buffer, timestampSec: number, poster = false): Promise<boolean> {
    const metadata = await sharp(frame).metadata().catch(() => undefined);
    if (!metadata?.width || !metadata.height) return false;
    const { width, height } = metadata;
    const detections = poster
      ? await detectFacesInGeneratedVideoPosterImage(frame)
      : await detectFacesInVideoFrame(frame);
    const normalized = (detections ?? [])
      .map((face) => normalizeFace(face, width, height))
      .filter((face): face is FaceMetadata => Boolean(face));

    const usedTracks = new Set<string>();
    for (const face of normalized) {
      const descriptor = face.embedding;
      let best: Track | undefined;
      let bestScore = TRACK_DISTANCE;
      // Two people can occupy the same spot after a cut. Never join samples by
      // position alone, or let gradual drift carry a track far from its first face.
      if (descriptor) {
        for (const track of tracks) {
          if (usedTracks.has(track.id) || timestampSec - track.lastTime > interval * 2.6) continue;
          const score = distance(track.latest, descriptor);
          if (score < bestScore && distance(track.anchor, descriptor) < TRACK_DISTANCE) {
            best = track;
            bestScore = score;
          }
        }
      }
      const trackId = best?.id ?? `face-${nextTrack++}`;
      if (descriptor) {
        if (best) {
          best.latest = descriptor;
          best.lastTime = timestampSec;
        } else {
          tracks.push({ id: trackId, anchor: descriptor, latest: descriptor, lastTime: timestampSec });
        }
        usedTracks.add(trackId);
      }

      const label = previousLabel(existingFaces, timestampSec, face, normalized);
      output.push({ ...face, timestampSec, trackId, ...(label ? { label } : {}) });
    }
    return true;
  }

  if (item.file && path.basename(item.file) === item.file) {
    const videoPath = path.join(MEDIA_DIR, item.file);
    for (const timestampSec of timestamps) {
      const frame = await extractFrame(videoPath, timestampSec);
      if (frame && await scan(frame, timestampSec)) readable = true;
      // Yield between samples so long scans do not monopolize the admin/control API.
      if (timestamps.length > 1) await new Promise<void>((resolve) => setTimeout(resolve, 20));
    }
  }
  if (readable) return output; // A readable clip with zero faces is a successful scan.

  // A legacy preview can be the movie itself. Decode only separate image
  // assets using sharp, so a large video is never read into a single buffer.
  for (const name of new Set([item.poster, item.preview, item.thumb])) {
    if (!name || name === item.file || path.basename(name) !== name) continue;
    const poster = await sharp(path.join(MEDIA_DIR, name))
      .resize(720, 720, { fit: 'inside', withoutEnlargement: true })
      .jpeg().toBuffer().catch(() => undefined);
    if (poster && await scan(poster, Math.min(0.5, duration), true)) return output;
  }
  throw new Error('No readable video frame or poster for face matching');
}

function sampleTimes(duration: number, interval: number, limit: number, existing: FaceMetadata[]): number[] {
  if (!duration) return [0];
  // Keep labeled moments when the sampling interval changes, within the same cap.
  const times = new Set<number>();
  for (const face of existing) {
    if (times.size >= limit) break;
    if (face.label && face.timestampSec !== undefined && face.timestampSec >= 0 && face.timestampSec < duration) {
      times.add(face.timestampSec);
    }
  }
  const start = Math.min(0.5, duration * 0.02);
  for (let t = start; t < Math.max(start + 0.01, duration - 0.05) && times.size < limit; t += interval) {
    times.add(Math.round(t * 100) / 100);
  }
  return [...times].sort((a, b) => a - b);
}

async function extractFrame(videoPath: string, timestampSec: number): Promise<Buffer | undefined> {
  try {
    const result = await run('ffmpeg', [
      '-nostdin', '-hide_banner', '-loglevel', 'error',
      '-threads', '1', '-filter_threads', '1',
      '-ss', String(timestampSec), '-i', videoPath,
      '-frames:v', '1', '-an', '-sn',
      '-vf', 'scale=720:720:force_original_aspect_ratio=decrease:force_divisible_by=2',
      '-f', 'image2pipe', '-vcodec', 'mjpeg', '-threads', '1', 'pipe:1',
    ]);
    return result.code === 0 && result.stdout.length ? result.stdout : undefined;
  } catch {
    return undefined;
  }
}

function normalizeFace(face: FaceMetadata, width: number, height: number): FaceMetadata | undefined {
  const box = face.box;
  if (!box || !Number.isFinite(box.x) || !Number.isFinite(box.y) || !Number.isFinite(box.width) || !Number.isFinite(box.height)) {
    return undefined;
  }
  const x = clamp01(box.x / width);
  const y = clamp01(box.y / height);
  const normalized = {
    x, y,
    width: clamp01((box.x + box.width) / width) - x,
    height: clamp01((box.y + box.height) / height) - y,
  };
  if (normalized.width <= 0 || normalized.height <= 0) return undefined;
  return {
    box: normalized,
    ...(face.embedding?.length ? { embedding: face.embedding } : {}),
  };
}

function distance(a: number[], b: number[]): number {
  if (a.length !== b.length) return Infinity;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] - b[i]) ** 2;
  return Math.sqrt(sum);
}

function sameBox(a: FaceBox, b: FaceBox): boolean {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  if (!(w > 0 && h > 0)) return false;
  return w * h / (a.width * a.height + b.width * b.height - w * h) >= 0.60;
}

function previousLabel(
  existing: FaceMetadata[], time: number, face: FaceMetadata, frame: FaceMetadata[],
): string | undefined {
  // Reuse only an unambiguous annotation on this frame. A track or a nearby
  // timestamp may refer to another person and is never a source for a name.
  const candidates = existing.filter(old => old.label && old.timestampSec !== undefined
    && Math.abs(old.timestampSec - time) < 0.001 && sameBox(old.box, face.box));
  if (candidates.length !== 1) return undefined;
  const old = candidates[0];
  if (frame.some(other => other !== face && sameBox(old.box, other.box))) return undefined;
  if (old.embedding && (!face.embedding || distance(old.embedding, face.embedding) >= TRACK_DISTANCE)) return undefined;
  return old.label;
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function clampNumber(value: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}
