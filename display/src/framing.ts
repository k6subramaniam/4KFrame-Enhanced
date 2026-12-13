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
