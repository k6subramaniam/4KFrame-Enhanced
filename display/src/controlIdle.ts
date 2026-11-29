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

export type ControlInput = 'remote' | 'focus' | 'pointer' | 'touch';

/** A Samsung remote may also generate mouse/pointer or focus events. None should
 * wake a hidden overlay. Touch/pen taps and explicit open commands remain available;
 * once visible, all ordinary activity still refreshes the idle timeout. */
export function shouldRevealPlayerControls(
  samsungTv: boolean, controlsVisible: boolean, input: ControlInput,
): boolean {
  return !samsungTv || controlsVisible || input === 'touch';
}
