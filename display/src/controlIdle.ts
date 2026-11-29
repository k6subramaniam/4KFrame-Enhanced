/** Keep controls readable longer on Samsung TVs, without changing desktop/mobile timing. */
export function controlIdleTimeouts(
  userAgent: string,
  scope: { tizen?: { tvinputdevice?: unknown } } = globalThis as never,
): { dimMs: number; hideMs: number } {
  // Installed Tizen apps expose tvinputdevice; Samsung's web browser normally reports
  // Tizen in its UA. Older Samsung browsers use SMART-TV without a Tizen version.
  // Exclude other identifiable platforms from that legacy fallback (and Samsung phones).
  const samsungTv = Boolean(scope.tizen?.tvinputdevice)
    || /\bTizen\b/i.test(userAgent)
    || (/\bSMART-TV\b/i.test(userAgent) && !/\b(?:Android|webOS|web0S|CrKey)\b/i.test(userAgent));
  const multiplier = samsungTv ? 2 : 1;
  return { dimMs: 1800 * multiplier, hideMs: 3800 * multiplier };
}
