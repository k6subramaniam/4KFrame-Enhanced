/** Recognize Samsung TVs in browsers and installed Tizen apps. */
export function isSamsungTv(
  userAgent: string,
  scope: { tizen?: { tvinputdevice?: unknown } } = globalThis as never,
): boolean {
  // Installed Tizen apps expose tvinputdevice; Samsung's web browser normally reports
  // Tizen in its UA. Older Samsung browsers use SMART-TV without a Tizen version.
  // Exclude other identifiable platforms from that legacy fallback (and Samsung phones).
  return Boolean(scope.tizen?.tvinputdevice)
    || /\bTizen\b/i.test(userAgent)
    || (/\bSMART-TV\b/i.test(userAgent) && !/\b(?:Android|webOS|web0S|CrKey)\b/i.test(userAgent));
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
