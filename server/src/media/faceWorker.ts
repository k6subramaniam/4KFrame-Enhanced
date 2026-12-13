import { parentPort } from 'node:worker_threads';
import { detectFacesLocal } from './faceDetector.js';
import type { FaceDetectionInput } from './faceMatch.js';

parentPort!.on('message', async (input: FaceDetectionInput) => {
  try {
    const faces = await detectFacesLocal({ source: input.source, buffer: Buffer.from(input.buffer) });
    parentPort!.postMessage({ faces });
  } catch (error) {
    parentPort!.postMessage({ error: (error as Error).message });
  }
});
parentPort!.postMessage({ ready: true });
