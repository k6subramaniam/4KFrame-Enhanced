import { Worker } from 'node:worker_threads';
import type { FaceMetadata } from '@4kframe/shared';
import type { FaceDetector } from './faceMatch.js';

/** The job queue sends only one frame at a time. Keep CPU inference off the API thread. */
export async function startFaceWorker(onFailure: (error: Error) => void): Promise<FaceDetector> {
  const worker = new Worker(new URL('./faceWorker.js', import.meta.url));
  let rejectPending: ((reason: Error) => void) | undefined;
  let stopped = false;
  function stop(error: Error) {
    if (stopped) return;
    stopped = true;
    rejectPending?.(error);
    onFailure(error);
  }
  worker.on('error', stop);
  worker.on('exit', () => stop(new Error('Local face worker exited')));
  await new Promise<void>((resolve, reject) => {
    rejectPending = reject;
    worker.once('message', () => { rejectPending = undefined; resolve(); });
  });
  worker.unref();
  return input => new Promise((resolve, reject) => {
    if (stopped) return reject(new Error('Local face worker stopped'));
    rejectPending = reject;
    worker.once('message', (result: { error?: string; faces: FaceMetadata[] }) => {
      rejectPending = undefined;
      if (result.error) reject(new Error(result.error));
      else resolve(result.faces);
    });
    worker.postMessage(input);
  });
}
