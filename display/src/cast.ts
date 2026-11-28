/**
 * Chromecast Custom Web Receiver bridge.
 */

import { CAST_NAMESPACE, isSeekOffsetSec, type ControlMessage } from '@4kframe/shared';

interface CafCustomEvent { data: unknown; }
interface CafPlaybackConfig {
  autoPauseDuration?: number;
  autoResumeDuration?: number;
  initialBandwidth?: number;
  segmentRequestRetryLimit?: number;
}
interface CafMediaInformation {
  contentId: string;
  contentType: string;
  contentUrl?: string;
  streamType?: string;
}
interface CafLoadRequestData {
  autoplay?: boolean;
  currentTime?: number;
  media: CafMediaInformation;
}
/** The MessageType members this receiver intercepts; CAF defines many more. */
interface CafMessageTypes {
  PAUSE: string;
  PLAY: string;
  QUEUE_PREV: string;
  QUEUE_NEXT: string;
}
interface CafMessages {
  MediaInformation: new () => CafMediaInformation;
  LoadRequestData: new () => CafLoadRequestData;
  MessageType?: CafMessageTypes;
}
interface CafPlayerManager {
  load(loadRequest: CafLoadRequestData): Promise<void>;
  pause(): void;
  play(): void;
  seek(seekTime: number): void;
  setMessageInterceptor?(type: string, interceptor: (request: unknown) => unknown): void;
}
interface CafReceiverOptions {
  adBreakPreloadTime?: number;
  customNamespaces?: Record<string, string>;
  disableIdleTimeout?: boolean;
  enforceSupportedCommands?: boolean;
  localSenderId?: string;
  maxInactivity?: number;
  mediaElement?: HTMLMediaElement;
  playbackConfig?: CafPlaybackConfig;
  playWatchedBreak?: boolean;
  preferredPlaybackRate?: number;
  preferredTextLanguage?: string;
  queue?: unknown;
  shakaVariant?: unknown;
  shakaVersion?: string;
  skipMplLoad?: boolean;
  skipPlayersLoad?: boolean;
  skipShakaLoad?: boolean;
  statusText?: string;
  supportedCommands?: number;
  uiConfig?: unknown;
  useLegacyDashSupport?: boolean;
  useShakaForHls?: boolean;
  versionCode?: number;
}
interface CafReceiverContext {
  addCustomMessageListener(namespace: string, listener: (event: CafCustomEvent) => void): void;
  getPlayerManager(): CafPlayerManager;
  start(options?: CafReceiverOptions): void;
}

declare global {
  interface Window {
    cast?: {
      framework?: {
        CastReceiverContext?: { getInstance(): CafReceiverContext };
        messages?: CafMessages;
      };
    };
  }
}

const CAST_VIDEO_LAYER_STYLE_ID = 'cast-video-layer-fix';

/**
 * Keep Cast video on the simplest possible hardware-overlay-friendly surface. Chromecast
 * devices can decode frames successfully yet paint only black when the video element is
 * transformed or when an opaque WebGL/backdrop layer sits over the hardware plane.
 *
 * Keeping the compositor awake is not done here: main.ts repaints #paint-tick while any
 * video is on screen, Cast or not, which covers this page too.
 */
function stabilizeCastVideoLayer(mediaElement: HTMLMediaElement): void {
  const video = mediaElement as HTMLVideoElement;
  const canvas = document.getElementById('gl') as HTMLElement | null;
  const backdrop = document.getElementById('video-bg') as HTMLElement | null;

  if (!document.getElementById(CAST_VIDEO_LAYER_STYLE_ID)) {
    const style = document.createElement('style');
    style.id = CAST_VIDEO_LAYER_STYLE_ID;
    style.textContent = `
      body.cast-video-active #gl {
        visibility: hidden !important;
        opacity: 0 !important;
      }
      body.cast-video-active #video-bg {
        visibility: hidden !important;
        opacity: 0 !important;
        pointer-events: none !important;
        z-index: 1 !important;
      }
      body.cast-video-active #video {
        position: fixed !important;
        inset: 0 !important;
        left: 0 !important;
        top: 0 !important;
        width: 100vw !important;
        height: 100vh !important;
        visibility: visible !important;
        opacity: 1 !important;
        z-index: 12 !important;
        transform: none !important;
        clip-path: none !important;
        object-fit: contain !important;
        object-position: center center !important;
      }
      body.cast-video-active #app {
        background: transparent !important;
      }
      body.cast-video-fallback #video-bg {
        visibility: visible !important;
        opacity: 1 !important;
        z-index: 13 !important;
      }
    `;
    document.head.appendChild(style);
  }

  const sync = (): void => {
    const visible = mediaElement.classList.contains('visible');
    const missingDecodedFrames = visible
      && !mediaElement.paused
      && mediaElement.currentTime > 0.75
      && video.videoWidth === 0;

    document.body.classList.toggle('cast-video-active', visible);
    document.body.classList.toggle('cast-video-fallback', missingDecodedFrames);

    if (visible) {
      document.documentElement.style.setProperty('background', 'transparent', 'important');
      document.body.style.setProperty('background', 'transparent', 'important');
      canvas?.style.setProperty('visibility', 'hidden', 'important');
      if (!missingDecodedFrames) backdrop?.style.setProperty('visibility', 'hidden', 'important');
      else backdrop?.style.removeProperty('visibility');
    } else {
      document.documentElement.style.removeProperty('background');
      document.body.style.removeProperty('background');
      canvas?.style.removeProperty('visibility');
      backdrop?.style.removeProperty('visibility');
    }
  };

  const observer = new MutationObserver(sync);
  observer.observe(mediaElement, { attributes: true, attributeFilter: ['class', 'style'] });
  for (const eventName of ['playing', 'loadeddata', 'loadedmetadata', 'timeupdate', 'emptied', 'pause'] as const) {
    mediaElement.addEventListener(eventName, sync);
  }
  sync();
}

function mediaContentType(url: string): string {
  const path = new URL(url, window.location.href).pathname.toLowerCase();
  if (path.endsWith('.webm')) return 'video/webm';
  if (path.endsWith('.m4v')) return 'video/mp4';
  if (path.endsWith('.mov')) return 'video/quicktime';
  return 'video/mp4';
}

function routeVideoSourcesThroughCaf(
  mediaElement: HTMLMediaElement,
  playerManager: CafPlayerManager,
  messages: CafMessages,
): void {
  let lastManagedUrl = '';
  let loading = false;

  const route = (): void => {
    if (loading) return;
    const source = mediaElement.getAttribute('src')?.trim();
    if (!source) {
      lastManagedUrl = '';
      return;
    }
    const absolute = new URL(source, window.location.href).href;
    if (absolute === lastManagedUrl) return;
    lastManagedUrl = absolute;

    mediaElement.pause();
    const media = new messages.MediaInformation();
    media.contentId = absolute;
    media.contentUrl = absolute;
    media.contentType = mediaContentType(absolute);
    media.streamType = 'BUFFERED';
    const request = new messages.LoadRequestData();
    request.media = media;
    request.autoplay = true;
    request.currentTime = Number.isFinite(mediaElement.currentTime) ? mediaElement.currentTime : 0;

    loading = true;
    void playerManager.load(request).catch((error: unknown) => {
      console.error('CAF PlayerManager failed to load video; falling back to direct playback.', error);
      void mediaElement.play().catch(() => {});
    }).finally(() => {
      loading = false;
    });
  };

  const observer = new MutationObserver(route);
  observer.observe(mediaElement, { attributes: true, attributeFilter: ['src'] });
  mediaElement.addEventListener('loadstart', route);
  route();
}

/**
 * Bridge the Cast transport controls onto the slideshow.
 *
 * A sender's Play/Pause/Next — whether from the phone's cast dialog, a TV remote on a
 * Chromecast-built-in set, or a Google Home speaker — arrives as a CAF media message, never
 * as a key event, and CAF would otherwise apply it to the <video> element alone. That
 * pauses one clip while the slideshow keeps rotating underneath it.
 *
 * Each interceptor returns the request untouched, so CAF still does its own job; this only
 * copies the intent onto the frame's control protocol.
 */
function forwardCastTransportControls(
  playerManager: CafPlayerManager,
  messages: CafMessages,
  forward: (msg: ControlMessage) => void,
): void {
  const types = messages.MessageType;
  if (!types || typeof playerManager.setMessageInterceptor !== 'function') return;
  const bridge: [string | undefined, ControlMessage][] = [
    [types.PAUSE, { type: 'pause' }],
    [types.PLAY, { type: 'resume' }],
    [types.QUEUE_PREV, { type: 'previous' }],
    [types.QUEUE_NEXT, { type: 'next' }],
  ];
  for (const [type, msg] of bridge) {
    if (!type) continue;
    playerManager.setMessageInterceptor(type, (request) => {
      forward(msg);
      return request;
    });
  }
}

export function initCastReceiver(
  mediaElement: HTMLMediaElement,
  forward: (msg: ControlMessage) => void,
): void {
  let attempts = 0;
  const tryStart = (): void => {
    const framework = window.cast?.framework;
    const ctor = framework?.CastReceiverContext;
    const messages = framework?.messages;
    if (!ctor || !messages) {
      if (attempts++ < 20) setTimeout(tryStart, 150);
      return;
    }
    try {
      stabilizeCastVideoLayer(mediaElement);
      const ctx = ctor.getInstance();
      const playerManager = ctx.getPlayerManager();
      routeVideoSourcesThroughCaf(mediaElement, playerManager, messages);
      forwardCastTransportControls(playerManager, messages, forward);
      ctx.addCustomMessageListener(CAST_NAMESPACE, (event) => {
        const msg = parseControl(event.data);
        if (msg) forward(msg);
      });
      ctx.start({
        mediaElement,
        statusText: 'Ready to display photos and videos',
      });
    } catch (error) {
      console.error('Failed to initialize Cast receiver playback.', error);
    }
  };
  tryStart();
}

export function parseControl(data: unknown): ControlMessage | null {
  const raw = typeof data === 'string' ? safeParse(data) : data;
  if (!raw || typeof raw !== 'object') return null;
  const type = (raw as { type?: unknown }).type;
  switch (type) {
    case 'progress':
    case 'next':
    case 'previous':
    case 'pause':
    case 'resume':
      return { type };
    case 'seek': {
      const offsetSec = (raw as { offsetSec?: unknown }).offsetSec;
      return isSeekOffsetSec(offsetSec) ? { type, offsetSec } : null;
    }
    case 'cast': {
      const id = (raw as { id?: unknown }).id;
      return typeof id === 'string' ? { type, id } : null;
    }
    case 'playSequence': {
      const ids = (raw as { ids?: unknown }).ids;
      return Array.isArray(ids) && ids.every((id) => typeof id === 'string') ? { type, ids } : null;
    }
    case 'clearQueue':
      return { type };
    case 'config':
    case 'publicConfig': {
      const patch = (raw as { patch?: unknown }).patch;
      if (!patch || typeof patch !== 'object') return null;
      return { type: 'publicConfig', patch } as ControlMessage;
    }
    default:
      return null;
  }
}

function safeParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
