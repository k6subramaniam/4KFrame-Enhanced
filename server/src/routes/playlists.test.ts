import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';

const dir = await mkdtemp(path.join(tmpdir(), 'frame-playlists-'));
process.env.FRAME_DATA_DIR = dir;
delete process.env.FRAME_ADMIN_PASSWORD;
const [{ registerApi }, store, player, { registerPlaylists, runPlaylistSchedule }] = await Promise.all([
  import('./api.js'), import('../store.js'), import('../slideshow.js'), import('./playlists.js'),
]);
await store.initStore();
const app = Fastify();
await registerApi(app);
registerPlaylists(app);
await app.ready();
const url = '/api/admin/playlists';
const post = (action: string, options: object) => app.inject({ url, method: 'POST', payload: { action, ...options } });

after(async () => {
  player.setPaused(true);
  await app.close();
  await rm(dir, { recursive: true, force: true });
});

for (const id of ['one', 'two', 'three', 'busy']) {
  await store.addItem({
    id, file: id + '.mp4', preview: '', thumb: '', kind: 'video', width: 640, height: 360,
    transcoding: id === 'busy', source: 'upload', createdAt: 0,
  });
}

test('saving playlists is private, does not interrupt playback and skips removed items', async () => {
  process.env.FRAME_ADMIN_PASSWORD = 'local-demo';
  try { assert.equal((await app.inject({ url })).statusCode, 401); }
  finally { delete process.env.FRAME_ADMIN_PASSWORD; }
  player.setPaused(true);
  await player.cast('one');
  for (const ids of [[], ['missing'], ['two', 'busy']]) {
    assert.ok((await post('save', { name: 'Bad', ids })).statusCode >= 400);
  }
  const { id } = (await post('save', { name: 'Evening', ids: ['two', 'three', 'two'] })).json();
  assert.ok(id);
  assert.equal((await app.inject({ url })).json().playlists[0].schedule, null);
  assert.equal(player.getCurrent()[0].id, 'one');
  assert.equal(player.isPaused(), true);
  await store.trashItems(['two']);
  assert.deepEqual((await post('play', { id })).json(), { ok: true, count: 1, skipped: 1 });
  assert.equal(player.getCurrent()[0].id, 'three');
  assert.equal(player.isPaused(), false);
  await post('remove', { id });
  assert.ok(store.getItem('three'));
  assert.equal((await app.inject({ url })).json().playlists.length, 0);
});

test('Toronto schedules match local weekdays and run only once during the fall clock change', async () => {
  const { id } = (await post('save', { name: 'Sunday', ids: ['one'] })).json();
  const schedule = { days: [0], time: '01:30' };
  assert.equal((await post('schedule', { id, schedule: { ...schedule, time: '25:00' } })).statusCode, 400);
  assert.equal((await post('schedule', { id, schedule: { ...schedule, timeZone: 'invalid' } })).statusCode, 400);
  assert.equal((await post('schedule', { id, schedule })).statusCode, 200);
  const { id: other } = (await post('save', { name: 'Overlap', ids: ['three'] })).json();
  assert.equal((await post('schedule', { id: other, schedule })).statusCode, 409);
  await player.cast('three');
  await runPlaylistSchedule(new Date('2026-10-31T05:30Z'));
  assert.equal(player.getCurrent()[0].id, 'three');
  await runPlaylistSchedule(new Date('2026-11-01T05:30Z'));
  assert.equal(player.getCurrent()[0].id, 'one');
  await player.cast('three');
  await runPlaylistSchedule(new Date('2026-11-01T06:30Z'));
  assert.equal(player.getCurrent()[0].id, 'three');
  await post('schedule', { id, schedule: null });
  await runPlaylistSchedule(new Date('2026-11-08T06:30Z'));
  assert.equal(player.getCurrent()[0].id, 'three');
});
