/** Single-flight background queue. New uploads take priority over the existing library. */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { FaceMetadata, FaceScanStatus, MediaItem } from '@4kframe/shared';
import { autoFaceMatchEnabled, faceMatchEnabled, MEDIA_DIR } from '../env.js';
import { hub } from '../hub.js';
import {
  checkpointFaceScans, faceScanPreferences, getItem, getTrashItem, listItems, listTrashItems, setFaceScanPreferences,
} from '../store.js';
import { detectFacesInImageBuffer, detectorReady, setFaceDetector } from './faceMatch.js';
import { detectFacesAcrossVideo } from './videoFaces.js';
import { forgetFaceSamples, groupFaces, loadFaceIndex } from './faceIndex.js';
import { startFaceWorker } from './faceRuntime.js';

const urgent = new Set<string>();
const backlog = new Set<string>();
const failed = new Set<string>();
let running: Promise<void> | undefined;
let current: string | undefined;
let unavailable = false;
const version = () => autoFaceMatchEnabled() ? 2 : 1;
const needsScan = (item: MediaItem) => (item.faceScanVersion ?? 0) < version();
const canRun = () => faceMatchEnabled() && detectorReady() && !unavailable;
const scanExisting = () => process.env.FRAME_AUTO_FACE_MATCH === 'all' || faceScanPreferences().backfill;

export function faceScanStatus(): FaceScanStatus {
  const catalog = listItems();
  const paused = faceScanPreferences().paused;
  const pending = urgent.size + backlog.size + Number(Boolean(current));
  return {
    state: !faceMatchEnabled() ? 'off' : unavailable ? 'unavailable' : !detectorReady() ? 'starting'
      : paused ? 'paused' : pending ? 'scanning' : 'ready',
    matching: autoFaceMatchEnabled(),
    total: catalog.length,
    scanned: catalog.filter(item => !needsScan(item)).length,
    pending,
    failed: catalog.filter(item => failed.has(item.id)).length,
  };
}

function stop(error: Error) {
  unavailable = true;
  console.error('Face scan unavailable:', error.message);
}

export async function startFaceScanning(): Promise<void> {
  if (!faceMatchEnabled()) return;
  try {
    const detector = await startFaceWorker(stop);
    if (autoFaceMatchEnabled()) await loadFaceIndex([...listItems(), ...listTrashItems()]);
    setFaceDetector(detector);
    queueMissingScans();
    console.info('Local face scanner ready', JSON.stringify(faceScanStatus()));
  } catch (error) {
    if (!unavailable) stop(error as Error);
  }
}

export function queueMissingScans(source = listItems()): void {
  if (!canRun()) return;
  const all = scanExisting();
  // Newest first, independent of the TV's current playback order.
  for (const item of source.sort((a, b) => b.createdAt - a.createdAt)) {
    if (!all && item.faceScanVersion !== 0) continue;
    if (needsScan(item) && item.id !== current && !urgent.has(item.id)) backlog.add(item.id);
  }
  schedule();
}

export async function controlFaceScan(action: 'scan' | 'pause' | 'resume'): Promise<FaceScanStatus> {
  if (!canRun()) throw new Error('Face scanner is unavailable');
  await setFaceScanPreferences({
    paused: action === 'pause',
    backfill: action === 'scan' || faceScanPreferences().backfill,
  });
  if (action === 'scan') queueMissingScans();
  if (action === 'resume') schedule();
  return faceScanStatus();
}

export function enqueueFaceDetection(item: MediaItem): boolean {
  if (!faceMatchEnabled() || unavailable) return false;
  if (item.id !== current) {
    backlog.delete(item.id);
    urgent.add(item.id);
  }
  schedule();
  return true;
}

function schedule(): void {
  if (running || !canRun() || faceScanPreferences().paused || !(urgent.size || backlog.size)) return;
  running = runQueue().catch(stop).finally(() => {
    running = undefined;
    schedule();
  });
}

export async function drainFaceQueue(): Promise<void> {
  while (running) await running;
}

async function runQueue() {
  const changes = new Set<string>();
  async function publish() {
    if (!changes.size) return;
    await checkpointFaceScans();
    const updates = [...changes].flatMap(id => {
      const latest = getItem(id);
      return latest ? [{ id, faces: latest.faces, faceScanVersion: latest.faceScanVersion }] : [];
    });
    hub.emitEvent({ type: 'faces', updates });
    changes.clear();
  }
  let lastWrite = Date.now();
  let processed = 0;
  let found = 0;
  while ((urgent.size || backlog.size) && canRun() && !faceScanPreferences().paused) {
    const priority = urgent.size > 0;
    const queue = priority ? urgent : backlog;
    const id = queue.values().next().value!;
    queue.delete(id);
    current = id;
    const item = getItem(id);
    if (item) {
      const file = item.file;
      try {
        const raw = item.kind === 'video' ? await detectFacesAcrossVideo({ ...item }) : await scanPhoto(item);
        if (getItem(id) === item && file === item.file) {
          const faces = autoFaceMatchEnabled() ? await groupFaces(id, raw) : raw.map(({ embedding: _private, ...face }) => face);
          if (getItem(id) === item && file === item.file) {
            preserveLabels(item, faces);
            item.faces = faces.length ? faces : undefined;
            item.faceScanVersion = version();
            // Old ingest-time face regions used raw pixel coordinates. Smart framing
            // falls back to the normalized faces if no other focus regions exist.
            if (item.focusRegions) item.focusRegions = item.focusRegions.filter(region => region.source !== 'face');
            changes.add(id);
            failed.delete(id);
            found += faces.length;
          } else if (!getItem(id) && !getTrashItem(id)) await forgetFaceSamples(id);
        }
      } catch (error) {
        failed.add(id);
        if (failed.size <= 3) console.warn('Local face scan failed', (error as Error).name);
      }
      // A transcode may have replaced the asset while ffmpeg was reading it.
      if (getItem(id) && (getItem(id) !== item || file !== item.file)) urgent.add(id);
    }
    current = undefined;
    processed++;
    const idle = !(urgent.size || backlog.size) || faceScanPreferences().paused || !canRun();
    if (changes.size && ((priority && !urgent.size) || idle || changes.size >= 48 || Date.now() - lastWrite > 15000)) {
      await publish();
      lastWrite = Date.now();
    }
    if (processed === 1 || processed % 500 === 0 || idle) {
      console.info(`Face scan progress: ${processed} processed, ${found} detections, ${failed.size} failed, ${urgent.size + backlog.size} queued`);
    }
    if (!idle && !urgent.size) await new Promise(resolve => setTimeout(resolve, 80));
  }
  await publish();
}

async function scanPhoto(item: MediaItem): Promise<FaceMetadata[]> {
  const { default: sharp } = await import('sharp');
  let image;
  for (const file of new Set([item.preview, item.file, item.thumb])) {
    if (!file || path.basename(file) !== file) continue;
    try {
      const buffer = await fs.readFile(path.join(MEDIA_DIR, file));
      const { width, height } = await sharp(buffer).metadata();
      image = { buffer, width, height };
      break;
    } catch { /* Try the next available variant. */ }
  }
  if (!image) throw new Error('No readable photo for face matching');
  const { buffer, width, height } = image;
  const faces = await detectFacesInImageBuffer(buffer);
  const fraction = (value: number) => Math.round(Math.max(0, Math.min(1, value)) * 100000) / 100000;
  return (faces ?? []).map(({ box, ...rest }) => ({
    ...rest,
    box: {
      x: fraction(box.x / width), y: fraction(box.y / height),
      width: fraction(box.width / width), height: fraction(box.height / height),
    },
  }));
}

// Keep edits made during a scan. An unmatched manual annotation survives a missed detection.
function preserveLabels(item: MediaItem, faces: FaceMetadata[]) {
  for (const original of item.faces ?? []) {
    if (!original.label) continue;
    const sameFrame = faces.filter(face => face.timestampSec === original.timestampSec);
    const candidates = sameFrame.filter(face => original.matchId
      ? face.matchId === original.matchId
      : Math.abs(face.box.x - original.box.x) < 0.025 && Math.abs(face.box.y - original.box.y) < 0.025
        && Math.abs(face.box.width - original.box.width) < 0.035 && Math.abs(face.box.height - original.box.height) < 0.035);
    if (candidates.length === 1 && !candidates[0].label) candidates[0].label = original.label;
    else if (!sameFrame.some(face => face.label === original.label)) {
      const { embedding: _private, matchId: _old, trackId: _track, ...annotation } = original;
      faces.push(annotation);
    }
  }
}
