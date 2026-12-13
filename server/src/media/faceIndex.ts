/** A private, rebuildable descriptor index, outside /photos and the catalog backup. */
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { FaceMetadata, MediaItem } from '@4kframe/shared';
import { DATA_DIR } from '../env.js';

const folder = path.join(DATA_DIR, 'face-index-v1');
const filename = (id: string) => path.join(folder, createHash('sha256').update(id).digest('hex'));
const thresholdSquared = 0.47 ** 2;
type Samples = Map<string, Float32Array>;

// Compare one sample per group, keeping a replacement if its original is purged.
const groups = new Map<string, Samples>();
const byItem = new Map<string, Samples>();

function register(id: string, samples: Samples): void {
  for (const key of byItem.get(id)?.keys() ?? []) {
    const members = groups.get(key);
    members?.delete(id);
    if (!members?.size) groups.delete(key);
  }
  byItem.delete(id);
  if (samples.size) byItem.set(id, samples);
  for (const [key, vector] of samples) {
    const members = groups.get(key) ?? new Map();
    members.set(id, vector);
    groups.set(key, members);
  }
}

export async function forgetFaceSamples(id: string): Promise<void> {
  register(id, new Map());
  await Promise.all([filename(id), filename(id) + '.tmp'].map(file => fs.rm(file, { force: true })));
}

export async function loadFaceIndex(items: MediaItem[]): Promise<void> {
  await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  groups.clear();
  byItem.clear();
  const known = items.filter(item => item.faces?.some(face => face.matchId));
  for (let i = 0; i < known.length; i += 16) {
    await Promise.all(known.slice(i, i + 16).map(async item => {
      try {
        const saved = JSON.parse(await fs.readFile(filename(item.id), 'utf8')) as Record<string, string>;
        const samples: Samples = new Map();
        for (const key of new Set(item.faces?.map(face => face.matchId))) {
          if (!key) continue;
          const bytes = Buffer.from(saved[key], 'base64');
          if (bytes.length !== 512) throw new Error('Rebuild descriptor');
          samples.set(key, new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length)));
        }
        register(item.id, samples);
      } catch {
        // A backup restores labels and boxes but deliberately omits the index.
        delete item.faceScanVersion;
      }
    }));
  }
}

function distance(a: Float32Array, b: Float32Array, limit: number): number {
  let sum = 0;
  for (let i = 0; i < a.length && sum <= limit; i++) sum += (a[i] - b[i]) ** 2;
  return sum;
}

/** Use a fixed reference instead of chaining weak matches. Never copy names. */
export async function groupFaces(id: string, detections: FaceMetadata[]): Promise<FaceMetadata[]> {
  const samples: Samples = new Map();
  const taken = new Set<string>();
  let time: number | undefined;
  const faces = detections.map(({ embedding, ...face }) => {
    if (embedding?.length !== 128 || !embedding.every(Number.isFinite) || !embedding.some(Boolean)) return face;
    if (face.timestampSec !== time) { time = face.timestampSec; taken.clear(); }
    const vector = Float32Array.from(embedding);
    let best = thresholdSquared;
    let key: string | undefined;
    function compare(candidate: string, reference: Float32Array) {
      if (taken.has(candidate)) return; // Two different faces in the same frame.
      const score = distance(vector, reference, best);
      if (score < best) { best = score; key = candidate; }
    }
    for (const [candidate, members] of groups) compare(candidate, members.values().next().value!);
    for (const [candidate, reference] of samples) if (!groups.has(candidate)) compare(candidate, reference);
    const matchId = key ?? randomUUID();
    taken.add(matchId);
    if (!samples.has(matchId)) samples.set(matchId, vector);
    return { ...face, matchId };
  });
  if (samples.size) {
    const data = Object.fromEntries([...samples].map(([key, v]) => [key, Buffer.from(v.buffer).toString('base64')]));
    const target = filename(id);
    try {
      await fs.writeFile(target + '.tmp', JSON.stringify(data), { mode: 0o600 });
      await fs.rename(target + '.tmp', target);
    } catch (err) {
      await fs.rm(target + '.tmp', { force: true });
      throw err;
    }
    register(id, samples);
  } else if (byItem.has(id)) await forgetFaceSamples(id);
  return faces;
}
