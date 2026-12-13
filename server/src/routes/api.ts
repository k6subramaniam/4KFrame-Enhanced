/**
 * REST API. Preserves the original 4kFrame routes for compatibility and adds new
 * endpoints for upload, video and Google Photos.
 */

import path from 'node:path';
import { queryMediaActivity, registerMediaActivity } from '../mediaActivity.js';
import { registerFavorites } from '../favorites.js';
import { registerQueue } from './queue.js';
import { promises as fs } from 'node:fs';
import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import {
  fromApiData,
  toApiData,
  type ApiDataPayload,
  type CurrentResponse,
  type MediaIdsPayload,
  type AdminStatus,
  type FrameBackup,
  type MediaItem,
  VIDEO_UPSCALE_TARGETS,
  type VideoUpscaleTarget,
  isQuarterTurn,
  type DisplayTransform,
  type SetItemsEnabledPayload,
} from '@4kframe/shared';
import { DATA_DIR, MEDIA_DIR } from '../env.js';
import {
  getConfig,
  setConfig,
  listItems,
  getItem,
  addItem,
  updateItem,
  patchItemTransforms,
  setItemsEnabled,
  listTrashItems,
  getTrashItem,
  trashItems,
  createSafeBackup,
  restoreSafeBackup,
  restoreTrashItems,
  removeTrashItems,
} from '../store.js';
import { ingestImage } from '../media/images.js';
import { ingestVideo } from '../media/video.js';
import {
  cancelVideoProcessingJob,
  enqueueTranscode,
  enqueueUpscale,
  retryVideoProcessingJob,
} from '../media/transcode.js';
import { controlFaceScan, enqueueFaceDetection, faceScanStatus, queueMissingScans } from '../media/faceJob.js';
import { deleteAssetsForItems } from '../media/assets.js';
import {
  cast, next, previous, progress, getCurrent, refresh,
  setPaused, setHold, isPaused, isHolding,
  playSequence,
} from '../slideshow.js';
import { hub } from '../hub.js';
import * as gphotos from '../integrations/googlePhotos.js';
import * as gauth from '../integrations/googleAuth.js';
import { computeStorage, invalidateStorageCache } from '../storage.js';
import * as auth from '../auth.js';
import { getDisplayPlayback } from '../displayPlayback.js';
import { imageProcessingAvailable } from '../media/images.js';
import { videoProcessingAvailable } from '../media/video.js';
import { getDisplayPresence } from '../presence.js';
import { clearFinishedProcessingJobs, listProcessingJobs } from '../processingJobs.js';
import { getLastBackupSnapshotAt, writeBackupSnapshot } from '../backups.js';

const VIDEO_EXT = new Set(['mp4', 'webm', 'mov', 'm4v', 'mkv']);
const MAX_BULK_IDS = 500;
const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

function mediaIds(body: unknown): string[] | null {
  const ids = (body as Partial<MediaIdsPayload> | null)?.ids;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_BULK_IDS) return null;
  if (ids.some((id) => typeof id !== 'string' || id.length < 1 || id.length > 256)) return null;
  return [...new Set(ids)];
}

/** Scratch dir for in-progress chunked uploads. */
const UPLOADS_DIR = path.join(DATA_DIR, '.uploads');

/** Validate a client-supplied upload id (prevents path traversal). */
function safeUploadId(id: unknown): string | null {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{8,128}$/.test(id) ? id : null;
}

/** /api/* paths reachable without a login when an admin password is configured. */
const OPEN_API = new Set([
  '/api/health', '/api/login', '/api/logout', '/api/me',
  '/api/display-media-session',
  '/api/auth/google/start', '/api/auth/google/callback',
]);

/** Where Google should send the admin back after sign-in. Must be registered on the OAuth client. */
function adminRedirectUri(req: { protocol: string; headers: { host?: string } }): string {
  return process.env.FRAME_ADMIN_GOOGLE_REDIRECT_URI
    || `${req.protocol}://${req.headers.host ?? 'localhost'}/api/auth/google/callback`;
}

export async function registerApi(app: FastifyInstance): Promise<void> {
  await purgeExpiredTrash();

  // Gate management/control API behind the admin password (when one is set). Static assets,
  // /ws is authenticated in server/src/ws.ts when auth is enabled; /photos stays open so
  // authenticated display clients can load media assets directly.
  app.addHook('onRequest', async (req, reply) => {
    if (!auth.authRequired()) return;
    const path = req.url.split('?')[0];
    if (!path.startsWith('/api/') || OPEN_API.has(path)) return;
    if (!auth.isAuthed(req.headers.cookie)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  });

  await registerMediaActivity(app);

  // --- Auth ---
  app.post('/api/login', async (req, reply) => {
    const { password } = (req.body ?? {}) as { password?: string };
    if (!auth.checkPassword(password)) return reply.code(401).send({ ok: false, error: 'wrong password' });
    reply.header('set-cookie', auth.setCookie(auth.issueToken(), req.protocol === 'https'));
    return { ok: true };
  });
  app.post('/api/logout', async (_req, reply) => {
    reply.header('set-cookie', auth.clearCookie());
    return { ok: true };
  });
  app.get('/api/me', async (req) => ({
    required: auth.authRequired(),
    authed: auth.isAuthed(req.headers.cookie),
    methods: { password: auth.passwordEnabled(), google: auth.googleLoginEnabled() },
  }));

  // A display-only cookie allows Chromecast/TV media range requests without granting any
  // admin API or WebSocket privileges. HTMLVideoElement may issue many independent HEAD/
  // Range requests, so query-token handoffs alone are not reliable enough.
  app.get('/api/display-media-session', async (req, reply) => {
    if (!auth.authRequired()) return { ok: true, required: false };
    const token = auth.issueMediaToken();
    reply.header('set-cookie', auth.setMediaCookie(token, req.protocol === 'https'));
    reply.header('cache-control', 'no-store');
    return { ok: true, required: true, token };
  });

  // --- Google sign-in for the admin (identity only; Photos has its own flow below) ---
  app.get('/api/auth/google/start', async (req, reply) => {
    if (!auth.googleLoginEnabled()) return reply.code(404).send({ error: 'Google sign-in not configured' });
    const state = auth.issueStateToken();
    reply.header('set-cookie', auth.setStateCookie(state, req.protocol === 'https'));
    return reply.redirect(gauth.adminAuthUrl(state, adminRedirectUri(req)));
  });

  app.get('/api/auth/google/callback', async (req, reply) => {
    if (!auth.googleLoginEnabled()) return reply.code(404).send({ error: 'Google sign-in not configured' });
    const q = req.query as { code?: string; state?: string };
    const cookieState = auth.stateCookieFromHeader(req.headers.cookie);
    if (!q.code || !q.state || q.state !== cookieState || !auth.verifyStateToken(q.state)) {
      reply.header('set-cookie', auth.clearStateCookie());
      return reply.redirect('/admin/?error=login');
    }
    try {
      const { email, emailVerified } = await gauth.exchangeCodeForEmail(q.code, adminRedirectUri(req));
      if (!emailVerified || !auth.isEmailAllowed(email)) {
        reply.header('set-cookie', auth.clearStateCookie());
        return reply.redirect('/admin/?error=forbidden');
      }
      reply.header('set-cookie', [
        auth.setCookie(auth.issueToken(), req.protocol === 'https'),
        auth.clearStateCookie(),
      ]);
      return reply.redirect('/admin/');
    } catch (err) {
      app.log.error({ err }, 'Google sign-in failed');
      reply.header('set-cookie', auth.clearStateCookie());
      return reply.redirect('/admin/?error=login');
    }
  });


  // --- Admin operations dashboard / processing queue / safe backups ---
  app.get('/api/admin/status', async (): Promise<AdminStatus> => {
    const library = listItems();
    const trash = listTrashItems();
    const { used, free } = await computeStorage();
    const total = Math.max(0, used + free);
    const percentUsed = total > 0 ? (used / total) * 100 : 0;
    const current = getCurrent()[0] ?? null;
    const jobs = listProcessingJobs(30);
    const activeJobs = jobs.filter((job) => job.state === 'queued' || job.state === 'running');
    const largest = library
      .filter((item) => Number(item.sizeBytes ?? 0) > 0)
      .sort((a, b) => Number(b.sizeBytes ?? 0) - Number(a.sizeBytes ?? 0))
      .slice(0, 5);

    return {
      generatedAt: Date.now(),
      uptimeSec: Math.round(process.uptime()),
      version: (process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT_SHA || 'dev').slice(0, 12),
      frame: getDisplayPresence(),
      library: {
        total: library.length,
        photos: library.filter((item) => item.kind === 'photo').length,
        videos: library.filter((item) => item.kind === 'video').length,
        trash: trash.length,
        favorites: library.filter((item) => item.enabled !== false).length,
      },
      storage: {
        used,
        free,
        total,
        percentUsed,
        level: percentUsed >= 92 ? 'critical' : percentUsed >= 80 ? 'warning' : 'normal',
      },
      current,
      processors: {
        images: await imageProcessingAvailable(),
        video: await videoProcessingAvailable(),
      },
      jobs: {
        active: activeJobs.length,
        queued: activeJobs.filter((job) => job.state === 'queued').length,
        running: activeJobs.filter((job) => job.state === 'running').length,
        recent: jobs,
      },
      largest,
      backups: { lastSnapshotAt: getLastBackupSnapshotAt() },
    };
  });

  app.get('/api/admin/jobs', async () => ({ jobs: listProcessingJobs(50) }));

  app.post('/api/admin/jobs/:id/cancel', async (req, reply) => {
    const result = await cancelVideoProcessingJob((req.params as { id: string }).id);
    if (!result.ok) return reply.code(409).send(result);
    return result;
  });

  app.post('/api/admin/jobs/:id/retry', async (req, reply) => {
    const result = await retryVideoProcessingJob((req.params as { id: string }).id);
    if (!result.ok) return reply.code(409).send(result);
    return result;
  });

  app.delete('/api/admin/jobs', async () => ({ ok: true, cleared: clearFinishedProcessingJobs() }));

  app.get('/api/admin/backup', async (_req, reply) => {
    const backup = createSafeBackup();
    reply.header('content-disposition', `attachment; filename="4kframe-backup-${new Date(backup.exportedAt).toISOString().slice(0, 10)}.json"`);
    return reply.type('application/json').send(backup);
  });

  app.post('/api/admin/backup/snapshot', async () => {
    const backup = await writeBackupSnapshot('manual');
    return { ok: true, exportedAt: backup.exportedAt };
  });

  app.post('/api/admin/restore', async (req, reply) => {
    const body = req.body as FrameBackup | undefined;
    if (!body) return reply.code(400).send({ error: 'backup JSON is required' });
    await writeBackupSnapshot('pre-restore');
    try {
      const result = await restoreSafeBackup(body);
      queueMissingScans();
      invalidateStorageCache();
      refresh();
      hub.emitEvent({ type: 'config', config: getConfig() });
      hub.emitEvent({ type: 'library', items: listItems() });
      return { ok: true, ...result };
    } catch (error) {
      return reply.code(400).send({ error: (error as Error).message });
    }
  });

  // --- Playback control (original) ---
  app.get('/api/progress', async () => { progress(); return { ok: true }; });
  app.get('/api/next', async () => { next(); return { ok: true }; });
  app.get('/api/previous', async () => { previous(); return { ok: true }; });

  // --- Playback state (pause auto-advance / hold-loop the current item) ---
  app.get('/api/playback', async () => {
    const item = getCurrent()[0] ?? null;
    return {
      paused: isPaused(),
      holding: isHolding(),
      itemId: item?.id ?? null,
      kind: item?.kind ?? null,
      display: getDisplayPlayback(item?.id ?? null),
    };
  });
  app.get('/api/seek', async (req, reply) => {
    const item = getCurrent()[0];
    const deltaSec = Number((req.query as { delta?: unknown }).delta);
    if (!item || item.kind !== 'video' || !Number.isFinite(deltaSec) || deltaSec === 0) {
      return reply.code(400).send({ error: 'active video and non-zero seek delta required' });
    }
    hub.emitEvent({ type: 'seek', itemId: item.id, deltaSec: Math.max(-300, Math.min(300, deltaSec)) });
    return { ok: true };
  });

  app.get('/api/seek-to', async (req, reply) => {
    const item = getCurrent()[0];
    const targetSec = Number((req.query as { time?: unknown }).time);
    if (!item || item.kind !== 'video' || !Number.isFinite(targetSec)) {
      return reply.code(400).send({ error: 'active video and target time required' });
    }
    const playback = getDisplayPlayback(item.id);
    const duration = Math.max(0, Number(playback?.duration ?? item.durationSec ?? 0));
    const target = duration > 0 ? Math.min(duration, Math.max(0, targetSec)) : Math.max(0, targetSec);
    const current = Math.max(0, Number(playback?.currentTime ?? 0));
    const deltaSec = target - current;
    if (Math.abs(deltaSec) > 0.01) hub.emitEvent({ type: 'seek', itemId: item.id, deltaSec });
    return { ok: true, time: target };
  });
  app.get('/api/pause', async () => { setPaused(true); return { ok: true }; });
  app.get('/api/resume', async () => { setPaused(false); return { ok: true }; });
  app.get('/api/hold', async () => { setHold(true); return { ok: true }; });
  app.get('/api/unhold', async () => { setHold(false); return { ok: true }; });

  // --- Include/exclude an item from automatic rotation ---
  app.get('/api/toggle/:id', async (req, reply) => {
    const item = getItem((req.params as { id: string }).id);
    if (!item) return reply.code(404).send({ error: 'not found' });
    const enabled = item.enabled === false; // flip
    await updateItem(item.id, { enabled });
    refresh();
    hub.emitEvent({ type: 'library', items: listItems() });
    return { ok: true, enabled };
  });

  app.patch('/api/media/transforms', async (req, reply) => {
    const body = req.body as { ids?: unknown; transform?: Record<string, unknown> } | undefined;
    if (!body || !Array.isArray(body.ids) || body.ids.length === 0 || body.ids.some((id) => typeof id !== 'string')) {
      return reply.code(400).send({ error: 'ids must be a non-empty string array' });
    }
    const transform = body.transform;
    if (!transform || typeof transform !== 'object' || Array.isArray(transform)) {
      return reply.code(400).send({ error: 'transform is required' });
    }
    const allowed = new Set(['rotation', 'flipHorizontal', 'flipVertical']);
    if (Object.keys(transform).length === 0 || Object.keys(transform).some((key) => !allowed.has(key))) {
      return reply.code(400).send({ error: 'invalid transform fields' });
    }
    const patch: Partial<DisplayTransform> = {};
    if ('rotation' in transform) {
      if (!isQuarterTurn(transform.rotation)) return reply.code(400).send({ error: 'rotation must be 0, 90, 180, or 270' });
      patch.rotation = transform.rotation;
    }
    for (const key of ['flipHorizontal', 'flipVertical'] as const) {
      if (key in transform) {
        if (typeof transform[key] !== 'boolean') return reply.code(400).send({ error: `${key} must be boolean` });
        patch[key] = transform[key];
      }
    }
    const updated = await patchItemTransforms(body.ids as string[], patch);
    if (!updated) return reply.code(404).send({ error: 'unknown media id' });
    refresh();
    hub.emitEvent({ type: 'library', items: listItems() });
    return { ok: true, items: updated };
  });

  app.patch('/api/media/:id/faces', async (req, reply) => {
    const item = getItem((req.params as { id: string }).id);
    if (!item) return reply.code(404).send({ error: 'media not found' });
    const faces = item.faces ?? [];
    if (!faces.length) return reply.code(404).send({ error: 'no detected faces for this media' });

    const body = (req.body ?? {}) as { trackId?: unknown; faceIndex?: unknown; label?: unknown };
    const trackId = typeof body.trackId === 'string' ? body.trackId.trim() : '';
    const faceIndex = Number(body.faceIndex);
    const label = typeof body.label === 'string' ? body.label.trim() : '';
    if (label.length > 80) return reply.code(400).send({ error: 'label must be 80 characters or fewer' });
    if (!trackId && (!Number.isInteger(faceIndex) || faceIndex < 0 || faceIndex >= faces.length)) {
      return reply.code(400).send({ error: 'trackId or valid faceIndex is required' });
    }

    let matched = 0;
    const updatedFaces = faces.map((face, index) => {
      const match = trackId ? face.trackId === trackId : index === faceIndex;
      if (!match) return face;
      matched += 1;
      const next = { ...face };
      if (label) next.label = label;
      else delete next.label;
      return next;
    });
    if (!matched) return reply.code(404).send({ error: 'face track not found' });

    const updated = await updateItem(item.id, { faces: updatedFaces });
    refresh();
    hub.emitEvent({ type: 'library', items: listItems() });
    return { ok: true, item: updated };
  });

  app.get('/api/admin/faces', async () => faceScanStatus());
  app.post('/api/admin/faces', async (req, reply) => {
    const action = (req.body as { action?: unknown } | null)?.action;
    if (action !== 'scan' && action !== 'pause' && action !== 'resume') {
      return reply.code(400).send({ error: 'Choose scan, pause or resume' });
    }
    if (!['ready', 'scanning', 'paused'].includes(faceScanStatus().state)) {
      return reply.code(503).send({ error: 'Local face scanner is unavailable' });
    }
    return controlFaceScan(action);
  });

  app.post('/api/media/:id/faces/rescan', async (req, reply) => {
    const item = getItem((req.params as { id: string }).id);
    if (!item) return reply.code(404).send({ error: 'media not found' });
    if (!['ready', 'scanning'].includes(faceScanStatus().state) || !enqueueFaceDetection(item)) {
      return reply.code(503).send({ error: 'Face scanner is off, paused or unavailable' });
    }
    return reply.code(202).send({ ok: true, queued: true });
  });

  app.post('/api/items/enabled', async (req, reply) => {
    const ids = mediaIds(req.body);
    const enabled = (req.body as Partial<SetItemsEnabledPayload> | null)?.enabled;
    if (!ids || typeof enabled !== 'boolean') return reply.code(400).send({ error: 'invalid media ids or enabled flag' });
    const missing = ids.filter((id) => !getItem(id));
    if (missing.length) return reply.code(404).send({ error: 'media not found', missing });
    await setItemsEnabled(ids, enabled);
    refresh();
    hub.emitEvent({ type: 'library', items: listItems() });
    return { ok: true, updated: ids };
  });

  app.delete('/api/items', async (req, reply) => {
    const ids = mediaIds(req.body);
    if (!ids) return reply.code(400).send({ error: 'invalid media ids' });
    const missing = ids.filter((id) => !getItem(id));
    if (missing.length) return reply.code(404).send({ error: 'media not found', missing });
    const trashedAt = Date.now();
    await trashItems(ids, trashedAt, TRASH_RETENTION_MS);
    refresh();
    hub.emitEvent({ type: 'library', items: listItems() });
    return { ok: true, trashed: ids, trashExpiresAt: trashedAt + TRASH_RETENTION_MS };
  });

  registerFavorites(app);
  registerQueue(app);

  app.post('/api/play-sequence', async (req, reply) => {
    const ids = mediaIds(req.body);
    if (!ids) return reply.code(400).send({ error: 'invalid media ids' });
    const missing = ids.filter((id) => !getItem(id));
    if (missing.length || !playSequence(ids)) return reply.code(404).send({ error: 'media not found', missing });
    return { ok: true, ids };
  });

  app.get('/api/current', async (): Promise<CurrentResponse> => {
    const cfg = await withStorage();
    return { current: getCurrent().map((i) => i.file), data: toApiData(cfg) };
  });

  // --- Data (original): view and update config via query string ---
  app.get('/api/data', async (req): Promise<ApiDataPayload> => {
    const patch = req.query as ApiDataPayload;
    if (patch && Object.keys(patch).length) {
      const updated = fromApiData(getConfig(), patch);
      await setConfig(updated);
      hub.emitEvent({ type: 'config', config: updated });
      refresh();
    }
    return toApiData(await withStorage());
  });

  // --- Library listing (original `/api/thumbs`) ---
  app.get('/api/thumbs', async (req, reply) => {
    await purgeExpiredTrash();
    try {
      const result = queryMediaActivity(listItems(), req.query as Record<string, unknown>);
      return { items: await enrichMediaItems(result.items), total: result.total };
    } catch (error) {
      if (error instanceof RangeError) return reply.code(400).send({ error: error.message });
      throw error;
    }
  });

  // --- Recoverable Trash (30 days by default) ---
  app.get('/api/trash', async () => {
    await purgeExpiredTrash();
    return { items: await enrichMediaItems(listTrashItems()), retentionDays: 30 };
  });

  app.post('/api/trash/restore', async (req, reply) => {
    const ids = mediaIds(req.body);
    if (!ids) return reply.code(400).send({ error: 'invalid media ids' });
    const missing = ids.filter((id) => !getTrashItem(id));
    if (missing.length) return reply.code(404).send({ error: 'trash media not found', missing });
    const restored = await restoreTrashItems(ids);
    queueMissingScans(restored);
    refresh();
    hub.emitEvent({ type: 'library', items: listItems() });
    return { ok: true, restored: restored.map((item) => item.id) };
  });

  app.delete('/api/trash/items', async (req, reply) => {
    const ids = mediaIds(req.body);
    if (!ids) return reply.code(400).send({ error: 'invalid media ids' });
    const current = new Map(listTrashItems().map(item => [item.id, item]));
    const missing = ids.filter(id => !current.has(id));
    if (missing.length) return reply.code(404).send({ error: 'trash media not found', missing });
    // Older clients send IDs alone. For reviewed batches, validate every entry
    // before removeTrashItems synchronously removes any records.
    const { expectedTrashedAt } = req.body as { expectedTrashedAt?: unknown };
    if (expectedTrashedAt !== undefined) {
      if (!Array.isArray(expectedTrashedAt) || expectedTrashedAt.length !== ids.length
        || expectedTrashedAt.some(value => value !== null && !Number.isSafeInteger(value))) {
        return reply.code(400).send({ error: 'Invalid Trash timestamps.' });
      }
      if (ids.some((id, index) => (current.get(id)!.trashedAt ?? null) !== expectedTrashedAt[index])) {
        return reply.code(409).send({ error: 'Trash changed. Review the items again.' });
      }
    }
    const removed = await removeTrashItems(ids);
    const failures = await deleteTrashedAssets(removed);
    invalidateStorageCache();
    if (failures.length) return reply.code(207).send({ ok: false, deleted: ids, failures });
    return { ok: true, deleted: ids, failures: [] };
  });

  app.delete('/api/trash', async (_req, reply) => {
    const ids = listTrashItems().map((item) => item.id);
    if (!ids.length) return { ok: true, deleted: [], failures: [] };
    const removed = await removeTrashItems(ids);
    const failures = await deleteTrashedAssets(removed);
    invalidateStorageCache();
    if (failures.length) return reply.code(207).send({ ok: false, deleted: ids, failures });
    return { ok: true, deleted: ids, failures: [] };
  });

  // --- Casting / deleting by id (original) ---
  app.get('/api/cast/:id', async (req, reply) => {
    const ok = await cast((req.params as { id: string }).id);
    if (!ok) return reply.code(404).send({ error: 'not found' });
    return { ok: true };
  });

  app.get('/api/delete/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!getItem(id)) return reply.code(404).send({ error: 'not found' });
    const trashedAt = Date.now();
    await trashItems([id], trashedAt, TRASH_RETENTION_MS);
    refresh();
    hub.emitEvent({ type: 'library', items: listItems() });
    return { ok: true, trashed: [id], trashExpiresAt: trashedAt + TRASH_RETENTION_MS };
  });

  // --- Photo / preview redirects by id (original) ---
  app.get('/api/photo/:id', async (req, reply) => redirectToAsset(reply, (req.params as { id: string }).id, 'file'));
  app.get('/api/preview/:id', async (req, reply) => redirectToAsset(reply, (req.params as { id: string }).id, 'preview'));
  app.get('/api/video/:id', async (req, reply) => redirectToAsset(reply, (req.params as { id: string }).id, 'file'));

  app.post('/api/video/:id/upscale', async (req, reply) => {
    const item = getItem((req.params as { id: string }).id);
    if (!item) return reply.code(404).send({ error: 'video not found' });
    if (item.kind !== 'video') return reply.code(400).send({ error: 'only videos can be upscaled' });

    const target = (req.body as { target?: unknown } | undefined)?.target;
    if (typeof target !== 'string' || !(VIDEO_UPSCALE_TARGETS as readonly string[]).includes(target)) {
      return reply.code(400).send({ error: 'target must be 1080p or 4k' });
    }

    const result = await enqueueUpscale(item, target as VideoUpscaleTarget);
    if (!result.queued) {
      const unavailable = result.error?.includes('unavailable');
      return reply.code(unavailable ? 503 : 409).send({ error: result.error ?? 'could not queue upscale' });
    }
    return reply.code(202).send({ ok: true, target });
  });

  // --- QR code for the admin URL ---
  app.get('/api/qr', async (_req, reply) => {
    const url = getConfig().lanAddress || '';
    const svg = await QRCode.toString(url || 'http://localhost:9095', { type: 'svg', margin: 1 });
    return reply.type('image/svg+xml').send(svg);
  });

  // Raw-buffer parser for chunked upload bodies (small chunks, well under bodyLimit).
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  // --- Upload (new): photos and videos (single multipart request) ---
  app.post('/api/upload', async (req, reply) => {
    if (!req.isMultipart()) return reply.code(400).send({ error: 'expected multipart/form-data' });
    const added: MediaItem[] = [];
    const errors: { filename: string; error: string }[] = [];
    for await (const part of req.parts()) {
      if (part.type !== 'file') continue;
      const filename = part.filename || 'upload';
      try {
        const buf = await streamToBuffer(part.file);
        if ((part.file as { truncated?: boolean }).truncated) {
          errors.push({ filename, error: 'file exceeds the size limit' });
          continue;
        }
        added.push(await ingestUpload(buf, filename, part.mimetype));
      } catch (err) {
        app.log.error({ err, filename }, 'upload ingest failed');
        errors.push({ filename, error: (err as Error).message });
      }
    }
    invalidateStorageCache();
    refresh();
    hub.emitEvent({ type: 'library', items: listItems() });
    return { ok: errors.length === 0, added, errors };
  });

  // --- Chunked upload: stream a large file in small pieces (works behind proxies/CDNs
  // that cap request body size, e.g. GitHub Codespaces). Append each chunk, then finish. ---
  app.post('/api/upload/chunk', async (req, reply) => {
    const id = safeUploadId((req.query as { id?: string }).id);
    if (!id) return reply.code(400).send({ error: 'invalid upload id' });
    const body = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) return reply.code(400).send({ error: 'empty chunk' });
    await fs.mkdir(UPLOADS_DIR, { recursive: true });
    await fs.appendFile(path.join(UPLOADS_DIR, id), body);
    return { ok: true };
  });

  app.post('/api/upload/finish', async (req, reply) => {
    const q = req.query as { id?: string; name?: string; type?: string; createdAt?: string };
    const id = safeUploadId(q.id);
    if (!id) return reply.code(400).send({ error: 'invalid upload id' });
    const tmp = path.join(UPLOADS_DIR, id);
    try {
      const buf = await fs.readFile(tmp).catch(() => null);
      if (!buf || buf.length === 0) return reply.code(400).send({ ok: false, error: 'no chunks received' });
      const item = await ingestUpload(buf, q.name || 'upload', q.type, parseOptionalTimestamp(q.createdAt));
      invalidateStorageCache();
      refresh();
      hub.emitEvent({ type: 'library', items: listItems() });
      return { ok: true, item };
    } catch (err) {
      app.log.error({ err, name: q.name }, 'chunked upload finish failed');
      return reply.code(200).send({ ok: false, error: (err as Error).message });
    } finally {
      await fs.rm(tmp).catch(() => undefined);
    }
  });

  // --- Google Photos (new) ---
  app.get('/api/google/status', async () => ({
    configured: gphotos.isConfigured(),
    connected: gphotos.isConnected(),
    googlePhotos: getConfig().googlePhotos,
  }));

  app.get('/api/google/auth', async (_req, reply) => {
    if (!gphotos.isConfigured()) return reply.code(400).send({ error: 'Google credentials not configured' });
    return reply.redirect(gphotos.authUrl());
  });

  app.get('/api/google/callback', async (req, reply) => {
    const code = (req.query as { code?: string }).code;
    if (!code) return reply.code(400).send({ error: 'missing code' });
    await gphotos.handleCallback(code);
    return reply.redirect('/admin/');
  });

  app.get('/api/google/disconnect', async (_req, reply) => {
    await gphotos.disconnect();
    return reply.redirect('/admin/');
  });

  // Picker API: create a selection session, poll it, then import the picked items.
  app.post('/api/google/picker/session', async (_req, reply) => {
    if (!gphotos.isConnected()) return reply.code(400).send({ error: 'not connected' });
    return gphotos.createSession();
  });

  app.get('/api/google/picker/session/:id', async (req, reply) => {
    if (!gphotos.isConnected()) return reply.code(400).send({ error: 'not connected' });
    return gphotos.getSession((req.params as { id: string }).id);
  });

  app.post('/api/google/picker/session/:id/import', async (req, reply) => {
    if (!gphotos.isConnected()) return reply.code(400).send({ error: 'not connected' });
    const imported = await gphotos.importSession((req.params as { id: string }).id);
    if (imported) hub.emitEvent({ type: 'library', items: listItems() });
    return { imported };
  });

  // --- Logs (replaces original `/api/logcat`) ---
  app.get('/api/logs', async (_req, reply) => {
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' });
    const off = hub.onEvent((e) => {
      if (e.type === 'log') raw.write(`[${e.level}] ${e.message}\n`);
    });
    raw.on('close', off);
  });
}

// --- helpers ---

/** Ingest one uploaded file (image or video), store it, and queue any transcode. */
async function ingestUpload(
  buf: Buffer,
  filename: string,
  mimetype?: string,
  originalCreatedAt?: number,
): Promise<MediaItem> {
  if (buf.length === 0) throw new Error('empty file');
  const ext = (filename.split('.').pop() ?? '').toLowerCase();
  // Detect video by MIME type OR extension, so any video format is handled (and a video
  // never falls through to the image pipeline, which would crash on it).
  const isVideo = (mimetype?.startsWith('video/') ?? false) || VIDEO_EXT.has(ext);
  const { item } = isVideo
    ? await ingestVideo(buf, ext || 'mp4', 'upload')
    : await ingestImage(buf, 'upload');
  const uploadedAt = Date.now();
  Object.assign(item, {
    uploadedAt,
    originalCreatedAt: originalCreatedAt ?? item.createdAt,
    originalFilename: filename,
    sizeBytes: buf.length,
    uploader: 'Admin',
    storageLocation: 'Frame storage',
  });
  await addItem(item);
  enqueueTranscode(item);
  enqueueFaceDetection(item);
  return item;
}

function parseOptionalTimestamp(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const timestamp = Number(value);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : undefined;
}

async function enrichMediaItems(source: MediaItem[]): Promise<MediaItem[]> {
  return Promise.all(source.map(async (item) => {
    const sizeBytes = item.sizeBytes ?? await fs.stat(path.join(MEDIA_DIR, item.file))
      .then((stat) => stat.size)
      .catch(() => undefined);
    return {
      ...item,
      uploadedAt: item.uploadedAt ?? item.createdAt,
      originalCreatedAt: item.originalCreatedAt ?? item.createdAt,
      originalFilename: item.originalFilename ?? item.caption ?? item.file,
      ...(sizeBytes === undefined ? {} : { sizeBytes }),
      uploader: item.uploader ?? (item.source === 'google-photos' ? 'Google Photos' : 'Admin'),
      storageLocation: item.storageLocation ?? 'Frame storage',
    };
  }));
}

async function purgeExpiredTrash(): Promise<void> {
  const now = Date.now();
  const expired = listTrashItems().filter((item) => (item.trashExpiresAt ?? Number.POSITIVE_INFINITY) <= now);
  if (!expired.length) return;
  const removed = await removeTrashItems(expired.map((item) => item.id));
  await deleteTrashedAssets(removed);
}

/**
 * Permanently delete the files of records just removed from Trash, skipping any file that a
 * library item or another Trash record still points at (and its face samples, when the same
 * id is still in the library).
 */
function deleteTrashedAssets(removed: MediaItem[]) {
  return deleteAssetsForItems(removed, [...listItems(), ...listTrashItems()]);
}

async function withStorage() {
  const { used, free } = await computeStorage();
  const cfg = getConfig();
  if (cfg.storageUsed !== used || cfg.storageFree !== free) {
    return setConfig({ ...cfg, storageUsed: used, storageFree: free });
  }
  return cfg;
}

async function redirectToAsset(
  reply: import('fastify').FastifyReply,
  id: string,
  field: 'file' | 'preview' | 'thumb',
) {
  const item = getItem(id);
  if (!item) return reply.code(404).send({ error: 'not found' });
  return reply.redirect(`/photos/${item[field]}`);
}


function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}
