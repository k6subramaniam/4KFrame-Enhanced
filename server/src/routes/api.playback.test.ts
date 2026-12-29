import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import type { MediaItem } from '@4kframe/shared';

process.env.FRAME_DATA_DIR = await mkdtemp(path.join(tmpdir(), '4kframe-playback-route-test-'));
delete process.env.FRAME_ADMIN_PASSWORD;

const [{ registerApi }, store, slideshow, displayPlayback, { hub }] = await Promise.all([
  import('./api.js'),
  import('../store.js'),
  import('../slideshow.js'),
  import('../displayPlayback.js'),
  import('../hub.js'),
]);

function item(id: string, kind: MediaItem['kind']): MediaItem {
  return {
    id,
    kind,
    width: 1920,
    height: 1080,
    file: `${id}.${kind === 'video' ? 'mp4' : 'jpg'}`,
    preview: `${id}-preview.jpg`,
    thumb: `${id}-thumb.jpg`,
    durationSec: kind === 'video' ? 60 : undefined,
    createdAt: Date.now(),
    source: 'upload',
  };
}

test('GET /api/playback tracks active photos, videos, transitions, and transient display state', async (t) => {
  await store.initStore();
  await store.setConfig({ ...store.getConfig(), photoPeriod: 0 });
  const app = Fastify({ logger: false });
  await registerApi(app);
  await app.ready();
  t.after(async () => app.close());

  let response = await app.inject({ method: 'GET', url: '/api/playback' });
  assert.deepEqual(response.json(), {
    paused: false,
    holding: false,
    itemId: null,
    kind: null,
    display: null,
  });

  await store.addItem(item('route-photo', 'photo'));
  await store.addItem(item('route-video', 'video'));

  await slideshow.cast('route-photo');
  response = await app.inject({ method: 'GET', url: '/api/playback' });
  assert.deepEqual(response.json(), {
    paused: false,
    holding: false,
    itemId: 'route-photo',
    kind: 'photo',
    display: null,
  });

  await slideshow.cast('route-video');
  const source = {};
  displayPlayback.reportDisplayPlayback(source, {
    itemId: 'route-video',
    currentTime: 12,
    duration: 60,
    seekable: true,
  }, 1_000);
  response = await app.inject({ method: 'GET', url: '/api/playback' });
  const videoState = response.json();
  assert.equal(videoState.itemId, 'route-video');
  assert.equal(videoState.kind, 'video');
  assert.equal(videoState.display, null, 'stale display reports are not returned');

  displayPlayback.reportDisplayPlayback(source, {
    itemId: 'route-video',
    currentTime: 12,
    duration: 60,
    seekable: true,
  });
  response = await app.inject({ method: 'GET', url: '/api/playback' });
  assert.deepEqual(response.json().display, {
    itemId: 'route-video',
    currentTime: 12,
    duration: 60,
    seekable: true,
    observedAt: response.json().display.observedAt,
  });

  await slideshow.cast('route-photo');
  response = await app.inject({ method: 'GET', url: '/api/playback' });
  assert.equal(response.json().display, null, 'a report for the previous media item is ignored after transition');

  displayPlayback.clearDisplayPlayback(source);
  await slideshow.cast('route-video');
  response = await app.inject({ method: 'GET', url: '/api/playback' });
  assert.equal(response.json().display, null, 'disconnected display state is cleared');
});

test('GET /api/seek only broadcasts bounded seeks for an active video', async (t) => {
  const app = Fastify({ logger: false });
  await registerApi(app);
  await app.ready();
  t.after(async () => app.close());

  await slideshow.cast('route-photo');
  let response = await app.inject({ method: 'GET', url: '/api/seek?delta=10' });
  assert.equal(response.statusCode, 400);

  await slideshow.cast('route-video');
  const event = new Promise((resolve) => {
    const off = hub.onEvent((value) => {
      if (value.type === 'seek') {
        off();
        resolve(value);
      }
    });
  });
  response = await app.inject({ method: 'GET', url: '/api/seek?delta=999' });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(await event, { type: 'seek', itemId: 'route-video', deltaSec: 300 });
});

test('absolute seeks work beyond 5 minutes and reject stale admin controls', async t => {
  const app = Fastify({ logger: false });
  await registerApi(app);
  await app.ready();
  t.after(async () => app.close());
  await store.addItem({ ...item('long', 'video'), durationSec: 1800 });
  await slideshow.cast('long');
  const events: unknown[] = [];
  const off = hub.onEvent(event => { if (event.type === 'seek') events.push(event); });
  t.after(off);
  assert.equal((await app.inject('/api/seek-to?time=900&itemId=long')).statusCode, 200);
  await slideshow.cast('route-video');
  assert.equal((await app.inject('/api/seek-to?time=44&itemId=long')).statusCode, 409);
  assert.deepEqual(events, [{ type: 'seek', itemId: 'long', targetSec: 900, deltaSec: 900 }]);
});

test('display delete is authenticated and bound to one item and one presentation', async t => {
  process.env.FRAME_ADMIN_PASSWORD = 'playback-test-only';
  const auth = await import('../auth.js');
  const live = await import('../liveCast.js');
  const app = Fastify({ logger: false });
  t.after(async () => {
    delete process.env.FRAME_ADMIN_PASSWORD;
    live.resetLiveCastForTests();
    await app.close();
  });
  await registerApi(app);
  await app.ready();
  await store.addItem(item('remove-me', 'video'));
  await store.addItem(item('keep-me', 'photo'));
  const play = () => slideshow.playSequence(['remove-me', 'keep-me']);
  play();
  const headers = { cookie: 'frame_auth=' + encodeURIComponent(auth.issueToken()) };
  const remove = (ids: string[], presentationId = slideshow.getCurrentPresentationId(), cookie = headers.cookie) =>
    app.inject({ method: 'DELETE', url: '/api/items', headers: { cookie }, payload: { ids, presentationId } });
  const original = slideshow.getCurrentPresentationId();
  assert.equal((await remove(['remove-me'], original, '')).statusCode, 401);
  assert.equal((await remove(['remove-me'], original, 'frame_media=' + auth.issueMediaToken())).statusCode, 401);
  assert.equal((await remove(['keep-me'])).statusCode, 409);
  assert.equal((await remove(['remove-me', 'keep-me'])).statusCode, 409);
  play();
  assert.equal((await remove(['remove-me'], original)).statusCode, 409);
  live.pushLiveCast({ kind: 'photo', mimeType: 'image/jpeg', bytes: Buffer.from('temporary') });
  assert.equal((await remove(['remove-me'])).statusCode, 409);
  live.stopLiveCast();
  assert.ok(store.getItem('remove-me'));
  const active = slideshow.getCurrentPresentationId();
  const result = await remove(['remove-me'], active);
  assert.equal(result.statusCode, 200);
  assert.deepEqual(result.json().trashed, ['remove-me']);
  assert.ok(store.getTrashItem('remove-me'));
  assert.equal(slideshow.getCurrent()[0]?.id, 'keep-me');
  assert.equal((await remove(['remove-me'], active)).statusCode, 409);
  assert.ok(store.getItem('keep-me'));
  assert.equal((await app.inject({ method: 'POST', url: '/api/trash/restore', headers, payload: { ids: ['remove-me'] } })).statusCode, 200);
  assert.ok(store.getItem('remove-me'));
});
