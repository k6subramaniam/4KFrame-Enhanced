import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';

test('purge rejects stale reviews before removing any Trash entries and keeps unrelated IDs', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), '4kframe-cleanup-'));
  process.env.FRAME_DATA_DIR = dir;
  delete process.env.FRAME_ADMIN_PASSWORD;
  const [{ registerApi }, store] = await Promise.all([import('./api.js'), import('../store.js')]);
  const app = Fastify({ logger: false });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  await store.initStore();
  await registerApi(app);
  await app.ready();
  const shared = path.join(dir, 'photos', 'shared.jpg');
  const original = path.join(dir, 'photos', 'first.jpg');
  await writeFile(shared, 'thumbnail');
  await writeFile(original, 'unique');
  for (const id of ['first', 'second', 'other']) {
    await store.addItem({ id, kind: 'photo', width: 1, height: 1, file: id + '.jpg',
      preview: '', thumb: 'shared.jpg', createdAt: Date.now(), source: 'upload' });
  }
  const before = Date.now();
  await store.trashItems(['first', 'second', 'other'], before);
  await store.restoreTrashItems(['second']);
  await store.trashItems(['second'], before + 1);
  const request = (expectedTrashedAt: number[]) => app.inject({ method: 'DELETE', url: '/api/trash/items',
    payload: { ids: ['first', 'second'], expectedTrashedAt } });
  assert.equal((await request([before])).statusCode, 400);
  assert.equal((await request([before, before])).statusCode, 409);
  assert.equal(store.listTrashItems().length, 3);
  assert.equal(await readFile(original, 'utf8'), 'unique');
  assert.equal((await request([before, before + 1])).statusCode, 200);
  await assert.rejects(readFile(original), { code: 'ENOENT' });
  assert.equal(await readFile(shared, 'utf8'), 'thumbnail');
  assert.deepEqual(store.listTrashItems().map(item => item.id), ['other']);
});
