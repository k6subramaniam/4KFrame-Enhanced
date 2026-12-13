import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';

test('loading a catalog that has an id both active and in Trash keeps only the library copy', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), '4kframe-reconcile-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.FRAME_DATA_DIR = dir;
  const record = (id: string) => ({ id, kind: 'photo', width: 1, height: 1, file: id + '.jpg',
    preview: '', thumb: id + '.jpg', createdAt: 1, source: 'upload' });
  await writeFile(path.join(dir, 'frame.json'), JSON.stringify({
    items: [record('both'), record('active')],
    trash: [{ ...record('both'), trashedAt: 2, trashExpiresAt: 3 }, { ...record('trashed'), trashedAt: 2 }],
    order: ['both', 'active'],
  }));
  const store = await import('./store.js');
  await store.initStore();
  assert.deepEqual(store.listItems().map(item => item.id), ['both', 'active']);
  assert.deepEqual(store.listTrashItems().map(item => item.id), ['trashed']);
  // The repaired catalog is written back so the fix survives a restart.
  await new Promise(resolve => setTimeout(resolve, 50));
  const saved = JSON.parse(await readFile(path.join(dir, 'frame.json'), 'utf8'));
  assert.deepEqual(saved.trash.map((item: { id: string }) => item.id), ['trashed']);
});
