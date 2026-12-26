import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { MediaItem } from '@4kframe/shared';
import { getItem } from '../store.js';

type UploadQuery = {
  id?: string;
  offset?: string;
  size?: string;
  name?: string;
  type?: string;
  createdAt?: string;
};
type Ingest = (bytes: Buffer, name: string, mime?: string, createdAt?: number) => Promise<MediaItem>;

// Keep completed receipts longer than the client's one-day resume window.
// A lost response to /finish must not create a second library item.
const EXPIRY_MS = 2 * 86_400_000;
const VALID_ID = /^[A-Za-z0-9_-]{8,128}$/;

async function stagedSize(file: string): Promise<number> {
  try { return (await fs.stat(file)).size; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

export function registerUploadChunks(app: FastifyInstance, directory: string, ingest: Ingest): void {
  const writing = new Set<string>();
  let lastCleanup = 0;
  async function cleanup(): Promise<void> {
    const now = Date.now();
    if (now - lastCleanup < 3_600_000) return;
    lastCleanup = now;
    for (const name of await fs.readdir(directory)) {
      const id = name.replace(/\.done$/, '');
      if (!VALID_ID.test(id)) continue;
      const file = path.join(directory, name);
      const stat = await fs.stat(file).catch(() => undefined);
      if (stat && now - stat.mtimeMs > EXPIRY_MS && !writing.has(id)) {
        await fs.rm(file, { force: true });
      }
    }
  }

  async function handle(req: FastifyRequest, reply: FastifyReply) {
    const q = req.query as UploadQuery;
    const id = q.id;
    if (typeof id !== 'string' || !VALID_ID.test(id)) return reply.code(400).send({ error: 'Invalid upload ID' });
    if (writing.has(id)) return reply.code(423).send({ error: 'Upload is still being saved' });
    writing.add(id);
    try {
      await fs.mkdir(directory, { recursive: true });
      void cleanup().catch(err => req.log.warn({ err }, 'upload cleanup failed'));
      const file = path.join(directory, id);
      const receipt = file + '.done';
      if (req.method === 'DELETE') {
        await fs.rm(file, { force: true });
        return { ok: true };
      }
      const size = q.size === undefined ? undefined : Number(q.size);
      if (size !== undefined && (!Number.isSafeInteger(size) || size <= 0)) {
        return reply.code(400).send({ error: 'Invalid upload length' });
      }
      if (await stagedSize(receipt)) {
        const item = getItem(await fs.readFile(receipt, 'utf8'));
        if (!item) return reply.code(410).send({ error: 'This upload was already added and removed.' });
        return { ok: true, item };
      }
      const received = await stagedSize(file);
      if (req.routeOptions.url === '/api/upload/chunk') {
        const bytes = req.body;
        if (!Buffer.isBuffer(bytes) || !bytes.length) return reply.code(400).send({ error: 'Empty chunk' });
        // Older clients omit offset and append sequentially. New clients
        // retry the same offset after network loss and never append it twice.
        const offset = q.offset === undefined ? received : Number(q.offset);
        if (!Number.isSafeInteger(offset) || offset < 0 || (size !== undefined && offset + bytes.length > size)) {
          return reply.code(400).send({ error: 'Invalid chunk range' });
        }
        if (offset > received) return reply.code(409).send({ error: 'Missing earlier chunk', offset: received });
        const overlap = Math.min(received - offset, bytes.length);
        if (overlap) {
          const previous = Buffer.alloc(overlap);
          const source = await fs.open(file, 'r');
          const { bytesRead } = await source.read(previous, 0, overlap, offset).finally(() => source.close());
          if (bytesRead !== overlap || !previous.equals(bytes.subarray(0, overlap))) {
            return reply.code(409).send({ error: 'Chunk does not match the previous upload' });
          }
        }
        if (overlap < bytes.length) await fs.appendFile(file, bytes.subarray(overlap));
        return { ok: true, offset: received + bytes.length - overlap };
      }

      if (!received || (size !== undefined && size !== received)) {
        return reply.code(409).send({ error: 'Upload is incomplete', offset: received });
      }
      const createdAt = Number(q.createdAt);
      const bytes = await fs.readFile(file);
      let item: MediaItem;
      try {
        item = await ingest(bytes, q.name || 'upload', q.type,
          Number.isFinite(createdAt) && createdAt > 0 ? createdAt : undefined);
      } catch (err) {
        req.log.error({ err, name: q.name }, 'chunked upload finish failed');
        // Keep the staged bytes for a deliberate retry. Repeatedly decoding
        // an unsupported file cannot repair it and can block other uploads.
        const full = (err as NodeJS.ErrnoException)?.code === 'ENOSPC';
        return reply.code(422).send({ error: full
          ? 'Storage is full. Free up space before retrying.'
          : 'Could not save this file. Check that it is a valid photo or video.' });
      }
      await fs.writeFile(receipt, item.id);
      await fs.rm(file, { force: true });
      return { ok: true, item };
    } finally {
      writing.delete(id);
    }
  }

  app.post('/api/upload/chunk', handle);
  app.post('/api/upload/finish', handle);
  app.delete('/api/upload/chunk', handle);
}
