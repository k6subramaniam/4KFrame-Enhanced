/**
 * 4KFrame Enhanced — backend entrypoint ("the frame brain").
 *
 * Serves:
 *  - the REST API (original-compatible + new endpoints)
 *  - the WebSocket control/event channel
 *  - raw media under /photos
 *  - the built display SPA (also the Chromecast receiver) and admin PWA, when present
 *
 * Listens on HTTP ({@link HTTP_PORT}) and, unless disabled, HTTPS ({@link HTTPS_PORT}) with
 * a self-signed certificate. Both listeners are independent Fastify instances sharing the
 * same in-process state (store, event hub, slideshow), so a client on either protocol sees
 * the same frame.
 */

import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyMultipart from '@fastify/multipart';
import fastifyWebsocket from '@fastify/websocket';
import {
  MEDIA_DIR, DISPLAY_DIST, ADMIN_DIST,
  HTTP_PORT, HTTPS_PORT, HOST, HTTPS_ENABLED,
  detectLanAddress, detectLanIp,
} from './env.js';
import { initStore, getConfig, setConfig } from './store.js';
import { registerPlaylists, startPlaylistScheduler } from './routes/playlists.js';
import { registerOptimization } from './routes/optimization.js';
import { registerApi } from './routes/api.js';
import { registerWs } from './ws.js';
import { startSlideshow } from './slideshow.js';
import { startRetentionSweep } from './retention.js';
import { registerLiveCast } from './routes/liveCast.js';
import { aiAvailable } from './media/quality.js';
import { imageProcessingAvailable } from './media/images.js';
import { videoProcessingAvailable } from './media/video.js';
import { recoverInterruptedVideoJobs } from './media/transcode.js';
import { checkpointFaceScanProgress, startFaceScanning } from './media/faceJob.js';
import { loadOrCreateTls, type TlsMaterial } from './tls.js';
import * as auth from './auth.js';
import { startBackupSnapshots } from './backups.js';
import { getDisplayPresence } from './presence.js';
import { listProcessingJobs } from './processingJobs.js';

const FALLBACK_HTML = '<html><head><title>4KFrame</title></head><body></body></html>';

const MEDIA_CONTINUATION_MS = 30 * 60 * 1000;
const mediaClientGrants = new Map<string, number>();

function forwardedClientIp(req: { headers: Record<string, unknown>; ip?: string }): string {
  const forwarded = req.headers['x-forwarded-for'];
  const first = typeof forwarded === 'string' ? forwarded.split(',')[0]?.trim() : '';
  return first || req.ip || '';
}

function mediaClientKey(req: { headers: Record<string, unknown>; ip?: string }): string {
  const ua = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : '';
  return `${forwardedClientIp(req)}|${ua}`;
}

function grantMediaContinuation(key: string): void {
  if (!key || key === '|') return;
  mediaClientGrants.set(key, Date.now() + MEDIA_CONTINUATION_MS);
}

function hasMediaContinuation(key: string): boolean {
  const expiresAt = mediaClientGrants.get(key) ?? 0;
  if (expiresAt < Date.now()) {
    mediaClientGrants.delete(key);
    return false;
  }
  mediaClientGrants.set(key, Date.now() + MEDIA_CONTINUATION_MS);
  return true;
}

/** Build a fully-configured Fastify instance. Pass TLS material to serve HTTPS. */
export async function buildApp(https?: TlsMaterial): Promise<FastifyInstance> {
  const app = Fastify({
    logger: true,
    bodyLimit: 1024 * 1024 * 512,
    ...(https ? { https } : {}),
  });

  await app.register(fastifyMultipart, { limits: { fileSize: 1024 * 1024 * 1024 } });
  await app.register(fastifyWebsocket);

  // Raw media assets (photos, previews, thumbnails, posters, videos). When the admin
  // password is configured, protect these before the static plugin can serve private
  // library files directly. Authorized by the admin cookie OR a valid `frame_auth` query
  // token (so a Cast receiver, which can't send our cookie, can load media via a handoff URL).
  app.addHook('onRequest', async (req, reply) => {
    if (!auth.authRequired()) return;
    const url = new URL(req.url, 'http://frame.local');
    const requestPath = url.pathname;
    if (!requestPath.startsWith('/photos/')) return;
    const frameAuthToken = url.searchParams.get('frame_auth') ?? undefined;
    const mediaAuthToken = url.searchParams.get('media_auth') ?? undefined;
    const clientKey = mediaClientKey(req);
    if (auth.isAuthedRequest(req.headers.cookie, frameAuthToken, mediaAuthToken)) {
      // Chromecast's native media pipeline can drop cookies/query params on follow-up HEAD
      // and Range requests. A successful scoped/authenticated fetch grants this same client
      // a short media-only continuation window; it never authorizes admin/API operations.
      grantMediaContinuation(clientKey);
      return;
    }
    if (hasMediaContinuation(clientKey)) return;
    return reply.code(401).send({ error: 'unauthorized' });
  });
  await app.register(fastifyStatic, { root: MEDIA_DIR, prefix: '/photos/', decorateReply: false });

  // Canonical admin URL. The admin SPA is built with a `/admin/` base, so requests
  // without the trailing slash need a redirect before static assets are evaluated.
  app.get('/admin', async (_req, reply) => reply.redirect('/admin/', 308));

  // The display SPA (and its assets) stays public so a TV / Chromecast needs no login.
  // Do not add a root static-site auth redirect here: FRAME_ADMIN_PASSWORD gates the
  // admin UI plus management/mutating APIs, while /photos is protected by the narrow
  // media hook above and /ws remains reachable for display receivers.

  // Built SPAs, when available (after `npm run build`).
  if (existsSync(DISPLAY_DIST)) {
    await app.register(fastifyStatic, { root: DISPLAY_DIST, prefix: '/', decorateReply: false });
  } else {
    // Fallback for testing or when builds are missing
    app.get('/', async (_req, reply) => reply.type('text/html').send(FALLBACK_HTML));
  }
  if (existsSync(ADMIN_DIST)) {
    await app.register(fastifyStatic, { root: ADMIN_DIST, prefix: '/admin/', decorateReply: true });
  } else {
    // Fallback for testing or when builds are missing
    app.get('/admin/', async (_req, reply) => reply.type('text/html').send(FALLBACK_HTML));
  }

  await registerApi(app);
  // After registerApi so its `/api/*` auth hook (registered on the same root instance)
  // already covers these routes.
  registerPlaylists(app);
  registerOptimization(app);
  await registerLiveCast(app);
  await registerWs(app);

  // Health check.
  app.get('/api/health', async () => {
    const jobs = listProcessingJobs(100);
    return {
      ok: true,
      imageProcessing: await imageProcessingAvailable(),
      videoProcessing: await videoProcessingAvailable(),
      aiProcessing: await aiAvailable(),
      displayOnline: getDisplayPresence().online,
      activeJobs: jobs.filter((job) => job.state === 'queued' || job.state === 'running').length,
      uptimeSec: Math.round(process.uptime()),
    };
  });

  return app;
}

async function main(): Promise<void> {
  await initStore();
  await recoverInterruptedVideoJobs();

  // Record the LAN address for the QR code / config payload.
  const cfg = getConfig();
  if (!cfg.lanAddress) {
    await setConfig({ ...cfg, lanAddress: detectLanAddress(HTTP_PORT) });
  }

  // HTTP listener.
  const httpApp = await buildApp();
  await httpApp.listen({ port: HTTP_PORT, host: HOST });
  httpApp.log.info(`4KFrame Enhanced listening on ${detectLanAddress(HTTP_PORT)}`);

  // HTTPS listener (self-signed by default). Best-effort: HTTP keeps working if it fails.
  if (HTTPS_ENABLED) {
    const lanIp = detectLanIp();
    const tls = await loadOrCreateTls(lanIp ? [lanIp] : []);
    if (tls) {
      try {
        const httpsApp = await buildApp(tls);
        await httpsApp.listen({ port: HTTPS_PORT, host: HOST });
        httpsApp.log.info(`HTTPS listening on https://${lanIp ?? 'localhost'}:${HTTPS_PORT}`);
      } catch (err) {
        httpApp.log.warn(`HTTPS listener failed to start: ${(err as Error).message}`);
      }
    } else {
      httpApp.log.warn('HTTPS disabled — no certificate found and `openssl` unavailable to generate one.');
    }
  }

  void startFaceScanning();
  saveProgressOnShutdown();

  startSlideshow();
  startPlaylistScheduler();
  startRetentionSweep();
  startBackupSnapshots();

  if (!(await imageProcessingAvailable())) {
    httpApp.log.warn('sharp not available — image variants will not be generated (originals served as-is).');
  }
  if (!(await videoProcessingAvailable())) {
    httpApp.log.warn('ffmpeg not found — video posters/transcoding disabled (videos served as-is).');
  }
}

/**
 * A redeploy stops the container with SIGTERM. Write the catalog first so a long face scan
 * resumes where it was instead of repeating the last few dozen items. Never wait long:
 * the platform kills the process shortly after the signal anyway.
 */
function saveProgressOnShutdown(): void {
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      setTimeout(() => process.exit(0), 8000).unref();
      checkpointFaceScanProgress().catch(() => {}).finally(() => process.exit(0));
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
