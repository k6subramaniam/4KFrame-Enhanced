import assert from 'node:assert/strict';
import test from 'node:test';
import { createUpload } from '../src/uploads.js';

for (const changed of [false, true]) {
  test(changed ? 'matching metadata cannot resume a different file' : 'reselecting the same file resumes verified chunks', async t => {
    const saved = new Map<string, string>();
    const storage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
      getItem: (key: string) => saved.get(key) ?? null,
      setItem: (key: string, value: string) => saved.set(key, value),
      removeItem: (key: string) => saved.delete(key),
    } });
    t.after(() => {
      if (storage) Object.defineProperty(globalThis, 'sessionStorage', storage);
      else Reflect.deleteProperty(globalThis, 'sessionStorage');
    });

    const chunk = 4 * 1024 * 1024;
    const bytes = new Uint8Array(chunk + 1);
    const file = () => new File([bytes], 'video.mp4', { lastModified: 123 });
    const chunks: { offset: number; id: string }[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
      const { pathname, searchParams } = new URL(url, 'http://localhost');
      if (pathname === '/api/upload/finish') return Response.json({ item: { id: 'finished' } });
      const offset = Number(searchParams.get('offset'));
      chunks.push({ offset, id: searchParams.get('id')! });
      if (chunks.length === 2) return Response.json({ error: 'Interrupted' }, { status: 400 });
      return Response.json({ offset: offset + (options.body as Blob).size });
    });
    await assert.rejects(createUpload(file()).run(() => {}), /Interrupted/);
    if (changed) bytes[0] = 99;
    assert.equal((await createUpload(file()).run(() => {})).id, 'finished');
    assert.deepEqual(chunks.map(c => c.offset), changed ? [0, chunk, 0, chunk] : [0, chunk, chunk]);
    assert.equal(chunks[0].id !== chunks[2].id, changed);
    assert.equal(saved.size, 0);
  });
}
