/**
 * WebSocket control & event channel (`/ws`).
 *
 * Displays connect to receive {@link FrameEvent}s in real time (replacing the
 * original `checkPeriod` polling). Controllers (admin, cast senders) send
 * {@link ControlMessage}s to drive the frame.
 */

import type { FastifyInstance } from 'fastify';
import {
  FILL_MODES,
  FRAME_ASPECTS,
  MOTION_MODES,
  PLAYBACK_MEDIA_MODES,
  VIDEO_PLAYBACK_RATE_MIN, VIDEO_PLAYBACK_RATE_MAX,
  isSeekOffsetSec,
  TRANSITIONS,
  type ControlMessage,
  type FillMode,
  type FrameAspect,
  type FrameConfig,
  type FrameEvent,
  type MotionMode,
  type MediaItem,
  type PlaybackMediaMode,
  type TransitionName,
  isQuarterTurn,
} from '@4kframe/shared';
import { hub } from './hub.js';
import { reportMediaPresented } from './mediaActivity.js';
import { getConfig, setConfig, getItem } from './store.js';
import { playbackQueue, syncVideoClock, cast, next, previous, progress, getCurrent, getCurrentPresentationId, refresh, setPaused, setHold, isPaused, isHolding, playSequence, clearQueue, setShuffle } from './slideshow.js';
import * as auth from './auth.js';
import { clearDisplayPlayback, reportDisplayPlayback } from './displayPlayback.js';
import { getActiveLiveCast } from './liveCast.js';
import { reportDisplayHeartbeat } from './presence.js';

type PublicConfigPatch = Partial<Pick<FrameConfig,
  | 'videoPlaybackRate'
  | 'photoPeriod'
  | 'transitionPeriod'
  | 'zoom'
  | 'panX'
  | 'panY'
  | 'fillMode'
  | 'frameAspect'
  | 'transition'
  | 'motion'
  | 'playbackMediaMode'
  | 'smartFraming'
  | 'showQr'
  | 'screenRotation'
  | 'screenFlipHorizontal'
  | 'screenFlipVertical'
>>;

const ADMIN_CONTROL_TYPES = new Set<ControlMessage['type']>(['progress', 'cast', 'playSequence', 'clearQueue', 'config']);
// Display-local controls are available without a login only when auth is disabled (private
// LAN mode), or when the operator explicitly opts back into the legacy behavior. This keeps
// a public/cloud deployment from exposing remote-control and config mutations over /ws.
const PUBLIC_DISPLAY_CONTROL_TYPES = new Set<ControlMessage['type']>([
  'next', 'previous', 'pause', 'resume', 'hold', 'shuffle', 'getPlaybackState', 'seek', 'publicConfig', 'playbackState', 'displayHeartbeat', 'mediaPresented',
]);
const PUBLIC_CONFIG_KEYS = new Set([
  'photoPeriod', 'videoPlaybackRate',
  'transitionPeriod',
  'zoom',
  'panX',
  'panY',
  'fillMode',
  'frameAspect',
  'transition',
  'motion',
  'playbackMediaMode',
  'smartFraming',
  'showQr',
  'screenRotation',
  'screenFlipHorizontal',
  'screenFlipVertical',
]);

function allowUnauthenticatedDisplayControls(): boolean {
  return process.env.FRAME_ALLOW_UNAUTHENTICATED_DISPLAY_CONTROLS === '1';
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseNumber(value: unknown): number | null {
  const parsed = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

function parseBoolean(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  return null;
}

function validatePublicConfigPatch(patch: unknown): PublicConfigPatch | null {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return null;

  const sanitized: PublicConfigPatch = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!PUBLIC_CONFIG_KEYS.has(key)) return null;

    switch (key) {
      case 'videoPlaybackRate': {
        const parsed = parseNumber(value);
        if (parsed === null) return null;
        sanitized.videoPlaybackRate = clamp(parsed, VIDEO_PLAYBACK_RATE_MIN, VIDEO_PLAYBACK_RATE_MAX);
        break;
      }
      case 'photoPeriod': {
        const parsed = parseNumber(value);
        if (parsed === null) return null;
        sanitized.photoPeriod = clamp(parsed, 0, 1200);
        break;
      }
      case 'transitionPeriod': {
        const parsed = parseNumber(value);
        if (parsed === null) return null;
        sanitized.transitionPeriod = clamp(parsed, 0, 30);
        break;
      }
      case 'zoom': {
        const parsed = parseNumber(value);
        if (parsed === null) return null;
        sanitized.zoom = clamp(parsed, 1, 3);
        break;
      }
      case 'panX': {
        const parsed = parseNumber(value);
        if (parsed === null) return null;
        sanitized.panX = clamp(parsed, -1, 1);
        break;
      }
      case 'panY': {
        const parsed = parseNumber(value);
        if (parsed === null) return null;
        sanitized.panY = clamp(parsed, -1, 1);
        break;
      }
      case 'fillMode':
        if (typeof value !== 'string' || !(FILL_MODES as readonly string[]).includes(value)) return null;
        sanitized.fillMode = value as FillMode;
        break;
      case 'frameAspect':
        if (typeof value !== 'string' || !(FRAME_ASPECTS as readonly string[]).includes(value)) return null;
        sanitized.frameAspect = value as FrameAspect;
        break;
      case 'transition':
        if (typeof value !== 'string' || !(TRANSITIONS as readonly string[]).includes(value)) return null;
        sanitized.transition = value as TransitionName;
        break;
      case 'motion':
        if (typeof value !== 'string' || !(MOTION_MODES as readonly string[]).includes(value)) return null;
        sanitized.motion = value as MotionMode;
        break;
      case 'playbackMediaMode':
        if (typeof value !== 'string' || !(PLAYBACK_MEDIA_MODES as readonly string[]).includes(value)) return null;
        sanitized.playbackMediaMode = value as PlaybackMediaMode;
        break;
      case 'smartFraming': {
        const parsed = parseBoolean(value);
        if (parsed === null) return null;
        sanitized.smartFraming = parsed;
        break;
      }
      case 'showQr': {
        const parsed = parseBoolean(value);
        if (parsed === null) return null;
        sanitized.showQr = parsed;
        break;
      }
      case 'screenRotation': {
        const parsed = parseNumber(value);
        if (!isQuarterTurn(parsed)) return null;
        sanitized.screenRotation = parsed;
        break;
      }
      case 'screenFlipHorizontal':
      case 'screenFlipVertical': {
        const parsed = parseBoolean(value);
        if (parsed === null) return null;
        sanitized[key] = parsed;
        break;
      }
    }
  }

  return sanitized;
}

async function applyConfigPatch(patch: Partial<FrameConfig>): Promise<void> {
  const cfg = getConfig();
  const updated = { ...cfg, ...patch };
  if (patch.fillMode) updated.frameFill = patch.fillMode === 'cover';
  await setConfig(updated);
  hub.emitEvent({ type: 'config', config: getConfig() });
  refresh();
}

// Send only the current presentation to public receivers. Smart framing needs
// region geometry, never names, match identifiers, activity or original paths.
function displayItem(item: MediaItem): MediaItem {
  const { id, kind, width, height, file, preview, thumb, poster, durationSec, createdAt, source, caption,
    rotation, flipHorizontal, flipVertical, sourceWidth, sourceHeight, upscaleSourceWidth, upscaleSourceHeight } = item;
  return {
    id, kind, width, height, file, preview, thumb, poster, durationSec, createdAt, source, caption,
    rotation, flipHorizontal, flipVertical, sourceWidth, sourceHeight, upscaleSourceWidth, upscaleSourceHeight,
    faces: item.faces?.map(({ box, timestampSec }) => ({ box, timestampSec })),
    focusRegions: item.focusRegions?.map(({ box, source, confidence }) => ({ box, source, confidence })),
  };
}

export async function registerWs(app: FastifyInstance): Promise<void> {
  app.get('/ws', { websocket: true }, (socket, req) => {
    const authed = auth.isAuthed(req.headers.cookie);

    // With auth enabled, the WebSocket carries private frame state and can mutate playback.
    // Secure cloud/public deployments by default; operators with a trusted unauthenticated
    // receiver can deliberately restore the legacy behavior through the env flag.
    if (auth.authRequired() && !authed && !allowUnauthenticatedDisplayControls()) {
      socket.close(1008, 'authentication required');
      return;
    }

    const send = (event: FrameEvent, serialize = () => JSON.stringify(event)) => {
      if (socket.readyState !== socket.OPEN || ((event.type === 'faces' || event.type === 'queue' || event.type === 'library') && !authed)) return;
      // A stalled receiver must not accumulate unlimited pending catalog/event buffers.
      // Reconnection gets fresh state through the existing connection handshake.
      if (socket.bufferedAmount > 8 * 1024 * 1024) {
        socket.terminate();
        return;
      }
      const data = !authed && event.type === 'show'
        ? JSON.stringify({ ...event, items: event.items.map(displayItem) }) : serialize();
      socket.send(data, (error?: Error) => {
        if (error) socket.terminate();
      });
    };

    // Bridge hub events to this client.
    let display = false;
    let previewConfig = getConfig();
    const sendUpcoming = () => {
      previewConfig = getConfig();
      const { upcoming: [id], shuffled } = playbackQueue(1, 0);
      const item = id ? getItem(id) : undefined;
      // No queue IDs, captions or original media. Only a display-safe thumbnail.
      const thumb = item?.kind === 'video' ? item.poster : item?.thumb;
      send({ type: 'upNext', kind: item?.kind ?? null, shuffled, canDelete: authed,
        ...(thumb && thumb !== item?.file ? { thumb } : {}) });
    };
    const off = hub.onEvent((event, serialize) => {
      send(event, serialize);
      if (!display) return;
      if (event.type === 'show' || event.type === 'queue' || event.type === 'library') sendUpcoming();
      // Wait for refresh to invalidate the preview. Zoom and pan changes need no new lookup.
      if (event.type === 'config' && (event.config.playbackOrder !== previewConfig.playbackOrder
        || event.config.playbackMediaMode !== previewConfig.playbackMediaMode
        || event.config.favoritesSort !== previewConfig.favoritesSort)) queueMicrotask(sendUpcoming);
    });

    // Send current state on connect.
    send({ type: 'config', config: getConfig() });
    const current = getCurrent();
    if (current.length) send({ type: 'show', items: current, interactive: false, presentationId: getCurrentPresentationId() });
    // A display joining mid-cast should show it immediately rather than waiting for the
    // next push (it would otherwise miss the one-off broadcast entirely).
    const liveCast = getActiveLiveCast();
    if (liveCast) send({ type: 'liveCast', liveCast });

    socket.on('message', async (raw: Buffer) => {
      let msg: ControlMessage;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!PUBLIC_DISPLAY_CONTROL_TYPES.has(msg.type) && !ADMIN_CONTROL_TYPES.has(msg.type)) return;
      if (ADMIN_CONTROL_TYPES.has(msg.type) && !authed) return;

      switch (msg.type) {
        case 'progress': progress(); break;
        case 'next': next(); break;
        case 'previous': previous(); break;
        case 'seek':
          if (isSeekOffsetSec(msg.offsetSec)) hub.emitEvent({ type: 'seek', offsetSec: msg.offsetSec });
          break;
        case 'pause': setPaused(true); break;
        case 'resume': setPaused(false); break;
        case 'getPlaybackState':
          send({ type: 'paused', paused: isPaused() });
          send({ type: 'hold', holding: isHolding() });
          break;
        case 'hold':
          if (typeof msg.holding === 'boolean') setHold(msg.holding);
          break;
        case 'shuffle':
          if (typeof msg.enabled === 'boolean') setShuffle(msg.enabled);
          break;
        case 'mediaPresented':
          try { await reportMediaPresented(msg.itemId, msg.presentationId); }
          catch (error) { app.log.warn({ err: error }, 'Could not persist media activity'); }
          break;
        case 'displayHeartbeat':
          reportDisplayHeartbeat();
          if (!display) { display = true; sendUpcoming(); }
          break;
        case 'playbackState': {
          const current = getCurrent()[0];
          const currentTime = Number(msg.currentTime);
          const duration = Number(msg.duration);
          if (
            current?.kind !== 'video'
            || current.id !== msg.itemId
            || (msg.presentationId !== undefined && msg.presentationId !== getCurrentPresentationId())
            || !Number.isFinite(currentTime)
            || !Number.isFinite(duration)
            || currentTime < 0
            || duration < 0
            || typeof msg.seekable !== 'boolean'
          ) break;
          syncVideoClock(currentTime, duration);
          reportDisplayPlayback(socket, {
            itemId: msg.itemId,
            currentTime,
            duration,
            seekable: msg.seekable,
          });
          break;
        }
        case 'cast': await cast(msg.id); break;
        case 'playSequence':
          if (Array.isArray(msg.ids) && msg.ids.length <= 500 && msg.ids.every((id) => typeof id === 'string')) {
            playSequence([...new Set(msg.ids)]);
          }
          break;
        case 'clearQueue': clearQueue(); break;
        case 'config':
          await applyConfigPatch(msg.patch as Partial<FrameConfig>);
          break;
        case 'publicConfig': {
          const patch = validatePublicConfigPatch(msg.patch);
          if (!patch) return;
          await applyConfigPatch(patch);
          break;
        }
      }
    });

    socket.on('close', () => {
      off();
      clearDisplayPlayback(socket);
    });
  });
}
