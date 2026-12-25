import { test } from 'node:test';
import assert from 'node:assert/strict';
import { faceWorkerCount, startFacePool, type FaceThread } from './faceRuntime.js';

type Listener = (value: never) => void;

/** A worker stand-in that answers each frame after a short delay, like inference would. */
class FakeThread implements FaceThread {
  listeners = new Map<string, Listener[]>();
  busy = 0;
  static maxBusy = 0;
  static total = 0;
  constructor(private readonly crash = false) {
    queueMicrotask(() => this.emit('message', { ready: true }));
  }
  on(event: string, listener: Listener) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    return this;
  }
  emit(event: string, value?: unknown) {
    for (const listener of this.listeners.get(event) ?? []) listener(value as never);
  }
  postMessage(input: { buffer: Buffer }) {
    this.busy++;
    FakeThread.total++;
    FakeThread.maxBusy = Math.max(FakeThread.maxBusy, this.busy);
    assert.equal(this.busy, 1, 'a worker must never receive a second frame while busy');
    setTimeout(() => {
      this.busy--;
      if (this.crash) return this.emit('exit');
      this.emit('message', { faces: [{ box: { x: input.buffer[0], y: 0, width: 1, height: 1 } }] });
    }, 15);
  }
}

test('worker count defaults to 3 and is clamped to 1-8', () => {
  assert.equal(faceWorkerCount(undefined), 3);
  assert.equal(faceWorkerCount(''), 3);
  assert.equal(faceWorkerCount('0'), 3);
  assert.equal(faceWorkerCount('abc'), 3);
  assert.equal(faceWorkerCount('1'), 1);
  assert.equal(faceWorkerCount('6'), 6);
  assert.equal(faceWorkerCount('64'), 8);
});

test('the pool spreads frames over every worker and returns each result to its caller', async () => {
  const threads: FakeThread[] = [];
  const detect = await startFacePool(() => assert.fail('no failure expected'), 3, () => {
    const thread = new FakeThread();
    threads.push(thread);
    return thread;
  });
  const started = Date.now();
  const results = await Promise.all(Array.from({ length: 9 }, (_, i) =>
    detect({ source: 'image', buffer: Buffer.from([i]) })));
  assert.equal(threads.length, 3);
  assert.deepEqual(results.map(faces => (faces as { box: { x: number } }[])[0].box.x), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  // Nine 15 ms frames on three workers take about three rounds, not nine.
  assert.ok(Date.now() - started < 120, 'frames ran in parallel');
});

test('a crashed worker rejects queued frames and reports the failure once', async () => {
  const failures: Error[] = [];
  const detect = await startFacePool(error => failures.push(error), 2, () => new FakeThread(true));
  const outcomes = await Promise.allSettled(Array.from({ length: 4 }, () =>
    detect({ source: 'image', buffer: Buffer.from([1]) })));
  assert.ok(outcomes.every(outcome => outcome.status === 'rejected'));
  assert.equal(failures.length, 1);
  await assert.rejects(Promise.resolve(detect({ source: 'image', buffer: Buffer.from([1]) })), /stopped/);
});
