/** Runs entirely on this server. Imported only when local face matching is enabled. */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as util from 'node:util';
import sharp from 'sharp';
import type { FaceMetadata } from '@4kframe/shared';
import { autoFaceMatchEnabled } from '../env.js';
import type { FaceDetectionInput } from './faceMatch.js';

type FaceApi = typeof import('@vladmandic/face-api');
const require = createRequire(import.meta.url);
const bundledModelDir = fileURLToPath(new URL('../../models/face', import.meta.url));
const packageModelDir = path.join(path.dirname(require.resolve('@vladmandic/face-api/package.json')), 'model');
const modelDir = process.env.FRAME_FACE_MODEL_DIR
  ? path.resolve(process.env.FRAME_FACE_MODEL_DIR)
  : existsSync(bundledModelDir) ? bundledModelDir : packageModelDir;
const inputSize = parseInputSize(process.env.FRAME_FACE_INPUT_SIZE);

// Both builds include the same networks. The WASM build uses binaries installed
// next to the package, so it also works offline when the native addon is absent.
async function loadFaceApi(): Promise<FaceApi> {
  // tfjs-node 4.22 uses two legacy helpers that are absent on Node 23+.
  // The addon can load successfully there and still fail on the first image.
  if ('isNullOrUndefined' in util && 'isArray' in util) {
    try { return require('@vladmandic/face-api'); }
    catch { /* No compatible native addon. Fall through to the local WASM build. */ }
  }
  const wasm = require('@tensorflow/tfjs-backend-wasm') as typeof import('@tensorflow/tfjs-backend-wasm');
  wasm.setThreadsCount(1);
  const api = require('@vladmandic/face-api/dist/face-api.node-wasm.js') as FaceApi & {
    tf: { setBackend(name: string): Promise<boolean> };
  };
  if (!await api.tf.setBackend('wasm')) throw new Error('Local face detection backend unavailable');
  return api;
}

const faceApi = await loadFaceApi();
const { tinyFaceDetector, faceLandmark68Net, faceRecognitionNet } = faceApi.nets;
await tinyFaceDetector.loadFromDisk(modelDir);
if (autoFaceMatchEnabled()) {
  await Promise.all([faceLandmark68Net.loadFromDisk(modelDir), faceRecognitionNet.loadFromDisk(modelDir)]);
}
const options = new faceApi.TinyFaceDetectorOptions({ inputSize });

/** Return boxes in the caller's pixel coordinates and aligned descriptors for local comparison. */
export async function detectFacesLocal({ buffer }: FaceDetectionInput): Promise<FaceMetadata[]> {
  const image = sharp(buffer);
  const original = await image.metadata();
  // Bound tensor memory even if a source image is supplied instead of its preview.
  const { data, info } = await image.resize(896, 896, { fit: 'inside', withoutEnlargement: true })
    .removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const pixels = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const tensor = faceApi.tf.tensor3d(pixels, [info.height, info.width, 3], 'int32');
  try {
    const detections = faceApi.detectAllFaces(tensor, options);
    const faces = autoFaceMatchEnabled()
      ? await detections.withFaceLandmarks().withFaceDescriptors()
      : (await detections).map((detection) => ({ detection, descriptor: undefined }));
    const scaleX = original.width / info.width;
    const scaleY = original.height / info.height;
    return faces.flatMap(({ detection: { box }, descriptor }): FaceMetadata[] => {
      const x = Math.max(0, box.x);
      const y = Math.max(0, box.y);
      const width = Math.min(info.width, box.x + box.width) - x;
      const height = Math.min(info.height, box.y + box.height) - y;
      if (width <= 0 || height <= 0) return [];
      const usable = descriptor?.length === 128 && descriptor.every(Number.isFinite) && descriptor.some((v) => v !== 0);
      return [{
        box: { x: x * scaleX, y: y * scaleY, width: width * scaleX, height: height * scaleY },
        ...(usable ? { embedding: Array.from(descriptor) } : {}),
      }];
    });
  } finally {
    tensor.dispose();
  }
}

function parseInputSize(value: string | undefined): number {
  const parsed = Number(value) || 416;
  if (parsed < 128 || parsed > 608 || parsed % 32 !== 0) {
    throw new Error('FRAME_FACE_INPUT_SIZE must be a multiple of 32 between 128 and 608');
  }
  return parsed;
}
