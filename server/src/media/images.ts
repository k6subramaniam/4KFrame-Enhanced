/**
 * Image processing pipeline.
 *
 * Generates the three variants used by the frame, matching the original 4kFrame
 * scheme: main (<=3840px), preview (<=858px), thumbnail (<=352px).
 *
 * `sharp` is an optional dependency: if it is unavailable (e.g. the prebuilt binary
 * failed to install in a restricted environment) the pipeline degrades gracefully by
 * copying the original bytes to the main variant and reusing it for preview/thumb, so
 * the server still runs end-to-end.
 */

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { buildFilename, newIdentity, type MediaItem } from '@4kframe/shared';
import { MEDIA_DIR, ORIGINAL_DIR } from '../env.js';
import { detectFocusRegionsInImageBuffer } from './focusRegions.js';

export const MAIN_MAX = 3840;
export const PREVIEW_MAX = 858;
export const THUMB_MAX = 352;

// Lazy, cached handle to sharp so a missing binary never crashes startup.
// `typeof import('sharp')` is a module-namespace type and is never callable per TS
// semantics, even though sharp's default export is a callable factory function — use a
// type-only default import to get the correct (callable) type instead.
import type SharpFactory from 'sharp';
type SharpModule = typeof SharpFactory;
let sharpPromise: Promise<SharpModule | null> | undefined;
async function loadSharp(): Promise<SharpModule | null> {
  if (!sharpPromise) {
    sharpPromise = import('sharp')
      .then((m) => (m.default ?? m) as unknown as SharpModule)
      .catch(() => null);
  }
  return sharpPromise;
}

export async function imageProcessingAvailable(): Promise<boolean> {
  return (await loadSharp()) !== null;
}

interface IngestResult {
  item: MediaItem;
}

/**
 * Ingest raw image bytes: write the three variants and return a MediaItem.
 * @param buf raw uploaded image bytes
 * @param source where the image came from
 * @param caption optional caption
 */
export async function ingestImage(
  buf: Buffer,
  source: MediaItem['source'] = 'upload',
  caption?: string,
): Promise<IngestResult> {
  const identity = newIdentity();
  const sharp = await loadSharp();

  let width = 0, height = 0, sourceWidth = 0, sourceHeight = 0;
  let mainName = buildFilename(identity, 0, 0, 'jpg');
  let previewName = mainName, thumbName = mainName, originalAsset = mainName;
  const created = new Set<string>();
  try {
    if (sharp) {
      const meta = await sharp(buf).metadata();
      const rotated = [5, 6, 7, 8].includes(meta.orientation ?? 1);
      sourceWidth = (rotated ? meta.height : meta.width) ?? 0;
      sourceHeight = (rotated ? meta.width : meta.height) ?? 0;
      originalAsset = 'source-' + identity + '.bin';
      await fs.mkdir(ORIGINAL_DIR, { recursive: true });
      const raw = path.join(ORIGINAL_DIR, originalAsset);
      await fs.writeFile(raw, buf, { flag: 'wx' });
      created.add(raw);
      const variant = async (max: number) => {
        // Sharp reports dimensions after both EXIF rotation and resizing.
        const { data, info } = await sharp(buf).rotate()
          .resize(max, max, { fit: 'inside', withoutEnlargement: true })
          .jpeg({ quality: 90, mozjpeg: true }).toBuffer({ resolveWithObject: true });
        const name = buildFilename(identity, info.width, info.height, 'jpg');
        const file = path.join(MEDIA_DIR, name);
        if (!created.has(file)) {
          await fs.writeFile(file, data, { flag: 'wx' });
          created.add(file);
        }
        return { name, ...info };
      };
      const main = await variant(MAIN_MAX);
      mainName = main.name;
      width = main.width;
      height = main.height;
      previewName = Math.max(width, height) <= PREVIEW_MAX ? mainName : (await variant(PREVIEW_MAX)).name;
      thumbName = Math.max(width, height) <= THUMB_MAX ? mainName : (await variant(THUMB_MAX)).name;
    } else {
      const raw = path.join(MEDIA_DIR, mainName);
      await fs.writeFile(raw, buf, { flag: 'wx' });
      created.add(raw);
    }
    const focusRegions = await detectFocusRegionsInImageBuffer(buf);
    return { item: {
      id: identity, kind: 'photo', width, height, sourceWidth, sourceHeight,
      originalAsset, sizeBytes: buf.length, playbackBytes: (await fs.stat(path.join(MEDIA_DIR, mainName))).size,
      file: mainName, preview: previewName, thumb: thumbName, createdAt: Date.now(), source, caption,
      ...(focusRegions ? { focusRegions } : {}),
    } };
  } catch (error) {
    await Promise.allSettled([...created].map(file => fs.rm(file, { force: true })));
    throw error;
  }
}
