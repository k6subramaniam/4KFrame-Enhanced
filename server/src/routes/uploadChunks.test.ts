import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import Fastify from 'fastify';
import type { MediaItem } from '@4kframe/shared';

test('chunk retries cannot duplicate, reorder or silently change bytes and finish is idempotent', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'frame-upload-'));
  process.env.FRAME_DATA_DIR = dir;
  const [store, { registerUploadChunks }] = await Promise.all([import('../store.js'), import('./uploadChunks.js')]);
  await store.initStore();
  const app = Fastify();
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));
  let count = 0;
  registerUploadChunks(app, dir, async bytes => {
    assert.equal(bytes.toString(), 'abcdef');
    count++;
    const item: MediaItem = {
      id: 'item-' + count, kind: 'photo', file: 'demo.jpg', width: 1, height: 1,
      preview: '', thumb: '', source: 'upload', createdAt: 123,
    };
    await store.addItem(item);
    return item;
  });
  const chunk = (offset: number, text: string) => app.inject({
    method: 'POST', url: '/api/upload/chunk?id=testfile1&size=6&offset=' + offset,
    headers: { 'content-type': 'application/octet-stream' }, payload: Buffer.from(text),
  });
  const finish = () => app.inject({ method: 'POST', url: '/api/upload/finish?id=testfile1&size=6' });
  assert.equal((await chunk(2, 'cd')).statusCode, 409);
  assert.equal((await chunk(0, 'abc')).json().offset, 3);
  assert.equal((await chunk(0, 'abc')).json().offset, 3);
  assert.equal((await chunk(0, 'xyz')).statusCode, 409);
  assert.equal((await finish()).statusCode, 409);
  assert.equal((await chunk(3, 'def')).json().offset, 6);
  assert.equal((await finish()).json().item.id, 'item-1');
  assert.equal((await finish()).json().item.id, 'item-1');
  assert.equal(count, 1);
});
