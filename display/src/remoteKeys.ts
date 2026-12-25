/**
 * Resolve a key press from a TV remote into an action the display understands.
 *
 * TV browsers disagree about how a remote button identifies itself, and the disagreement is
 * not cosmetic — a key the page doesn't recognise is a button that does nothing:
 *
 *   - Desktop/Chromecast Chromium sets `event.key` to the standard name ('MediaPlayPause').
 *   - Chromium on Linux/Tizen often sets it to the X11 name instead ('XF86AudioPlay'), or
 *     to 'Unidentified' when it has no name for the key at all.
 *   - Samsung's Tizen platform identifies remote keys by **numeric code** — Play/Pause is
 *     10252, Channel Up is 427, Return is 10009 — and those are the only reliable
 *     discriminator on that hardware.
 *
 * So every lookup tries `key`, then `code`, then `keyCode`. Everything lives in one table
 * because the display previously kept two hand-written key lists (the navigation switch and
 * the "wake the on-screen controls" predicate) that had to be edited in step.
 *
 * Note what this cannot do: Samsung's own browser consumes some of these buttons before the
 * page sees them, and only an installed Tizen app can claim them back (see
 * `registerTizenMediaKeys`). Recognising a key is necessary, not sufficient.
 */

export type RemoteAction =
  | 'up' | 'down' | 'left' | 'right'
  | 'select'
  | 'play-pause' | 'play' | 'pause' | 'stop'
  | 'next' | 'previous'
  | 'seek-forward' | 'seek-back'
  | 'zoom-in' | 'zoom-out' | 'reset-view'
  | 'back';

/** `event.key` / `event.code` spellings, including the X11 names Chromium emits on Tizen. */
const BY_NAME: Record<string, RemoteAction> = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  Up: 'up',
  Down: 'down',
  Left: 'left',
  Right: 'right',

  Enter: 'select',
  OK: 'select',
  Select: 'select',
  NumpadEnter: 'select',
  ' ': 'select',
  Spacebar: 'select',
  Space: 'select',

  MediaPlayPause: 'play-pause',
  XF86AudioPlayPause: 'play-pause',
  MediaPlay: 'play',
  XF86AudioPlay: 'play',
  MediaPause: 'pause',
  XF86AudioPause: 'pause',
  MediaStop: 'stop',
  XF86AudioStop: 'stop',

  MediaTrackNext: 'next',
  XF86AudioNext: 'next',
  PageDown: 'next',
  ChannelDown: 'next',
  n: 'next',
  N: 'next',

  MediaTrackPrevious: 'previous',
  XF86AudioPrev: 'previous',
  PageUp: 'previous',
  ChannelUp: 'previous',
  p: 'previous',
  P: 'previous',

  MediaFastForward: 'seek-forward',
  XF86AudioForward: 'seek-forward',
  MediaRewind: 'seek-back',
  XF86AudioRewind: 'seek-back',

  '+': 'zoom-in',
  '=': 'zoom-in',
  Add: 'zoom-in',
  '-': 'zoom-out',
  _: 'zoom-out',
  Subtract: 'zoom-out',
  '0': 'reset-view',

  Return: 'back',
  Escape: 'back',
  Backspace: 'back',
  BrowserBack: 'back',
  GoBack: 'back',
  Back: 'back',
  XF86Back: 'back',
};

/**
 * Samsung Tizen numeric key codes.
 *
 * Taken from Samsung's Smart TV "Remote Control" key table. The arrows, Enter and Return
 * are delivered without registration; the media and channel keys are not (again, see
 * `registerTizenMediaKeys`).
 */
export const TIZEN_KEY_CODES: Record<number, RemoteAction> = {
  13: 'select',
  32: 'select',
  37: 'left',
  38: 'up',
  39: 'right',
  40: 'down',

  19: 'pause', // MediaPause
  413: 'stop', // MediaStop
  415: 'play', // MediaPlay
  10252: 'play-pause', // MediaPlayPause — the ⏯ button on the Samsung One Remote

  412: 'seek-back', // MediaRewind
  417: 'seek-forward', // MediaFastForward

  10232: 'previous', // MediaTrackPrevious
  10233: 'next', // MediaTrackNext
  427: 'previous', // ChannelUp
  428: 'next', // ChannelDown

  33: 'previous', // PageUp
  34: 'next', // PageDown

  10009: 'back', // Return
  27: 'back', // Escape
  8: 'back', // Backspace
};

/**
 * Windows virtual-key codes for the media keys, which Chromium reports as `keyCode`.
 *
 * Android TV and some Chromium builds send only these, with an empty or 'Unidentified'
 * `key`, so without them the ⏯ / ⏭ / ⏮ / ⏹ buttons would resolve to nothing. They are
 * not Samsung evidence: a desktop keyboard's media keys send the same numbers.
 */
export const STANDARD_MEDIA_KEY_CODES: Record<number, RemoteAction> = {
  179: 'play-pause', // MediaPlayPause
  176: 'next', // MediaTrackNext
  177: 'previous', // MediaTrackPrevious
  178: 'stop', // MediaStop
};

/** The subset of `event`'s fields this needs, so tests can pass a plain object. */
export interface RemoteKeyEvent {
  key?: string;
  code?: string;
  keyCode?: number;
}

/**
 * The action a remote key means, or null when the display has no use for it.
 *
 * `key` wins over `code` because a user typing 'n' on a keyboard means "next" while their
 * physical KeyN is irrelevant; `keyCode` is consulted last except for the unambiguous
 * Tizen Return code, which can be incorrectly labelled Enter.
 */
export function remoteAction(event: RemoteKeyEvent): RemoteAction | null {
  // Samsung Return is sometimes labelled Enter by a browser wrapper. The
  // distinctive numeric Return code is unambiguous even in that case.
  if (event.keyCode === 10009) return 'back';
  // Keep the dedicated Samsung Play/Pause distinct from the centre button.
  if (event.keyCode === 10252) return 'play-pause';
  const byKey = event.key ? BY_NAME[event.key] : undefined;
  if (byKey) return byKey;
  const byCode = event.code ? BY_NAME[event.code] : undefined;
  if (byCode) return byCode;
  const byNumber = typeof event.keyCode === 'number'
    ? TIZEN_KEY_CODES[event.keyCode] ?? STANDARD_MEDIA_KEY_CODES[event.keyCode]
    : undefined;
  return byNumber ?? null;
}

/**
 * The Samsung playback remote's top/bottom skip buttons control zoom on the
 * display. Depending on TV/browser mode, they arrive as MediaTrackNext /
 * MediaTrackPrevious, their Tizen numbers, or ordinary Up / Down arrows.
 *
 * Vertical directional buttons are zoom on the player itself, irrespective of
 * browser identity. Only the dedicated media-skip aliases require Samsung
 * evidence: ordinary desktop media keys must still change tracks.
 * Up/Down remain directional inside the explicitly opened remote menu.
 */
export function playerRemoteAction(
  event: RemoteKeyEvent,
  samsungRemote: boolean,
  menuActive = false,
  mediaKeyDpad = false,
): RemoteAction | null {
  const action = remoteAction(event);
  if (action === 'back') return action;

  // A WebView can report only the numeric code for the horizontal pair.
  if (mediaKeyDpad && !action && (event.keyCode === 227 || event.keyCode === 228)) {
    return event.keyCode === 227 ? 'seek-back' : 'seek-forward';
  }

  // Tizen's distinctive skip codes override browser wrappers with inconsistent
  // names. Keep this profile separate from the Chromecast media-key D-pad.
  if (samsungRemote && event.keyCode === 10233) return 'zoom-in';
  if (samsungRemote && event.keyCode === 10232) return 'zoom-out';

  // A real directional code is stronger evidence than a media-key label. Do
  // this before the skip aliases, including on Samsung and inside the menu.
  const up = action === 'up' || event.keyCode === 38 || event.code === 'ArrowUp';
  const down = action === 'down' || event.keyCode === 40 || event.code === 'ArrowDown';
  if (up) return menuActive ? 'up' : 'zoom-in';
  if (down) return menuActive ? 'down' : 'zoom-out';

  if (event.keyCode === 37 || event.code === 'ArrowLeft') return 'left';
  if (event.keyCode === 39 || event.code === 'ArrowRight') return 'right';

  // Normalize ONLY dedicated track aliases, not ChannelUp/PageUp/n/p. A TV
  // browser can supply the name, code, number, or a name with keyCode=0.
  const names = [event.key, event.code];
  const track = event.keyCode === 176 ? 'next'
    : event.keyCode === 177 ? 'previous'
    : names.some((name) => name === 'MediaTrackNext' || name === 'XF86AudioNext') ? 'next'
    : names.some((name) => name === 'MediaTrackPrevious' || name === 'XF86AudioPrev') ? 'previous'
    : null;

  // Recorded on the user's Chromecast: top = Previous/177, bottom = Next/176.
  // The same named-only events must not fall through to media navigation.
  if (mediaKeyDpad && track) return track === 'previous' ? 'zoom-in' : 'zoom-out';

  // The pictured Samsung skip layout is top Next, bottom Previous. Apply its
  // mapping consistently to both names and 176/177, but only with Samsung
  // evidence; desktop media keys must never activate this profile themselves.
  if (samsungRemote) {
    if (track) return track === 'next' ? 'zoom-in' : 'zoom-out';
    if (!menuActive && (event.keyCode === 33 || event.key === 'PageUp' || event.code === 'PageUp')) return 'zoom-in';
    if (!menuActive && (event.keyCode === 34 || event.key === 'PageDown' || event.code === 'PageDown')) return 'zoom-out';
  }

  return action;
}

/**
 * Only distinctive Samsung/Tizen numeric codes may activate the Samsung zoom
 * profile on a desktop-looking browser. Ordinary media key names, X11 names,
 * channel keys and standard arrow codes also occur on non-Samsung devices.
 */
export function isSamsungRemoteSignal(event: RemoteKeyEvent): boolean {
  return [10009, 10252, 10232, 10233].includes(event.keyCode ?? -1);
}

/** Generic remote/media input signal for overlay policy, not platform identity. */
export function isTvRemoteSignal(event: RemoteKeyEvent): boolean {
  return [10009, 10252, 10232, 10233, 412, 413, 415, 417, 427, 428].includes(event.keyCode ?? -1)
    || [event.key, event.code].some((name) => Boolean(name && /^(?:Media(?:Track|Play|Pause|Stop|FastForward|Rewind)|XF86|Channel(?:Up|Down)|BrowserBack$|GoBack$|Back$|Return$)/.test(name)));
}

/** One-line description of a press for the `?debug=1` panel on a TV with no devtools. */
export function describeRemoteKey(event: RemoteKeyEvent, action = remoteAction(event)): string {
  const key = event.key && event.key !== 'Unidentified' ? event.key : '-';
  const code = event.code || '-';
  const num = typeof event.keyCode === 'number' && event.keyCode ? event.keyCode : '-';
  return `${key} / ${code} / ${num} -> ${action ?? 'ignored'}`;
}

/**
 * Media and channel keys Samsung's platform withholds from an app until it asks for them.
 *
 * Arrows, Enter and Return arrive without this. Everything here does not: on a packaged
 * Tizen app the keydown simply never fires unless the key is registered, which is why the
 * ⏯ button appears dead even though the handler for it exists.
 */
export const TIZEN_REGISTERED_KEYS = [
  'MediaPlayPause', 'MediaPlay', 'MediaPause', 'MediaStop',
  'MediaRewind', 'MediaFastForward',
  'MediaTrackPrevious', 'MediaTrackNext',
  'ChannelUp', 'ChannelDown',
] as const;

interface TizenInputDevice {
  registerKey(name: string): void;
}

/**
 * Claim the media keys on Samsung hardware. Returns the names that registered.
 *
 * A no-op anywhere else, including in the TV's own web browser: `tizen.tvinputdevice` is
 * exposed to installed applications, not to pages. Each key is registered separately so one
 * unsupported name on an older TV doesn't cost us the rest, and the whole thing is wrapped
 * because a missing `tv.inputdevice` privilege throws rather than returning an error.
 */
export function registerTizenMediaKeys(
  scope: { tizen?: { tvinputdevice?: TizenInputDevice } } = globalThis as never,
): string[] {
  const device = scope.tizen?.tvinputdevice;
  if (!device || typeof device.registerKey !== 'function') return [];
  const registered: string[] = [];
  for (const name of TIZEN_REGISTERED_KEYS) {
    try {
      device.registerKey(name);
      registered.push(name);
    } catch {
      // Older TVs don't know every name, and an app without the tv.inputdevice
      // privilege throws on all of them. Neither is worth failing startup over.
    }
  }
  return registered;
}

/**
 * Devices whose remote D-pad arrives as media keys rather than arrows. Chromecast with
 * Google TV runs the frame in a WebView whose user agent says "Chromecast"; the Cast
 * receiver's own browser says "CrKey". `?dpad=media` opts any other device in.
 */
export function isMediaKeyDpadDevice(userAgent: string, search = ''): boolean {
  return /\bChromecast\b|\bCrKey\b/i.test(userAgent) || new URLSearchParams(search).get('dpad') === 'media';
}
