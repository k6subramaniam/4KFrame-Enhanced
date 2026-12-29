/**
 * Display client entrypoint.
 *
 * Connects to the backend WebSocket, renders the slideshow with WebGL transitions for
 * photos and an HTML5 <video> element for videos, applies overlays, and acts as a
 * Chromecast receiver when applicable.
 *
 * Rendering is **aspect-aware**: every frame is composed to this display's real screen
 * size, so the same library casts correctly to 16:9 TVs, ultrawide, 4:3, square and
 * portrait frames at the same time — each connected display composes for its own screen.
 */
import {
  defaultConfig,
  faceCenterToPan,
  type ControlMessage,
  type FrameConfig,
  type FillMode,
  type FrameEvent,
  type LiveCastInfo,
  renderSharedSettings,
  scalingPresetPatch,
  activeScalingPreset,
  SHARED_SETTINGS_PANELS,
  type MediaItem,
  type SettingsPatch,
  normalizeTransform,
  orientedDimensions,
} from '@4kframe/shared';
import { GLRenderer, type GLRect, type GLVideoOrientation } from './gl.js';
import { compose, contentRect } from './compositor.js';
import { applyOverlays, setCaption, setStatus } from './overlays.js';
import { adjacentControl, buttonFor, centreGesture, RemoteDeliveries, ringMediaActions, wireRingCursor } from './directRemote.js';
import { createRemotePreferences } from './remotePreferences.js';
import { createRemotePad, type PadKey } from './remotePad.js';
import { initCastReceiver } from './cast.js';
import { playbackBlockedStatusMessage, seekActiveVideo, syncVideoPlaybackProperties } from './videoPlayback.js';
import { attachMediaGestures } from './gestures.js';
import { createPlaybackPanel } from './playbackPanel.js';
import { createPlayerActions } from './playerActions.js';
import { framingBadge, manualFramingActive, PendingFraming, zoomBadgeText, zoomedKeyAction, zoomKeyText, type ManualFraming } from './framing.js';
import { isMediaKeyDpadDevice, describeRemoteKey, isTvRemoteSignal, isSamsungRemoteSignal, registerTizenMediaKeys, remoteAction, playerRemoteAction, type RemoteAction } from './remoteKeys.js';
import { controlIdleTimeouts, isSamsungTv, shouldRevealPlayerControls, RemotePointerGuard, POINTER_REVEAL_DELAY_MS, type ControlInput } from './controlIdle.js';

const canvas = document.getElementById('gl') as HTMLCanvasElement;
const video = document.getElementById('video') as HTMLVideoElement;
const videoBg = document.getElementById('video-bg') as HTMLElement;
const paintTick = document.getElementById('paint-tick') as HTMLElement | null;
const renderer = new GLRenderer(canvas);
const app = document.getElementById('app') as HTMLElement;

let config: FrameConfig = defaultConfig();
let prevFrame: HTMLCanvasElement | null = null;
let socket: WebSocket | null = null;

// Current content, retained so we can recompose on screen resize / config change.
let lastItems: MediaItem[] | null = null;
let lastVideoItem: MediaItem | null = null;
let showingVideo = false;
let paused = false;
let holding = false;
let receivedConfigEvent = false;
let receivedPausedEvent = false;
let receivedHoldEvent = false;
let lastPlaybackReportAt = 0;
let renderGeneration = 0;
let activePresentationId = '';
let videoSourceReady = false;
let visiblePhotoIds: string[] = [];

let displayHeartbeatTimer: ReturnType<typeof window.setInterval> | undefined;
let tvAudioFallbackActive = false;
let tvAudioUnlocked = false;
/** Set when the browser refuses even muted playback, so a later gesture can retry it. */
let playbackBlocked = false;
/** Set when playback runs but no video frame ever decodes (audio-only on this TV). */
let videoTrackMissing = false;
/** Where the active clip's picture goes on the GL canvas, and how it is oriented. */
let glVideoDest: GLRect | null = null;
let glVideoClip: GLRect | null = null;
let glVideoOrientation: GLVideoOrientation = { rotation: 0, flipHorizontal: false, flipVertical: false };
/** False once this engine has proven it cannot sample video frames into a texture. */
let glVideoSupported = true;
/** Whether the GL path is carrying the picture for the clip on screen now. */
let glVideoActive = false;
let glVideoBlankSamples = 0;
let glVideoSamplesTaken = 0;
let glVideoNextSampleAt = 0;
let videoFramePumpHandle = 0;
let videoFramePumpUsesFrameCallback = false;
let paintTickTimer: ReturnType<typeof window.setInterval> | undefined;
let paintTickFlip = false;
let videoRetryItemId: string | null = null;
let videoRetryCount = 0;
let videoSkipTimer: ReturnType<typeof window.setTimeout> | undefined;
let displayMediaToken: string | undefined;
/** `?debug=1` — the on-screen diagnostics panel, and the key log that feeds it. */
const debugEnabled = new URLSearchParams(window.location.search).has('debug');
/** Local to this remote. Zoom itself is still shared with the other displays. */
let remotePanMode = false;
const pendingFraming = new PendingFraming();
/** This device's remote sends its D-pad as media keys (the user's Chromecast). */
const ringCursor = new URLSearchParams(location.search).get('remote') === 'ring';
const mediaKeyDpad = ringCursor || isMediaKeyDpadDevice(navigator.userAgent, window.location.search);
const PLAYBACK_REPORT_INTERVAL_MS = 1_000;
const DISPLAY_HEARTBEAT_MS = 5_000;
const VIDEO_SEEK_SECONDS = 10;

const playerActions = createPlayerActions({
  current: () => {
    if (liveCastActive || !activePresentationId || lastShowEvent?.presentationId !== activePresentationId) return;
    const items = showingVideo
      ? (videoSourceReady && lastVideoItem && !video.error && video.readyState >= 2 ? [lastVideoItem] : [])
      : lastShowEvent.items.filter(item => visiblePhotoIds.includes(item.id));
    if (items.length) return { presentationId: activePresentationId, items };
  },
  toggleShuffle: enabled => sendControl({ type: 'shuffle', enabled }),
  mediaUrl: displayMediaUrl,
  activity: registerPublicControlActivity,
});

const playbackPanel = createPlaybackPanel({
  app, video,
  current: () => ({ config, photos: lastItems, clip: videoSourceReady ? lastVideoItem : null }),
  setSpeed: videoPlaybackRate => adjustConfig({ videoPlaybackRate }),
  seek: time => {
    video.currentTime = time;
    reportVideoPlayback(true);
    if (paused) sendControl({ type: 'resume' });
  },
  mediaUrl: displayMediaUrl,
  formatTime: formatVideoTime,
});

/** Forward a control message to the backend (used to bridge Cast custom messages). */
function sendControl(msg: ControlMessage): void {
  if (socket && socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(msg));
  }
}

/** Heartbeats retry the same receipt; the server deduplicates it durably. */
function reportVisibleMedia(): void {
  if (!activePresentationId || activePresentationId !== lastShowEvent?.presentationId
    || liveCastActive || document.visibilityState === 'hidden') return;
  const ids = showingVideo
    ? (videoSourceReady && !video.paused && !paused && video.readyState >= 2 && video.videoWidth > 0
      && video.currentTime > 0 && lastVideoItem ? [lastVideoItem.id] : [])
    : visiblePhotoIds;
  for (const itemId of ids) sendControl({ type: 'mediaPresented', itemId, presentationId: activePresentationId });
}

function reportVideoPlayback(force = false): void {
  if (!showingVideo || !videoSourceReady || !lastVideoItem) return;
  const now = Date.now();
  if (!force && now - lastPlaybackReportAt < PLAYBACK_REPORT_INTERVAL_MS) return;
  lastPlaybackReportAt = now;
  sendControl({
    type: 'playbackState',
    presentationId: activePresentationId || undefined,
    itemId: lastVideoItem.id,
    currentTime: Number.isFinite(video.currentTime) ? video.currentTime : 0,
    duration: Number.isFinite(video.duration) ? video.duration : 0,
    seekable: video.seekable.length > 0 && Number.isFinite(video.duration) && video.duration > 0,
  });
}

/** This display's render size in device pixels, capped to bound texture memory. */
function screenPixels(): { w: number; h: number } {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  let w = Math.round(window.innerWidth * dpr);
  let h = Math.round(window.innerHeight * dpr);
  if (config.screenRotation === 90 || config.screenRotation === 270) [w, h] = [h, w];
  const longest = Math.max(w, h);
  const maxEdge = 3840;
  if (longest > maxEdge) {
    const s = maxEdge / longest;
    w = Math.round(w * s);
    h = Math.round(h * s);
  }
  return { w: Math.max(1, w), h: Math.max(1, h) };
}

function logicalViewport(): { w: number; h: number } {
  return config.screenRotation === 90 || config.screenRotation === 270
    ? { w: window.innerHeight, h: window.innerWidth }
    : { w: window.innerWidth, h: window.innerHeight };
}

function applyScreenTransform(): void {
  const quarterTurn = config.screenRotation === 90 || config.screenRotation === 270;
  const identity = config.screenRotation === 0
    && !config.screenFlipHorizontal
    && !config.screenFlipVertical;

  if (identity) {
    // No rotation or flip: leave #app on its plain `inset: 0` CSS with no transform at all.
    // A transform — even an identity one — forces a compositing context, and TV browsers
    // commonly fail to composite hardware-decoded video inside a transformed ancestor
    // (the audio plays but no frame is ever painted).
    app.style.inset = '';
    app.style.left = '';
    app.style.top = '';
    app.style.width = '';
    app.style.height = '';
    app.style.transformOrigin = '';
    app.style.transform = '';
    return;
  }

  app.style.inset = 'auto';
  app.style.left = '50%';
  app.style.top = '50%';
  app.style.width = quarterTurn ? '100vh' : '100vw';
  app.style.height = quarterTurn ? '100vw' : '100vh';
  app.style.transformOrigin = 'center';
  app.style.transform = `translate(-50%, -50%) rotate(${config.screenRotation}deg) scale(${config.screenFlipHorizontal ? -1 : 1}, ${config.screenFlipVertical ? -1 : 1})`;
}

function composeCurrent(items: MediaItem[]): Promise<HTMLCanvasElement> {
  const { w, h } = screenPixels();
  return compose(items, {
    screenWidth: w,
    screenHeight: h,
    fillMode: config.fillMode,
    aspect: config.frameAspect,
    zoom: config.zoom,
    panX: config.panX,
    panY: config.panY,
    smartFraming: config.smartFraming,
  });
}

async function renderItems(items: MediaItem[], interactive: boolean, presentationId = ''): Promise<void> {
  playbackPanel.leaveClip();
  const generation = ++renderGeneration;
  activePresentationId = presentationId;
  visiblePhotoIds = [];
  videoSourceReady = false;
  playerActions.sync();
  stopMotion();
  const videoItem = items.find((i) => i.kind === 'video');
  if (videoItem) {
    lastItems = null;
    await renderVideo(videoItem, generation);
    return;
  }

  if (showingVideo) hideVideo();
  lastItems = items;
  lastVideoItem = null;

  const toFrame = await composeCurrent(items);
  if (generation !== renderGeneration || liveCastActive) return;
  const duration = interactive ? config.interactiveTransitionPeriod : config.transitionPeriod;
  if (prevFrame) {
    await renderer.transition(prevFrame, toFrame, String(config.transition), duration);
  } else {
    renderer.show(toFrame);
  }
  prevFrame = toFrame;
  setCaption(items, config);
  syncPublicControls();

  // Photos that fail to load produced a silent black screen with no status and no skip —
  // unlike videos, which already self-skip. Treat them the same way.
  if (toFrame.dataset.mediaFailed === 'true') {
    setStatus('');
    const failedIds = items.map((i) => i.id).join(',');
    window.setTimeout(() => {
      if (lastItems?.map((i) => i.id).join(',') !== failedIds) return; // already moved on
      setStatus(statusText());
      if (!paused) goNext();
    }, 2500);
    return;
  }

  if (generation !== renderGeneration || liveCastActive) return;
  visiblePhotoIds = JSON.parse(toFrame.dataset.loadedMediaIds ?? '[]') as string[];
  playerActions.sync();
  reportVisibleMedia();

  // Ken Burns motion only for single photos (not dual layout), and never while paused.
  if (items.length === 1 && !paused) startMotion();
}

// --- Ken Burns ambient motion (CSS transform on the GL canvas, GPU-composited) ---

let motionAnim: Animation | null = null;

function stopMotion(): void {
  motionAnim?.cancel();
  motionAnim = null;
  canvas.style.transform = '';
}

function startMotion(): void {
  stopMotion();
  if (config.motion === 'off' || manualFramingActive(config)) return;
  const seconds = config.photoPeriod > 0 ? config.photoPeriod : 12;
  const z = 1.18;
  const sign = () => (Math.random() < 0.5 ? -1 : 1);
  const px = (sign() * 3).toFixed(2);
  const py = (sign() * 2).toFixed(2);
  let from: string;
  let to: string;
  if (config.motion === 'zoom') {
    [from, to] = ['scale(1)', `scale(${z})`];
  } else if (config.motion === 'pan') {
    // Pan needs a little zoom so there's room to move within the screen.
    [from, to] = [`scale(${z}) translate(${px}%, ${py}%)`, `scale(${z}) translate(${-Number(px)}%, ${-Number(py)}%)`];
  } else {
    [from, to] = ['scale(1) translate(0,0)', `scale(${z}) translate(${px}%, ${py}%)`];
  }
  motionAnim = canvas.animate([{ transform: from }, { transform: to }], {
    duration: seconds * 1000,
    easing: 'ease-out',
    fill: 'forwards',
  });
}

function reportPlaybackBlocked(error: unknown): void {
  // Keep autoplay-policy noise out of the TV UI.
  console.warn('Video playback was blocked by the browser.', error);
  setStatus('');
}

/**
 * Whether the page has ever seen a real user interaction.
 *
 * Audible playback is impossible before this, so there is no point unmuting (and trying
 * costs us the picture: a browser refuses the play() outright rather than playing silently).
 */
function hasUserActivation(): boolean {
  const ua = (navigator as Navigator & {
    userActivation?: { hasBeenActive: boolean; isActive: boolean };
  }).userActivation;
  if (ua) return ua.hasBeenActive || ua.isActive;
  return tvAudioUnlocked; // engines without the API: fall back to our own gesture latch
}

/**
 * Start (or resume) the active video, preferring TV audio but never at the cost of the
 * picture. Falls back to muted playback, and latches `playbackBlocked` when even muted
 * playback is refused so a later user gesture can retry it.
 */
async function attemptVideoPlayback(): Promise<void> {
  if (!showingVideo || paused) return;
  const generation = renderGeneration;
  try {
    await video.play();
    playbackBlocked = false;
    return;
  } catch (error) {
    // Skipping or pausing can interrupt play(). Don't retry on the new clip.
    if (generation !== renderGeneration || !showingVideo || paused) return;
    reportPlaybackBlocked(error);
    // A redundant play() on an already-running video can be rejected; that is not a block.
    if (!video.paused) return;
    if (video.muted) {
      // Even silent playback was refused — this TV requires an interaction for any
      // playback at all. Say so instead of sitting on a dead frame.
      playbackBlocked = true;
      setStatus(playbackBlockedStatusMessage(config.videoAudioMode));
      return;
    }
    // Audible playback was refused; retry silently so the frame still shows motion.
    tvAudioFallbackActive = true;
    tvAudioUnlocked = false;
    video.muted = true;
    video.defaultMuted = true;
  }
  try {
    await video.play();
    playbackBlocked = false;
  } catch (error) {
    if (generation !== renderGeneration || !showingVideo || paused) return;
    reportPlaybackBlocked(error);
    if (!video.paused) return; // playing already; the retry was simply redundant
    playbackBlocked = true;
    setStatus(playbackBlockedStatusMessage(config.videoAudioMode));
  }
}

/**
 * Audible autoplay can be rejected by Chromecast/TV Chromium until the page receives a
 * trusted remote/touch interaction. Never leave the TV black in that case: retry the same
 * video muted immediately. A later trusted interaction unlocks TV audio.
 */
function recoverBlockedVideoPlayback(error: unknown): void {
  reportPlaybackBlocked(error);
  if (!showingVideo || paused) return;
  void attemptVideoPlayback();
}

function desiredDisplayVideoMuted(): boolean {
  if (config.videoAudioMode !== 'tv') return true;
  // Without a user gesture the browser will reject audible playback outright, taking the
  // picture with it. Start silent and upgrade to sound on the first interaction.
  if (!hasUserActivation()) return true;
  return tvAudioFallbackActive && !tvAudioUnlocked;
}

/** Keep the active video element aligned with persisted playback settings. */
function syncActiveVideoPlaybackProperties(restartAfterUnmute = false): void {
  syncVideoPlaybackProperties(video, {
    muted: desiredDisplayVideoMuted(),
    loop: config.videoLoop || holding,
    playbackRate: config.videoPlaybackRate,
    volume: config.videoVolume,
    restartAfterUnmute: restartAfterUnmute && showingVideo && !paused,
    onPlaybackRejected: recoverBlockedVideoPlayback,
  });
}

/** A trusted TV/browser interaction can promote muted fallback playback back to TV audio. */
function unlockTvAudioFromUserGesture(event: Event): void {
  if (!event.isTrusted) return;
  // A TV that refuses even muted autoplay leaves the frame stopped; this interaction is
  // the first chance to start it, whatever the audio mode is.
  if (playbackBlocked && showingVideo && !paused) {
    playbackBlocked = false;
    video.muted = desiredDisplayVideoMuted();
    video.defaultMuted = video.muted;
    void attemptVideoPlayback();
    return;
  }
  if (config.videoAudioMode !== 'tv') return;
  tvAudioUnlocked = true;
  if (!showingVideo || paused || (!tvAudioFallbackActive && !video.muted)) return;
  tvAudioFallbackActive = false;
  video.muted = false;
  video.defaultMuted = false;
  const generation = renderGeneration;
  void video.play().catch((error) => {
    if (generation !== renderGeneration || !showingVideo || paused) return;
    // Some receiver builds still reject the first audible restart. Preserve visual playback.
    tvAudioUnlocked = false;
    tvAudioFallbackActive = true;
    video.muted = true;
    video.defaultMuted = true;
    reportPlaybackBlocked(error);
    void video.play().catch(reportPlaybackBlocked);
  });
}

async function ensureDisplayMediaSession(): Promise<void> {
  try {
    const response = await fetch('/api/display-media-session', {
      method: 'GET',
      credentials: 'include',
      cache: 'no-store',
    });
    if (!response.ok) return;
    const body = await response.json() as { token?: unknown };
    displayMediaToken = typeof body.token === 'string' && body.token ? body.token : undefined;
  } catch {
    // Private-LAN/no-auth mode does not depend on this session; normal media errors still
    // flow through the retry/skip path below.
  }
}

function displayMediaUrl(file: string): string {
  const base = `/photos/${file}`;
  return displayMediaToken
    ? `${base}?media_auth=${encodeURIComponent(displayMediaToken)}`
    : base;
}

async function renderVideo(item: MediaItem, generation: number): Promise<void> {
  showingVideo = true;
  lastVideoItem = item;
  videoTrackMissing = false; // video→video transitions skip hideVideo()
  if (videoRetryItemId !== item.id) {
    videoRetryItemId = item.id;
    videoRetryCount = 0;
  }
  window.clearTimeout(videoSkipTimer);
  videoSkipTimer = undefined;
  // Each clip gets its own go at the GL path, and its own fresh black-output checks.
  glVideoActive = glVideoSupported;
  glVideoBlankSamples = 0;
  glVideoSamplesTaken = 0;
  glVideoNextSampleAt = 0;
  startPaintTick();
  // Establish the scoped media cookie before assigning src. Chromecast's media stack
  // performs separate HEAD/Range requests that otherwise lose an admin/query handoff.
  await ensureDisplayMediaSession();
  if (generation !== renderGeneration || liveCastActive) return;
  layoutVideo(item);
  syncActiveVideoPlaybackProperties();
  video.onerror = () => handleVideoError(item);
  // Show the video's own first frame while it loads — and keep showing it if this TV
  // refuses to autoplay at all. Without a poster the element paints pure black.
  const posterFile = item.poster ?? item.thumb;
  if (posterFile) video.poster = displayMediaUrl(posterFile);
  else video.removeAttribute('poster');
  video.src = displayMediaUrl(item.file);
  videoSourceReady = true;
  lastPlaybackReportAt = 0;
  video.classList.add('visible');
  await attemptVideoPlayback();
  if (generation !== renderGeneration || liveCastActive) return;
  setCaption([item], config);
  reportVideoPlayback(true);
  syncPublicControls();
}

/** A video that can't be decoded (bad/unsupported file) shouldn't freeze the frame on black. */
function handleVideoError(item: MediaItem): void {
  if (lastVideoItem?.id !== item.id) return; // stale handler from a previous item

  // TV media stacks occasionally fail the first decoder/load attempt during a source
  // transition. Retry once before declaring the file unplayable.
  if (videoRetryItemId !== item.id) {
    videoRetryItemId = item.id;
    videoRetryCount = 0;
  }
  if (videoRetryCount < 1) {
    videoRetryCount += 1;
    console.warn(`Video ${item.file} failed to load; retrying once before skip.`);
    setStatus('');
    window.setTimeout(() => {
      if (lastVideoItem?.id !== item.id) return;
      video.load();
      void attemptVideoPlayback();
    }, 650);
    return;
  }

  console.error(`Cannot play video ${item.file} after retry — skipping.`);
  setStatus('');
  window.clearTimeout(videoSkipTimer);
  // Delay so several genuinely bad files in a row skip calmly rather than in a tight loop.
  videoSkipTimer = window.setTimeout(() => {
    if (lastVideoItem?.id !== item.id) return;
    setStatus(statusText());
    if (!paused) goNext();
  }, 2500);
}

/** Position the <video> into the aspect content rect and set its backdrop. */
function effectiveVideoFit(fillMode: FillMode): 'cover' | 'contain' | 'stretch' {
  // Blur mode keeps the sharp foreground video contained above the blurred backdrop.
  if (fillMode === 'blur') return 'contain';
  return fillMode;
}

function fittedMediaSize(
  item: MediaItem,
  frameW: number,
  frameH: number,
  fillMode: FillMode | 'cover' | 'contain' | 'stretch',
  zoom = 1,
): { w: number; h: number } {
  const safeZoom = Math.max(1, Number.isFinite(zoom) ? zoom : 1);
  if (fillMode === 'stretch') return { w: frameW * safeZoom, h: frameH * safeZoom };
  const fit = fillMode === 'cover' ? 'cover' : 'contain';
  const source = orientedDimensions(item.width, item.height, item.rotation ?? 0);
  const base = fit === 'cover'
    ? Math.max(frameW / source.width, frameH / source.height)
    : Math.min(frameW / source.width, frameH / source.height);
  return { w: source.width * base * safeZoom, h: source.height * base * safeZoom };
}

function hasManualVideoOverride(): boolean {
  return Math.abs(config.panX) > 0.001 || Math.abs(config.panY) > 0.001 || config.zoom > 1.001;
}

function smartVideoObjectPosition(item: MediaItem, r: { w: number; h: number }, fit: 'cover' | 'contain' | 'stretch'): { panX: number; panY: number } {
  if (hasManualVideoOverride()) return { panX: config.panX, panY: config.panY };
  if (!config.smartFraming || !item.faces?.length) return { panX: 0, panY: 0 };

  const fitted = fittedMediaSize(item, r.w, r.h, fit, config.zoom);
  return faceCenterToPan({
    item,
    frameWidth: r.w,
    frameHeight: r.h,
    fittedWidth: fitted.w,
    fittedHeight: fitted.h,
  });
}

/**
 * Decide what the GL canvas does while a video is on screen.
 *
 * Preferred: the canvas carries the picture, lifted above #video-bg and the <video>
 * element but below the clock/caption overlays (z-index 16). Some TV browsers never
 * composite an in-page <video> onto the panel — audio plays over a black screen — and
 * this canvas is the one surface that provably reaches it, since every photo arrives
 * that way.
 *
 * Fallback, once this engine has shown it cannot read video frames into a texture: hide
 * the canvas so the page stays transparent over the hardware video overlay, which is
 * what TVs that composite video *beneath* the page need.
 */
/**
 * Whether the Cast receiver has taken the video layer over (see stabilizeCastVideoLayer in
 * cast.ts). On Chromecast hardware CAF owns playback and pins the <video> element over a
 * force-hidden canvas with `!important`, so the GL path cannot win and must not waste a
 * texture upload per frame trying.
 */
function castReceiverOwnsVideoLayer(): boolean {
  return document.body.classList.contains('cast-video-active');
}

function applyVideoCanvasMode(): void {
  if (glVideoActive && castReceiverOwnsVideoLayer()) glVideoActive = false;
  if (glVideoActive) {
    canvas.style.visibility = '';
    canvas.style.zIndex = '14';
  } else {
    canvas.style.zIndex = '';
    canvas.style.visibility = 'hidden';
  }
}

function layoutVideo(item: MediaItem): void {
  const viewport = logicalViewport();
  const r = contentRect(viewport.w, viewport.h, config.frameAspect);
  const fillMode = effectiveVideoFit(config.fillMode);
  const zoom = clampN(config.zoom, MIN_ZOOM, MAX_ZOOM);
  const raw = fittedMediaSize(item, r.w, r.h, fillMode, zoom);
  // An item with missing/zero stored dimensions makes the fit math produce NaN, which the
  // browser then ignores — leaving the element unsized. Fall back to filling the frame so
  // the picture is always laid out somewhere real.
  const fitted = Number.isFinite(raw.w) && Number.isFinite(raw.h) && raw.w >= 1 && raw.h >= 1
    ? raw
    : { w: r.w, h: r.h };
  const pan = smartVideoObjectPosition(item, r, fillMode);
  const overflowX = Math.max(0, fitted.w - r.w);
  const overflowY = Math.max(0, fitted.h - r.h);
  const dx = r.x + (r.w - fitted.w) / 2 - (clampN(pan.panX, -1, 1) * overflowX) / 2;
  const dy = r.y + (r.h - fitted.h) / 2 - (clampN(pan.panY, -1, 1) * overflowY) / 2;

  const transform = normalizeTransform(item);
  const quarterTurn = transform.rotation === 90 || transform.rotation === 270;
  video.style.left = `${dx + fitted.w / 2}px`;
  video.style.top = `${dy + fitted.h / 2}px`;
  video.style.width = `${quarterTurn ? fitted.h : fitted.w}px`;
  video.style.height = `${quarterTurn ? fitted.w : fitted.h}px`;
  video.style.transform = `translate(-50%, -50%) rotate(${transform.rotation}deg) scale(${transform.flipHorizontal ? -1 : 1}, ${transform.flipVertical ? -1 : 1})`;
  video.style.objectFit = 'fill';
  video.style.objectPosition = '50% 50%';
  video.style.clipPath = '';

  // The same geometry for the GL path. `fitted` is already in on-screen orientation (it
  // comes from orientedDimensions), so unlike the element above there is nothing to swap —
  // drawVideo turns the picture inside this rect via the UV mapping.
  glVideoDest = { x: dx, y: dy, w: fitted.w, h: fitted.h };
  glVideoClip = { x: r.x, y: r.y, w: r.w, h: r.h };
  glVideoOrientation = transform;
  applyVideoCanvasMode();

  // Opaque backdrop hides the stale photo behind any bars; blurred poster in blur mode.
  videoBg.classList.add('visible');
  videoBg.style.filter = '';
  videoBg.style.transform = '';
  videoBg.style.backgroundSize = '';
  videoBg.style.backgroundRepeat = '';
  if (config.fillMode === 'blur' && item.poster) {
    videoBg.style.backgroundColor = '';
    videoBg.style.backgroundImage = `url("${displayMediaUrl(item.poster)}")`;
  } else {
    videoBg.style.backgroundColor = 'transparent';
    videoBg.style.backgroundImage = 'none';
  }
}

/**
 * The last few remote presses, for the `?debug=1` panel.
 *
 * TV remotes identify their buttons inconsistently and a TV browser has no devtools, so the
 * only way to find out what a given set actually sends — and whether it sends the media
 * keys at all, or keeps them for itself — is to print it on the screen.
 */
const REMOTE_KEY_LOG_SIZE = 6;
const recentRemoteKeys: string[] = [];
let tizenRegisteredKeys: string[] = [];

function noteRemoteKey(event: KeyboardEvent, action: RemoteAction | null = remoteAction(event)): void {
  if (!debugEnabled) return; // the log is only ever read by the debug panel
  recentRemoteKeys.unshift(describeRemoteKey(event, action));
  recentRemoteKeys.length = Math.min(recentRemoteKeys.length, REMOTE_KEY_LOG_SIZE);
}

/**
 * On-screen video diagnostics, enabled with `?debug=1`.
 *
 * A TV browser has no devtools, so the numbers needed to tell these cases apart have to be
 * readable from the couch:
 *   decoded 0x0 while playing  -> the TV cannot decode this video track (audio-only)
 *   rect 0x0 or off-screen     -> the element is mis-laid-out, not a decode problem
 *   opacity 0 / visible=false  -> it is playing but hidden
 */
function initVideoDiagnostics(): void {
  if (!debugEnabled) return;
  const panel = document.createElement('pre');
  panel.id = 'debug-panel';
  document.body.appendChild(panel);

  const tick = (): void => {
    const rect = video.getBoundingClientRect();
    const cs = window.getComputedStyle(video);
    const err = video.error;
    panel.textContent = [
      `file      ${lastVideoItem?.file ?? '(no video showing)'}`,
      `meta dims ${lastVideoItem?.width ?? '?'} x ${lastVideoItem?.height ?? '?'}`,
      `DECODED   ${video.videoWidth} x ${video.videoHeight}${video.videoWidth ? '' : '   <-- NO VIDEO TRACK DECODED'}`,
      `rect      ${Math.round(rect.width)} x ${Math.round(rect.height)} at ${Math.round(rect.left)},${Math.round(rect.top)}`,
      `css size  ${video.style.width || '(auto)'} x ${video.style.height || '(auto)'}`,
      `opacity   ${cs.opacity}   visible=${video.classList.contains('visible')}   display=${cs.display}`,
      `playback  paused=${video.paused} muted=${video.muted} t=${video.currentTime.toFixed(1)} ready=${video.readyState} net=${video.networkState}`,
      `error     ${err ? `code ${err.code} ${err.message}` : 'none'}`,
      `poster    ${video.poster ? video.poster.split('/').pop() : '(none)'}`,
      `config    fill=${config.fillMode} aspect=${config.frameAspect} zoom=${config.zoom} rot=${config.screenRotation}`,
      `compositing app-transform=${window.getComputedStyle(app).transform === 'none' ? 'none' : 'SET'}`
        + ` canvas=${window.getComputedStyle(canvas).visibility}`
        + ` backdrop=${window.getComputedStyle(videoBg).backgroundColor}`,
      `picture   path=${glVideoActive ? 'gl-canvas' : 'video-element'}`
        + ` gl=${glVideoSupported ? 'ok' : 'UNUSABLE'}`
        + ` blank=${glVideoBlankSamples}/${glVideoSamplesTaken}`
        + ` pump=${videoFramePumpHandle ? 'on' : 'off'}`
        + ` tick=${paintTickTimer === undefined ? 'off' : 'on'}`,
      `tizen     registered=${tizenRegisteredKeys.length ? tizenRegisteredKeys.join(',') : '(none — not a Tizen app)'}`,
      `controls  visible=${bottomControllerVisible()} menu=${keyboardControlsActive} tv=${tvRemoteDetected} samsungZoom=${samsungRemoteDetected} forced=${forceSamsungRemote} mediaDpad=${mediaKeyDpad} pointerBlocked=${!remotePointerGuard.allowsPointer(performance.now())}`,
      'keys      key / code / keyCode -> action',
      ...(recentRemoteKeys.length ? recentRemoteKeys.map((line) => `          ${line}`) : ['          (press a remote button)']),
    ].join('\n');
  };
  tick();
  window.setInterval(tick, 500);
}

/**
 * Repaint real page content while a video is on screen.
 *
 * This is the one intervention known to work on the reporting TV: with `?debug=1` the
 * picture appears, and the only thing that flag adds is a panel that rewrites its text and
 * reads layout twice a second. A slideshow parked on a video otherwise paints nothing at
 * all — no transition, no Ken Burns — and the panel is the page's only source of repaints.
 *
 * `d26dc90` tried to reproduce that by alternating a sub-pixel translateZ on the video's
 * transform, and it did not work: a transform is a compositor-only property, applied by
 * updating a layer matrix without re-rastering anything. Mutating text and forcing a style
 * flush is a content repaint, which is a different thing entirely. So do exactly what the
 * panel does, on an element that is always present.
 */
function startPaintTick(): void {
  if (paintTickTimer || !paintTick) return;
  const el = paintTick;
  paintTickTimer = window.setInterval(() => {
    paintTickFlip = !paintTickFlip;
    el.textContent = paintTickFlip ? '.' : '·';
    // Force the style/layout flush the diagnostics panel was incidentally forcing.
    void el.getBoundingClientRect().width;
    void window.getComputedStyle(el).opacity;
  }, 250);
}

function stopPaintTick(): void {
  if (paintTickTimer !== undefined) window.clearInterval(paintTickTimer);
  paintTickTimer = undefined;
  if (paintTick) paintTick.textContent = '';
}

/**
 * Give up on the GL path for the rest of the session and fall back to the <video> element.
 *
 * Reached when texImage2D refuses the video or yields nothing but black — TV decoders that
 * hand frames straight to the compositor on a protected path do the latter silently.
 */
function disableGlVideo(reason: unknown): void {
  if (!glVideoSupported && !glVideoActive) return;
  console.warn('Cannot read video frames into WebGL; falling back to the <video> element.', reason);
  glVideoSupported = false;
  glVideoActive = false;
  applyVideoCanvasMode();
}

/** Blit the current video frame onto the GL canvas, with a few black-output spot checks. */
function drawGlVideoFrame(): void {
  // Re-checked per frame: the Cast receiver claims the layer asynchronously, so it can
  // take over after a clip has already started on the GL path.
  if (glVideoActive && castReceiverOwnsVideoLayer()) applyVideoCanvasMode();
  if (!glVideoActive || !glVideoDest || !glVideoClip || video.videoWidth === 0) return;
  try {
    renderer.drawVideo(video, glVideoDest, glVideoClip, glVideoOrientation);
  } catch (error) {
    disableGlVideo(error);
    return;
  }

  // A clip can legitimately open on black, so sample a few times a second apart and only
  // conclude the frames are unreadable if every sample of every check came back black.
  if (glVideoSamplesTaken >= 3 || video.currentTime < 0.5) return;
  const now = performance.now();
  if (now < glVideoNextSampleAt) return;
  glVideoNextSampleAt = now + 1000;
  glVideoSamplesTaken += 1;
  if (!renderer.lastVideoDrawIsBlank()) {
    glVideoSamplesTaken = 3; // a real picture: stop paying for readPixels
    return;
  }
  glVideoBlankSamples += 1;
  if (glVideoBlankSamples >= 3) disableGlVideo('every sampled pixel was black');
}

/**
 * Drive the GL video blit at the clip's own frame cadence.
 *
 * requestVideoFrameCallback fires once per decoded frame (24-30Hz for real footage) rather
 * than at the display refresh rate, so this costs one texture upload per frame the TV was
 * going to show anyway. Paused playback stops the loop and leaves the last frame standing
 * on the canvas.
 */
function startVideoFramePump(): void {
  stopVideoFramePump();
  const tick = (): void => {
    if (!showingVideo || paused) { videoFramePumpHandle = 0; return; }
    drawGlVideoFrame();
    schedule();
  };
  const schedule = (): void => {
    const vfc = (video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    }).requestVideoFrameCallback;
    if (typeof vfc === 'function') {
      videoFramePumpUsesFrameCallback = true;
      videoFramePumpHandle = vfc.call(video, tick);
    } else {
      videoFramePumpUsesFrameCallback = false;
      videoFramePumpHandle = window.requestAnimationFrame(tick);
    }
  };
  schedule();
}

function stopVideoFramePump(): void {
  if (!videoFramePumpHandle) return;
  const cancelVfc = (video as HTMLVideoElement & {
    cancelVideoFrameCallback?: (handle: number) => void;
  }).cancelVideoFrameCallback;
  if (videoFramePumpUsesFrameCallback && typeof cancelVfc === 'function') {
    cancelVfc.call(video, videoFramePumpHandle);
  } else if (!videoFramePumpUsesFrameCallback) {
    window.cancelAnimationFrame(videoFramePumpHandle);
  }
  videoFramePumpHandle = 0;
}

/**
 * Some TV browsers decode a clip's audio but not its video track (HEVC / 10-bit / high
 * profile). That plays sound over a black screen with no error event at all, so watch for
 * playback that is running without any decoded frame and show the still frame instead.
 */
function checkVideoTrackDecoding(): void {
  if (!showingVideo || !lastVideoItem || video.paused) return;
  if (video.videoWidth > 0) { videoTrackMissing = false; return; }
  // Give the decoder a moment before declaring the track unusable.
  if (video.currentTime < 0.6 || videoTrackMissing) return;

  videoTrackMissing = true;
  const posterFile = lastVideoItem.poster ?? lastVideoItem.thumb;
  console.warn(`No decoded video frames for ${lastVideoItem.file} — audio-only playback.`);
  if (posterFile) {
    // Paint the poster full-frame (unblurred) so the TV shows the picture, not black.
    videoBg.style.filter = 'none';
    videoBg.style.transform = 'none';
    videoBg.style.backgroundSize = 'contain';
    videoBg.style.backgroundRepeat = 'no-repeat';
    videoBg.style.backgroundImage = `url("${displayMediaUrl(posterFile)}")`;
  }
  setStatus('This TV can’t decode that video format — showing the still frame.');
}

function hideVideo(): void {
  showingVideo = false;
  lastVideoItem = null;
  window.clearTimeout(videoSkipTimer);
  videoSkipTimer = undefined;
  videoRetryItemId = null;
  videoRetryCount = 0;
  video.onerror = null;
  video.classList.remove('visible');
  video.removeAttribute('poster'); // don't flash the previous clip's frame on the next one
  stopVideoFramePump();
  stopPaintTick();
  glVideoActive = false;
  glVideoDest = null;
  glVideoClip = null;
  playbackBlocked = false;
  videoTrackMissing = false;
  videoBg.classList.remove('visible');
  videoBg.style.backgroundColor = '';
  // Photos render through the GL canvas again, back in normal stacking order.
  canvas.style.visibility = '';
  canvas.style.zIndex = '';
  video.pause();
  video.removeAttribute('src');
  video.load();
  syncPublicControls();
}

// The frame pump stops when paused. Paint the new frame after a skip, seek or pan.
function paintPausedFrame(): void {
  if (paused && showingVideo && videoSourceReady && video.readyState >= 2) drawGlVideoFrame();
}

/** Recompose the current content for a new screen size or fill/aspect/zoom change (no transition). */
async function rerender(): Promise<void> {
  stopMotion();
  if (showingVideo && lastVideoItem) {
    layoutVideo(lastVideoItem);
    paintPausedFrame();
    return;
  }
  if (lastItems) {
    const generation = renderGeneration;
    const view = config;
    const frame = await composeCurrent(lastItems);
    if (generation !== renderGeneration || view !== config || liveCastActive) return;
    renderer.show(frame);
    prevFrame = frame;
    if (lastItems.length === 1 && !paused) startMotion();
  }
}

function statusText(): string {
  // Playback state lives in the controls themselves; keep the media canvas text-free.
  return '';
}

// --- Live Cast overlay ---------------------------------------------------------------
// A one-off push from the companion app, shown over the slideshow until it expires. The
// server keeps rotating underneath (and keeps sending 'show'), so ending a cast is just a
// matter of hiding the overlay and repainting the last real payload.

/** Upper bound for the local expiry timer — mirrors the server's MAX_TTL_SEC (300s). */
const LIVE_CAST_MAX_MS = 300_000;

const liveCastImg = document.getElementById('live-cast-img') as HTMLImageElement | null;
const liveCastVideo = document.getElementById('live-cast-video') as HTMLVideoElement | null;
let liveCastActive: LiveCastInfo | null = null;
let lastShowEvent: Extract<FrameEvent, { type: 'show' }> | null = null;
let liveCastTimer: ReturnType<typeof setTimeout> | undefined;
const emptyFrame = document.getElementById('empty-frame');
let emptyTimer: number | undefined;

function syncEmptyFrame(): void {
  if (!emptyFrame) return;
  window.clearTimeout(emptyTimer);
  // The server sends config just before the first presentation. Give it time
  // to arrive so a normal connection never flashes the waiting screen.
  if (lastShowEvent?.items.length || liveCastActive || socket?.readyState !== WebSocket.OPEN) {
    emptyFrame.hidden = true;
  } else {
    emptyTimer = window.setTimeout(() => { emptyFrame.hidden = false; }, 2000);
  }
}

function startLiveCast(info: LiveCastInfo): void {
  if (!liveCastImg || !liveCastVideo) return;
  playbackPanel.leaveClip();
  clearTimeout(liveCastTimer);
  liveCastActive = info;
  playerActions.sync();
  syncEmptyFrame();
  renderGeneration += 1;
  visiblePhotoIds = [];
  videoSourceReady = false;
  stopMotion();

  // If the bytes can't be fetched (expired, replaced, auth), bail out immediately rather
  // than holding a black layer over the slideshow for the rest of the window.
  const onMediaError = (): void => {
    setStatus('');
    endLiveCast();
  };
  liveCastImg.onerror = onMediaError;
  liveCastVideo.onerror = onMediaError;

  const url = `/api/live-cast/${encodeURIComponent(info.id)}`;
  if (info.kind === 'video') {
    liveCastImg.classList.remove('visible');
    liveCastImg.removeAttribute('src');
    liveCastVideo.src = url;
    liveCastVideo.classList.add('visible');
    liveCastVideo.play().catch(() => {}); // muted, so this should not be blocked
  } else {
    liveCastVideo.classList.remove('visible');
    liveCastVideo.pause();
    liveCastVideo.removeAttribute('src');
    liveCastImg.src = url;
    liveCastImg.classList.add('visible');
  }

  // Don't rely solely on the server's liveCastEnd broadcast — a display that reconnects
  // mid-window would otherwise stay stuck on an expired cast. `expiresAt` is server-clock
  // based, so clamp it: a skewed display clock could otherwise dismiss instantly or
  // schedule past setTimeout's 32-bit ceiling (which also fires immediately).
  const remaining = Math.min(LIVE_CAST_MAX_MS, Math.max(0, info.expiresAt - Date.now()));
  liveCastTimer = setTimeout(endLiveCast, remaining);
}

function endLiveCast(): void {
  if (!liveCastActive) return;
  clearTimeout(liveCastTimer);
  liveCastActive = null;
  syncEmptyFrame();
  for (const el of [liveCastImg, liveCastVideo]) {
    if (!el) continue;
    el.onerror = null; // detach first: clearing src can itself fire `error`
    el.classList.remove('visible');
    el.removeAttribute('src');
  }
  liveCastVideo?.pause();
  if (lastShowEvent) renderItems(lastShowEvent.items, false, lastShowEvent.presentationId).catch((err) => console.error(err));
  else rerender().catch((err) => console.error(err));
}

const zoomBadge = document.getElementById('zoom-badge');
let zoomBadgeTimer: ReturnType<typeof window.setTimeout> | undefined;

/** Keep the alternate arrow behavior visible until the viewer leaves Pan. */
function showZoomBadge(text: string): void {
  if (!zoomBadge) return;
  if (zoomBadge.textContent !== text) zoomBadge.textContent = text;
  zoomBadge.classList.toggle('panning', remotePanMode);
  zoomBadge.classList.remove('hidden');
  window.clearTimeout(zoomBadgeTimer);
  if (!remotePanMode) zoomBadgeTimer = window.setTimeout(() => zoomBadge.classList.add('hidden'), 2300);
}

function setRemotePanMode(active: boolean): void {
  if (remotePanMode === active) return;
  remotePanMode = active;
  syncRemotePad();
  showZoomBadge(framingBadge(config.zoom, active, chromecastBrowser));
}

function handleEvent(event: FrameEvent): void {
  switch (event.type) {
    case 'config': {
      const pending = pendingFraming.reconcile(event.config, performance.now());
      const next = pending ? { ...event.config, ...pending } : event.config;
      const zoomText = zoomBadgeText(receivedConfigEvent ? config.zoom : undefined, next.zoom);
      receivedConfigEvent = true;
      config = next;
      syncEmptyFrame();
      syncRemotePad();
      if (config.zoom <= 1.001) setRemotePanMode(false);
      if (zoomText) showZoomBadge(framingBadge(config.zoom, remotePanMode, chromecastBrowser));
      applyScreenTransform();
      syncActiveVideoPlaybackProperties(true);
      applyOverlays(config);
      renderPublicSettings();
      updateControlStates();
      rerender().catch((err) => console.error(err));
      break;
    }
    case 'upNext':
      playerActions.setState(event);
      playbackPanel.upNext(event);
      break;
    case 'show':
      // Reconnecting repeats the current presentation. Reassigning video.src
      // would rewind a healthy clip, even while the viewer has it paused.
      if (event.presentationId && event.presentationId === activePresentationId &&
          showingVideo && videoSourceReady && !liveCastActive && !video.error &&
          lastVideoItem && event.items[0]?.id === lastVideoItem.id && event.items[0].file === lastVideoItem.file) {
        lastShowEvent = event;
        lastVideoItem = event.items[0];
        setCaption([lastVideoItem], config);
        reportVideoPlayback(true);
        break;
      }
      if (lastShowEvent?.presentationId !== event.presentationId) {
        cancelRemoteGesture();
        setRemotePanMode(false);
      }
      // Always remember the latest real payload, even while a live cast covers the screen,
      // so ending the cast can repaint instantly without waiting for the next rotation.
      lastShowEvent = event;
      syncEmptyFrame();
      if (!liveCastActive) renderItems(event.items, event.interactive, event.presentationId).catch((err) => console.error(err));
      break;
    case 'liveCast':
      cancelRemoteGesture();
      setRemotePanMode(false);
      startLiveCast(event.liveCast);
      break;
    case 'liveCastEnd':
      endLiveCast();
      break;
    case 'seek':
      if ('offsetSec' in event) {
        seekActiveVideo(video, event.offsetSec, showingVideo);
      } else if (showingVideo && lastVideoItem?.id === event.itemId && Number.isFinite(video.duration)) {
        const target = event.targetSec ?? video.currentTime + event.deltaSec;
        if (!Number.isFinite(target)) break;
        video.currentTime = Math.max(0, Math.min(video.duration, target));
        reportVideoPlayback(true);
      }
      break;
    case 'library':
      // No-op for the display; the server drives what is shown.
      break;
    case 'paused':
      receivedPausedEvent = true;
      paused = event.paused;
      syncRemotePad();
      // Setting src on a paused skip would otherwise restart declarative autoplay.
      video.autoplay = !paused;
      if (showingVideo) {
        if (paused) { video.pause(); stopVideoFramePump(); }
        else void attemptVideoPlayback();
      } else if (paused) {
        motionAnim?.pause();
      } else {
        motionAnim?.play();
      }
      setStatus(statusText());
      updateControlStates();
      break;
    case 'hold':
      receivedHoldEvent = true;
      holding = event.holding;
      if (showingVideo) syncActiveVideoPlaybackProperties();
      setStatus(statusText());
      updateControlStates();
      break;
    case 'log':
      if (event.level === 'error') console.error(event.message);
      break;
  }
}

video.addEventListener('loadedmetadata', () => reportVideoPlayback(true));
video.addEventListener('loadeddata', playerActions.sync);
video.addEventListener('error', playerActions.sync);
video.addEventListener('loadeddata', paintPausedFrame);
video.addEventListener('seeked', paintPausedFrame);
// The browser is the authority on whether playback actually started — clear any
// "autoplay blocked" notice from here rather than trying to track every play() path.
video.addEventListener('playing', () => {
  playbackBlocked = false;
  startVideoFramePump();
  // Don't clobber the "can't decode this format" notice — `playing` re-fires after every
  // buffering stall, which would otherwise wipe it moments after it appears.
  if (videoTrackMissing) return;
  // Unconditional otherwise: statusText() is '' unless paused/holding, so this both clears
  // a stale "autoplay blocked" notice and restores the right badge.
  setStatus(statusText());
});
video.addEventListener('durationchange', () => reportVideoPlayback(true));
video.addEventListener('timeupdate', () => { reportVideoPlayback(); checkVideoTrackDecoding(); reportVisibleMedia(); });
document.addEventListener('visibilitychange', reportVisibleMedia);
video.addEventListener('seeked', () => reportVideoPlayback(true));
video.addEventListener('ended', () => reportVideoPlayback(true));

/**
 * TV remote / keyboard control. D-pad and OK on TV browsers arrive as arrow + Enter keys;
 * media remotes send the Media* keys. All control flows through the same WebSocket protocol.
 *
 * Left/right skip at any zoom. Press OK while zoomed to pan with all four arrows.
 */
const MIN_ZOOM = 1;
const MAX_ZOOM = 3;
const ZOOM_STEP = 0.2;
const REMOTE_ZOOM_STEP = 0.1;
const REMOTE_REPEAT_MS = 100;
const PAN_STEP = 0.1;

function clampN(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function goNext(): void {
  sendControl({ type: 'next' });
}

function goPrevious(): void {
  sendControl({ type: 'previous' });
}

function seekVideoStep(direction: -1 | 1): void {
  if (seekActiveVideo(video, direction * VIDEO_SEEK_SECONDS, showingVideo)) {
    reportVideoPlayback(true);
    syncPublicVideoTimeline();
  }
}

function togglePause(): void {
  sendControl({ type: paused ? 'resume' : 'pause' });
}

function adjustConfig(patch: Partial<FrameConfig>): void {
  sendControl({ type: 'publicConfig', patch });
}

/** Apply a remote press before the round trip so the next press uses the visible view. */
function applyRemoteView(view: ManualFraming, repeat: boolean): void {
  if (!receivedConfigEvent || socket?.readyState !== WebSocket.OPEN) return;
  if (repeat && view.zoom === config.zoom && view.panX === config.panX && view.panY === config.panY) return;
  pendingFraming.record(view, performance.now());
  config = { ...config, ...view };
  adjustConfig(view);
  syncPublicControls();
  rerender().catch((err) => console.error(err));
}

function remoteStep(value: number, delta: number, min: number, max: number): number {
  return clampN(Math.round((value + delta) * 1000) / 1000, min, max);
}

function zoomFromRemote(delta: number, repeat: boolean): void {
  const zoom = remoteStep(config.zoom, delta * REMOTE_ZOOM_STEP, MIN_ZOOM, MAX_ZOOM);
  const level = zoomKeyText(config.zoom, zoom, MIN_ZOOM, MAX_ZOOM);
  const reset = zoom <= MIN_ZOOM + 0.001;
  applyRemoteView(reset ? { zoom: MIN_ZOOM, panX: 0, panY: 0 } : { zoom, panX: config.panX, panY: config.panY }, repeat);
  if (reset) setRemotePanMode(false);
  showZoomBadge(level.includes('·') ? level : framingBadge(zoom, false, chromecastBrowser));
}

function setZoom(zoom: number): void {
  const z = clampN(zoom, MIN_ZOOM, MAX_ZOOM);
  if (z <= MIN_ZOOM + 0.001) setRemotePanMode(false);
  // Answer every zoom press on screen at once, including at 100% or 300%, where nothing changes.
  const text = zoomKeyText(clampN(config.zoom, MIN_ZOOM, MAX_ZOOM), z <= MIN_ZOOM + 0.001 ? MIN_ZOOM : z, MIN_ZOOM, MAX_ZOOM);
  showZoomBadge(text.includes('·') ? text : framingBadge(z, remotePanMode, chromecastBrowser));
  applyRemoteView(z <= MIN_ZOOM + 0.001 ? { zoom: MIN_ZOOM, panX: 0, panY: 0 }
    : { zoom: z, panX: config.panX, panY: config.panY }, false);
}

function setPan(panX: number, panY: number): void {
  applyRemoteView({
    zoom: config.zoom,
    panX: clampN(panX, -1, 1),
    panY: clampN(panY, -1, 1),
  }, false);
}

function resetZoomPan(): void {
  setRemotePanMode(false);
  applyRemoteView({ zoom: MIN_ZOOM, panX: 0, panY: 0 }, false);
}

/**
 * Touch gestures on the media itself: double-tap zooms 2× centered on the tap (double-tap
 * again resets), dragging while zoomed pans. Pan broadcasts are throttled (leading +
 * trailing) so a drag doesn't flood the WebSocket/config store with per-frame patches.
 */
function wireMediaGestures(): void {
  const app = document.getElementById('app');
  if (!app) return;
  const PAN_SEND_MS = 120;
  let lastPanSend = 0;
  let panTrailing: ReturnType<typeof setTimeout> | undefined;
  const sendZoomPan = (zoom: number, panX: number, panY: number): void => {
    applyRemoteView({
      zoom: clampN(zoom, MIN_ZOOM, MAX_ZOOM),
      panX: clampN(panX, -1, 1),
      panY: clampN(panY, -1, 1),
    }, false);
  };
  attachMediaGestures(app as HTMLElement, {
    navigate: direction => {
      if (liveCastActive || (publicControls && !publicControls.hidden)) return;
      if (direction === 1) goNext();
      else goPrevious();
    },
    getZoom: () => config.zoom,
    getPan: () => ({ panX: config.panX, panY: config.panY }),
    setZoomPan: (zoom, panX, panY) => {
      const now = performance.now();
      clearTimeout(panTrailing);
      if (now - lastPanSend >= PAN_SEND_MS) {
        lastPanSend = now;
        sendZoomPan(zoom, panX, panY);
      } else {
        panTrailing = setTimeout(() => {
          lastPanSend = performance.now();
          sendZoomPan(zoom, panX, panY);
        }, PAN_SEND_MS - (now - lastPanSend));
      }
    },
    resetZoomPan: () => { clearTimeout(panTrailing); resetZoomPan(); },
  });
}

function getElementByIds<T extends HTMLElement>(...ids: string[]): T | null {
  for (const id of ids) {
    const element = document.getElementById(id) as T | null;
    if (element) return element;
  }
  return null;
}

type PublicConfigKey =
  | 'screenRotation'
  | 'screenFlipHorizontal'
  | 'screenFlipVertical'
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
  | 'showQr';

const NUMERIC_PUBLIC_CONFIG_KEYS = new Set<PublicConfigKey>(['screenRotation', 'photoPeriod', 'transitionPeriod', 'zoom', 'panX', 'panY']);
const BOOLEAN_PUBLIC_CONFIG_KEYS = new Set<PublicConfigKey>(['screenFlipHorizontal', 'screenFlipVertical', 'smartFraming', 'showQr']);

const controlsToggle = getElementByIds<HTMLButtonElement>('public-controls-toggle', 'controls-toggle');
const publicControlsRoot = document.getElementById('public-controls') as HTMLElement | null;
const publicSettingsRoot = document.getElementById('public-settings') as HTMLElement | null;
const publicControls = getElementByIds<HTMLElement>('public-control-panel', 'public-controls');
const bottomController = document.getElementById('public-bottom-controller') as HTMLElement | null;
const publicVideoTimeline = document.getElementById('public-video-timeline') as HTMLElement | null;
const publicVideoSeek = document.getElementById('public-video-seek') as HTMLInputElement | null;
const publicVideoCurrent = document.getElementById('public-video-current') as HTMLElement | null;
const publicVideoDuration = document.getElementById('public-video-duration') as HTMLElement | null;
const zoomPanSection = document.getElementById('public-zoom-pan-section') as HTMLElement | null;
const zoomPanToggle = document.getElementById('public-zoom-pan-toggle') as HTMLButtonElement | null;
const ZOOM_PAN_COLLAPSE_STORAGE_KEY = '4kframe.publicControls.zoomPanOpen';
// Vertical arrows work on every player. Only media-skip aliases need the
// Samsung profile. A direct player URL also provides a deterministic fallback
// if a TV browser masks its identity and sends ordinary desktop media keys.
const forceSamsungRemote = new URLSearchParams(window.location.search).get('remote') === 'samsung';
// A Samsung remote used over HDMI can reach the Browser app on a Chromecast.
// That WebView receives media button events, without Tizen or a Cast receiver.
const chromecastBrowser = (ringCursor || /\bChromecast\b/i.test(navigator.userAgent)) && !isCastReceiver();
let padMode = new URLSearchParams(window.location.search).get('pad');
const PAD_STORAGE_KEY = '4kframe.remotePad.pinned';
let keepPadOpen = padMode === 'always';
if (chromecastBrowser && !keepPadOpen) {
  try { keepPadOpen = localStorage.getItem(PAD_STORAGE_KEY) === '1'; } catch { /* Storage may be disabled. */ }
}
const TV_PAD_MS = 7600;
const remotePreferences = createRemotePreferences(style => {
  padMode = null;
  if (style !== 'wheel') {
    keepPadOpen = false;
    remotePad.setPinned(false);
    try { localStorage.removeItem(PAD_STORAGE_KEY); } catch { /* Use the local choice. */ }
  }
});
let samsungRemoteDetected = forceSamsungRemote || isSamsungTv(navigator.userAgent);
let tvRemoteDetected = samsungRemoteDetected || chromecastBrowser;
let controlTimeouts = controlIdleTimeouts(samsungRemoteDetected ? 'Tizen' : navigator.userAgent);
const remotePointerGuard = new RemotePointerGuard();
let pendingPointerReveal: ReturnType<typeof window.setTimeout> | undefined;
// Focus alone is not proof the user wants the remote menu: Samsung can
// spatially focus a control while switching media. Return explicitly opts in.
let keyboardControlsActive = false;
let controlDimTimer: ReturnType<typeof window.setTimeout> | undefined;
let controlHideTimer: ReturnType<typeof window.setTimeout> | undefined;
let publicTimelineScrubbing = false;

const QUICK_ACTIONS = [
  'fill-cover',
  'fill-contain',
  'smart-crop',
  'zoom-in',
  'zoom-out',
  'reset-view',
  'pan-up',
  'pan-down',
  'pan-left',
  'pan-right',
] as const;

type QuickAction = typeof QUICK_ACTIONS[number];

function isQuickAction(action: string | undefined): action is QuickAction {
  return QUICK_ACTIONS.includes(action as QuickAction);
}

function isPublicControlTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('#public-controls, #public-control-panel, #public-controls-toggle, #controls-toggle'));
}

function clearControlIdleTimers(): void {
  window.clearTimeout(controlDimTimer);
  window.clearTimeout(controlHideTimer);
  controlDimTimer = undefined;
  controlHideTimer = undefined;
}

function cancelPendingPointerReveal(): void {
  window.clearTimeout(pendingPointerReveal);
  pendingPointerReveal = undefined;
}

function showBottomController(): void {
  remotePad.hide();
  cancelPendingPointerReveal();
  app.classList.add('controls-visible');
  bottomController?.classList.remove('is-hidden', 'is-dim');
  controlsToggle?.classList.remove('is-hidden');
  for (const element of [bottomController, controlsToggle]) {
    element?.removeAttribute('inert');
    element?.removeAttribute('aria-hidden');
  }
}

/** Return to a clean, full-screen display and remove stale remote focus. */
function hidePlayerControls(): void {
  cancelPendingPointerReveal();
  app.classList.remove('controls-visible');
  publicControlsRoot?.classList.remove('remote-focused');
  keyboardControlsActive = false;
  bottomController?.classList.add('is-hidden');
  controlsToggle?.classList.add('is-hidden');
  publicTimelineScrubbing = false;
  for (const element of [bottomController, controlsToggle]) {
    element?.setAttribute('inert', '');
    element?.setAttribute('aria-hidden', 'true');
  }
  if (publicControls && !publicControls.hidden) setControlsOpen(false, false);
  if (isPublicControlTarget(document.activeElement)) {
    (document.activeElement as HTMLElement | null)?.blur?.();
  }
  // Clear after blurring so a focusout handler cannot leave a new timer behind.
  clearControlIdleTimers();
  if (keepPadOpen && !remotePad.visible) {
    remotePad.show();
    syncRemotePad();
  }
}

function scheduleControlIdle(): void {
  if (!bottomController) return;
  clearControlIdleTimers();
  if (playerActions.open || (publicControls && !publicControls.hidden) || publicTimelineScrubbing) return;
  const seconds = remotePreferences.settings.seconds;
  const focused = keyboardControlsActive && tvRemoteDetected;
  const hideMs = seconds ? seconds * 1000 : focused ? 15000 : controlTimeouts.hideMs;
  const dimMs = seconds || focused ? hideMs - 1500 : controlTimeouts.dimMs;
  controlDimTimer = window.setTimeout(() => {
    bottomController.classList.add('is-dim');
  }, dimMs);
  controlHideTimer = window.setTimeout(hidePlayerControls, hideMs);
}

function registerPublicControlActivity(): void {
  showBottomController();
  scheduleControlIdle();
}

/** Only deliberate pointer/touch or control-menu interaction can reveal controls. */
function registerAmbientControlActivity(input: ControlInput): void {
  if (input !== 'remote' && !remotePointerGuard.allowsPointer(performance.now())) return;
  if (input === 'focus' && !bottomControllerVisible()) return;
  if (ringCursor && !bottomControllerVisible() && input !== 'remote') return;
  if (chromecastBrowser && !bottomControllerVisible() && input !== 'remote') {
    showRemotePad();
    return;
  }
  if (shouldRevealPlayerControls(tvRemoteDetected, bottomControllerVisible(), input)) {
    registerPublicControlActivity();
  }
}

function registerPointerMovement(event: MouseEvent): void {
  if (app.classList.contains('cinema') && !bottomControllerVisible()) return;
  if (ringCursor && !bottomControllerVisible()) return;
  // Let a pointer travel across the picture to the wheel without replacing it.
  if (remotePad.visible) {
    cancelPendingPointerReveal();
    return;
  }
  if (!remotePointerGuard.noteMovement(performance.now(), event.clientX, event.clientY)) return;
  if (bottomControllerVisible()) {
    registerAmbientControlActivity('pointer-move');
    return;
  }
  // Defer opening (not closing) so keydown can cancel even if an emulated
  // pointermove arrived just before it. Do not reset this timer on every move.
  if (pendingPointerReveal !== undefined) return;
  pendingPointerReveal = window.setTimeout(() => {
    pendingPointerReveal = undefined;
    registerAmbientControlActivity('pointer-move');
  }, POINTER_REVEAL_DELAY_MS);
}

function noteRemoteInput(event: KeyboardEvent): void {
  // Standard media keys are common on desktop keyboards and other TV platforms.
  // Do not use them to enable the Samsung-specific zoom profile.
  if (!samsungRemoteDetected && isSamsungRemoteSignal(event)) samsungRemoteDetected = true;
  if (!tvRemoteDetected && isTvRemoteSignal(event)) {
    tvRemoteDetected = true;
    // A remote can reveal that a desktop-looking browser is actually a TV.
    controlTimeouts = controlIdleTimeouts('Tizen');
  }
  remotePointerGuard.noteRemote(performance.now());
  cancelPendingPointerReveal();
}

/**
 * Ordered list of on-screen controls a TV remote can land on.
 *
 * Chromecast's browser has no built-in spatial navigation and a remote sends no Tab, so
 * without an explicit roving-focus implementation these controls are literally unreachable
 * from the couch.
 */
function focusableControls(): HTMLElement[] {
  const roots = [bottomController, controlsToggle, publicControls].filter(Boolean) as HTMLElement[];
  const seen = new Set<HTMLElement>();
  const out: HTMLElement[] = [];
  for (const root of roots) {
    if (root.hidden || root.classList.contains('is-hidden')) continue;
    const candidates = root.matches('button, a[href], select, input')
      ? [root]
      : [...root.querySelectorAll<HTMLElement>('button, a[href], select, input, summary, [tabindex]:not([tabindex="-1"])')];
    for (const el of candidates) {
      if (seen.has(el)) continue;
      if (el.closest('[hidden], [inert], [aria-hidden="true"]')) continue;
      if ((el as HTMLButtonElement).disabled) continue;
      if (el.tabIndex < 0) continue;
      if (el.offsetParent === null) continue; // not rendered
      seen.add(el);
      out.push(el);
    }
  }
  return out;
}

function focusControl(control: HTMLElement): void {
  control.focus({ preventScroll: true });
  control.scrollIntoView({ block: 'nearest' });
}

function moveControlFocus(direction: 'left' | 'right' | 'up' | 'down'): boolean {
  const list = focusableControls();
  const current = document.activeElement as HTMLElement;
  let next = adjacentControl(list, current, direction);
  // From the settings button, go straight into its panel. Skip Close and
  // the timeline. Return to the same button from the panel's top row.
  if (publicControls && !publicControls.hidden && controlsToggle) {
    if (direction === 'down' && current === controlsToggle) {
      next = list.find(el => publicControls.contains(el)) ?? next;
    } else if (direction === 'up' && publicControls.contains(current) && !publicControls.contains(next ?? null)) {
      next = controlsToggle;
    }
  }
  if (!next) return false;
  focusControl(next);
  return true;
}

/** Leave the control layer and hand the remote back to slideshow navigation. */
function exitControlFocus(): void {
  keyboardControlsActive = false;
  publicControlsRoot?.classList.remove('remote-focused');
  (document.activeElement as HTMLElement | null)?.blur?.();
  if (bottomControllerVisible()) scheduleControlIdle();
}

function setControlsOpen(open: boolean, revealController = true): void {
  if (!controlsToggle || !publicControls) return;
  publicControls.hidden = !open;
  publicControlsRoot?.classList.toggle('remote-expanded', open);
  controlsToggle.setAttribute('aria-expanded', String(open));
  controlsToggle.title = open ? 'Close settings' : 'Display settings';
  controlsToggle.setAttribute('aria-label', controlsToggle.title);
  if (!open) {
    publicControls.scrollTop = 0;
    remotePreferences.cancel();
  } else if (tvRemoteDetected) {
    keyboardControlsActive = true;
  }
  if (revealController) registerPublicControlActivity();
}

function sharedSettingsConfigPatch(patch: SettingsPatch): Partial<FrameConfig> | null {
  const nextPatch: Partial<FrameConfig> = {};

  for (const [key, value] of Object.entries(patch)) {
    const publicKey = key as PublicConfigKey;
    if (NUMERIC_PUBLIC_CONFIG_KEYS.has(publicKey)) {
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) return null;
      Object.assign(nextPatch, { [publicKey]: parsed });
    } else if (BOOLEAN_PUBLIC_CONFIG_KEYS.has(publicKey)) {
      if (typeof value === 'boolean') {
        Object.assign(nextPatch, { [publicKey]: value });
      } else if (value === 'true' || value === 'false') {
        Object.assign(nextPatch, { [publicKey]: value === 'true' });
      } else {
        return null;
      }
    } else if (['fillMode', 'frameAspect', 'transition', 'motion', 'playbackMediaMode'].includes(publicKey)) {
      Object.assign(nextPatch, { [publicKey]: String(value) });
    }
  }

  return Object.keys(nextPatch).length ? nextPatch : null;
}

function renderPublicSettings(): void {
  if (!publicSettingsRoot) return;

  // Config echoes rebuild the shared markup. Preserve the user's place, including
  // the nested manual adjustments, so the next remote press stays in the menu.
  const fields = 'button, input, summary';
  const focused = Array.from(publicSettingsRoot.querySelectorAll(fields)).findIndex(el => el === document.activeElement);
  const details = Array.from(publicSettingsRoot.querySelectorAll('details'), el => el.open);
  const scrollTop = publicControls?.scrollTop ?? 0;
  const openPanels = new Map<string, boolean>();
  publicSettingsRoot.querySelectorAll<HTMLElement>('.panel[data-panel-id]').forEach((panel) => {
    const id = panel.dataset.panelId;
    if (id) openPanels.set(id, panel.dataset.collapsed !== 'true');
  });

  renderSharedSettings(publicSettingsRoot, {
    getConfig: () => config,
    updateConfig: (patch: SettingsPatch) => {
      const normalizedPatch = sharedSettingsConfigPatch(patch);
      if (normalizedPatch) adjustConfig(normalizedPatch);
    },
  }, {
    panels: SHARED_SETTINGS_PANELS.map(panel => panel.id === 'zoom-pan' ? { ...panel, title: 'Fine adjustments' } : panel),
    isPanelOpen: (id: string) => openPanels.get(id) ?? false,
  });

  publicSettingsRoot.querySelectorAll('details').forEach((el, i) => {
    if (details[i] !== undefined) el.open = details[i];
  });
  if (focused >= 0) publicSettingsRoot.querySelectorAll<HTMLElement>(fields)[focused]?.focus({ preventScroll: true });
  if (publicControls) publicControls.scrollTop = scrollTop;
  publicSettingsRoot.querySelectorAll('button[data-value], button[data-scaling-preset]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.classList.contains('active')));
  });
  publicSettingsRoot.querySelectorAll<HTMLButtonElement>('.panel-toggle').forEach((toggle) => {
    toggle.addEventListener('click', () => {
      const panel = toggle.closest<HTMLElement>('.panel');
      const body = document.getElementById(toggle.getAttribute('aria-controls') ?? '');
      if (!panel || !body) return;
      const open = toggle.getAttribute('aria-expanded') !== 'true';
      panel.dataset.collapsed = open ? 'false' : 'true';
      toggle.setAttribute('aria-expanded', String(open));
      body.setAttribute('aria-hidden', String(!open));
      body.toggleAttribute('inert', !open);
    });
  });
}

function setZoomPanSectionOpen(open: boolean, persist = true): void {
  if (!zoomPanSection || !zoomPanToggle) return;
  const body = document.getElementById(zoomPanToggle.getAttribute('aria-controls') ?? '') as HTMLElement | null;
  zoomPanSection.dataset.collapsed = open ? 'false' : 'true';
  zoomPanToggle.setAttribute('aria-expanded', String(open));
  if (body) {
    body.hidden = !open;
    if (open) body.removeAttribute('aria-hidden');
    else body.setAttribute('aria-hidden', 'true');
    body.toggleAttribute('inert', !open);
  }
  if (persist) {
    try { localStorage.setItem(ZOOM_PAN_COLLAPSE_STORAGE_KEY, String(open)); } catch { /* Storage is optional. */ }
  }
}

function wireZoomPanSection(): void {
  if (!zoomPanToggle) return;
  let storedOpen: string | null = null;
  try { storedOpen = localStorage.getItem(ZOOM_PAN_COLLAPSE_STORAGE_KEY); } catch { /* Storage is optional. */ }
  if (storedOpen === 'true' || storedOpen === 'false') setZoomPanSectionOpen(storedOpen === 'true', false);
  zoomPanToggle.addEventListener('click', () => {
    registerPublicControlActivity();
    setZoomPanSectionOpen(zoomPanToggle.getAttribute('aria-expanded') !== 'true');
  });
}

function applyQuickAction(action: QuickAction): void {
  switch (action) {
    case 'fill-cover':
    case 'fill-contain':
    case 'smart-crop': {
      const preset = action === 'fill-cover' ? 'fill-frame' : action === 'fill-contain' ? 'fit-full-image' : 'smart-cover';
      const patch = sharedSettingsConfigPatch(scalingPresetPatch(preset, config));
      if (patch) adjustConfig(patch);
      break;
    }
    case 'zoom-in':
      setZoom(remoteStep(config.zoom, ZOOM_STEP, MIN_ZOOM, MAX_ZOOM));
      break;
    case 'zoom-out':
      setZoom(remoteStep(config.zoom, -ZOOM_STEP, MIN_ZOOM, MAX_ZOOM));
      break;
    case 'reset-view':
      resetZoomPan();
      break;
    case 'pan-up':
      setPan(config.panX, config.panY - PAN_STEP);
      break;
    case 'pan-down':
      setPan(config.panX, config.panY + PAN_STEP);
      break;
    case 'pan-left':
      setPan(config.panX - PAN_STEP, config.panY);
      break;
    case 'pan-right':
      setPan(config.panX + PAN_STEP, config.panY);
      break;
  }
}

function quickActionDisabled(action: QuickAction, configControlsReady: boolean): boolean {
  if (!configControlsReady) return true;
  switch (action) {
    case 'zoom-in':
      return config.zoom >= MAX_ZOOM - 0.001;
    case 'zoom-out':
      return config.zoom <= MIN_ZOOM + 0.001;
    case 'reset-view':
      return config.zoom <= MIN_ZOOM + 0.001 && Math.abs(config.panX) <= 0.001 && Math.abs(config.panY) <= 0.001;
    case 'pan-up':
      return config.panY <= -1 + 0.001;
    case 'pan-down':
      return config.panY >= 1 - 0.001;
    case 'pan-left':
      return config.panX <= -1 + 0.001;
    case 'pan-right':
      return config.panX >= 1 - 0.001;
    default:
      return false;
  }
}

function quickActionSelected(action: QuickAction): boolean {
  const preset = activeScalingPreset(config);
  switch (action) {
    case 'fill-cover':
      return preset === 'fill-frame';
    case 'fill-contain':
      return preset === 'fit-full-image';
    case 'smart-crop':
      return preset === 'smart-cover';
    default:
      return false;
  }
}

function isQuickActionToggle(action: QuickAction): boolean {
  return action === 'fill-cover' || action === 'fill-contain' || action === 'smart-crop';
}

function quickActionButtons(root: ParentNode): NodeListOf<HTMLButtonElement> {
  return root.querySelectorAll<HTMLButtonElement>('button[data-quick-action]');
}

function syncQuickActions(root: ParentNode): void {
  quickActionButtons(root).forEach((button) => {
    const action = button.dataset.quickAction;
    if (!isQuickAction(action)) return;
    const selected = quickActionSelected(action);
    button.classList.toggle('is-selected', selected);
    if (isQuickActionToggle(action)) button.setAttribute('aria-pressed', String(selected));
  });
}

function wireQuickActions(root: ParentNode): void {
  quickActionButtons(root).forEach((button) => {
    button.addEventListener('click', () => {
      const action = button.dataset.quickAction;
      if (isQuickAction(action)) applyQuickAction(action);
    });
  });
}

function updateQuickActionDisabledStates(root: ParentNode, configControlsReady: boolean): void {
  const buttons = Array.from(quickActionButtons(root));
  const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
  buttons.forEach((button) => {
    const action = button.dataset.quickAction;
    button.disabled = isQuickAction(action) ? quickActionDisabled(action, configControlsReady) : !configControlsReady;
  });
  // At the zoom or pan limits, disabling the active button blurs it.
  // Keep the next direction in the panel instead of skipping the video.
  if (index >= 0 && buttons[index].disabled && publicControls && !publicControls.hidden) {
    const available = buttons.filter(b => !b.disabled && b.offsetParent && !b.closest('[hidden], [inert]'));
    const nearest = available.sort((a, b) =>
      Math.abs(buttons.indexOf(a) - index) - Math.abs(buttons.indexOf(b) - index))[0];
    if (nearest) focusControl(nearest);
    else controlsToggle?.focus({ preventScroll: true });
  }
}


function formatVideoTime(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const rounded = Math.floor(safe);
  const hours = Math.floor(rounded / 3600);
  const minutes = Math.floor((rounded % 3600) / 60);
  const secs = rounded % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${minutes}:${String(secs).padStart(2, '0')}`;
}

function syncPublicVideoTimeline(): void {
  const duration = Number(video.duration);
  const active = showingVideo
    && lastVideoItem !== null
    && video.readyState >= 1
    && Number.isFinite(duration)
    && duration > 0;

  publicVideoTimeline?.classList.toggle('hidden', !active);
  if (!active && publicTimelineScrubbing) {
    publicTimelineScrubbing = false;
    if (bottomControllerVisible()) scheduleControlIdle();
  }
  if (!active || !publicVideoSeek) return;

  const current = Math.min(duration, Math.max(0, Number.isFinite(video.currentTime) ? video.currentTime : 0));
  if (!publicTimelineScrubbing) publicVideoSeek.value = String(Math.round((current / duration) * 1000));
  const previewCurrent = publicTimelineScrubbing
    ? (Number(publicVideoSeek.value) / 1000) * duration
    : current;

  if (publicVideoCurrent) publicVideoCurrent.textContent = formatVideoTime(previewCurrent);
  if (publicVideoDuration) publicVideoDuration.textContent = formatVideoTime(duration);
  publicVideoSeek.style.setProperty('--played', (Number(publicVideoSeek.value) / 10) + '%');
  publicVideoSeek.setAttribute(
    'aria-valuetext',
    `${formatVideoTime(previewCurrent)} of ${formatVideoTime(duration)}`,
  );
}

function syncPublicControls(): void {
  playerActions.sync();
  playbackPanel.sync();
  const zoom = document.getElementById('public-zoom-level');
  const mode = document.getElementById('public-media-mode');
  if (zoom) zoom.textContent = Math.round(config.zoom * 100) + '%';
  if (mode) {
    mode.textContent = config.playbackMediaMode === 'photos' ? 'Photos' : config.playbackMediaMode === 'videos' ? 'Videos' : 'All media';
  }
  for (const label of [mode, zoom]) {
    const button = label?.closest('button');
    if (button) button.setAttribute('aria-label', button.title + ', ' + label?.textContent);
  }
  publicControlsRoot?.querySelectorAll<HTMLButtonElement>('[data-control="play-pause"], #control-pause').forEach((button) => {
    button.title = paused ? 'Resume slideshow' : 'Pause slideshow';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(paused));
    button.dataset.label = paused ? 'Play' : 'Pause';
  });
  publicControlsRoot?.querySelectorAll<HTMLButtonElement>('[data-control="repeat"]').forEach((button) => {
    button.setAttribute('aria-pressed', String(holding));
    button.title = holding ? 'Stop repeating current item' : 'Repeat current item';
    button.setAttribute('aria-label', button.title);
    button.dataset.label = holding ? 'Repeat on' : 'Repeat';
  });

  // The shared settings panel renders its own controls and wires them via
  // wireSharedSettings(); it emits `data-range-key`, never `data-config-key`, so there is
  // nothing here to sync by hand. Values re-sync when renderPublicSettings() re-renders.
  syncPublicVideoTimeline();
  if (publicControls) syncQuickActions(publicControls);
}

function wireFullscreen(): void {
  const button = document.getElementById('public-fullscreen');
  if (!button || !document.fullscreenEnabled) return;
  const sync = () => {
    button.title = document.fullscreenElement ? 'Exit fullscreen' : 'Enter fullscreen';
    button.setAttribute('aria-label', button.title);
    button.setAttribute('aria-pressed', String(Boolean(document.fullscreenElement)));
  };
  button.hidden = false;
  sync();
  document.addEventListener('fullscreenchange', sync);
  button.addEventListener('click', async () => {
    registerPublicControlActivity();
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await document.documentElement.requestFullscreen();
    } catch {
      // Some embedded TV browsers advertise the API but deny the request.
      button.hidden = !document.fullscreenElement;
      controlsToggle?.focus({ preventScroll: true });
    }
  });
}

function wirePublicControls(): void {
  if (!publicControlsRoot) return;

  wireFullscreen();
  controlsToggle?.addEventListener('click', () => {
    setControlsOpen(publicControls?.hidden ?? true);
  });
  wireZoomPanSection();
  document.getElementById('public-remote-close')?.addEventListener('click', hidePlayerControls);
  publicControlsRoot.querySelectorAll<HTMLButtonElement>('[data-remote-section]').forEach((button) => {
    button.addEventListener('click', () => {
      setControlsOpen(true);
      const section = button.dataset.remoteSection;
      let target: HTMLElement | null | undefined;
      if (section === 'zoom') {
        setZoomPanSectionOpen(true);
        target = zoomPanToggle;
      } else if (section === 'media') {
        target = publicSettingsRoot?.querySelector<HTMLElement>('[data-panel-id="playback-media"] .panel-toggle');
      } else {
        target = publicSettingsRoot?.querySelector<HTMLElement>('.panel-toggle');
      }
      if (target instanceof HTMLButtonElement && target.getAttribute('aria-expanded') === 'false') target.click();
      target?.focus({ preventScroll: true });
      target?.scrollIntoView({ block: 'start' });
    });
  });
  publicControlsRoot.querySelectorAll<HTMLButtonElement>('[data-control="repeat"]').forEach((button) => {
    button.addEventListener('click', () => {
      registerPublicControlActivity();
      sendControl({ type: 'hold', holding: !holding });
    });
  });

  publicControlsRoot.querySelectorAll<HTMLButtonElement>('[data-control="previous"], #control-previous').forEach((button) => {
    button.addEventListener('click', () => {
      registerPublicControlActivity();
      goPrevious();
    });
  });
  publicControlsRoot.querySelectorAll<HTMLButtonElement>('[data-control="next"], #control-next').forEach((button) => {
    button.addEventListener('click', () => {
      registerPublicControlActivity();
      goNext();
    });
  });
  publicControlsRoot.querySelectorAll<HTMLButtonElement>('[data-control="play-pause"], #control-pause').forEach((button) => {
    button.addEventListener('click', () => {
      registerPublicControlActivity();
      togglePause();
    });
  });

  if (publicControls) {
    wireQuickActions(publicControls);
  }

  for (const [id, direction] of [['public-video-back', -1], ['public-video-forward', 1]] as const) {
    document.getElementById(id)?.addEventListener('click', () => {
      registerPublicControlActivity();
      seekVideoStep(direction);
    });
  }
  publicVideoSeek?.addEventListener('pointerdown', () => {
    publicTimelineScrubbing = true;
    clearControlIdleTimers();
  });
  publicVideoSeek?.addEventListener('input', () => {
    publicTimelineScrubbing = true;
    registerPublicControlActivity();
    syncPublicVideoTimeline();
  });
  const finishScrubbing = () => {
    publicTimelineScrubbing = false;
    syncPublicVideoTimeline();
    if (bottomControllerVisible()) scheduleControlIdle();
  };
  publicVideoSeek?.addEventListener('change', () => {
    const duration = Number(video.duration);
    if (showingVideo && Number.isFinite(duration) && duration > 0) {
      const desired = (Number(publicVideoSeek.value) / 1000) * duration;
      video.currentTime = Math.min(duration, Math.max(0, desired));
      reportVideoPlayback(true);
    }
    finishScrubbing();
  });
  publicVideoSeek?.addEventListener('pointercancel', finishScrubbing);
  publicVideoSeek?.addEventListener('blur', finishScrubbing);
  // A press released on the same value generates no change event.
  window.addEventListener('pointerup', () => {
    if (publicTimelineScrubbing) window.setTimeout(finishScrubbing, 0);
  });
  for (const eventName of ['loadedmetadata', 'durationchange', 'timeupdate', 'seeking', 'seeked', 'ended'] as const) {
    video.addEventListener(eventName, syncPublicVideoTimeline);
  }

  // Selects/ranges/groups inside the shared settings panel are wired by
  // wireSharedSettings() (called from renderSharedSettings), so they need no wiring here.

  window.addEventListener('pointermove', registerPointerMovement, { passive: true });
  // Some Samsung browsers emit only mousemove even when PointerEvent exists.
  // The guard deduplicates the pair and filters stationary events.
  window.addEventListener('mousemove', registerPointerMovement, { passive: true });
  const pointerPressed = (e: MouseEvent, touch = false): void => {
    if (remotePad.contains(e.target)) return;
    if (!remotePointerGuard.allowsPointer(performance.now())) return;
    // Desktop mouse users can still use keyboard controls after clicking one.
    if (!tvRemoteDetected && bottomControllerVisible() && isPublicControlTarget(e.target)) {
      keyboardControlsActive = true;
    }
    registerAmbientControlActivity(touch ? 'touch' : 'pointer');
  };
  window.addEventListener('pointerdown', (e) => {
    pointerPressed(e, e.pointerType === 'touch' || e.pointerType === 'pen');
  }, { passive: true });
  if (typeof PointerEvent === 'undefined') {
    document.addEventListener('mousedown', (e) => pointerPressed(e), { passive: true });
  }
  window.addEventListener('touchstart', (e) => {
    if (!remotePad.contains(e.target)) registerAmbientControlActivity('touch');
  }, { passive: true });
  window.addEventListener('focusin', (e) => {
    if (isPublicControlTarget(e.target) && bottomControllerVisible()) registerAmbientControlActivity('focus');
  });
  window.addEventListener('focusout', (e) => {
    if (isPublicControlTarget(e.target) && bottomControllerVisible()) scheduleControlIdle();
  });
  // Prevent a synthesized activation after a playback key from waking the
  // just-dismissed controls. Explicit menu keyboard activation is still native.
  window.addEventListener('click', (e) => {
    if (keyboardControlsActive || playerActions.open) return;
    const guarded = !remotePointerGuard.allowsPointer(performance.now());
    // Slow TVs can deliver an extra activation even after the pointer guard
    // expires. The dock is inert behind the wheel. OK is handled on keydown.
    const repeatedKey = e.detail === 0 && e.target instanceof Element && e.target.closest('[data-pad-key].active');
    if ((isPublicControlTarget(e.target) && (guarded || remotePad.visible))
        || (remotePad.contains(e.target) && (guarded || repeatedKey))) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, { capture: true });
  // Tab is an explicit request for keyboard access, not playback navigation.
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      keyboardControlsActive = true;
      registerPublicControlActivity();
    }
  }, { capture: true });

  setControlsOpen(false, false);
  hidePlayerControls();
  // Optional explicit open command for devices where the browser intercepts Return.
  if (new URLSearchParams(window.location.search).get('controls') === '1') registerPublicControlActivity();
  syncPublicControls();
}

/**
 * Whether the bottom control bar is currently on screen.
 *
 * It auto-hides after the device's idle timeout. Return can reopen the hidden
 * remote independently of browser identification.
 */
function bottomControllerVisible(): boolean {
  return Boolean(bottomController) && !bottomController!.classList.contains('is-hidden');
}

/** A Cast receiver has nowhere to go Back to: the key would tear the whole app down. */
function isCastReceiver(): boolean {
  return Boolean(window.cast?.framework) || /\bCrKey\b/.test(navigator.userAgent);
}

const remotePad = createRemotePad(app, key => {
  runPlayerAction(key === 'ok' ? 'select' : key, false, chromecastBrowser && !remotePanMode, showRemotePad);
});
if (ringCursor) remotePad.ignorePointer();
if (chromecastBrowser && !ringCursor) {
  remotePad.addPinControl(keepPadOpen, pinned => {
    keepPadOpen = pinned;
    try { localStorage.setItem(PAD_STORAGE_KEY, pinned ? '1' : '0'); } catch { /* Keep the in-memory choice. */ }
    showRemotePad();
  });
}

function syncRemotePad(): void {
  remotePad.sync(config.zoom > 1.001 && !chromecastBrowser, remotePanMode, paused);
}

function showRemotePad(key?: PadKey, timeout = remotePreferences.settings.seconds * 1000 || (chromecastBrowser ? TV_PAD_MS : 3500)): void {
  hidePlayerControls();
  remotePad.show(key, keepPadOpen ? 0 : timeout);
  syncRemotePad();
}

// The compact playback bar is passive until Return gives it focus. An
// explicitly selected wheel or the virtual cursor keeps its own feedback.
function useCompactRemote(): boolean {
  if (keepPadOpen || padMode === '1') return false;
  const { style } = remotePreferences.settings;
  return style === 'auto' ? chromecastBrowser && !ringCursor : style === 'compact';
}

let feedbackTimer: number | undefined;
function showPlaybackControls(key: PadKey): void {
  if (!useCompactRemote()) return showRemotePad(key);
  if (publicControls && !publicControls.hidden) setControlsOpen(false, false);
  if (keyboardControlsActive || isPublicControlTarget(document.activeElement)) exitControlFocus();
  registerPublicControlActivity();
  const action = key === 'left' ? 'previous' : key === 'right' ? 'next' : key === 'ok' ? 'play-pause' : null;
  bottomController?.querySelector('.remote-pressed')?.classList.remove('remote-pressed');
  window.clearTimeout(feedbackTimer);
  if (action && !remotePanMode) {
    const button = document.getElementById('public-bottom-' + action);
    button?.classList.add('remote-pressed');
    feedbackTimer = window.setTimeout(() => button?.classList.remove('remote-pressed'), 400);
  }
}

const deliveries = new RemoteDeliveries();
const centre = centreGesture(
  () => runPlayerAction('play-pause', false, true),
  () => {
    if (config.zoom > 1.001 && !keyboardControlsActive) {
      setRemotePanMode(true);
      showPlaybackControls('ok');
    }
  },
);

function cancelRemoteGesture(): void {
  centre.cancel();
  deliveries.cancelCentre();
}

// Keep Up and Down available to move between controls, even on a slider.
function adjustFocusedRange(direction: string | undefined): boolean {
  const range = document.activeElement;
  if (!(range instanceof HTMLInputElement) || range.type !== 'range' || !isPublicControlTarget(range)
      || (direction !== 'left' && direction !== 'right')) return false;
  const steps = range === publicVideoSeek ? 10 : 1;
  if (direction === 'left') range.stepDown(steps);
  else range.stepUp(steps);
  range.dispatchEvent(new Event('input', { bubbles: true }));
  range.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

// Chromecast reports the ring as media buttons even when a menu has focus.
function navigateRemoteMenu(action: RemoteAction, repeat = false): void {
  const button = buttonFor(action);
  publicControlsRoot?.classList.add('remote-focused');
  if (!isPublicControlTarget(document.activeElement)) {
    controlsToggle?.focus({ preventScroll: true });
    return;
  }
  if (button === 'centre') {
    if (!repeat && document.activeElement instanceof HTMLElement) document.activeElement.click();
  } else if (button && !adjustFocusedRange(button)) {
    if (!moveControlFocus(button) && button === 'up') hidePlayerControls();
  }
  if (bottomControllerVisible()) scheduleControlIdle();
}

function wireRemote(): void {
  window.addEventListener('blur', cancelRemoteGesture);
  document.addEventListener('visibilitychange', cancelRemoteGesture);

  const menuActive = () => bottomControllerVisible() && keyboardControlsActive
    && (isPublicControlTarget(document.activeElement) || publicControls?.hidden === false);
  // Media Session can be the only notification when the host consumes the
  // key. Use the same navigation path for the corresponding ring directions.
  if ((chromecastBrowser || (samsungRemoteDetected && !mediaKeyDpad)) && navigator.mediaSession?.setActionHandler) {
    const handlers: Partial<Record<MediaSessionAction, RemoteAction>> = { play: 'play', pause: 'pause' };
    if (chromecastBrowser) Object.assign(handlers, ringMediaActions);
    for (const name of Object.keys(handlers) as MediaSessionAction[]) {
      const action = handlers[name]!;
      try {
        navigator.mediaSession.setActionHandler(name, () => {
          if (chromecastBrowser && document.hidden) return;
          if (remotePreferences.receive(action, 'Media Session · ' + name)) return;
          if (centre.active && (action === 'pause' || action === 'play')) return;
          if (deliveries.duplicate(action, 'session')) return;
          if (playerActions.open) {
            if (chromecastBrowser) playerActions.navigate(action);
            return;
          }
          centre.cancel();
          remotePointerGuard.noteRemote(performance.now());
          const binding = !remotePanMode && !menuActive() && remotePreferences.assignment(action);
          if (chromecastBrowser && menuActive()) {
            navigateRemoteMenu(action);
          } else if (binding) {
            runPlayerAction(binding, false, binding === 'play-pause' || binding === 'select');
          } else if (chromecastBrowser) {
            if (action === 'pause' || action === 'play') {
              if (remotePanMode) runPlayerAction('select');
              else if (config.zoom > 1.001) deliveries.deferCentre(() => runPlayerAction(action));
              else runPlayerAction(action);
            } else runPlayerAction(action);
          } else {
            const change = action === 'pause' ? !paused : paused;
            runPlayerAction(change ? 'play-pause' : action, false, true);
          }
        });
      } catch { /* Some TV browsers support only a subset of these actions. */ }
    }
  }
  const isPlayerKey = (e: KeyboardEvent) => remoteAction(e) || isTvRemoteSignal(e)
    || (mediaKeyDpad && (e.keyCode === 227 || e.keyCode === 228));
  const pressed = new Set<RemoteAction>();
  window.addEventListener('keyup', (e) => {
    if (isPlayerKey(e)) noteRemoteInput(e);
    if (!chromecastBrowser) return;
    const raw = playerRemoteAction(e, samsungRemoteDetected, false, mediaKeyDpad);
    const assigned = remotePreferences.assignment(raw, e);
    const action = raw ?? assigned;
    const matched = action && pressed.delete(action);
    if (matched) {
      deliveries.release(action);
      if (action === 'play-pause' || action === 'select' || assigned === 'select') centre.end();
      return;
    }
    if (document.hidden || remotePreferences.receive(raw, (e.key || e.code || 'Key') + ' · ' + e.keyCode, e)) return;
    const binding = !remotePanMode && !menuActive() && assigned;
    if (!action || (!raw && !binding)) return;
    // Certain WebViews deliver only the release. Never repeat a keydown,
    // or turn a release from the settings menu into a playback command.
    if (playerActions.open || keyboardControlsActive || isPublicControlTarget(e.target)
        || (!binding && !['zoom-in', 'zoom-out', 'left', 'right', 'seek-forward', 'seek-back', 'play-pause', 'select'].includes(action))) return;
    if (deliveries.duplicate(action, 'key')) return;
    const centreKey = action === 'play-pause' || action === 'select';
    runPlayerAction(binding || action, false, binding ? binding === 'play-pause' || binding === 'select' : centreKey && !remotePanMode);
  }, { capture: true });
  window.addEventListener('keydown', (e) => {
    // Capture before the browser's spatial navigation/default button activation.
    // This must work even if a Samsung browser reports a generic desktop UA.
    if (chromecastBrowser && document.hidden) return;
    if (isPlayerKey(e)) noteRemoteInput(e);
    const target = e.target instanceof Element ? e.target : document.activeElement;
    const inControls = menuActive() || (bottomControllerVisible() && keyboardControlsActive && isPublicControlTarget(target));
    const raw = playerRemoteAction(e, samsungRemoteDetected, inControls, mediaKeyDpad);
    if (playerActions.open) {
      if (!raw && e.key !== 'Tab') return;
      e.preventDefault();
      // Dedicated transport keys must never confirm deletion. Only the
      // Chromecast ring sends its centre button as a media command.
      if (raw && raw !== 'select' && buttonFor(raw) === 'centre' && !chromecastBrowser) return;
      if (chromecastBrowser && raw) {
        pressed.add(playerRemoteAction(e, samsungRemoteDetected, false, mediaKeyDpad) ?? raw);
        if (!e.repeat && deliveries.duplicate(raw, 'key')) return;
      }
      playerActions.navigate(e.key === 'Tab' ? (e.shiftKey ? 'shift-tab' : 'tab') : raw, e.repeat);
      return;
    }
    if (remotePreferences.receive(raw, (e.key || e.code || 'Key') + ' · ' + e.keyCode, e)) {
      e.preventDefault();
      return;
    }
    const binding = !inControls && !remotePanMode && remotePreferences.assignment(raw, e);
    const action = raw ?? binding;
    if (!action) return;
    noteRemoteKey(e, action);
    if (chromecastBrowser) {
      const release = playerRemoteAction(e, samsungRemoteDetected, false, mediaKeyDpad);
      pressed.add(release ?? action);
      if (!e.repeat) centre.cancel();
      if (action === 'back') deliveries.flushCentre();
      if (inControls && e.keyCode !== 10252 && buttonFor(action)) {
        // Pair both ordinary D-pad keys and media aliases before focus moves
        // or the browser activates the selected control on Enter.
        if (!e.repeat && deliveries.duplicate(action, 'key')) {
          e.preventDefault();
          return;
        }
        const nativeSelect = action === 'select' && ['Enter', ' ', 'Space', 'Spacebar'].includes(e.key);
        if (!nativeSelect) {
          e.preventDefault();
          navigateRemoteMenu(action, e.repeat);
          return;
        }
      }
    }

    if (action === 'back' && remotePanMode && !inControls) {
      e.preventDefault();
      if (!e.repeat) {
        setRemotePanMode(false);
        if (!keepPadOpen) remotePad.hide();
      }
      return;
    }

    // Return deliberately enters the remote menu, even if the pointer happened
    // to reveal it already. Escape is the equivalent keyboard shortcut. Do not
    // intercept ordinary desktop Backspace while the player controls are hidden.
    const explicitBack = tvRemoteDetected || isCastReceiver() || e.key === 'Escape'
      || e.keyCode === 27 || bottomControllerVisible();
    if (action === 'back' && explicitBack && bottomController && publicControls && controlsToggle) {
      e.preventDefault();
      if (e.repeat) return;
      if (!bottomControllerVisible() || !keyboardControlsActive) {
        keyboardControlsActive = true;
        publicControlsRoot?.classList.add('remote-focused');
        setControlsOpen(false);
        controlsToggle.focus({ preventScroll: true });
        if (document.activeElement !== controlsToggle) moveControlFocus('right');
      } else if (!publicControls.hidden) {
        setControlsOpen(false);
        controlsToggle.focus({ preventScroll: true });
      } else {
        hidePlayerControls();
      }
      return;
    }

    // Dedicated transport and zoom buttons always operate the displayed media,
    // regardless of focus. D-pad and Enter operate the menu only after explicit entry.
    const transport = [
      'next', 'previous', 'seek-forward', 'seek-back', 'play-pause', 'play', 'pause', 'stop',
      'zoom-in', 'zoom-out', 'reset-view',
    ].includes(action);

    if (inControls && !transport) {
      if (adjustFocusedRange(action)) {
        e.preventDefault();
        registerAmbientControlActivity('remote');
        return;
      }
      switch (action) {
        case 'right': case 'down': case 'left':
          moveControlFocus(action);
          e.preventDefault();
          registerAmbientControlActivity('remote');
          return;
        case 'up':
          // At the top of the list, Up returns to the slideshow rather than trapping.
          if (!moveControlFocus('up')) {
            exitControlFocus();
            hidePlayerControls();
          } else {
            registerAmbientControlActivity('remote');
          }
          e.preventDefault();
          return;
        case 'back':
          return; // Handled above.
        default:
          registerAmbientControlActivity('remote');
          return; // Enter/Space etc. fall through to native activation
      }
    }

    if (action === 'back') return; // Leave unclaimed desktop Backspace alone.
    e.preventDefault();
    if (!e.repeat && deliveries.duplicate(action, 'key')) return;
    if (binding && binding !== 'select') {
      runPlayerAction(binding, e.repeat, binding === 'play-pause');
      return;
    }
    const space = e.code === 'Space' || e.key === ' ' || e.key === 'Spacebar' || e.key === 'Space' || e.keyCode === 32;
    const centreKey = chromecastBrowser && (binding === 'select' || (!space && e.keyCode !== 10252
      && (action === 'play-pause' || action === 'select')));
    if (centreKey && config.zoom > 1.001 && !remotePanMode) {
      if (!e.repeat) centre.begin();
      return;
    }
    runPlayerAction(binding || action, e.repeat, space || e.keyCode === 10252);
  }, { capture: true });

  if (!bottomControllerVisible()) {
    if (padMode === '1' || keepPadOpen) showRemotePad(undefined, 0);
    else if (ringCursor) showRemotePad();
  }
  if (ringCursor) {
    wireRingCursor(
      () => !document.hidden && !bottomControllerVisible() && remotePointerGuard.allowsPointer(performance.now()),
      runPlayerAction,
      held => runPlayerAction('select', false, !remotePanMode && !held),
    );
  } else if (chromecastBrowser) {
    // The host may consume the media key entirely or operate a virtual mouse.
    // Make the wheel reachable without relying on an Android keydown.
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && !bottomControllerVisible() && !remotePad.visible && !useCompactRemote()) showRemotePad();
    });
    window.addEventListener('click', (e) => {
      if (!bottomControllerVisible() && !remotePad.contains(e.target) && !isPublicControlTarget(e.target)
          && remotePointerGuard.allowsPointer(performance.now())) showRemotePad();
    });
  }
}

let lastFrameStep = -Infinity;
let heldDirection: RemoteAction | undefined;
let holdStarted = 0;

/** Keyboard, remote and pointer presses on the pad share one action path. */
function runPlayerAction(action: RemoteAction, repeat = false, playbackOnly = false, feedback = showPlaybackControls): void {
  // Only a dedicated Tizen media key uses the two-press wheel. The ring
  // in Browser controls playback directly, even after the wheel fades.
  if (action === 'play-pause' && samsungRemoteDetected && !mediaKeyDpad && !useCompactRemote()
      && !remotePad.visible && !paused && !remotePanMode) {
    showRemotePad('ok');
    return;
  }
  const framing = playbackOnly ? { kind: 'default' } as const
    : zoomedKeyAction(action, { zoomed: config.zoom > 1.001, panMode: remotePanMode, mediaKeyDpad });
  let step = 1;
  if (framing.kind === 'zoom' || framing.kind === 'pan') {
    const now = performance.now();
    if (!repeat || action !== heldDirection || now - lastFrameStep > 900) {
      heldDirection = action;
      holdStarted = now;
    } else {
      if (now - lastFrameStep < REMOTE_REPEAT_MS) return;
      // Accelerate only repeated directions. A single tap stays precise.
      if (now - holdStarted >= 750) step = 2;
    }
    lastFrameStep = now;
  }
  switch (framing.kind) {
    case 'zoom':
      zoomFromRemote(framing.delta * step, repeat);
      feedback(framing.delta > 0 ? 'up' : 'down');
      return;
    case 'pan':
      applyRemoteView({
        zoom: config.zoom,
        panX: remoteStep(config.panX, framing.dx * PAN_STEP * step, -1, 1),
        panY: remoteStep(config.panY, framing.dy * PAN_STEP * step, -1, 1),
      }, repeat);
      showZoomBadge('Pan ' + Math.round(config.zoom * 100) + '% · X ' + Math.round(config.panX * 100)
        + '% · Y ' + Math.round(config.panY * 100) + '% · OK to finish');
      feedback(framing.dx ? (framing.dx < 0 ? 'left' : 'right') : (framing.dy < 0 ? 'up' : 'down'));
      return;
    case 'toggle-pan':
      if (!repeat) setRemotePanMode(!remotePanMode);
      feedback('ok');
      return;
    case 'seek':
    case 'navigate':
      if (framing.kind === 'seek' && showingVideo) seekVideoStep(framing.direction);
      else if (!repeat) {
        if (framing.direction < 0) goPrevious();
        else goNext();
      }
      feedback(framing.direction < 0 ? 'left' : 'right');
      return;
  }

  switch (action) {
    case 'next': case 'previous':
      if (!repeat) sendControl({ type: action });
      feedback(action === 'next' ? 'right' : 'left');
      return;
    case 'reset-view':
      if (!repeat) resetZoomPan();
      break;
    case 'select': case 'play-pause':
      if (!repeat) togglePause();
      break;
    case 'play':
      if (paused) sendControl({ type: 'resume' });
      break;
    case 'pause': case 'stop':
      if (!paused) sendControl({ type: 'pause' });
      break;
    default:
      return;
  }
  feedback('ok');
}

function setPublicControlDisabled(selector: string, disabled: boolean): void {
  publicControlsRoot?.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>(selector).forEach((control) => {
    control.disabled = disabled;
  });
}

function updateControlStates(): void {
  const connected = socket?.readyState === WebSocket.OPEN;
  const configControlsReady = connected && receivedConfigEvent;
  const pauseControlReady = connected && receivedPausedEvent;

  setPublicControlDisabled('[data-control="previous"], [data-control="next"], #control-previous, #control-next', !connected);
  setPublicControlDisabled('[data-control="play-pause"], #control-pause', !pauseControlReady);
  setPublicControlDisabled('[data-control="repeat"]', !connected || !receivedHoldEvent);
  setPublicControlDisabled('#public-settings button, #public-settings input, #public-settings select', !configControlsReady);
  setPublicControlDisabled('[data-speed], #public-resume', !configControlsReady);
  if (publicControlsRoot) updateQuickActionDisabledStates(publicControlsRoot, configControlsReady);
  syncPublicControls();
}

const displayLogin = document.getElementById('display-login');
const loginLink = document.getElementById('display-login-link') as HTMLAnchorElement | null;

function promptDisplaySignIn(): void {
  if (!displayLogin || !loginLink) return;
  cancelRemoteGesture();
  video.pause();
  liveCastVideo?.pause();
  app.hidden = true;
  displayLogin.hidden = false;
  const keep = new URLSearchParams('display=1');
  const options = new URLSearchParams(location.search);
  for (const key of ['remote', 'pad', 'dpad', 'controls']) {
    if (options.has(key)) keep.set(key, options.get(key)!);
  }
  loginLink.href = '/admin/?' + keep;
  loginLink.focus();
}

// Give the sign-in link priority over playback keys while the session is locked.
for (const type of ['keydown', 'keyup'] as const) {
  window.addEventListener(type, e => {
    if (!displayLogin || displayLogin.hidden) return;
    e.stopImmediatePropagation();
    const action = playerRemoteAction(e, samsungRemoteDetected, false, mediaKeyDpad);
    if (action === 'select' || action === 'play-pause' || e.key === 'Enter') {
      e.preventDefault();
      if (type === 'keydown' && !e.repeat) loginLink?.click();
    }
  }, true);
}

function connect(): void {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const ws = new WebSocket(`${proto}://${location.host}/ws`);
  socket = ws;
  const heartbeat = (): void => {
    if (socket === ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'displayHeartbeat' }));
      // Do not rely only on HTMLMediaElement timeupdate. Some TV browsers throttle it
      // during buffering/system overlays, which used to make the companion seek bar vanish.
      reportVideoPlayback(true);
      reportVisibleMedia();
    }
  };
  ws.onopen = () => {
    window.clearInterval(displayHeartbeatTimer);
    receivedPausedEvent = false;
    receivedHoldEvent = false;
    ws.send(JSON.stringify({ type: 'getPlaybackState' }));
    heartbeat();
    displayHeartbeatTimer = window.setInterval(heartbeat, DISPLAY_HEARTBEAT_MS);
    // Restore the real indicator rather than blanking it — setStatus('') used to wipe the
    // Paused/Loop badge on every reconnect.
    setStatus(statusText());
    updateControlStates();
  };
  ws.onmessage = (ev) => {
    try { handleEvent(JSON.parse(ev.data) as FrameEvent); } catch { /* ignore */ }
  };
  ws.onclose = (event) => {
    window.clearInterval(displayHeartbeatTimer);
    pendingFraming.clear();
    setRemotePanMode(false);
    if (socket === ws) socket = null;
    playerActions.setState();
    syncEmptyFrame();
    if (event?.code === 1008 && displayLogin && loginLink) {
      // A missing/expired sign-in cannot be repaired by an endless socket retry.
      promptDisplaySignIn();
      return;
    }
    setStatus('Reconnecting…');
    // Controls send over this socket, so leaving them enabled while it's down means
    // presses silently do nothing.
    updateControlStates();
    setTimeout(connect, 2000);
  };
  ws.onerror = () => ws.close();
}

// Recompose when the screen changes (cast handoff, rotation, window resize).
let resizeTimer: ReturnType<typeof setTimeout> | undefined;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    applyScreenTransform();
    rerender().catch((err) => console.error(err));
  }, 150);
});
window.addEventListener('orientationchange', () => {
  applyScreenTransform();
  rerender().catch((err) => console.error(err));
});
applyScreenTransform();
renderPublicSettings();
wirePublicControls();
updateControlStates();
wireRemote();
// Samsung withholds the media keys from an app until it asks for them by name; elsewhere
// this does nothing at all.
tizenRegisteredKeys = registerTizenMediaKeys();
if (!ringCursor) wireMediaGestures();
window.addEventListener('pointerdown', unlockTvAudioFromUserGesture, { capture: true, passive: true });
window.addEventListener('touchstart', unlockTvAudioFromUserGesture, { capture: true, passive: true });
window.addEventListener('keydown', unlockTvAudioFromUserGesture, { capture: true });
initCastReceiver(video, message => {
  sendControl(message);
  if (message.type === 'next' || message.type === 'previous') showRemotePad(message.type === 'next' ? 'right' : 'left');
  if (message.type === 'pause' || message.type === 'resume') showRemotePad('ok');
});
initVideoDiagnostics();
connect();
