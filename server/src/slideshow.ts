/**
 * Slideshow engine.
 *
 * Owns the notion of "what is currently on the frame" and drives automatic
 * progression. Mirrors the original behaviour:
 *  - photos advance after `photoPeriod` seconds (0 = paused),
 *  - when `frameFill` is enabled and the current photo is portrait, a second
 *    portrait photo may be paired to fill a landscape frame only when the
 *    primary photo matches the target frame/content aspect,
 *  - casting shows a specific item immediately (interactive transition).
 *
 * Items excluded from rotation (`enabled === false`) are skipped by automatic
 * progression but can still be cast explicitly. "Hold" pins the current item
 * (looping a video); "pause" stops progression and pauses video.
 *
 * Videos play for their natural duration (or `photoPeriod`, whichever is longer)
 * before advancing.
 */

import { randomUUID } from 'node:crypto';
import { aspectRatio, playableFavorites, type MediaItem, type PlaybackOrder, type PlaybackQueue } from '@4kframe/shared';
import { ShuffleRotation, shuffled } from './shuffle.js';
import { clearDisplayPlayback } from './displayPlayback.js';
import { getConfig, listItems, getItem } from './store.js';
import { hub } from './hub.js';

let presentationId = '';
export function getCurrentPresentationId(): string { return presentationId; }

const shuffle = new ShuffleRotation();
let manuallyCast = false;
let pointer = 0;
let current: MediaItem[] = [];
let timer: NodeJS.Timeout | undefined;
let dueAt = 0;
let paused = false;
let holding = false;
let queueIds: string[] = [];
let queueIndex = -1;
let resumeAfterQueue = false;
// Keep the submitted playlist order while shuffling its upcoming entries.
let orderedQueueIds: string[] | undefined;
// Editing the automatic rotation never changes favorite flags or saved playback settings.
const skipped = new Set<string>();
// A page change must not sort the whole library or advance the shuffle bag again.
// Invalidate on any change to playback, the queue, the catalog or the configuration.
let queuePreview: ReturnType<typeof lookahead> | undefined;
let sessionOrder: PlaybackOrder | undefined;
const playbackOrder = () => sessionOrder ?? getConfig().playbackOrder;
export const MAX_QUEUE_ITEMS = 50_000;

function queueState() {
  return { ids: [...queueIds], index: queueIndex, active: queueIds.length > 0 };
}

function emitQueue(): void {
  queuePreview = undefined;
  // Large queues are paged by the admin. Avoid broadcasting thousands of IDs on every skip.
  const queue = queueIds.length <= 500 ? queueState()
    : { ids: [], index: queueIndex, active: true, truncated: true };
  hub.emitEvent({ type: 'queue', queue });
}

export function getQueueState() {
  return queueState();
}

function endSequence(): void {
  queueIds = [];
  queueIndex = -1;
  resumeAfterQueue = false;
  orderedQueueIds = undefined;
}

export function clearQueue(): void {
  const hadQueue = queueIds.length > 0 || skipped.size > 0 || sessionOrder !== undefined;
  endSequence();
  skipped.clear();
  sessionOrder = undefined;
  if (hadQueue) emitQueue();
}

function clearTimer(): void {
  if (timer) clearTimeout(timer);
  timer = undefined;
  dueAt = 0;
}

function mediaAspect(item: MediaItem): number | null {
  return item.width > 0 && item.height > 0 ? item.width / item.height : null;
}

function isPortrait(i: MediaItem): boolean {
  const ratio = mediaAspect(i);
  return ratio !== null && ratio < 1;
}

function targetAspect(): number | null {
  const cfg = getConfig();
  const configuredAspect = aspectRatio(cfg.frameAspect);
  if (configuredAspect !== null) return configuredAspect;
  return cfg.frameWidth > 0 && cfg.frameHeight > 0 ? cfg.frameWidth / cfg.frameHeight : null;
}

/** Items eligible for automatic rotation (excluded items and unselected media kinds are filtered out). */
function rotation(): MediaItem[] {
  const cfg = getConfig();
  const eligible = playableFavorites(listItems(), cfg.playbackMediaMode, cfg.favoritesSort);
  return skipped.size ? eligible.filter(item => !skipped.has(item.id)) : eligible;
}

/** Choose the item(s) to display at `index` within the rotation. */
function selectAt(index: number, items: MediaItem[]): MediaItem[] {
  if (items.length === 0) return [];
  const cfg = getConfig();
  const at = ((index % items.length) + items.length) % items.length;
  const primary = items[at];
  if (!primary) return [];

  // Fill a landscape frame with two portrait photos when possible.
  if (cfg.frameFill && primary.kind === 'photo' && isPortrait(primary)) {
    const primaryAspect = mediaAspect(primary);
    const contentAspect = targetAspect();
    if (primaryAspect === null || contentAspect === null || Math.abs(primaryAspect - contentAspect) > 0.01) {
      return [primary];
    }

    const frameLandscape = cfg.frameWidth >= cfg.frameHeight;
    if (frameLandscape) {
      const partner = items
        .filter((i, idx) => idx !== at && i.kind === 'photo' && isPortrait(i))
        .at(0);
      if (partner) return [primary, partner];
    }
  }
  return [primary];
}

function durationMs(items: MediaItem[]): number {
  const cfg = getConfig();
  if (cfg.photoPeriod <= 0) return 0; // paused
  const base = cfg.photoPeriod * 1000;
  const video = items.find((i) => i.kind === 'video');
  if (video?.durationSec) {
    const nominal = video.durationSec / cfg.videoPlaybackRate * 1000;
    return cfg.videoLoop ? Math.max(base, nominal) : nominal;
  }
  return base;
}

let videoClock: { time: number; duration: number; observed: number; advanced: number } | undefined;
let videoStartedAt = 0;
let suspendedAt: number | undefined;
function updateSuspension(): void {
  const now = Date.now();
  if (paused || holding) suspendedAt ??= now;
  else if (suspendedAt !== undefined) {
    videoStartedAt += Math.max(0, now - suspendedAt);
    suspendedAt = undefined;
  }
  if (videoClock) videoClock.observed = now;
}

function armTimer(ms: number): void {
  clearTimer();
  const delay = Math.max(1, Math.min(ms, 2_147_483_647));
  dueAt = Date.now() + delay;
  timer = setTimeout(() => advance(1, false), delay);
}

/** Receiver reports account for buffering, seeking and rate changes. A stopped
 * receiver must not keep the slideshow stuck forever. Pause, Hold and manual
 * progression always take precedence. A short looping clip may fill the photo interval. */
export function syncVideoClock(time: number, duration: number): void {
  if (current[0]?.kind !== 'video' || duration <= 0 || duration > 604800 || time > duration + 1) return;
  const now = Date.now();
  const previous = videoClock;
  const advanced = !previous || previous.time !== time || paused || holding ? now : previous.advanced;
  if (now - advanced > 30000) return;
  videoClock = { time, duration, observed: now, advanced };
  schedule();
}

function schedule(): void {
  clearTimer();
  if (paused || holding || !current.length) return;
  let ms = durationMs(current);
  if (ms <= 0) return;
  if (current[0]?.kind === 'video' && videoClock) {
    const cfg = getConfig();
    const elapsed = Math.max(0, Date.now() - videoClock.observed);
    const remaining = (videoClock.duration - videoClock.time) / cfg.videoPlaybackRate * 1000;
    // Give a stalled decoder a chance to report progress before the fallback.
    ms = remaining <= 0 ? 1 : remaining - elapsed + (cfg.videoLoop ? 0 : 350);
    if (cfg.videoLoop && videoClock.duration / cfg.videoPlaybackRate < cfg.photoPeriod) {
      ms = videoStartedAt + cfg.photoPeriod * 1000 - Date.now();
    }
  }
  armTimer(ms);
}

/** Pause/resume automatic progression (manual next/previous still work). */
export function setPaused(value: boolean): void {
  if (paused === value) return;
  paused = value;
  updateSuspension();
  if (paused) {
    clearTimer();
  } else {
    schedule();
  }
  hub.emitEvent({ type: 'paused', paused });
}

/** Hold/loop the current item: stay on it and loop video. */
export function setHold(value: boolean): void {
  if (holding === value) return;
  holding = value;
  updateSuspension();
  if (holding) {
    clearTimer();
  } else {
    schedule();
  }
  hub.emitEvent({ type: 'hold', holding });
}

export function isPaused(): boolean {
  return paused;
}

export function isHolding(): boolean {
  return holding;
}

function show(interactive: boolean): void {
  queuePreview = undefined;
  presentationId = randomUUID();
  clearDisplayPlayback();
  videoClock = undefined;
  videoStartedAt = Date.now();
  suspendedAt = paused || holding ? videoStartedAt : undefined;
  hub.emitEvent({ type: 'show', items: current, interactive, presentationId });
  schedule();
}

/** Advance by `delta` steps within the rotation (e.g. +1 next, -1 previous). */
export function advance(delta: number, interactive: boolean): void {
  queuePreview = undefined;
  if (resumeAfterQueue && delta > 0 && queueIndex === queueIds.length - 1) {
    endSequence();
    emitQueue();
  }
  if (queueIds.length) {
    const nextIndex = Math.min(queueIds.length - 1, Math.max(0, queueIndex + delta));
    if (nextIndex === queueIndex) {
      clearTimer(); // A transient queue stops on its final selected item.
      return;
    }
    queueIndex = nextIndex;
    const item = getItem(queueIds[queueIndex]!);
    if (!item) {
      // refresh resolves the replacement even if the deleted entry was the last one.
      refresh();
      return;
    }
    current = [item];
    emitQueue();
    show(interactive);
    return;
  }
  const items = rotation();
  if (items.length === 0) {
    const hadCurrent = current.length > 0;
    current = [];
    clearTimer();
    if (hadCurrent) hub.emitEvent({ type: 'show', items: [], interactive: false });
    return;
  }
  if (playbackOrder() === 'shuffle') {
    const id = shuffle.step(items.map((item) => item.id), current[0]?.id, delta);
    if (delta < 0 && id === current[0]?.id) return;
    pointer = Math.max(0, items.findIndex((item) => item.id === id));
  } else {
    const at = items.findIndex((item) => item.id === current[0]?.id);
    if (at >= 0) pointer = at;
    pointer = ((pointer + delta) % items.length + items.length) % items.length;
  }
  manuallyCast = false;
  current = selectAt(pointer, items);
  show(interactive);
}

/** Re-show the current item(s) (used by `/api/progress`). */
export function progress(): void {
  advance(1, false);
}

export function next(): void {
  // Manual navigation also releases a hold so the frame moves on.
  if (holding) setHold(false);
  advance(1, true);
}

export function previous(): void {
  if (holding) setHold(false);
  advance(-1, true);
}

/** Cast a specific item: display it immediately, even if excluded from rotation. */
export async function cast(id: string): Promise<boolean> {
  const item = getItem(id);
  if (!item) return false;
  clearQueue();
  manuallyCast = true;
  current = [item];
  const rot = rotation();
  const idx = rot.findIndex((r) => r.id === id);
  if (idx >= 0) pointer = idx; // continue rotation from here when not held
  show(true);
  return true;
}

/** Start a transient ordered queue. Missing ids reject the entire request. */
export function playSequence(ids: string[], byId = new Map(listItems().map(item => [item.id, item]))): boolean {
  if (!ids.length || ids.length > MAX_QUEUE_ITEMS) return false;
  if (ids.some(id => !byId.has(id))) return false;
  queueIds = [...new Set(ids)];
  queueIndex = 0;
  resumeAfterQueue = false;
  orderedQueueIds = undefined;
  manuallyCast = false;
  current = [byId.get(queueIds[0]!)!];
  emitQueue();
  show(true);
  return true;
}

export function getCurrent(): MediaItem[] {
  return current;
}

/** Initialise the engine and start automatic progression. */
export function startSlideshow(): void {
  queuePreview = undefined;
  clearQueue();
  clearTimer();
  shuffle.reset();
  manuallyCast = false;
  const available = rotation();
  const first = playbackOrder() === 'shuffle'
    ? shuffle.step(available.map((item) => item.id), undefined, 1) : available[0]?.id;
  pointer = Math.max(0, available.findIndex((item) => item.id === first));
  current = available.length ? selectAt(pointer, available) : [];
  if (current.length) show(false);
}

/** Re-evaluate timing after a config or library change. */
export function refresh(): void {
  queuePreview = undefined;
  // A hold pins a specific item. Deleting it releases the hold, but not a user pause.
  if (holding && current[0] && !getItem(current[0].id)) setHold(false);
  const partner = current[1] && getItem(current[1].id);
  const partnerRemoved = current[1] && !partner;
  if (queueIds.length) {
    const active = new Set(listItems().map(item => item.id));
    const playingId = queueIds[queueIndex];
    // Entries removed before the playing one shift it left; count the survivors before it.
    const survivorsBefore = queueIds.slice(0, Math.max(0, queueIndex)).filter((id) => active.has(id)).length;
    queueIds = queueIds.filter((id) => active.has(id));
    orderedQueueIds = orderedQueueIds?.filter(id => active.has(id));
    if (!queueIds.length) {
      endSequence();
      emitQueue();
    } else if (playingId !== undefined && queueIds.includes(playingId)) {
      queueIndex = queueIds.indexOf(playingId);
      current = [getItem(playingId)!];
      if (partner) current.push(partner);
      emitQueue();
      if (partnerRemoved) show(false);
      else schedule();
      return;
    } else {
      // The item on screen was removed: put the next surviving entry on screen now, so the
      // display doesn't keep showing it and the timer doesn't then skip that entry.
      queueIndex = Math.min(survivorsBefore, queueIds.length - 1);
      current = [getItem(queueIds[queueIndex])!];
      emitQueue();
      show(false);
      return;
    }
  }
  const available = rotation();
  if (available.length === 0) {
    const hadCurrent = current.length > 0;
    current = [];
    clearTimer();
    if (hadCurrent) hub.emitEvent({ type: 'show', items: [], interactive: false });
    return;
  }

  const at = available.findIndex(item => item.id === current[0]?.id);
  if (current.length === 0) {
    startSlideshow();
  } else if (at < 0 && (!manuallyCast || !getItem(current[0]!.id))) {
    // The next item slides into the deleted item's position. Wrap at the end.
    pointer %= available.length;
    if (playbackOrder() === 'shuffle') {
      const id = shuffle.step(available.map((item) => item.id), current[0]?.id, 1);
      pointer = Math.max(0, available.findIndex((item) => item.id === id));
    }
    manuallyCast = false;
    current = selectAt(pointer, available);
    show(false);
  } else {
    // An earlier deletion or a new sort may have moved the current item.
    if (at >= 0) pointer = at;
    if (partnerRemoved) {
      current = selectAt(pointer, available);
      show(false);
    } else schedule();
  }
}

/** IDs following the current item. Automatic ordering wraps once, explicit lists stop. */
function lookahead() {
  const id = current[0]?.id;
  if (queueIds.length) {
    return { index: queueIndex, total: queueIds.length, order: queueIds.slice(queueIndex + 1) };
  }
  const ids = rotation().map(item => item.id);
  const at = id ? ids.indexOf(id) : -1;
  const total = ids.length + (id && at === -1 ? 1 : 0);
  if (playbackOrder() === 'shuffle') {
    const order = shuffle.upcoming(ids, id);
    return { index: id ? Math.max(0, total - order.length - 1) : -1, total, order };
  }
  // A cast outside the current media mode continues from the saved rotation pointer.
  const start = at === -1 ? (pointer + 1) % (ids.length || 1) : at + 1;
  const order = ids.slice(start).concat(ids.slice(0, at === -1 ? start : at));
  return { index: at === -1 && id ? 0 : at, total, order };
}

export function playbackQueue(limit: number, offset: number): PlaybackQueue {
  const { index, total, order } = queuePreview ??= lookahead();
  return {
    mode: queueIds.length ? 'sequence' : playbackOrder(),
    shuffled: isShuffled(),
    currentId: current[0]?.id ?? null, index, total,
    upcoming: order.slice(offset, offset + limit), remaining: order.length, offset,
    ...(resumeAfterQueue ? { resumeAfterQueue: true } : {}),
    photoRemainingMs: current[0]?.kind === 'photo' && dueAt ? Math.max(0, dueAt - Date.now()) : null,
  };
}

/** Automatic playback yields to requested items, then continues. A Play selection stays finite. */
export function enqueueItems(ids: string[]): number | null {
  const first = current[0];
  const initial = queueIds.length ? queueIds : first ? [first.id] : [];
  const present = new Set(initial);
  const additions = [...new Set(ids)].filter(id => !present.has(id));
  if (initial.length + additions.length > MAX_QUEUE_ITEMS) return null;
  if (!additions.length) return 0;
  if (!queueIds.length) {
    resumeAfterQueue = true;
    queueIndex = 0;
  }
  queueIds = initial.concat(additions);
  if (orderedQueueIds) orderedQueueIds = orderedQueueIds.concat(additions);
  if (!first) {
    current = [getItem(queueIds[0]!)!];
    show(true);
  } else if (!timer) {
    // Appending to a sequence that reached its end must restart the timer.
    schedule();
  }
  emitQueue();
  return additions.length;
}

/** Remove only an upcoming entry. A stale tap can never remove the item now playing. */
export function removeUpcoming(id: string): boolean {
  if (queueIds.length) {
    const at = queueIds.indexOf(id, queueIndex + 1);
    if (at < 0) return false;
    queueIds.splice(at, 1);
    orderedQueueIds = orderedQueueIds?.filter(entry => entry !== id);
    if (resumeAfterQueue && queueIds.length === 1) endSequence();
  } else {
    if (!lookahead().order.includes(id)) return false;
    skipped.add(id);
  }
  emitQueue();
  return true;
}

export function jumpUpcoming(id: string): boolean {
  const item = getItem(id);
  if (!item || !lookahead().order.includes(id)) return false;
  if (queueIds.length) {
    queueIndex = queueIds.indexOf(id);
    current = [item];
    emitQueue();
  } else {
    const items = rotation();
    pointer = items.findIndex(candidate => candidate.id === id);
    current = selectAt(pointer, items);
    manuallyCast = false;
  }
  setHold(false);
  setPaused(false);
  show(true);
  return true;
}

export function shuffleUpcoming(): void {
  if (queueIds.length) {
    orderedQueueIds ??= queueIds;
    queueIds = queueIds.slice(0, queueIndex + 1).concat(shuffled(queueIds.slice(queueIndex + 1)));
  } else {
    sessionOrder = 'shuffle';
    shuffle.reset();
  }
  emitQueue();
}

export function isShuffled(): boolean {
  return queueIds.length ? orderedQueueIds !== undefined : playbackOrder() === 'shuffle';
}

/** Reorder what comes next without restarting the current presentation or its timer. */
export function setShuffle(enabled: boolean): void {
  if (enabled === isShuffled()) return;
  if (enabled) return shuffleUpcoming();
  if (orderedQueueIds) {
    const playing = queueIds[queueIndex]!;
    queueIds = orderedQueueIds;
    orderedQueueIds = undefined;
    queueIndex = queueIds.indexOf(playing);
    // A finite shuffled queue may already have stopped at its last entry.
    if (!timer && queueIndex < queueIds.length - 1) schedule();
  } else {
    // Ordered navigation resolves the current ID in the active sort on each step.
    sessionOrder = 'ordered';
    shuffle.reset();
  }
  emitQueue();
}

export function resumeRotation(): void {
  const sequence = queueIds.length > 0;
  endSequence();
  skipped.clear();
  if (!sequence) sessionOrder = 'ordered';
  manuallyCast = false;
  refresh();
  emitQueue();
}
