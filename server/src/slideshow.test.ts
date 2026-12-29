import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { MediaItem } from '@4kframe/shared';

process.env.FRAME_DATA_DIR = await mkdtemp(path.join(tmpdir(), '4kframe-slideshow-test-'));

const [store, slideshow, shared, { hub }] = await Promise.all([
  import('./store.js'),
  import('./slideshow.js'),
  import('@4kframe/shared'),
  import('./hub.js'),
]);

await store.initStore();

function photo(id: string, width: number, height: number): MediaItem {
  return {
    id,
    kind: 'photo',
    width,
    height,
    file: `${id}.jpg`,
    preview: `${id}-preview.jpg`,
    thumb: `${id}-thumb.jpg`,
    createdAt: Date.now(),
    source: 'upload',
  };
}

function video(id: string, width: number, height: number): MediaItem {
  return {
    id,
    kind: 'video',
    width,
    height,
    file: `${id}.mp4`,
    preview: `${id}-preview.jpg`,
    thumb: `${id}-thumb.jpg`,
    poster: `${id}-poster.jpg`,
    durationSec: 12,
    createdAt: Date.now(),
    source: 'upload',
  };
}

async function resetStore(items: MediaItem[], config: Partial<ReturnType<typeof shared.defaultConfig>>): Promise<void> {
  for (const item of store.listItems()) await store.removeItem(item.id);
  await store.setConfig({
    ...shared.defaultConfig(),
    photoPeriod: 0,
    frameFill: true,
    fillMode: 'cover',
    ...config,
  });
  for (const item of items) await store.addItem(item);
  slideshow.setPaused(false);
  slideshow.setHold(false);
  slideshow.startSlideshow();
}

test('matching-aspect cover selection may still pair eligible portrait photos', async () => {
  await resetStore(
    [photo('primary', 900, 1600), photo('partner', 900, 1600)],
    {
      frameWidth: 3840,
      frameHeight: 2160,
      frameAspect: '9:16',
    },
  );

  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['primary', 'partner']);
});

test('deleting the partner in a paused pair shows the same primary with an eligible replacement', async () => {
  await resetStore(['a', 'b', 'c'].map(id => photo(id, 900, 1600)),
    { frameWidth: 3840, frameHeight: 2160, frameAspect: '9:16' });
  slideshow.setPaused(true);
  assert.deepEqual(slideshow.getCurrent().map(item => item.id), ['a', 'b']);
  const shown: string[][] = [];
  const stop = hub.onEvent(event => {
    if (event.type === 'show') shown.push(event.items.map(item => item.id));
  });
  try {
    await store.trashItems(['b']);
    slideshow.refresh();
    slideshow.enqueueItems(['c']);
    slideshow.refresh();
    assert.deepEqual(slideshow.getCurrent().map(item => item.id), ['a', 'c']);
    await store.trashItems(['c']);
    slideshow.refresh();
    assert.deepEqual(shown, [['a', 'c'], ['a']]);
    assert.equal(slideshow.isPaused(), true);
  } finally {
    stop();
  }
});

test('differing-aspect cover selection returns only the primary photo', async () => {
  await resetStore(
    [photo('primary', 900, 1600), photo('partner', 900, 1600)],
    {
      frameWidth: 3840,
      frameHeight: 2160,
      frameAspect: 'auto',
    },
  );

  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['primary']);
});

test('invalid media dimensions do not trigger cover pairing', async () => {
  await resetStore(
    [photo('invalid', 0, 1600), photo('partner', 900, 1600)],
    {
      frameWidth: 3840,
      frameHeight: 2160,
      frameAspect: '9:16',
    },
  );

  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['invalid']);
});

test('playbackMediaMode both includes enabled photos and videos', async () => {
  await resetStore(
    [photo('photo-a', 1600, 900), video('video-a', 1920, 1080), { ...photo('disabled-photo', 1600, 900), enabled: false }],
    { playbackMediaMode: 'both' },
  );

  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['photo-a']);
  slideshow.next();
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['video-a']);
});

test('playbackMediaMode photos includes only enabled photos', async () => {
  await resetStore(
    [video('video-a', 1920, 1080), photo('photo-a', 1600, 900), photo('photo-b', 1600, 900)],
    { playbackMediaMode: 'photos' },
  );

  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['photo-a']);
  slideshow.next();
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['photo-b']);
});

test('playbackMediaMode videos includes only enabled videos', async () => {
  await resetStore(
    [photo('photo-a', 1600, 900), video('video-a', 1920, 1080), video('video-b', 1920, 1080)],
    { playbackMediaMode: 'videos' },
  );

  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['video-a']);
  slideshow.next();
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['video-b']);
});

test('automatic rotation skips videos while transcoding or upscaling', async () => {
  await resetStore(
    [
      { ...video('transcoding', 1920, 1080), transcoding: true },
      video('ready-a', 1920, 1080),
      { ...video('upscaling', 1920, 1080), upscaling: true },
      video('ready-b', 1920, 1080),
    ],
    { playbackMediaMode: 'videos' },
  );

  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['ready-a']);
  slideshow.next();
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['ready-b']);
  slideshow.next();
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['ready-a']);
});

test('playbackMediaMode refresh clears current when selected mode has no items', async () => {
  await resetStore(
    [photo('photo-a', 1600, 900), photo('photo-b', 1600, 900)],
    { playbackMediaMode: 'both' },
  );
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['photo-a']);

  await store.setConfig({ ...store.getConfig(), playbackMediaMode: 'videos' });
  assert.doesNotThrow(() => slideshow.refresh());
  assert.deepEqual(slideshow.getCurrent(), []);
});

test('playbackMediaMode videos with only photos leaves no current item', async () => {
  await resetStore(
    [photo('photo-a', 1600, 900), photo('photo-b', 1600, 900)],
    { playbackMediaMode: 'videos' },
  );

  assert.deepEqual(slideshow.getCurrent(), []);
  assert.doesNotThrow(() => slideshow.next());
  assert.deepEqual(slideshow.getCurrent(), []);
});

test('playbackMediaMode photos with only videos leaves no current item', async () => {
  await resetStore(
    [video('video-a', 1920, 1080), video('video-b', 1920, 1080)],
    { playbackMediaMode: 'photos' },
  );

  assert.deepEqual(slideshow.getCurrent(), []);
  assert.doesNotThrow(() => slideshow.previous());
  assert.deepEqual(slideshow.getCurrent(), []);
});

test('ordered queue follows submitted order and stops at both boundaries', async () => {
  await resetStore(
    [photo('a', 1600, 900), photo('b', 1600, 900), photo('c', 1600, 900)],
    { playbackMediaMode: 'both' },
  );
  assert.equal(slideshow.playSequence(['c', 'a', 'b']), true);
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['c']);
  slideshow.previous();
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['c']);
  slideshow.next();
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['a']);
  slideshow.next();
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['b']);
  slideshow.next();
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['b']);
  assert.equal(slideshow.getQueueState().active, true);
});

test('ordered queue rejects missing ids without replacing playback', async () => {
  await resetStore([photo('a', 1600, 900)], { playbackMediaMode: 'both' });
  assert.equal(slideshow.playSequence(['a', 'missing']), false);
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['a']);
  assert.equal(slideshow.getQueueState().active, false);
});

test('refresh removes deleted queue entries and preserves the remaining order', async () => {
  await resetStore(
    [photo('a', 1600, 900), photo('b', 1600, 900), photo('c', 1600, 900)],
    { playbackMediaMode: 'both' },
  );
  slideshow.playSequence(['a', 'b', 'c']);
  await store.removeItem('b');
  slideshow.refresh();
  assert.deepEqual(slideshow.getQueueState().ids, ['a', 'c']);
  slideshow.next();
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['c']);
});

test('removing the queue item on screen shows the next entry at once and keeps it', async () => {
  await resetStore(
    [photo('a', 1600, 900), photo('b', 1600, 900), photo('c', 1600, 900)],
    { playbackMediaMode: 'both' },
  );
  slideshow.playSequence(['a', 'b', 'c']);
  const shown: string[][] = [];
  const stop = hub.onEvent((event) => {
    if (event.type === 'show') shown.push(event.items.map((item) => item.id));
  });
  try {
    await store.removeItem('a');
    slideshow.refresh();
    assert.deepEqual(shown, [['b']], 'displays must be told about the replacement item');
    assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['b']);
    assert.equal(slideshow.getQueueState().index, 0);
    slideshow.next();
    assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['c']);
  } finally {
    stop();
  }
});

test('removing an earlier queue entry keeps the item on screen where it is', async () => {
  await resetStore(
    [photo('a', 1600, 900), photo('b', 1600, 900), photo('c', 1600, 900)],
    { playbackMediaMode: 'both' },
  );
  slideshow.playSequence(['a', 'b', 'c']);
  slideshow.next();
  const shown: string[][] = [];
  const stop = hub.onEvent((event) => {
    if (event.type === 'show') shown.push(event.items.map((item) => item.id));
  });
  try {
    await store.removeItem('a');
    slideshow.refresh();
    assert.deepEqual(shown, []);
    assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['b']);
    assert.deepEqual(slideshow.getQueueState(), { ids: ['b', 'c'], index: 0, active: true });
    slideshow.next();
    assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['c']);
  } finally {
    stop();
  }
});

test('casting an unrelated item clears the transient queue', async () => {
  await resetStore(
    [photo('a', 1600, 900), photo('b', 1600, 900)],
    { playbackMediaMode: 'both' },
  );
  slideshow.playSequence(['a']);
  assert.equal(await slideshow.cast('b'), true);
  assert.equal(slideshow.getQueueState().active, false);
  assert.deepEqual(slideshow.getCurrent().map((item) => item.id), ['b']);
});

test('turning off shuffle continues from the playing video in the selected sort without restarting it', async t => {
  await resetStore([photo('c', 640, 480), photo('a', 640, 480), video('b', 1280, 720)],
    { favoritesSort: 'filename', playbackOrder: 'ordered' });
  await store.setConfig({ ...store.getConfig(), photoPeriod: 5, videoLoop: false });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const first = slideshow.getCurrentPresentationId();
  slideshow.setShuffle(true);
  assert.equal(slideshow.getCurrentPresentationId(), first);
  assert.equal(slideshow.isShuffled(), true);
  const order = slideshow.playbackQueue(10, 0).upcoming;
  assert.deepEqual([...order].sort(), ['b', 'c']);
  slideshow.setShuffle(true);
  assert.deepEqual(slideshow.playbackQueue(10, 0).upcoming, order);
  assert.ok(slideshow.jumpUpcoming('b'));
  const playing = slideshow.getCurrentPresentationId();
  slideshow.syncVideoClock(8, 12);
  t.mock.timers.tick(3000);
  slideshow.setShuffle(false);
  assert.equal(slideshow.getCurrentPresentationId(), playing);
  assert.equal(slideshow.isShuffled(), false);
  assert.deepEqual(slideshow.playbackQueue(10, 0).upcoming, ['c', 'a']);
  t.mock.timers.tick(1400);
  assert.equal(slideshow.getCurrent()[0]?.id, 'c');
  slideshow.previous();
  assert.equal(slideshow.getCurrent()[0]?.id, 'b');
  slideshow.setPaused(true);
});

test('shuffle can be stopped for the session without changing saved order, pause or hold', async () => {
  await resetStore(['a', 'b', 'c'].map(id => photo(id, 640, 480)), { playbackOrder: 'shuffle' });
  slideshow.setPaused(true);
  slideshow.setHold(true);
  const playing = slideshow.getCurrentPresentationId();
  slideshow.setShuffle(false);
  assert.equal(slideshow.getCurrentPresentationId(), playing);
  assert.equal(slideshow.isPaused(), true);
  assert.equal(slideshow.isHolding(), true);
  assert.equal(slideshow.playbackQueue(10, 0).mode, 'ordered');
  assert.equal(store.getConfig().playbackOrder, 'shuffle');
});

test('unshuffling a finished sequence resumes after the current ID, including previously played entries', async t => {
  const ids = ['a', 'b', 'c', 'd'];
  await resetStore(ids.map(id => photo(id, 640, 480)), {});
  await store.setConfig({ ...store.getConfig(), photoPeriod: 5 });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  t.mock.method(Math, 'random', () => 0);
  slideshow.playSequence(ids);
  t.mock.timers.tick(1000);
  slideshow.setShuffle(true);
  assert.deepEqual(slideshow.getQueueState().ids, ['a', 'c', 'd', 'b']);
  assert.equal(slideshow.playbackQueue(10, 0).photoRemainingMs, 4000);
  slideshow.next();
  slideshow.next();
  slideshow.next();
  t.mock.timers.tick(5000);
  assert.equal(slideshow.playbackQueue(10, 0).photoRemainingMs, null);
  const playing = slideshow.getCurrentPresentationId();
  slideshow.setShuffle(false);
  assert.equal(slideshow.getCurrentPresentationId(), playing);
  assert.deepEqual(slideshow.getQueueState(), { ids, index: 1, active: true });
  t.mock.timers.tick(5000);
  assert.equal(slideshow.getCurrent()[0]?.id, 'c');
  slideshow.setPaused(true);
});

test('edits, reshuffles and deleting a held item cannot resurrect entries when shuffle stops', async () => {
  await resetStore(['a', 'b', 'c', 'd', 'e'].map(id => photo(id, 640, 480)), {});
  slideshow.playSequence(['c', 'b', 'a', 'd']);
  slideshow.setShuffle(true);
  slideshow.enqueueItems(['e']);
  slideshow.shuffleUpcoming();
  assert.ok(slideshow.removeUpcoming('b'));
  const next = slideshow.playbackQueue(1, 0).upcoming[0];
  slideshow.setPaused(true);
  slideshow.setHold(true);
  await store.trashItems(['c']);
  slideshow.refresh();
  assert.equal(slideshow.isPaused(), true);
  assert.equal(slideshow.isHolding(), false);
  assert.equal(slideshow.getCurrent()[0]?.id, next);
  slideshow.setShuffle(false);
  const ids = ['a', 'd', 'e'];
  assert.deepEqual(slideshow.getQueueState(), { ids, index: ids.indexOf(next), active: true });
});

test('deleting the last ordered item wraps to the first after earlier removals', async () => {
  await resetStore(['a', 'b', 'c', 'd'].map(id => photo(id, 640, 480)), { playbackOrder: 'ordered' });
  slideshow.previous();
  assert.equal(slideshow.getCurrent()[0]?.id, 'd');
  await store.trashItems(['b']);
  slideshow.refresh();
  await store.trashItems(['d']);
  slideshow.refresh();
  assert.equal(slideshow.getCurrent()[0]?.id, 'a');
});

test('half speed, seeking and pausing use the active video clock', async t => {
  await resetStore([video('movie', 1280, 720), photo('next', 640, 480)],
    { photoPeriod: 0, videoPlaybackRate: .5, videoLoop: false });
  await store.setConfig({ ...store.getConfig(), photoPeriod: 5 });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  slideshow.playSequence(['movie', 'next']);
  slideshow.syncVideoClock(0, 12);
  t.mock.timers.tick(13000);
  assert.equal(slideshow.getCurrent()[0]?.id, 'movie');
  slideshow.syncVideoClock(10, 12);
  slideshow.setPaused(true);
  t.mock.timers.tick(20000);
  slideshow.setPaused(false);
  t.mock.timers.tick(3900);
  assert.equal(slideshow.getCurrent()[0]?.id, 'movie');
  t.mock.timers.tick(600);
  assert.equal(slideshow.getCurrent()[0]?.id, 'next');
  slideshow.setPaused(true);
});

test('short looping video excludes overlapping pause and hold time from the slide period', async t => {
  await resetStore([video('loop', 1280, 720), photo('next', 640, 480)], { photoPeriod: 0 });
  await store.setConfig({ ...store.getConfig(), photoPeriod: 10, videoLoop: true });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  slideshow.playSequence(['loop', 'next']);
  slideshow.syncVideoClock(0, 3);
  t.mock.timers.tick(2000);
  slideshow.setPaused(true);
  t.mock.timers.tick(20000);
  slideshow.setHold(true);
  slideshow.setPaused(false);
  t.mock.timers.tick(20000);
  slideshow.setHold(false);
  t.mock.timers.tick(7900);
  assert.equal(slideshow.getCurrent()[0]?.id, 'loop');
  t.mock.timers.tick(200);
  assert.equal(slideshow.getCurrent()[0]?.id, 'next');
  slideshow.setPaused(true);
});
