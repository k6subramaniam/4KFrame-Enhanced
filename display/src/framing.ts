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

/** Outside Pan, left/right always change items. Only OK opts into four-way panning. */
export function zoomedKeyAction(
  action: string,
  state: { zoomed: boolean; panMode: boolean; mediaKeyDpad: boolean },
): ZoomedKeyResult {
  const { zoomed, panMode, mediaKeyDpad } = state;
  const panning = zoomed && panMode;
  const vertical = action === 'zoom-in' || action === 'up' ? -1 : action === 'zoom-out' || action === 'down' ? 1 : 0;
  if (vertical) {
    if (panning) return { kind: 'pan', dx: 0, dy: vertical };
    return { kind: 'zoom', delta: vertical === -1 ? 1 : -1 };
  }
  // Only on a media-key D-pad do rewind/fast-forward represent horizontal arrows.
  const arrow = action === 'right' ? 1 : action === 'left' ? -1 : 0;
  const seek = action === 'seek-forward' ? 1 : action === 'seek-back' ? -1 : 0;
  if (seek && !mediaKeyDpad) return { kind: 'seek', direction: seek };
  const direction = arrow || seek;
  if (direction) {
    if (panning) return { kind: 'pan', dx: direction, dy: 0 };
    return { kind: 'navigate', direction };
  }
  // Chromecast sends the centre press as MediaPlayPause. Samsung has a
  // separate Play/Pause button which must still work at every zoom level.
  if (zoomed && (action === 'select' || (mediaKeyDpad && action === 'play-pause'))) return { kind: 'toggle-pan' };
  return { kind: 'default' };
}

export function framingBadge(zoom: number, panMode: boolean, holdToPan = false): string {
  const percent = Math.round(zoom * 100) + '%';
  if (zoom <= 1.001) return 'Zoom ' + percent;
  return panMode ? 'Pan ' + percent + ' · ↑ ↓ ← → move · OK to finish'
    : 'Zoom ' + percent + ' · ← → skip · ' + (holdToPan ? 'Hold OK to pan' : 'OK to pan');
}

/** Keep successive remote taps responsive even when the server is still
 * saving the previous view. Only superseded views we actually sent are
 * masked. Unrelated settings and changes from another controller still apply. */
export class PendingFraming {
  private sent: ManualFraming[] = [];
  private expires = 0;

  record(view: ManualFraming, now: number): void {
    if (now >= this.expires) this.clear();
    this.expires = now + 2500;
    this.sent.push(view);
    if (this.sent.length > 32) this.sent.shift();
  }

  reconcile(view: ManualFraming, now: number): ManualFraming | undefined {
    if (!this.sent.length) return;
    const index = this.sent.findIndex(item => item.zoom === view.zoom
      && item.panX === view.panX && item.panY === view.panY);
    if (index < 0 || now >= this.expires) {
      this.clear();
      return;
    }
    this.sent.splice(0, index + 1);
    return this.sent[this.sent.length - 1];
  }

  clear(): void {
    this.sent.length = 0;
  }
}
