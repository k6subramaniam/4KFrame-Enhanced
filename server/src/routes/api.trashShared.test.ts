import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';

test('emptying Trash keeps files that a library item still points at', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), '4kframe-restore-shared-'));
  process.env.FRAME_DATA_DIR = dir;
  delete process.env.FRAME_ADMIN_PASSWORD;
  const [{ registerApi }, store] = await Promise.all([import('./api.js'), import('../store.js')]);
  const app = Fastify({ logger: false });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  await store.initStore();
  await registerApi(app);
  await app.ready();

  const media = path.join(dir, 'photos');
  await writeFile(path.join(media, 'library.jpg'), 'library');
  await writeFile(path.join(media, 'trash-only.jpg'), 'trash');
  // A trashed duplicate record sharing the main file with an active item (e.g. a re-import).
  await store.addItem({ id: 'dup', kind: 'photo', width: 1, height: 1, file: 'library.jpg',
    preview: '', thumb: 'trash-only.jpg', createdAt: Date.now(), source: 'upload' });
  await store.trashItems(['dup']);
  await store.addItem({ id: 'active', kind: 'photo', width: 1, height: 1, file: 'library.jpg',
    preview: '', thumb: 'library.jpg', createdAt: Date.now(), source: 'upload' });

  const emptied = await app.inject({ method: 'DELETE', url: '/api/trash' });
  assert.equal(emptied.statusCode, 200);
  assert.equal(await readFile(path.join(media, 'library.jpg'), 'utf8'), 'library');
  await assert.rejects(readFile(path.join(media, 'trash-only.jpg')), { code: 'ENOENT' });
});
