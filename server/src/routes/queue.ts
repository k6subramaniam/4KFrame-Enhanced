import type { FastifyInstance } from 'fastify';
import { listItems } from '../store.js';
import {
  enqueueItems, jumpUpcoming, MAX_QUEUE_ITEMS, playbackQueue, playSequence, removeUpcoming,
  resumeRotation, setHold, setPaused, shuffleUpcoming,
} from '../slideshow.js';

const validId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256;

function page(value: unknown, fallback: number): number {
  return value === undefined ? fallback :
    typeof value === 'string' && /^\d{1,9}$/.test(value) ? Number(value) : -1;
}

/** Called only after the admin auth guard. Never return media descriptors or full records. */
export function registerQueue(app: FastifyInstance): void {
  app.get('/api/admin/queue', async (req, reply) => {
    const query = req.query as Record<string, unknown>;
    const limit = page(query.limit, 16);
    const offset = page(query.offset, 0);
    if (limit < 1 || limit > 500 || offset < 0) {
      return reply.code(400).send({ error: 'Choose a page size between 1 and 500 and a nonnegative offset.' });
    }
    reply.header('cache-control', 'no-store');
    return playbackQueue(limit, offset);
  });

  // Selections may cover the entire library. Keep the edit atomic and bounded on both axes.
  app.post('/api/admin/queue', { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    const body = req.body as Record<string, unknown> | null;
    switch (body?.action) {
      case 'add':
      case 'play': {
        const { ids } = body;
        if (!Array.isArray(ids) || !ids.length || ids.length > MAX_QUEUE_ITEMS || !ids.every(validId)) {
          return reply.code(400).send({ error: 'Select between 1 and 50,000 valid media items.' });
        }
        const selected = [...new Set<string>(ids)];
        const byId = new Map(listItems().map(item => [item.id, item]));
        for (const id of selected) {
          const item = byId.get(id);
          if (!item) return reply.code(409).send({ error: 'Selection changed. Refresh the library and try again.' });
          if (item.kind === 'video' && (item.transcoding || (item.upscaling && !item.pendingQuality))) {
            return reply.code(409).send({ error: 'Some selected videos are still processing. Try again when ready.' });
          }
        }
        if (body.action === 'play') {
          if (!playSequence(selected, byId)) return reply.code(409).send({ error: 'Selection changed. Refresh the library.' });
          setHold(false);
          setPaused(false);
          return { ok: true };
        }
        const added = enqueueItems(selected);
        if (added === null) return reply.code(409).send({ error: 'The queue can hold 50,000 items. Choose fewer or start a new queue.' });
        return { ok: true, added };
      }
      case 'remove':
      case 'jump': {
        if (!validId(body.id)) return reply.code(400).send({ error: 'Choose a valid queue item.' });
        if (!(body.action === 'remove' ? removeUpcoming(body.id) : jumpUpcoming(body.id))) {
          return reply.code(409).send({ error: 'That item is no longer up next. Refresh the queue.' });
        }
        return { ok: true };
      }
      case 'shuffle': shuffleUpcoming(); return { ok: true };
      case 'resume': resumeRotation(); return { ok: true };
      default: return reply.code(400).send({ error: 'Unknown queue action.' });
    }
  });
}
