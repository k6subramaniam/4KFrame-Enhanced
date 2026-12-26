import {
  aspectRatio, faceCenterToPan, fittedPreviewSize, isFavorite, orientedDimensions,
  type FrameConfig, type MediaItem,
} from '@4kframe/shared';
import {
  getPlayback, seekTo, setHold, setPaused, skipNext, skipPrev, thumbUrl, type Playback,
} from './api.js';
import { icon } from './icons.js';
import {
  fetchQueue, jumpInQueue, removeFromQueue, resumeRotation, shuffleQueue, type PlaybackQueue,
} from './queueApi.js';
import type { RemoteFramingState } from './remoteControls.js';
import { toast } from './toast.js';
import './nowPlaying.css';

interface RemoteActions {
  controls(): void;
  find(): void;
  library(): void;
  locate(): void;
  remote(): void;
  sync(): Promise<void>;
  favorite(item: MediaItem): Promise<void>;
  rotate(item: MediaItem): Promise<void>;
  zoom(value: number): void;
}

const PAGE_SIZE = 50;
const STRIP_SIZE = 16;

function title(item: MediaItem): string {
  return item.caption?.trim() || item.originalFilename || item.file;
}

function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const m = Math.floor(total / 60);
  return (m >= 60 ? Math.floor(m / 60) + ':' + String(m % 60).padStart(2, '0') : m)
    + ':' + String(total % 60).padStart(2, '0');
}

// All HTML templates contain only static UI labels and local icons. File names,
// captions and IDs are assigned through DOM properties, never markup.
function key(action: string, label: string, name: string, size = 24, filled = false): string {
  return `<button type="button" data-np="${action}" aria-label="${label}" title="${label}">${icon(name, size, filled)}</button>`;
}

function miniPlayer(): string {
  return `<div class="np-mini">
    <button type="button" class="np-current" data-np="remote" aria-label="Open remote">
      <span class="np-art"></span><span class="np-cut"><small>On TV · Remote</small><strong></strong></span>
    </button>
    ${key('play', 'Play', 'play', 21, true)}
    ${key('next', 'Next', 'skip-forward', 21, true)}
  </div>
  <button type="button" class="np-link np-choose" data-np="library" hidden>Choose media for the TV ${icon('chevron-right', 17)}</button>`;
}

function controls(): string {
  return `<div class="np-row np-transport">
    ${key('shuffle', 'Shuffle', 'shuffle', 25)}
    ${key('previous', 'Previous', 'skip-back', 24, true)}
    ${key('play', 'Play', 'play', 31, true)}
    ${key('next', 'Next', 'skip-forward', 24, true)}
    ${key('repeat', 'Repeat', 'repeat', 25)}
  </div>
  <div class="np-row np-zoom">
    ${key('out', 'Zoom out', 'zoom-out', 22)}
    <input type="range" min="1" max="3" step="0.1" value="1" aria-label="Zoom">
    ${key('in', 'Zoom in', 'zoom-in', 22)}
    <button type="button" data-np="reset" aria-label="Reset zoom" title="Reset zoom">1.0×</button>
    ${key('rotate', 'Rotate right', 'rotate-cw', 22)}
  </div>`;
}

function remoteMarkup(): string {
  return `<div class="np-home">
    <div class="np-row np-heading">
      <h2>Now playing</h2>
      <button type="button" data-np="controls" aria-label="TV controls" title="Duration, pan, audio and TV settings">
        ${icon('monitor', 21)} TV controls ${icon('chevron-down', 16)}
      </button>
    </div>
    <div class="np-playing" hidden>
      <button type="button" class="np-hero" data-np="expand" aria-label="Expand preview">
        <span class="np-frame"></span>${icon('maximize-2', 24)}
      </button>
      <div class="np-row np-info">
        <button type="button" class="np-cut" data-np="locate" aria-label="Find in library">
          <strong></strong><small><span></span> ${icon('external-link', 13)}</small>
        </button>
        ${key('star', 'Add favorite', 'star', 27)}
      </div>
      <div class="np-timeline">
        <div class="np-progress">
          <progress aria-label="Photo progress" max="1" value="0"></progress>
          <input type="range" aria-label="Playback position" min="0" step="0.1" value="0" hidden>
        </div>
        <div class="np-row"><span class="np-time"></span>
          <button type="button" data-np="controls" aria-label="Change duration" title="Duration and playback settings"></button>
        </div>
      </div>
      ${controls()}
    </div>
    <div class="np-empty">${icon('images', 46)}<h3>Ready to play</h3>
      <button type="button" class="np-link" data-np="library">Choose a photo or video ${icon('chevron-right', 17)}</button>
    </div>
    <button type="button" class="np-find" data-np="find">
      ${icon('sliders-horizontal', 29)}<span>Find media<small>Size, date, people</small></span>${icon('chevron-right')}
    </button>
    <div class="np-row np-up-next">
      <h3>Up next</h3>
      <button type="button" data-np="queue" class="np-link">View queue ${icon('chevron-right', 16)}</button>
    </div>
    <div class="np-strip" role="group" aria-label="Up next"></div>
  </div>
  <div class="np-queue" hidden>
    ${miniPlayer()}
    <div class="np-row np-heading">
      ${key('back', 'Back to remote', 'chevron-left')}
      <h2>Queue</h2><span class="np-count"></span>
      <button type="button" data-np="library" class="np-link">${icon('plus', 19)} Add media</button>
    </div>
    <div class="np-row np-list-heading"><h3>Up next</h3>
      <button type="button" data-np="resume" class="np-link">Resume rotation</button>
    </div>
    <div class="np-notice" role="status"></div>
    <div class="np-list"></div>
    <div class="np-row np-pages" hidden>
      ${key('earlier', 'Previous queue page', 'chevron-left')}
      <span></span>${key('later', 'Next queue page', 'chevron-right')}
    </div>
  </div>
  <dialog class="np-expanded" aria-label="Expanded preview">
    <div class="np-row"><strong class="np-cut"></strong>${key('close', 'Close preview', 'x')}</div>
    <div class="np-frame"></div>
    <div role="status" class="np-status"></div>
    ${controls()}
  </dialog>`;
}

function releaseMovie(movie: HTMLVideoElement | null): void {
  if (!movie) return;
  movie.onloadedmetadata = movie.onerror = null;
  movie.pause();
  movie.removeAttribute('src');
  movie.load();
  movie.remove();
}

// Reuse the asset across TV polls, zoom changes and transport commands.
function artwork(host: HTMLElement, item: MediaItem, large = false): void {
  const video = item.kind === 'video';
  const preview = video ? item.poster : item.preview;
  const thumb = item.thumb && (!video || item.poster) ? thumbUrl(item) : '';
  const src = large && preview ? '/photos/' + encodeURIComponent(preview) : thumb;
  const id = item.id + ':' + src;
  if (host.dataset.art === id) return;
  releaseMovie(host.querySelector('video'));
  host.dataset.art = id;
  host.innerHTML = icon(video ? 'film' : 'image', large ? 48 : 24);
  if (!src) return;
  const image = new Image();
  image.alt = '';
  image.decoding = 'async';
  if (!large) image.loading = 'lazy';
  image.onerror = () => {
    if (thumb && image.getAttribute('src') !== thumb) image.src = thumb;
    else image.remove();
  };
  image.src = src;
  host.append(image);
}

// Use the display's own crop math so zoom, pan, rotated media and smart
// framing line up even when the preview is much smaller than the TV.
function framePreview(host: HTMLElement, item: MediaItem, config: Partial<FrameConfig>, state: RemoteFramingState): void {
  const ratio = aspectRatio(config.frameAspect ?? 'auto') ?? 16 / 9;
  const box = { width: ratio, height: 1 };
  const rotation = item.rotation ?? 0;
  const source = orientedDimensions(item.width || 1, item.height || 1, rotation);
  const fit = fittedPreviewSize(source, box, config.fillMode ?? 'cover', state.zoom);
  const auto = String(config.smartFraming) === 'true' && state.zoom === 1 && !state.panX && !state.panY;
  const pan = auto ? faceCenterToPan({
    item, frameWidth: box.width, frameHeight: box.height, fittedWidth: fit.width, fittedHeight: fit.height,
  }) : state;
  const raw = orientedDimensions(fit.width, fit.height, rotation);
  host.style.setProperty('--frame-ratio', String(ratio));
  host.style.setProperty('--media-width', raw.width / box.width * 100 + '%');
  host.style.setProperty('--media-height', raw.height * 100 + '%');
  host.style.setProperty('--media-left', 50 - 50 * pan.panX * Math.max(0, fit.width / box.width - 1) + '%');
  host.style.setProperty('--media-top', 50 - 50 * pan.panY * Math.max(0, fit.height - 1) + '%');
  host.style.setProperty('--media-transform', `rotate(${rotation}deg) scale(${item.flipHorizontal ? -1 : 1},${item.flipVertical ? -1 : 1})`);
  if (config.fillMode === 'blur' && item.thumb && (item.kind === 'photo' || item.poster)) {
    const backdrop = host.querySelector<HTMLImageElement>('.np-blur') ?? new Image();
    if (!backdrop.parentElement) {
      backdrop.className = 'np-blur';
      backdrop.alt = '';
      backdrop.src = thumbUrl(item);
      backdrop.onerror = () => { backdrop.hidden = true; };
      host.prepend(backdrop);
    }
  } else host.querySelector('.np-blur')?.remove();
}

export function wireNowPlaying(actions: RemoteActions) {
  const page = document.getElementById('now-playing-page')!;
  const mini = document.getElementById('mini-player')!;
  page.innerHTML = remoteMarkup();
  mini.innerHTML = miniPlayer();
  const find = <T extends HTMLElement = HTMLElement>(selector: string) => page.querySelector<T>(selector)!;
  const all = <T extends HTMLElement = HTMLElement>(selector: string) =>
    [...page.querySelectorAll<T>(selector), ...mini.querySelectorAll<T>(selector)];
  const home = find('.np-home');
  const queueView = find('.np-queue');
  const expanded = find<HTMLDialogElement>('.np-expanded');
  const hero = find('.np-hero .np-frame');
  const full = find('.np-expanded .np-frame');
  const scrub = find<HTMLInputElement>('.np-timeline input');
  const progress = find<HTMLProgressElement>('.np-timeline progress');
  const timeline = find('.np-time');
  const duration = find('.np-timeline button');

  let active: MediaItem | undefined;
  let collection: readonly MediaItem[] | undefined;
  let byId = new Map<string, MediaItem>();
  let config: Partial<FrameConfig> = {};
  let framing: RemoteFramingState = { zoom: 1, panX: 0, panY: 0 };
  let tv: Playback | undefined;
  let queue: PlaybackQueue | undefined;
  let sampledAt = 0;
  let offset = 0;
  let failed = false;
  let busy = false;
  let scrubId: string | undefined;
  let requestVersion = 0;
  let scheduled: number | undefined;

  function currentQueue() {
    return queue?.currentId === (active?.id ?? null) ? queue : undefined;
  }

  function renderButtons(): void {
    const live = active && tv?.itemId === active.id ? tv : undefined;
    const q = currentQueue();
    const playing = live && !live.paused;
    const saved = active && isFavorite(active);
    for (const button of all<HTMLButtonElement>('button[data-np]')) {
      const action = button.dataset.np;
      switch (action) {
        case 'play':
        case 'star': {
          const star = action === 'star';
          const label = star ? (saved ? 'Remove favorite' : 'Add favorite') : (playing ? 'Pause' : 'Play');
          if (button.title !== label) {
            button.title = label;
            button.setAttribute('aria-label', label);
            button.innerHTML = star ? icon('star', 27, !!saved) :
              icon(playing ? 'pause' : 'play', button.closest('.np-mini') ? 21 : 31, true);
          }
          if (star) button.setAttribute('aria-pressed', String(!!saved));
          button.disabled = busy || !(star ? active : live);
          break;
        }
        case 'repeat':
          button.setAttribute('aria-pressed', String(!!live?.holding));
          button.disabled = busy || !live;
          break;
        case 'shuffle':
          button.setAttribute('aria-pressed', String(!!q?.shuffled));
          button.title = q?.mode === 'sequence' ? 'Shuffle upcoming items' : q?.shuffled ? 'Turn shuffle off' : 'Shuffle';
          button.disabled = busy || !q || (q.mode !== 'shuffle' && q.remaining < 2);
          break;
        case 'previous':
          button.disabled = busy || !live || (q?.mode === 'sequence' && q.index <= 0);
          break;
        case 'next':
          button.disabled = busy || !live || (q?.mode === 'sequence' && !q.resumeAfterQueue && !q.remaining);
          break;
        case 'rotate':
        case 'resume':
          button.disabled = busy;
          break;
        case 'in':
        case 'out':
        case 'reset':
          button.disabled = !active || config.zoom === undefined ||
            (action === 'in' && framing.zoom >= 3) || (action === 'out' && framing.zoom <= 1);
          if (action === 'reset') button.textContent = framing.zoom.toFixed(1) + '×';
          break;
      }
    }
    for (const zoom of all<HTMLInputElement>('.np-zoom input')) {
      zoom.disabled = !active || config.zoom === undefined;
      zoom.value = String(framing.zoom);
      zoom.style.setProperty('--position', (framing.zoom - 1) * 50 + '%');
      zoom.setAttribute('aria-valuetext', framing.zoom.toFixed(1) + '×');
    }
    const context = q?.mode === 'sequence' ? 'Queue' : q?.shuffled ? 'Shuffle' : saved ? 'Favorites' : 'On TV';
    const position = q && q.index >= 0 && q.total ? ` · ${(q.index + 1).toLocaleString()} of ${q.total.toLocaleString()}` : '';
    find('.np-info small span').textContent = context + position;
  }

  function renderPreview(): void {
    if (active) {
      artwork(hero, active, true);
      framePreview(hero, active, config, framing);
      if (expanded.open) {
        artwork(full, active, true);
        framePreview(full, active, config, framing);
      }
    }
    syncMovie();
  }

  // Prefer a poster to downloading a second copy of every video. Without a
  // poster, the remote and expanded view share one muted, TV-synced stream.
  function syncMovie(): void {
    const current = page.querySelector('video');
    if (document.hidden || page.hidden || home.hidden || active?.kind !== 'video'
        || (!expanded.open && active.poster) || tv?.display?.itemId !== active.id) {
      releaseMovie(current);
      return;
    }
    const host = expanded.open ? full : hero;
    if (current) {
      if (current.parentElement !== host) host.append(current);
      return;
    }
    const movie = document.createElement('video');
    movie.muted = true;
    movie.playsInline = true;
    movie.onloadedmetadata = paintTimeline;
    movie.onerror = () => {
      movie.hidden = true;
      find('.np-status').textContent = 'Video preview unavailable on this device.';
    };
    movie.src = '/photos/' + encodeURIComponent(active.file);
    host.append(movie);
  }

  function paintTimeline(): void {
    if (!active || document.hidden || home.hidden || scrubId) return;
    const photo = active.kind === 'photo';
    const display = tv?.itemId === active.id && tv.display?.itemId === active.id ? tv.display : null;
    const length = photo ? Number(config.photoPeriod ?? 0) : display?.duration || active.durationSec || 0;
    const rate = Math.min(3, Math.max(0.25, Number(config.videoPlaybackRate) || 1));
    const moving = tv?.itemId === active.id && !tv.paused;
    const left = currentQueue()?.photoRemainingMs;
    let seconds = 0;
    if (photo && left != null) {
      const elapsed = moving && !tv?.holding ? performance.now() - sampledAt : 0;
      seconds = length - Math.max(0, left - elapsed) / 1000;
    } else if (!photo && display) {
      seconds = display.currentTime + (moving ? Math.max(0, Date.now() - display.observedAt) / 1000 * rate : 0);
    }
    seconds = Math.max(0, Math.min(length, seconds));
    const seekable = !photo && !!display?.seekable && !!display.duration;
    progress.hidden = seekable;
    progress.max = length || 1;
    progress.value = seconds;
    progress.setAttribute('aria-label', photo ? 'Photo progress' : 'Video progress');
    scrub.hidden = !seekable;
    scrub.disabled = !seekable || busy;
    scrub.max = String(length);
    scrub.value = String(seconds);
    scrub.style.setProperty('--position', (length ? seconds / length * 100 : 0) + '%');
    scrub.setAttribute('aria-valuetext', clock(seconds));
    timeline.textContent = photo && tv?.paused ? 'Paused' : photo && tv?.holding ? 'Repeating'
      : photo || display ? clock(seconds) : 'Waiting for TV';
    duration.textContent = length ? clock(length) : photo ? 'Manual' : '–:––';
    const movie = page.querySelector('video');
    if (movie?.readyState && display && !movie.hidden) {
      movie.playbackRate = rate;
      if (Math.abs(movie.currentTime - seconds) > 1.25) movie.currentTime = seconds;
      if (!moving) movie.pause();
      else if (movie.paused) void movie.play().catch(() => { /* Some browsers only allow still previews. */ });
    }
  }

  function queueEntry(id: string, detailed: boolean): HTMLElement {
    const item = byId.get(id);
    const name = item ? title(item) : 'Queued media';
    const play = document.createElement('button');
    play.type = 'button';
    play.dataset.np = 'jump';
    play.dataset.id = id;
    play.setAttribute('aria-label', 'Play ' + name);
    play.title = name;
    const art = document.createElement('span');
    art.className = 'np-art';
    if (item) artwork(art, item);
    else art.innerHTML = icon('image');
    play.append(art);
    if (!detailed) return play;
    const row = document.createElement('div');
    row.className = 'np-row np-entry';
    const info = document.createElement('span');
    info.className = 'np-cut';
    info.textContent = name;
    if (item) {
      const details = document.createElement('small');
      const date = new Date(item.uploadedAt ?? item.createdAt).toLocaleDateString();
      details.textContent = (item.kind === 'photo' ? 'Photo' : 'Video') + ' · ' + date;
      info.append(details);
    }
    play.append(info);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.dataset.np = 'remove';
    remove.dataset.id = id;
    remove.setAttribute('aria-label', 'Remove ' + name + ' from queue');
    remove.title = 'Remove from queue';
    remove.innerHTML = icon('x', 19);
    row.append(play, remove);
    return row;
  }

  function renderQueue(): void {
    const detailed = !queueView.hidden;
    const list = find(detailed ? '.np-list' : '.np-strip');
    const pages = find('.np-pages');
    const q = queue?.offset === offset ? queue : undefined;
    find('.np-count').textContent = q ? q.total.toLocaleString() + (q.total === 1 ? ' item' : ' items') : '';
    find('[data-np="resume"]').hidden = !q || !q.total;
    pages.hidden = !q || q.remaining <= PAGE_SIZE;
    if (q && !pages.hidden) {
      find<HTMLButtonElement>('[data-np="earlier"]').disabled = !offset;
      find<HTMLButtonElement>('[data-np="later"]').disabled = offset + PAGE_SIZE >= q.remaining;
      find('.np-pages span').textContent =
        `${(offset + 1).toLocaleString()}–${(offset + q.upcoming.length).toLocaleString()} of ${q.remaining.toLocaleString()}`;
    }
    if (!q || !q.upcoming.length) {
      list.innerHTML = failed
        ? '<button type="button" class="np-link" data-np="retry">Could not load queue · Retry</button>'
        : !q ? '<span role="status">Loading queue…</span>'
        : detailed ? '<span>Nothing coming up</span>'
        : '<button type="button" class="np-link" data-np="library">Add from library</button>';
      return;
    }
    const ids = detailed ? q.upcoming : q.upcoming.slice(0, STRIP_SIZE);
    if (!detailed && list.querySelector<HTMLElement>('button')?.dataset.id !== ids[0]) list.scrollLeft = 0;
    list.replaceChildren(...ids.map(id => queueEntry(id, detailed)));
  }

  // A command may trigger both a local event and TV broadcasts. Coalesce
  // those requests and ignore out-of-order pages when navigating the queue.
  function refreshQueue(): void {
    const version = ++requestVersion;
    window.clearTimeout(scheduled);
    scheduled = window.setTimeout(async () => {
      try {
        const previous = queue;
        const result = await fetchQueue(queueView.hidden ? STRIP_SIZE : PAGE_SIZE, offset);
        if (version !== requestVersion) return;
        if (offset > 0 && result.remaining <= offset) {
          offset = Math.max(0, Math.floor((result.remaining - 1) / PAGE_SIZE) * PAGE_SIZE);
          refreshQueue();
          return;
        }
        failed = false;
        sampledAt = performance.now();
        queue = result;
        if (!previous || previous.total !== result.total || previous.remaining !== result.remaining ||
            previous.mode !== result.mode ||
            previous.offset !== result.offset || previous.currentId !== result.currentId ||
            previous.upcoming.length !== result.upcoming.length ||
            previous.upcoming.some((id, i) => id !== result.upcoming[i])) renderQueue();
      } catch {
        if (version !== requestVersion) return;
        failed = true;
        queue = undefined;
        renderQueue();
      }
      renderButtons();
      paintTimeline();
    }, 50);
  }

  function changePage(next: number): void {
    offset = next;
    find('.np-notice').textContent = '';
    renderQueue();
    refreshQueue();
    page.scrollIntoView({ block: 'start' });
  }

  function showQueue(): void {
    home.hidden = true;
    queueView.hidden = false;
    syncMovie();
    changePage(0);
    find('[data-np="back"]').focus({ preventScroll: true });
  }

  function showRemote(): void {
    const fromQueue = !queueView.hidden;
    home.hidden = false;
    queueView.hidden = true;
    offset = 0;
    syncMovie();
    if (fromQueue) {
      renderQueue();
      find('[data-np="queue"]').focus({ preventScroll: true });
      page.scrollIntoView({ block: 'start' });
    }
    refreshQueue();
    paintTimeline();
  }

  function playback(next: Playback): void {
    const changed = tv?.itemId !== next.itemId || tv?.paused !== next.paused || tv?.holding !== next.holding;
    const displayChanged = tv?.display?.itemId !== next.display?.itemId;
    tv = next;
    if (displayChanged) syncMovie();
    if (changed) {
      renderButtons();
      refreshQueue();
    }
    paintTimeline();
  }

  function update(
    item: MediaItem | undefined,
    items: readonly MediaItem[],
    settings: Partial<FrameConfig>,
    state: RemoteFramingState,
  ): void {
    const changed = active?.id !== item?.id;
    const libraryChanged = collection !== items;
    // The frame starts a fresh photo timer after a settings change.
    const configurationChanged = config !== settings;
    if (libraryChanged) {
      collection = items;
      byId = new Map(items.map(entry => [entry.id, entry]));
    }
    active = item;
    config = settings;
    framing = state;
    if (changed) {
      scrubId = undefined;
      find('.np-status').textContent = '';
    }
    find('.np-playing').hidden = !active;
    find('.np-empty').hidden = !!active;
    for (const el of all('.np-mini')) el.hidden = !active;
    for (const el of all('.np-choose')) el.hidden = !!active;
    if (active) {
      const name = title(active);
      for (const label of all('.np-current strong, .np-info strong, .np-expanded strong')) label.textContent = name;
      find('[data-np="locate"]').title = 'Find ' + name + ' in library';
      for (const art of all('.np-current .np-art')) artwork(art, active);
    } else if (expanded.open) expanded.close();
    renderPreview();
    renderButtons();
    paintTimeline();
    if (libraryChanged) renderQueue();
    if (libraryChanged || changed || configurationChanged) refreshQueue();
  }

  async function perform(run: () => Promise<void>): Promise<void> {
    if (busy) return;
    busy = true;
    renderButtons();
    try {
      await run();
      await actions.sync();
    } catch (err) {
      const message = err instanceof Error && err.message || 'Could not update the TV. Try again.';
      if (expanded.open) find('.np-status').textContent = message;
      else toast(message, { error: true });
    } finally {
      busy = false;
      refreshQueue();
      renderButtons();
      paintTimeline();
    }
  }

  function handleClick(event: MouseEvent): void {
    const button = (event.target as Element).closest<HTMLButtonElement>('button[data-np]');
    if (!button || button.disabled) return;
    const { np, id } = button.dataset;
    const item = active;
    switch (np) {
      case 'controls': return actions.controls();
      case 'locate': return actions.locate();
      case 'find': return actions.find();
      case 'library': return actions.library();
      case 'remote': return page.hidden ? actions.remote() : showRemote();
      case 'queue': return showQueue();
      case 'back': return showRemote();
      case 'earlier': return changePage(Math.max(0, offset - PAGE_SIZE));
      case 'later': return changePage(offset + PAGE_SIZE);
      case 'retry': return refreshQueue();
      case 'close': return expanded.close();
      case 'expand':
        expanded.showModal();
        renderPreview();
        paintTimeline();
        return;
      case 'jump': if (id) void perform(async () => {
        await jumpInQueue(id);
        if (!queueView.hidden) showRemote();
      }); return;
      case 'remove': if (id) void perform(async () => {
        const sequence = queue?.mode === 'sequence';
        await removeFromQueue(id);
        find('.np-notice').textContent = sequence
          ? 'Removed from queue. Your library is unchanged.'
          : 'Skipped for this session. Resume rotation to bring back skipped items.';
      }); return;
      case 'resume': return void perform(async () => {
        await resumeRotation();
        changePage(0);
        find('.np-notice').textContent = 'Rotation resumed.';
      });
      case 'shuffle': return void perform(queue?.mode === 'shuffle' ? resumeRotation : shuffleQueue);
      case 'next': return void perform(skipNext);
      case 'previous': return void perform(skipPrev);
      case 'play': return void perform(() => setPaused(!tv?.paused));
      case 'repeat': return void perform(() => setHold(!tv?.holding));
      case 'star': if (item) void perform(() => actions.favorite(item)); return;
      case 'rotate': if (item) void perform(() => actions.rotate(item)); return;
      case 'in': return actions.zoom(Math.min(3, framing.zoom + 0.1));
      case 'out': return actions.zoom(Math.max(1, framing.zoom - 0.1));
      case 'reset': return actions.zoom(1);
    }
  }

  page.addEventListener('click', handleClick);
  mini.addEventListener('click', handleClick);
  for (const zoom of all<HTMLInputElement>('.np-zoom input')) {
    zoom.addEventListener('input', () => actions.zoom(zoom.valueAsNumber));
  }
  expanded.addEventListener('close', () => {
    syncMovie();
    find('.np-status').textContent = '';
  });
  scrub.addEventListener('input', () => {
    scrubId ??= active?.id;
    timeline.textContent = clock(scrub.valueAsNumber);
    scrub.setAttribute('aria-valuetext', timeline.textContent);
    scrub.style.setProperty('--position', scrub.valueAsNumber / Number(scrub.max) * 100 + '%');
  });
  scrub.addEventListener('change', () => {
    const id = scrubId;
    scrubId = undefined;
    if (!id || active?.id !== id) return;
    const seconds = scrub.valueAsNumber;
    void perform(async () => {
      const latest = await getPlayback();
      if (latest.itemId !== id || latest.display?.itemId !== id || !latest.display.seekable) {
        throw new Error('The video changed or is no longer seekable.');
      }
      await seekTo(seconds, id);
    });
  });
  scrub.addEventListener('pointercancel', () => { scrubId = undefined; paintTimeline(); });
  window.addEventListener('frame-queue-changed', refreshQueue);
  new MutationObserver(syncMovie).observe(page, { attributes: true, attributeFilter: ['hidden'] });
  document.addEventListener('visibilitychange', () => {
    syncMovie();
    if (!document.hidden) refreshQueue();
  });
  window.setInterval(() => {
    if (!page.hidden) paintTimeline();
  }, 500);
  return { update, playback, refreshQueue, showRemote, showQueue };
}
