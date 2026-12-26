import { createReadStream, promises as fs } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import { getItem, listItems } from '../store.js';
import { hub } from '../hub.js';
import { assetPath } from '../media/assets.js';
import { getQuality, saveQuality, validSettings, aiAvailable } from '../media/quality.js';
import { eligibleForQuality, enqueueUpscale, restorePlayback } from '../media/transcode.js';

const base = '/api/admin/optimization';

/** Registered after the same admin guard as settings, library and backups. */
export function registerOptimization(app: FastifyInstance): void {
  app.get(base, async (_req, reply) => {
    reply.header('cache-control', 'no-store');
    return { settings: await getQuality(), aiAvailable: await aiAvailable() };
  });
  app.post(base, async (req, reply) => {
    const settings = req.body;
    if (!validSettings(settings) || (settings.quality === 'ai' && !await aiAvailable())) {
      return reply.code(400).send({ error: 'Choose an available quality setting.' });
    }
    await saveQuality(settings);
    return { ok: true };
  });
  app.post(base + '/batch', { bodyLimit: 4 * 1024 * 1024 }, async (req, reply) => {
    const body = req.body as { ids?: unknown; all?: unknown } | null;
    const ids = body?.ids;
    if (body?.all !== true && (!Array.isArray(ids) || !ids.length || ids.length > 50000 || !ids.every(id => typeof id === 'string'))) {
      return reply.code(400).send({ error: 'Select items or choose the whole library.' });
    }
    const settings = await getQuality();
    const wanted = body?.all === true ? null : new Set(ids as string[]);
    const candidates = listItems().filter(item => (!wanted || wanted.has(item.id)) && eligibleForQuality(item, settings.target));
    // Synchronous claims allow the store to coalesce all changes into a single write.
    const results = await Promise.all(candidates.map(item => enqueueUpscale(item, settings.target, settings.quality, false)));
    if (candidates.length) hub.emitEvent({ type: 'library', items: listItems() });
    return reply.code(202).send({ queued: results.filter(r => r.queued).length });
  });
  app.post(base + '/:id/restore', async (req, reply) => {
    const item = getItem((req.params as { id: string }).id);
    if (!item || !await restorePlayback(item)) return reply.code(409).send({ error: 'No ready playback copy to restore.' });
    return { ok: true };
  });
  app.get(base + '/:id/original', async (req, reply) => {
    const item = getItem((req.params as { id: string }).id);
    if (!item?.originalAsset) return reply.code(404).send({ error: 'Original unavailable for this upload.' });
    const file = assetPath(item.originalAsset);
    if (!await fs.stat(file).then(s => s.isFile(), () => false)) return reply.code(404).send({ error: 'Original missing.' });
    const name = encodeURIComponent(item.originalFilename || item.originalAsset).replace(/'/g, '%27');
    reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + name);
    reply.header('cache-control', 'private, no-store');
    return reply.type('application/octet-stream').send(createReadStream(file));
  });
}
