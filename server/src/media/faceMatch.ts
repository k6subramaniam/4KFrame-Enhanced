import type { FaceMetadata } from '@4kframe/shared';
import { faceMatchEnabled } from '../env.js';

export type FaceDetectionSource = 'image' | 'video-poster' | 'video-frame';

export interface FaceDetectionInput {
  buffer: Buffer;
  source: FaceDetectionSource;
}

export type FaceDetector = (input: FaceDetectionInput) => Promise<FaceMetadata[]> | FaceMetadata[];

let detector: FaceDetector | undefined;
export function detectorReady(): boolean { return detector !== undefined; }

/**
 * Register the local Smart Face Match detector.
 *
 * Registration only happens after the local models load. An unavailable detector
 * must not be reported as a successful scan with zero faces.
 */
export function setFaceDetector(next: FaceDetector): void {
  detector = next;
}

/** Test-only helper that restores the privacy-preserving no-op detector. */
export function resetFaceDetectorForTests(): void {
  detector = undefined;
}

export async function detectFacesInImageBuffer(buffer: Buffer): Promise<FaceMetadata[] | undefined> {
  return detectFaces({ buffer, source: 'image' });
}

export async function detectFacesInGeneratedVideoPosterImage(buffer: Buffer): Promise<FaceMetadata[] | undefined> {
  return detectFaces({ buffer, source: 'video-poster' });
}

export async function detectFacesInVideoFrame(buffer: Buffer): Promise<FaceMetadata[] | undefined> {
  return detectFaces({ buffer, source: 'video-frame' });
}

async function detectFaces(input: FaceDetectionInput): Promise<FaceMetadata[] | undefined> {
  if (!faceMatchEnabled()) return undefined;
  if (!detector) throw new Error('Face detector unavailable');
  const faces = await detector(input);
  const sanitized = sanitizeFaces(faces);
  return sanitized.length ? sanitized : undefined;
}

function sanitizeFaces(faces: FaceMetadata[]): FaceMetadata[] {
  return faces
    .map((face) => {
      const x = finite(face.box?.x);
      const y = finite(face.box?.y);
      const width = finite(face.box?.width);
      const height = finite(face.box?.height);
      if (x === undefined || y === undefined || width === undefined || height === undefined) return undefined;
      if (width <= 0 || height <= 0) return undefined;
      const embedding = Array.isArray(face.embedding) && face.embedding.every(Number.isFinite)
        ? face.embedding
        : undefined;
      return {
        box: { x, y, width, height },
        ...(embedding?.length ? { embedding } : {}),
        ...(face.label ? { label: String(face.label) } : {}),
        ...(Number.isFinite(face.timestampSec) ? { timestampSec: Number(face.timestampSec) } : {}),
        ...(face.trackId ? { trackId: String(face.trackId) } : {}),
      } satisfies FaceMetadata;
    })
    .filter((face): face is FaceMetadata => Boolean(face));
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
