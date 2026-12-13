import { Worker } from 'node:worker_threads';
import type { FaceMetadata } from '@4kframe/shared';
import type { FaceDetectionInput, FaceDetector } from './faceMatch.js';

/**
 * How many inference threads the library scan may use. Each worker runs one frame at a
 * time with a single TensorFlow thread, so this is also roughly the number of CPU cores
 * the scan keeps busy. The default leaves most of a small server for playback and the API.
 */
export function faceWorkerCount(value = process.env.FRAME_FACE_WORKERS): number {
  const parsed = Math.round(Number(value));
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(8, parsed) : 3;
}

type WorkerReply = { ready?: boolean; error?: string; faces?: FaceMetadata[] };

/** The surface a pool needs from a worker, so tests can substitute a fake thread. */
export interface FaceThread {
  postMessage(input: FaceDetectionInput): void;
  on(event: 'message', listener: (result: WorkerReply) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: () => void): unknown;
  unref?(): void;
}

interface Job {
  input: FaceDetectionInput;
  resolve: (faces: FaceMetadata[]) => void;
  reject: (error: Error) => void;
}

/**
 * Keep CPU inference off the API thread, spread over several workers. Every worker handles
 * one frame at a time; extra frames wait in a FIFO queue. A worker that crashes stops the
 * pool, because a half-working scanner would silently skip media.
 */
export async function startFacePool(
  onFailure: (error: Error) => void,
  count = faceWorkerCount(),
  spawn: () => FaceThread = () => new Worker(new URL('./faceWorker.js', import.meta.url)) as unknown as FaceThread,
): Promise<FaceDetector> {
  const queue: Job[] = [];
  const idle: FaceThread[] = [];
  const running = new Map<FaceThread, Job>();
  let stopped = false;

  function stop(error: Error) {
    if (stopped) return;
    stopped = true;
    for (const job of [...running.values(), ...queue.splice(0)]) job.reject(error);
    running.clear();
    onFailure(error);
  }

  function next() {
    while (!stopped && idle.length && queue.length) {
      const thread = idle.pop()!;
      const job = queue.shift()!;
      running.set(thread, job);
      thread.postMessage(job.input);
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, count) }, () => new Promise<void>((resolve, reject) => {
    const thread = spawn();
    let ready = false;
    thread.on('message', (result: WorkerReply) => {
      if (!ready) {
        ready = true;
        // Only now let an otherwise idle process exit; loading models must finish first.
        thread.unref?.();
        idle.push(thread);
        resolve();
        next();
        return;
      }
      const job = running.get(thread);
      running.delete(thread);
      idle.push(thread);
      if (job) {
        if (result.error) job.reject(new Error(result.error));
        else job.resolve(result.faces ?? []);
      }
      next();
    });
    const fail = (error: Error) => {
      if (!ready) reject(error);
      stop(error);
    };
    thread.on('error', fail);
    thread.on('exit', () => fail(new Error('Local face worker exited')));
  })));

  return (input) => new Promise((resolve, reject) => {
    if (stopped) return reject(new Error('Local face worker stopped'));
    queue.push({ input, resolve, reject });
    next();
  });
}

/** One worker. Kept for callers that only need a single inference thread. */
export function startFaceWorker(onFailure: (error: Error) => void): Promise<FaceDetector> {
  return startFacePool(onFailure, 1);
}
