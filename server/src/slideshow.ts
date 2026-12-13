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
import { aspectRatio, playableFavorites, type MediaItem } from '@4kframe/shared';
import { ShuffleRotation } from './shuffle.js';
import { getConfig, listItems, getItem } from './store.js';
import { hub } from './hub.js';

let presentationId = '';
export function getCurrentPresentationId(): string { return presentationId; }

const shuffle = new ShuffleRotation();
let manuallyCast = false;
let pointer = 0;
let current: MediaItem[] = [];
let timer: NodeJS.Timeout | undefined;
let paused = false;
let holding = false;
let queueIds: string[] = [];
let queueIndex = -1;

function queueState() {
  return { ids: [...queueIds], index: queueIndex, active: queueIds.length > 0 };
}

function emitQueue(): void {
  hub.emitEvent({ type: 'queue', queue: queueState() });
}

export function getQueueState() {
  return queueState();
}

export function clearQueue(): void {
  const hadQueue = queueIds.length > 0 || queueIndex >= 0;
  queueIds = [];
  queueIndex = -1;
  if (hadQueue) emitQueue();
}

function clearTimer(): void {
  if (timer) clearTimeout(timer);
  timer = undefined;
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
  return playableFavorites(listItems(), cfg.playbackMediaMode, cfg.favoritesSort);
}

/** Choose the item(s) to display at `index` within the rotation. */
function selectAt(index: number): MediaItem[] {
  const items = rotation();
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
  if (video?.durationSec) return Math.max(base, video.durationSec * 1000);
  return base;
}

function schedule(): void {
  clearTimer();
  if (paused || holding) return; // hold on the current item
  const ms = durationMs(current);
  if (ms <= 0) return; // paused via photoPeriod = 0
  timer = setTimeout(() => advance(1, false), ms);
}

/** Pause/resume automatic progression (manual next/previous still work). */
export function setPaused(value: boolean): void {
  if (paused === value) return;
  paused = value;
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
  presentationId = randomUUID();
  hub.emitEvent({ type: 'show', items: current, interactive, presentationId });
  schedule();
}

/** Advance by `delta` steps within the rotation (e.g. +1 next, -1 previous). */
export function advance(delta: number, interactive: boolean): void {
  if (queueIds.length) {
    const nextIndex = Math.min(queueIds.length - 1, Math.max(0, queueIndex + delta));
    if (nextIndex === queueIndex) {
      clearTimer(); // A transient queue stops on its final selected item.
      return;
    }
    queueIndex = nextIndex;
    const item = getItem(queueIds[queueIndex]);
    if (!item) {
      queueIds.splice(queueIndex, 1);
      if (!queueIds.length) {
        queueIndex = -1;
        emitQueue();
        current = [];
        clearTimer();
        return;
      }
      queueIndex = Math.min(queueIndex, queueIds.length - 1);
      emitQueue();
      advance(0, interactive);
      return;
    }
    current = [item];
    emitQueue();
    show(interactive);
    return;
  }
  const items = rotation();
  if (items.length === 0) {
    current = [];
    clearTimer();
    return;
  }
  if (getConfig().playbackOrder === 'shuffle') {
    const id = shuffle.step(items.map((item) => item.id), current[0]?.id, delta);
    if (delta < 0 && id === current[0]?.id) return;
    pointer = Math.max(0, items.findIndex((item) => item.id === id));
  } else {
    const at = items.findIndex((item) => item.id === current[0]?.id);
    if (at >= 0) pointer = at;
    pointer = ((pointer + delta) % items.length + items.length) % items.length;
  }
  manuallyCast = false;
  current = selectAt(pointer);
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
export function playSequence(ids: string[]): boolean {
  const resolved = ids.map((id) => getItem(id));
  if (!ids.length || resolved.some((item) => !item)) return false;
  queueIds = [...ids];
  queueIndex = 0;
  current = [resolved[0]!];
  emitQueue();
  show(true);
  return true;
}

export function getCurrent(): MediaItem[] {
  return current;
}

/** Initialise the engine and start automatic progression. */
export function startSlideshow(): void {
  clearQueue();
  clearTimer();
  shuffle.reset();
  manuallyCast = false;
  const available = rotation();
  const first = getConfig().playbackOrder === 'shuffle'
    ? shuffle.step(available.map((item) => item.id), undefined, 1) : available[0]?.id;
  pointer = Math.max(0, available.findIndex((item) => item.id === first));
  current = available.length ? selectAt(pointer) : [];
  if (current.length) show(false);
}

/** Re-evaluate timing after a config or library change. */
export function refresh(): void {
  if (queueIds.length) {
    const playingId = queueIds[queueIndex];
    // Entries removed before the playing one shift it left; count the survivors before it.
    const survivorsBefore = queueIds.slice(0, Math.max(0, queueIndex)).filter((id) => Boolean(getItem(id))).length;
    queueIds = queueIds.filter((id) => Boolean(getItem(id)));
    if (!queueIds.length) {
      queueIndex = -1;
      emitQueue();
    } else if (playingId !== undefined && queueIds.includes(playingId)) {
      queueIndex = queueIds.indexOf(playingId);
      current = [getItem(playingId)!];
      emitQueue();
      schedule();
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

  if (current.length === 0) {
    startSlideshow();
  } else if (!getItem(current[0]!.id) || (!manuallyCast && !available.some((item) => item.id === current[0]!.id))) {
    // Removing a playing favorite must not leave a stale item on the TV.
    pointer = Math.min(pointer, available.length - 1);
    if (getConfig().playbackOrder === 'shuffle') {
      const id = shuffle.step(available.map((item) => item.id), current[0]?.id, 1);
      pointer = Math.max(0, available.findIndex((item) => item.id === id));
    }
    manuallyCast = false;
    current = selectAt(pointer);
    show(false);
  } else {
    schedule();
  }
}
