/** Manual zoom and pan on the player, shared by the Ken Burns guard and the zoom badge. */

export interface ManualFraming { zoom: number; panX: number; panY: number }

/**
 * True when someone has zoomed or panned by hand. Ambient Ken Burns motion would then
 * restart from scale(1) on every press and drift away again, which hides the change the
 * remote just made, so the picture holds still until the view is reset.
 */
export function manualFramingActive({ zoom, panX, panY }: ManualFraming): boolean {
  return zoom > 1.001 || Math.abs(panX) > 0.001 || Math.abs(panY) > 0.001;
}

/** "Zoom 140%" for the brief on-screen confirmation, or "" when nothing changed. */
export function zoomBadgeText(previous: number | undefined, next: number): string {
  if (previous === undefined || !Number.isFinite(next) || Math.abs(previous - next) < 0.001) return '';
  return 'Zoom ' + Math.round(next * 100) + '%';
}

/** Shown the moment a zoom key is pressed, so a press at the limit still gets an answer. */
export function zoomKeyText(current: number, next: number, min: number, max: number): string {
  const label = 'Zoom ' + Math.round(next * 100) + '%';
  if (Math.abs(current - next) >= 0.001) return label;
  if (next >= max - 0.001) return label + ' · maximum';
  if (next <= min + 0.001) return label + ' · minimum';
  return label;
}

export type ZoomedKeyResult =
  | { kind: 'zoom'; delta: 1 | -1 }
  | { kind: 'pan'; dx: -1 | 0 | 1; dy: -1 | 0 | 1 }
  | { kind: 'toggle-pan' }
  | { kind: 'navigate'; direction: -1 | 1 }
  | { kind: 'seek'; direction: -1 | 1 }
  | { kind: 'default' };

/**
 * The TV remote's button map on the player. Built for a TV that sends only ▲ ▼ ◀ ▶ and OK
 * (as media keys on the user's Chromecast):
 *   - Not zoomed: ▲/▼ zoom, ◀/▶ previous/next, OK pause/play.
 *   - Zoomed:     ▲/▼ zoom, ◀/▶ pan left/right, OK switches to pan mode.
 *   - Pan mode:   ▲/▼/◀/▶ pan, OK switches back to zoom. Zooming out to 100% ends it.
 * `action` is what playerRemoteAction resolved for the key.
 */
export function zoomedKeyAction(
  action: string,
  state: { zoomed: boolean; panMode: boolean; mediaKeyDpad: boolean },
): ZoomedKeyResult {
  const { zoomed, panMode, mediaKeyDpad } = state;
  const vertical = action === 'zoom-in' || action === 'up' ? -1 : action === 'zoom-out' || action === 'down' ? 1 : 0;
  if (vertical) {
    if (zoomed && panMode && mediaKeyDpad) return { kind: 'pan', dx: 0, dy: vertical };
    return { kind: 'zoom', delta: vertical === -1 ? 1 : -1 };
  }
  // On a media-key D-pad, rewind/fast-forward ARE the horizontal arrows.
  // Elsewhere they're dedicated seek keys, independent of zoom.
  const arrow = action === 'right' ? 1 : action === 'left' ? -1 : 0;
  const seek = action === 'seek-forward' ? 1 : action === 'seek-back' ? -1 : 0;
  if (seek && !mediaKeyDpad) return { kind: 'seek', direction: seek };
  const direction = arrow || seek;
  if (direction) {
    if (zoomed) return { kind: 'pan', dx: direction, dy: 0 };
    return { kind: 'navigate', direction };
  }
  if (zoomed && mediaKeyDpad && ['select', 'play-pause', 'play', 'pause'].includes(action)) return { kind: 'toggle-pan' };
  return { kind: 'default' };
}

/** What the badge says after a key, so the current mode is always visible. */
export function framingBadge(zoom: number, panMode: boolean, mediaKeyDpad: boolean): string {
  const level = 'Zoom ' + Math.round(zoom * 100) + '%';
  if (zoom <= 1.001 || !mediaKeyDpad) return level;
  return panMode ? 'Pan mode · ▲▼◀▶ move · OK to zoom' : level + ' · ◀▶ pan · OK for pan mode';
}
