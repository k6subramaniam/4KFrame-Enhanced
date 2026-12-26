import type { RemoteAction } from './remoteKeys.js';

// Browser on Chromecast delivers the TV ring as track/seek controls. These
// correspond to the same four physical keys as 177, 176, 227 and 228.
export const ringMediaActions = {
  previoustrack: 'zoom-in',
  nexttrack: 'zoom-out',
  seekbackward: 'left',
  seekforward: 'right',
} as const;

type Source = 'key' | 'session';
type Button = 'up' | 'down' | 'left' | 'right' | 'centre';
const CENTRE_PAIR_MS = 250;
const DIRECTION_PAIR_MS = 450;

export function buttonFor(action: RemoteAction): Button | undefined {
  switch (action) {
    case 'up': case 'zoom-in': return 'up';
    case 'down': case 'zoom-out': return 'down';
    case 'seek-back': case 'left': return 'left';
    case 'seek-forward': case 'right': return 'right';
    case 'select': case 'play-pause': case 'play': case 'pause': return 'centre';
  }
}

/** Pair a keyboard event with its Android Media Session echo, in either
 * order. A second physical tap from the same source is always accepted. */
export class RemoteDeliveries {
  private pending = new Map<Button, { source: Source; timer?: number }>();
  private deferred?: { timer: number; run: () => void };

  // Rendering a new clip or zoom can block a TV's main thread. Expire the
  // pair on the event loop so an already queued echo still gets matched.
  private remember(button: Button, source: Source): void {
    window.clearTimeout(this.pending.get(button)?.timer);
    const press: { source: Source; timer?: number } = { source };
    press.timer = window.setTimeout(() => {
      // Keep the source so releasing a long hold can renew the window.
      press.timer = undefined;
    }, button === 'centre' ? CENTRE_PAIR_MS : DIRECTION_PAIR_MS);
    this.pending.set(button, press);
  }

  // Android may report Pause just before sending the centre keydown. Give
  // that key a chance to start a hold before committing a session-only tap.
  deferCentre(run: () => void): void {
    this.deferred = { timer: window.setTimeout(() => this.flushCentre(), CENTRE_PAIR_MS), run };
  }

  cancelCentre(): void {
    if (!this.deferred) return;
    window.clearTimeout(this.deferred.timer);
    this.deferred = undefined;
    window.clearTimeout(this.pending.get('centre')?.timer);
    this.pending.delete('centre');
  }

  flushCentre(): void {
    if (!this.deferred) return;
    const { run, timer } = this.deferred;
    window.clearTimeout(timer);
    this.deferred = undefined;
    run();
  }

  release(action: RemoteAction): void {
    const button = buttonFor(action);
    const press = button && this.pending.get(button);
    // A delayed Media Session echo can be delivered on release of a hold.
    if (button && press?.source === 'key') this.remember(button, 'key');
  }

  duplicate(action: RemoteAction, source: Source): boolean {
    const button = buttonFor(action);
    if (source === 'key' && button === 'centre' && this.deferred) {
      // Already paired. Handle the physical tap or hold and leave the next
      // Media Session press eligible, even if it follows immediately.
      this.cancelCentre();
      return false;
    }
    this.flushCentre();
    if (!button) return false;
    const prev = this.pending.get(button);
    if (prev?.timer !== undefined && prev.source !== source) {
      window.clearTimeout(prev.timer);
      this.pending.delete(button);
      return true;
    }
    this.remember(button, source);
    return false;
  }
}

/** At a zoomed picture, separate a tap from a hold before sending anything
 * to the shared player. Other keys and loss of focus cancel the gesture. */
export function centreGesture(onTap: () => void, onHold: () => void) {
  let timer: number | undefined;
  let held = false;
  function cancel(): void {
    window.clearTimeout(timer);
    timer = undefined;
    held = false;
  }
  function begin(): void {
    cancel();
    timer = window.setTimeout(() => {
      timer = undefined;
      held = true;
      onHold();
    }, 600);
  }
  function end(): void {
    const tap = timer !== undefined;
    cancel();
    if (tap) onTap();
  }
  // Keep ignoring playback echoes for the entire hold, including when
  // Android dispatches the media action immediately before keyup.
  return { begin, end, cancel, get active() { return held || timer !== undefined; } };
}

/** Optional adapter for Browser's virtual mouse mode. Ignore diagonal travel,
 * treat one run of movement as one press, and defer it briefly so a real key
 * arriving alongside synthetic mouse events can take precedence. */
export function wireRingCursor(
  enabled: () => boolean,
  step: (action: RemoteAction, repeat: boolean) => void,
  select: (held: boolean) => void,
): void {
  let pressedAt: number | undefined;
  let lastPoint: { x: number; y: number } | undefined;
  let lastDirection: RemoteAction | undefined;
  let lastMove = -Infinity;
  let timer: number | undefined;
  const cancel = () => {
    window.clearTimeout(timer);
    timer = undefined;
    lastDirection = undefined;
    lastPoint = undefined;
    pressedAt = undefined;
  };
  window.addEventListener('blur', cancel);
  window.addEventListener('keydown', cancel, true);
  document.addEventListener('visibilitychange', cancel);
  const move = (e: MouseEvent) => {
    if (!enabled() || e.buttons || ('pointerType' in e && e.pointerType !== 'mouse')) return;
    const previous = lastPoint;
    lastPoint = { x: e.clientX, y: e.clientY };
    // WebView may emit both pointermove and mousemove for one movement.
    const dx = previous ? e.clientX - previous.x : e.movementX;
    const dy = previous ? e.clientY - previous.y : e.movementY;
    if ((!dx && !dy) || (dx && dy)) return;
    const direction = dx ? (dx < 0 ? 'left' : 'right') : (dy < 0 ? 'zoom-in' : 'zoom-out');
    const now = performance.now();
    const repeat = direction === lastDirection && now - lastMove < 200;
    lastMove = now;
    if (timer !== undefined && repeat) return;
    window.clearTimeout(timer);
    lastDirection = direction;
    timer = window.setTimeout(() => {
      timer = undefined;
      if (enabled()) step(direction, repeat);
    }, 85);
  };
  window.addEventListener('pointermove', move, { passive: true });
  window.addEventListener('mousemove', move, { passive: true });
  window.addEventListener('mousedown', () => {
    pressedAt = enabled() ? performance.now() : undefined;
  });
  window.addEventListener('click', (event) => {
    if (!enabled() || (event.target instanceof Element && event.target.closest('#public-controls'))) return;
    const held = pressedAt !== undefined && performance.now() - pressedAt >= 600;
    cancel();
    select(held);
  });
}

/**
 * Navigate visible rows in the frame's logical orientation. offset coordinates
 * ignore the frame's CSS rotation, flips and the settings panel's scroll offset.
 */
export function adjacentControl(
  list: HTMLElement[], active: HTMLElement, direction: Exclude<Button, 'centre'>,
): HTMLElement | undefined {
  if (!list.includes(active)) return list[0];
  function center(el: HTMLElement) {
    let x = el.offsetWidth / 2;
    let y = el.offsetHeight / 2;
    for (let node: HTMLElement | null = el; node; node = node.offsetParent as HTMLElement | null) {
      x += node.offsetLeft;
      y += node.offsetTop;
    }
    return { x, y };
  }
  const origin = center(active);
  const horizontal = direction === 'left' || direction === 'right';
  const sign = direction === 'right' || direction === 'down' ? 1 : -1;
  let best: HTMLElement | undefined;
  let bestRow = Infinity;
  let bestDistance = Infinity;
  let oneRow = true;
  for (const el of list) {
    if (el === active) continue;
    const point = center(el);
    const dx = point.x - origin.x;
    const dy = point.y - origin.y;
    const sameRow = Math.abs(dy) < Math.min(active.offsetHeight, el.offsetHeight) / 2;
    if (!sameRow) oneRow = false;
    if (horizontal !== sameRow || sign * (horizontal ? dx : dy) <= 0) continue;
    const row = horizontal ? 0 : Math.abs(dy);
    const distance = Math.abs(dx);
    if (row < bestRow - 3 || (Math.abs(row - bestRow) <= 3 && distance < bestDistance)) {
      best = el;
      bestRow = row;
      bestDistance = distance;
    }
  }
  // A single row may also be traversed with the vertical pair.
  if (!horizontal && oneRow) return list[list.indexOf(active) + sign];
  return best;
}
