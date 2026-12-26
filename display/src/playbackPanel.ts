import type { FrameConfig, FrameEvent, MediaItem } from '@4kframe/shared';
import { decodedImageSize } from './compositor.js';
import { PlaybackHistory } from './playbackHistory.js';

interface PanelOptions {
  app: HTMLElement;
  video: HTMLVideoElement;
  current: () => { config: FrameConfig; photos: MediaItem[] | null; clip: MediaItem | null };
  setSpeed: (speed: number) => void;
  seek: (time: number) => void;
  mediaUrl: (file: string) => string;
  formatTime: (time: number) => string;
}

function pixels(width?: number, height?: number): string {
  return width && height ? width + ' × ' + height : 'Unavailable';
}

const CINEMA_KEY = '4kframe.cinema';

/** Extra playback controls live inside settings, leaving the compact remote unchanged. */
export function createPlaybackPanel({ app, video, current, setSpeed, seek, mediaUrl, formatTime }: PanelOptions) {
  const cinema = document.getElementById('public-cinema');
  const speed = document.getElementById('public-speed');
  const speedValue = document.getElementById('public-speed-value');
  const rates = speed?.querySelectorAll<HTMLButtonElement>('button[data-speed]');
  const picture = document.getElementById('public-picture') as HTMLDetailsElement | null;
  const source = document.getElementById('public-source-size');
  const decoded = document.getElementById('public-decoded-size');
  const zoom = document.getElementById('public-picture-zoom');
  const upcoming = document.getElementById('public-up-next');
  const thumb = upcoming?.querySelector('img');
  const kind = upcoming?.querySelector('strong');
  const resume = document.getElementById('public-resume');
  const history = new PlaybackHistory();
  let resumeAt: number | undefined;
  let lastSave = 0;

  function setCinema(active: boolean): void {
    app.classList.toggle('cinema', active);
    cinema?.setAttribute('aria-pressed', String(active));
  }
  try { setCinema(localStorage.getItem(CINEMA_KEY) === '1'); } catch { /* Private browsing. */ }
  cinema?.addEventListener('click', () => {
    const active = !app.classList.contains('cinema');
    setCinema(active);
    try { localStorage.setItem(CINEMA_KEY, active ? '1' : '0'); } catch { /* Session only. */ }
  });
  rates?.forEach(button => button.addEventListener('click', () => setSpeed(Number(button.dataset.speed))));

  function syncPicture(): void {
    if (!picture?.open || !source || !decoded || !zoom) return;
    const { config, clip, photos } = current();
    const items = clip ? [clip] : photos ?? [];
    source.textContent = items.map(item => pixels(
      item.sourceWidth ?? item.upscaleSourceWidth ?? item.width,
      item.sourceHeight ?? item.upscaleSourceHeight ?? item.height,
    )).join(' · ') || '—';
    decoded.textContent = clip ? pixels(video.videoWidth, video.videoHeight) : items.map(item => {
      const size = decodedImageSize(item);
      return pixels(size?.width, size?.height);
    }).join(' · ') || '—';
    zoom.textContent = Math.round(config.zoom * 100) + '%';
  }
  picture?.addEventListener('toggle', syncPicture);
  video.addEventListener('resize', syncPicture);

  function sync(): void {
    const { config, clip } = current();
    if (speed) speed.hidden = !clip;
    if (speedValue) speedValue.textContent = config.videoPlaybackRate + '×';
    rates?.forEach(button => button.setAttribute('aria-pressed', String(Number(button.dataset.speed) === config.videoPlaybackRate)));
    syncPicture();
  }

  function upNext(event: Extract<FrameEvent, { type: 'upNext' }>): void {
    if (!upcoming || !thumb || !kind) return;
    upcoming.hidden = !event.kind;
    kind.textContent = event.kind === 'video' ? 'Video' : 'Photo';
    if (!event.kind || !event.thumb) {
      thumb.removeAttribute('src');
      thumb.hidden = true;
      return;
    }
    const url = mediaUrl(event.thumb);
    if (thumb.getAttribute('src') === url) return;
    thumb.hidden = false;
    thumb.onerror = () => { thumb.hidden = true; };
    thumb.src = url;
  }

  function hideResume(): void {
    resumeAt = undefined;
    if (resume) resume.hidden = true;
  }
  function savePosition(): void {
    const { clip } = current();
    if (!clip || video.readyState < 1 || (resumeAt && video.currentTime < resumeAt)) return;
    history.save(clip.id, video.currentTime, video.duration);
    lastSave = Date.now();
  }
  function leaveClip(): void {
    savePosition();
    hideResume();
  }
  video.addEventListener('loadedmetadata', () => {
    const { clip } = current();
    if (!clip || !resume) return;
    resumeAt = history.position(clip.id, video.duration);
    resume.hidden = !resumeAt;
    if (resumeAt) resume.textContent = 'Resume at ' + formatTime(resumeAt);
    sync();
  });
  video.addEventListener('timeupdate', () => {
    if (resumeAt && video.currentTime >= resumeAt) hideResume();
    if (Date.now() - lastSave >= 10000) savePosition();
  });
  video.addEventListener('pause', savePosition);
  video.addEventListener('ended', savePosition);
  window.addEventListener('pagehide', savePosition);
  resume?.addEventListener('click', () => {
    if (!resumeAt || !current().clip || video.readyState < 1) return;
    seek(resumeAt);
    hideResume();
    document.getElementById('public-bottom-play-pause')?.focus({ preventScroll: true });
  });
  return { sync, leaveClip, upNext };
}
