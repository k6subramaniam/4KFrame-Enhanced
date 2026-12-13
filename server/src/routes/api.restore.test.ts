import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';

test('restoring an older backup never leaves an item in both the library and Trash', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), '4kframe-restore-'));
  process.env.FRAME_DATA_DIR = dir;
  delete process.env.FRAME_ADMIN_PASSWORD;
  const [{ registerApi }, store, slideshow] = await Promise.all([
    import('./api.js'), import('../store.js'), import('../slideshow.js'),
  ]);
  const app = Fastify({ logger: false });
  t.after(async () => {
    slideshow.setPaused(true); // the restore restarts the slideshow timer
    await app.close();
    await rm(dir, { recursive: true, force: true });
  });
  await store.initStore();
  await registerApi(app);
  await app.ready();

  for (const id of ['kept', 'later-trashed', 'other']) {
    await writeFile(path.join(dir, 'photos', id + '.jpg'), id);
    await store.addItem({ id, kind: 'photo', width: 1, height: 1, file: id + '.jpg',
      preview: '', thumb: id + '.jpg', createdAt: Date.now(), source: 'upload' });
  }
  // Backup taken while everything is active, then two items are trashed afterwards.
  const backup = (await app.inject({ method: 'GET', url: '/api/admin/backup' })).json();
  await store.trashItems(['later-trashed', 'other']);
  assert.deepEqual(store.listTrashItems().map(item => item.id).sort(), ['later-trashed', 'other']);

  const restored = await app.inject({ method: 'POST', url: '/api/admin/restore', payload: backup });
  assert.equal(restored.statusCode, 200);
  const activeIds = store.listItems().map(item => item.id).sort();
  assert.deepEqual(activeIds, ['kept', 'later-trashed', 'other']);
  assert.deepEqual(store.listTrashItems(), [], 'restored items must leave Trash');

  // Emptying Trash afterwards must leave every library file in place.
  const emptied = await app.inject({ method: 'DELETE', url: '/api/trash' });
  assert.equal(emptied.statusCode, 200);
  for (const id of activeIds) assert.equal(await readFile(path.join(dir, 'photos', id + '.jpg'), 'utf8'), id);
});
