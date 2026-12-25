import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, test } from 'node:test';
import type { MediaItem } from '@4kframe/shared';
import sharp from 'sharp';

const root = await mkdtemp(path.join(tmpdir(), '4kframe-video-faces-'));
process.env.FRAME_DATA_DIR = root;
process.env.FRAME_ENABLE_FACE_MATCH = '1';
process.env.FRAME_FACE_VIDEO_INTERVAL_SEC = '5';
const { detectFacesAcrossVideo } = await import('./videoFaces.js');
const { setFaceDetector, resetFaceDetectorForTests } = await import('./faceMatch.js');
const { setCommandRunnerForTests, resetCommandRunnerForTests } = await import('./video.js');
const frame = await sharp({ create: { width: 100, height: 100, channels: 3, background: '#777' } }).jpeg().toBuffer();
const video: MediaItem = {
  id: 'clip', kind: 'video', source: 'upload', createdAt: 1, width: 100, height: 100,
  file: 'clip.mp4', preview: 'clip.mp4', thumb: 'clip.mp4',
};
const descriptor = (x: number): number[] => [x, ...Array(127).fill(0)];
const box = { x: 10, y: 10, width: 20, height: 20 };
const prior = { box: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 }, timestampSec: 0.24, label: 'Alex' };

function mockFrames(bytes = frame): string[][] {
  const commands: string[][] = [];
  setCommandRunnerForTests(async (_cmd, args) => {
    commands.push(args);
    return { code: 0, stdout: bytes, stderr: '' };
  });
  return commands;
}

afterEach(() => {
  resetCommandRunnerForTests();
  resetFaceDetectorForTests();
  delete process.env.FRAME_FACE_VIDEO_MAX_SAMPLES;
});
after(() => rm(root, { recursive: true, force: true }));

test('missing duration tries a single frame at zero, bounding ffmpeg threads and cropping to frame edges', async () => {
  const commands = mockFrames();
  setFaceDetector(() => [{ box: { ...box, x: -5 }, embedding: descriptor(1) }]);
  const faces = await detectFacesAcrossVideo(video);
  assert.equal(commands.length, 1);
  const args = commands[0];
  assert.equal(args[args.indexOf('-ss') + 1], '0');
  assert.equal(args[args.indexOf('-filter_threads') + 1], '1');
  assert.equal(args[args.indexOf('-threads') + 1], '1');
  assert.equal(args[args.lastIndexOf('-threads') + 1], '1');
  assert.equal(faces[0].timestampSec, 0);
  assert.equal(faces[0].box.x, 0);
  assert.equal(faces[0].box.width, 0.15);
  assert.deepEqual(faces[0].embedding, descriptor(1));
});

test('descriptors follow a subject across the frame and split tracks at a cut without spreading names', async () => {
  mockFrames();
  const samples = [
    [{ box, embedding: descriptor(1) }],
    [{ box: { ...box, x: 70 }, embedding: descriptor(1.05) }],
    [{ box: { ...box, x: 70 }, embedding: descriptor(2) }],
  ];
  setFaceDetector(() => samples.shift()!);
  const faces = await detectFacesAcrossVideo({ ...video, durationSec: 12 }, [prior]);
  assert.deepEqual(faces.map(f => f.timestampSec), [0.24, 5.24, 10.24]);
  assert.equal(faces[0].trackId, faces[1].trackId);
  assert.notEqual(faces[1].trackId, faces[2].trackId);
  assert.deepEqual(faces.map(f => f.label), ['Alex', undefined, undefined]);
});

test('track IDs and names stay separate when descriptors are absent, conflicting or ambiguous', async () => {
  mockFrames();
  setFaceDetector(() => [{ box }, { box }]);
  const faces = await detectFacesAcrossVideo({ ...video, durationSec: 12 }, [prior]);
  assert.equal(new Set(faces.map(f => f.trackId)).size, 6);
  assert.ok(faces.every(f => !f.label));
  setFaceDetector(() => [{ box, embedding: descriptor(1) }]);
  const changed = await detectFacesAcrossVideo(video, [{ ...prior, timestampSec: 0, embedding: descriptor(2) }]);
  assert.equal(changed[0].label, undefined);
});

test('resampling retains explicitly labeled moments within the configured sample budget', async () => {
  process.env.FRAME_FACE_VIDEO_MAX_SAMPLES = '2';
  const commands = mockFrames();
  setFaceDetector(() => [{ box, embedding: descriptor(1) }]);
  const faces = await detectFacesAcrossVideo({ ...video, durationSec: 300 }, [{ ...prior, timestampSec: 42 }]);
  assert.equal(commands.length, 2);
  assert.deepEqual(faces.map(f => f.timestampSec), [0.5, 42]);
  assert.equal(faces[1].label, 'Alex');
});

test('only unreadable samples fall back to a separate poster, never the entire video', async () => {
  const poster = 'poster.jpg';
  await mkdir(path.join(root, 'photos'), { recursive: true });
  await writeFile(path.join(root, 'photos', poster), frame);
  mockFrames(Buffer.from('invalid frame'));
  const sources: string[] = [];
  setFaceDetector(({ source }) => {
    sources.push(source);
    return source === 'video-poster' ? [{ box, embedding: descriptor(1) }] : [];
  });
  const faces = await detectFacesAcrossVideo({ ...video, poster });
  assert.equal(faces.length, 1);
  assert.deepEqual(faces[0].embedding, descriptor(1));
  await assert.rejects(detectFacesAcrossVideo(video), /No readable video frame or poster/);
  mockFrames();
  assert.deepEqual(await detectFacesAcrossVideo({ ...video, poster }), []);
  assert.deepEqual(sources, ['video-poster', 'video-frame']);
});
