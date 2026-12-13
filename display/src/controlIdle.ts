/** Recognize Samsung TVs in browsers and installed Tizen apps. */
export function isSamsungTv(
  userAgent: string,
  scope: { tizen?: { tvinputdevice?: unknown } } = globalThis as never,
): boolean {
  // Installed Tizen apps expose tvinputdevice; Samsung's web browser normally reports
  // Tizen in its UA. Older Samsung browsers use SMART-TV or SmartTV without a Tizen
  // version. Exclude other identifiable platforms and mobile Samsung browsers.
  const excluded = /\b(?:Android|webOS|web0S|CrKey|Mobile|iPhone|iPad|Windows)\b/i.test(userAgent);
  return Boolean(scope.tizen?.tvinputdevice)
    || /\bTizen\b/i.test(userAgent)
    || (!excluded && (
      /\bSMART[- ]?TV\b/i.test(userAgent)
      || (/\bSamsungBrowser\b/i.test(userAgent) && /\bLinux\b/i.test(userAgent) && !/\bX11\b/i.test(userAgent))
    ));
}

/** Keep controls readable longer on Samsung TVs, without changing desktop/mobile timing. */
export function controlIdleTimeouts(
  userAgent: string,
  scope: { tizen?: { tvinputdevice?: unknown } } = globalThis as never,
): { dimMs: number; hideMs: number } {
  const multiplier = isSamsungTv(userAgent, scope) ? 2 : 1;
  return { dimMs: 1800 * multiplier, hideMs: 3800 * multiplier };
}

export type ControlInput = 'remote' | 'focus' | 'pointer' | 'pointer-move' | 'touch';

/** Samsung button presses and focus/press emulation must not wake a hidden overlay.
 * Deliberate pointer movement, touch/pen taps and explicit Return remain available.
 * While visible, activity inside the controls still refreshes the idle timeout. */
export function shouldRevealPlayerControls(
  samsungTv: boolean, controlsVisible: boolean, input: ControlInput,
): boolean {
  return !samsungTv || controlsVisible || input === 'touch' || input === 'pointer-move';
}

/** Wait briefly before a hidden overlay opens so a synthetic pointer event arriving
 * just before a remote key cannot cause a flash. Ignore pointer emulation during
 * and immediately after remote navigation, including key release. */
export const POINTER_REVEAL_DELAY_MS = 100;
export const REMOTE_POINTER_GUARD_MS = 450;

export class RemotePointerGuard {
  private blockedUntil = -Infinity;
  private lastPoint: { x: number; y: number } | undefined;

  noteRemote(now: number): void {
    this.blockedUntil = now + REMOTE_POINTER_GUARD_MS;
  }

  allowsPointer(now: number): boolean {
    return now >= this.blockedUntil;
  }

  noteMovement(now: number, x: number, y: number): boolean {
    const previous = this.lastPoint;
    this.lastPoint = { x, y };
    // Samsung can emit both pointermove and mousemove for one motion, or emit
    // repeated move events without changing the pointer's coordinates.
    if (previous && previous.x === x && previous.y === y) return false;
    return this.allowsPointer(now);
  }
}
