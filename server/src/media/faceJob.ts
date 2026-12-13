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
import { faceWorkerCount, startFacePool } from './faceRuntime.js';

const urgent = new Set<string>();
const backlog = new Set<string>();
const failed = new Set<string>();
let running: Promise<void> | undefined;
/** Media being scanned right now. Several items run at once, one per inference worker. */
const inFlight = new Set<string>();
let concurrency = 1;
let unavailable = false;
const version = () => autoFaceMatchEnabled() ? 2 : 1;
const needsScan = (item: MediaItem) => (item.faceScanVersion ?? 0) < version();
const canRun = () => faceMatchEnabled() && detectorReady() && !unavailable;
const scanExisting = () => process.env.FRAME_AUTO_FACE_MATCH === 'all' || faceScanPreferences().backfill;

export function faceScanStatus(): FaceScanStatus {
  const catalog = listItems();
  const paused = faceScanPreferences().paused;
  const pending = urgent.size + backlog.size + inFlight.size;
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
    concurrency = faceWorkerCount();
    const detector = await startFacePool(stop, concurrency);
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
    if (needsScan(item) && !inFlight.has(item.id) && !urgent.has(item.id)) backlog.add(item.id);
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
  if (!inFlight.has(item.id)) {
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

/** Test hook: how many items the queue scans at once. Production sets it from FRAME_FACE_WORKERS. */
export function setFaceScanConcurrencyForTests(value: number): void {
  concurrency = Math.max(1, Math.round(value));
}

// Grouping compares against every known face and then registers the new ones. Run it one
// item at a time so two copies of a new person scanned in parallel join the same group.
let grouping: Promise<unknown> = Promise.resolve();
function serialGroup(id: string, raw: FaceMetadata[]): Promise<FaceMetadata[]> {
  const result = grouping.then(() => groupFaces(id, raw));
  grouping = result.catch(() => undefined);
  return result;
}

async function runQueue() {
  const changes = new Set<string>();
  async function publish() {
    if (!changes.size) return;
    const ids = [...changes];
    changes.clear();
    await checkpointFaceScans();
    const updates = ids.flatMap(id => {
      const latest = getItem(id);
      return latest ? [{ id, faces: latest.faces, faceScanVersion: latest.faceScanVersion }] : [];
    });
    hub.emitEvent({ type: 'faces', updates });
  }
  let lastWrite = Date.now();
  let processed = 0;
  let found = 0;
  let urgentDone = false;
  let logged = 0;

  async function scanOne(id: string) {
    const item = getItem(id);
    if (!item) return;
    const file = item.file;
    try {
      const raw = item.kind === 'video' ? await detectFacesAcrossVideo({ ...item }) : await scanPhoto(item);
      if (getItem(id) === item && file === item.file) {
        const faces = autoFaceMatchEnabled() ? await serialGroup(id, raw) : raw.map(({ embedding: _private, ...face }) => face);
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

  const active = new Set<Promise<void>>();
  const more = () => (urgent.size || backlog.size) > 0 && canRun() && !faceScanPreferences().paused;
  while (true) {
    while (active.size < concurrency && more()) {
      const priority = urgent.size > 0;
      const queue = priority ? urgent : backlog;
      const id = queue.values().next().value!;
      queue.delete(id);
      inFlight.add(id);
      const task: Promise<void> = scanOne(id).finally(() => {
        inFlight.delete(id);
        active.delete(task);
        processed++;
        if (priority) urgentDone = true;
      });
      active.add(task);
    }
    if (!active.size) break;
    await Promise.race(active);
    const idle = !more() && !active.size;
    // A fresh upload is published as soon as it and the other urgent items are done.
    const urgentFlush = urgentDone && !urgent.size;
    if (changes.size && (urgentFlush || idle || changes.size >= 48 || Date.now() - lastWrite > 15000)) {
      urgentDone = false;
      await publish();
      lastWrite = Date.now();
    }
    if (processed === 1 || Math.floor(processed / 500) > logged || idle) {
      logged = Math.floor(processed / 500);
      console.info(`Face scan progress: ${processed} processed, ${found} detections, ${failed.size} failed, ${urgent.size + backlog.size} queued`);
    }
    // Leave the event loop a breather for the API between batches of photos.
    if (more() && !urgent.size) await new Promise(resolve => setTimeout(resolve, 10));
  }
  await publish();
}

/** Write scan progress now, e.g. before the container stops for a redeploy. */
export async function checkpointFaceScanProgress(): Promise<void> {
  await checkpointFaceScans();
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
