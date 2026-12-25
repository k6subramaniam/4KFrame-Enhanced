import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import { defaultConfig, type MediaItem, type PlaybackQueue } from '@4kframe/shared';

const dir = await mkdtemp(path.join(tmpdir(), '4kframe-queue-'));
process.env.FRAME_DATA_DIR = dir;
delete process.env.FRAME_ADMIN_PASSWORD;
const [store, show, { registerApi }, auth, { hub }] = await Promise.all([
  import('../store.js'), import('../slideshow.js'), import('./api.js'), import('../auth.js'), import('../hub.js'),
]);
await store.initStore();
const app = Fastify({ logger: false });
await registerApi(app);
await app.ready();
after(async () => {
  show.setPaused(true);
  await app.close();
  await rm(dir, { recursive: true, force: true });
});
const url = '/api/admin/queue';
const get = async (query = ''): Promise<PlaybackQueue> => {
  const res = await app.inject({ method: 'GET', url: url + query });
  assert.equal(res.statusCode, 200);
  return res.json();
};
const post = (action: string, params: Record<string, unknown> = {}) =>
  app.inject({ method: 'POST', url, payload: { action, ...params } });

function media(id: string, patch: Partial<MediaItem> = {}): MediaItem {
  return { id, kind: 'photo', file: id + '.jpg', preview: '', thumb: '', width: 100, height: 100,
    source: 'upload', createdAt: 1, ...patch };
}
async function reset() {
  show.setPaused(true);
  show.setHold(false);
  await store.removeItems(store.listItems().map(item => item.id));
  await store.setConfig({ ...defaultConfig(), photoPeriod: 60, playbackOrder: 'ordered' });
  for (const id of ['a', 'b', 'c', 'd']) await store.addItem(media(id));
  await store.addItem(media('unstarred', { enabled: false }));
  await store.addItem(media('busy', { kind: 'video', transcoding: true }));
  show.startSlideshow();
}

test('only admins can read or change the queue when authentication is enabled', async () => {
  await reset();
  process.env.FRAME_ADMIN_PASSWORD = 'local-only';
  try {
    assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401);
    assert.equal((await post('play', { ids: ['b'] })).statusCode, 401);
    const res = await app.inject({ method: 'GET', url, headers: { cookie: 'frame_auth=' + auth.issueToken() } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.equal(res.json().currentId, 'a');
    assert.ok(!res.body.includes('jpg'));
  } finally { delete process.env.FRAME_ADMIN_PASSWORD; }
});

test('ordered queue follows the current pointer with stable bounded pagination and real timing', async () => {
  await reset();
  show.next();
  const page = await get('?limit=2');
  assert.deepEqual(page, {
    currentId: 'b', mode: 'ordered', shuffled: false, index: 1, total: 4,
    upcoming: ['c', 'd'], remaining: 3, offset: 0, photoRemainingMs: null,
  });
  assert.deepEqual((await get('?limit=2&offset=2')).upcoming, ['a']);
  assert.deepEqual((await get('?offset=8')).upcoming, []);
  show.setPaused(false);
  const left = (await get()).photoRemainingMs;
  assert.ok(left && left <= 60_000);
  show.setHold(true);
  assert.equal((await get()).photoRemainingMs, null);
  await show.cast('unstarred');
  const cast = await get();
  show.next();
  assert.equal(show.getCurrent()[0]?.id, cast.upcoming[0]);
});

test('add queues each selected item once without changing current, pause, hold or favorites', async () => {
  await reset();
  show.setHold(true);
  const presentation = show.getCurrentPresentationId();
  assert.equal((await post('add', {ids: ['b', 'unstarred', 'b', 'a']})).json().added, 2);
  assert.equal((await post('add', {ids: ['b']})).json().added, 0);
  assert.equal(show.getCurrentPresentationId(), presentation);
  assert.equal(show.isPaused(), true);
  assert.equal(show.isHolding(), true);
  assert.equal((await get()).resumeAfterQueue, true);
  assert.deepEqual((await get()).upcoming, ['b', 'unstarred']);
  show.next();
  assert.equal(show.getCurrent()[0]?.id, 'b');
  show.next();
  assert.equal(show.getCurrent()[0]?.id, 'unstarred');
  show.next();
  assert.equal((await get()).mode, 'ordered');
  assert.equal(store.getItem('unstarred')?.enabled, false);
});

test('Play starts an exact finite sequence, jumps and shuffles only the upcoming portion', async () => {
  await reset();
  show.setHold(true);
  assert.equal((await post('play', { ids: ['c', 'unstarred', 'b', 'a'] })).statusCode, 200);
  assert.equal(show.isHolding(), false);
  assert.equal(show.isPaused(), false);
  assert.equal((await get()).currentId, 'c');
  assert.equal((await post('jump', { id: 'unstarred' })).statusCode, 200);
  assert.equal(show.getCurrent()[0]?.id, 'unstarred');
  assert.equal((await post('add', { ids: ['d'] })).json().added, 1);
  await post('shuffle');
  assert.deepEqual((await get()).upcoming.sort(), ['a','b','d']);
  assert.deepEqual(show.getQueueState().ids.slice(0, 2), ['c','unstarred']);
  assert.equal((await post('remove', { id: 'c' })).statusCode, 409);
  assert.equal((await post('remove', { id: 'unstarred' })).statusCode, 409);
  assert.equal((await post('remove', { id: 'd' })).statusCode, 200);
  assert.ok(store.getItem('d'));
  assert.deepEqual((await get()).upcoming.sort(), ['a','b']);
  show.next(); show.next();
  const last = show.getCurrent()[0]?.id;
  show.next();
  assert.equal((await get()).currentId, last);
  assert.equal((await get()).photoRemainingMs, null);
  await post('add', { ids: ['d'] });
  assert.ok((await get()).photoRemainingMs);
  await post('resume');
  assert.equal((await get()).mode, 'ordered');
});

test('an automatic skip never changes the library and resume clears it', async () => {
  await reset();
  assert.equal((await post('remove', {id: 'b'})).statusCode, 200);
  assert.deepEqual((await get()).upcoming, ['c','d']);
  show.next();
  assert.equal(show.getCurrent()[0]?.id, 'c');
  assert.equal((await post('jump', {id: 'b'})).statusCode, 409);
  await post('resume');
  assert.deepEqual((await get()).upcoming, ['d','a','b']);
  assert.equal(store.listItems().length, 6);
  assert.equal(store.getItem('b')?.enabled, undefined);
});

test('shuffle lookahead agrees with actual playback, including several cycle boundaries', async () => {
  await reset();
  await post('shuffle');
  for (let i = 0; i < 20; i++) {
    const snapshot = await get();
    assert.equal(snapshot.mode, 'shuffle');
    assert.ok(snapshot.upcoming.length);
    assert.deepEqual((await get()).upcoming, snapshot.upcoming);
    show.next();
    assert.equal(show.getCurrent()[0]?.id, snapshot.upcoming[0]);
  }
  const currentId = show.getCurrent()[0]?.id;
  show.previous();
  assert.equal((await get()).upcoming[0], currentId);
  await post('resume');
  assert.equal((await get()).mode, 'ordered');
});

test('bad bounds, removed IDs and processing videos fail atomically', async () => {
  await reset();
  const original = await get();
  for (const query of ['?limit=0','?limit=501','?offset=-1','?limit=1.5','?limit=1&limit=2']) {
    assert.equal((await app.inject({ method: 'GET', url: url + query })).statusCode, 400);
  }
  for (const action of ['play', 'add']) {
    for (const ids of [[], [null], [2], [''], ['f'.repeat(257)], Array(50_001).fill('a')]) {
      assert.equal((await post(action, { ids })).statusCode, 400);
    }
    assert.equal((await post(action, { ids: ['b', 'busy'] })).statusCode, 409);
    assert.equal((await post(action, { ids: ['c', 'missing'] })).statusCode, 409);
  }
  assert.equal((await post('delete')).statusCode, 400);
  assert.deepEqual(await get(), original);
});

test('large queues signal a bounded invalidation over WebSocket and page IDs over HTTP', async () => {
  await reset();
  const ids = Array.from({ length: 505 }, (_, i) => 'photo-' + i);
  // Add a single batch so the test does not serialize 505 successive catalogs.
  await Promise.all(ids.map(id => store.addItem(media(id))));
  let emitted = '';
  const off = hub.onEvent(event => { if (event.type === 'queue') emitted = JSON.stringify(event.queue); });
  try {
    assert.equal((await post('play', { ids })).statusCode, 200);
    assert.ok(emitted.length < 150 && JSON.parse(emitted).truncated);
    assert.deepEqual((await get('?offset=500&limit=10')).upcoming, ids.slice(501));
    await store.removeItem(ids[0]!);
    show.refresh();
    assert.equal((await get()).currentId, ids[1]);
  } finally { off(); }
});
