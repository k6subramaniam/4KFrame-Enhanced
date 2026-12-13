import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';

test('local face matching preserves pixel coordinates, matches a recompressed frame, and honors box-only mode', async (t) => {
  const sharp = await import('sharp').then((m) => m.default).catch(() => null);
  if (!sharp) return t.skip('Image processing unavailable');
  const require = createRequire(import.meta.url);
  const original = await readFile(require.resolve('@vladmandic/face-api/demo/sample2.jpg'));
  const scaled = await sharp(original).resize(604).jpeg({ quality: 65 }).toBuffer();
  // This test runs in its own process with the package's offline demo image and model weights.
  process.env.FRAME_ENABLE_FACE_MATCH = '1';
  process.env.FRAME_AUTO_FACE_MATCH = 'all';
  process.env.FRAME_FACE_INPUT_SIZE = '416';
  delete process.env.FRAME_FACE_MODEL_DIR;
  const { detectFacesLocal } = await import('./faceDetector.js');
  const [photo] = await detectFacesLocal({ buffer: original, source: 'image' });
  const [frame] = await detectFacesLocal({ buffer: scaled, source: 'video-frame' });
  assert.ok(photo && frame);
  const width = (await sharp(original).metadata()).width;
  assert.ok(Math.abs(photo.box.x / width - frame.box.x / 604) < 0.05);
  assert.ok(Math.abs(photo.box.width / width - frame.box.width / 604) < 0.05);
  assert.equal(photo.embedding?.length, 128);
  assert.equal(frame.embedding?.length, 128);
  const distance = Math.hypot(...photo.embedding.map((value, i) => value - frame.embedding![i]));
  assert.ok(distance > 0 && distance < 0.45);
  delete process.env.FRAME_AUTO_FACE_MATCH;
  const [boxOnly] = await detectFacesLocal({ buffer: scaled, source: 'video-poster' });
  assert.ok(boxOnly);
  assert.equal(boxOnly.embedding, undefined);
});
