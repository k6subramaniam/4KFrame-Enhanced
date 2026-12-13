import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const sourceUrl = new URL('../src/remoteKeys.ts', import.meta.url);
const source = await readFile(sourceUrl, 'utf8');
const { outputText: code } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { isMediaKeyDpadDevice, remoteAction, playerRemoteAction, STANDARD_MEDIA_KEY_CODES, describeRemoteKey, isTvRemoteSignal, isSamsungRemoteSignal, registerTizenMediaKeys, TIZEN_REGISTERED_KEYS } =
  await import(`data:text/javascript,${encodeURIComponent(code)}`);

test('Samsung Tizen numeric key codes resolve, which is the whole point of the module', () => {
  // A Tizen TV identifies remote buttons by number and often reports no usable `key` at
  // all, so these must resolve from `keyCode` alone.
  const cases = [
    [10252, 'play-pause'], // the ⏯ button on the Samsung One Remote
    [415, 'play'],
    [19, 'pause'],
    [413, 'stop'],
    [10233, 'next'],
    [10232, 'previous'],
    [428, 'next'], // ChannelDown
    [427, 'previous'], // ChannelUp
    [417, 'seek-forward'],
    [412, 'seek-back'],
    [10009, 'back'], // Return
    [37, 'left'], [38, 'up'], [39, 'right'], [40, 'down'],
    [13, 'select'],
  ];
  for (const [keyCode, expected] of cases) {
    assert.equal(remoteAction({ keyCode }), expected, `keyCode ${keyCode}`);
    // Tizen commonly sends 'Unidentified' rather than omitting `key`; it must not win.
    assert.equal(remoteAction({ key: 'Unidentified', keyCode }), expected, `Unidentified + ${keyCode}`);
  }
});

test('standard Chromium/Android media keyCodes resolve when key is empty', () => {
  // Android TV and some Chromium builds send only the Windows virtual-key number for the
  // media buttons, with `key` empty or 'Unidentified'.
  const cases = [
    [179, 'play-pause'], // MediaPlayPause
    [176, 'next'], // MediaTrackNext
    [177, 'previous'], // MediaTrackPrevious
    [178, 'stop'], // MediaStop
  ];
  for (const [keyCode, expected] of cases) {
    assert.equal(remoteAction({ keyCode }), expected, `keyCode ${keyCode}`);
    assert.equal(remoteAction({ key: '', keyCode }), expected, `empty key + ${keyCode}`);
    assert.equal(remoteAction({ key: 'Unidentified', code: '', keyCode }), expected, `Unidentified + ${keyCode}`);
    assert.equal(STANDARD_MEDIA_KEY_CODES[keyCode], expected);
  }
  assert.deepEqual(Object.keys(STANDARD_MEDIA_KEY_CODES).map(Number).sort(), [176, 177, 178, 179]);
});

test('standard media keyCodes change items on the player and are not Samsung evidence', () => {
  // Desktop keyboards send the same numbers, so they must not switch on the Samsung
  // zoom profile, and next/previous must stay next/previous even when it is on.
  for (const keyCode of [176, 177, 178, 179]) {
    assert.equal(isSamsungRemoteSignal({ keyCode }), false, `keyCode ${keyCode}`);
  }
  for (const samsung of [false, true]) {
    assert.equal(playerRemoteAction({ keyCode: 176 }, samsung), 'next');
    assert.equal(playerRemoteAction({ keyCode: 177 }, samsung), 'previous');
    assert.equal(playerRemoteAction({ keyCode: 179 }, samsung), 'play-pause');
    assert.equal(playerRemoteAction({ keyCode: 178 }, samsung), 'stop');
  }
  assert.equal(describeRemoteKey({ key: 'Unidentified', keyCode: 179 }), '- / - / 179 -> play-pause');
});

test('X11 media names Chromium emits on Linux/Tizen resolve', () => {
  const cases = [
    ['XF86AudioPlay', 'play'],
    ['XF86AudioPause', 'pause'],
    ['XF86AudioStop', 'stop'],
    ['XF86AudioNext', 'next'],
    ['XF86AudioPrev', 'previous'],
    ['XF86AudioForward', 'seek-forward'],
    ['XF86AudioRewind', 'seek-back'],
    ['XF86Back', 'back'],
  ];
  for (const [key, expected] of cases) {
    assert.equal(remoteAction({ key }), expected, key);
  }
});

test('standard key names still resolve, so desktop and Chromecast are unaffected', () => {
  const cases = [
    ['MediaPlayPause', 'play-pause'],
    ['MediaTrackNext', 'next'],
    ['MediaTrackPrevious', 'previous'],
    ['ChannelDown', 'next'],
    ['ChannelUp', 'previous'],
    ['ArrowDown', 'down'],
    ['ArrowUp', 'up'],
    ['Enter', 'select'],
    [' ', 'select'],
    ['n', 'next'],
    ['p', 'previous'],
    ['PageDown', 'next'],
    ['PageUp', 'previous'],
    ['+', 'zoom-in'],
    ['-', 'zoom-out'],
    ['0', 'reset-view'],
    ['Escape', 'back'],
    ['Backspace', 'back'],
    ['BrowserBack', 'back'],
  ];
  for (const [key, expected] of cases) {
    assert.equal(remoteAction({ key }), expected, key);
  }
});

test('key beats code beats keyCode', () => {
  // Typing 'n' means next whatever physical key produced it...
  assert.equal(remoteAction({ key: 'n', code: 'KeyN', keyCode: 78 }), 'next');
  // ...and `code` is consulted only when `key` says nothing useful.
  assert.equal(remoteAction({ key: 'Unidentified', code: 'MediaPlayPause' }), 'play-pause');
  // A numeric code must not override a name that already resolved.
  assert.equal(remoteAction({ key: 'ArrowUp', keyCode: 428 }), 'up');
});

test('unmapped keys are ignored rather than swallowed', () => {
  for (const event of [{ key: 'F7' }, { key: 'a' }, { keyCode: 9999 }, {}, { key: 'Unidentified' }]) {
    assert.equal(remoteAction(event), null, JSON.stringify(event));
  }
});

test('describeRemoteKey prints what a TV with no devtools cannot otherwise show', () => {
  assert.equal(describeRemoteKey({ key: 'Unidentified', keyCode: 10252 }), '- / - / 10252 -> play-pause');
  assert.equal(describeRemoteKey({ key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 }), 'ArrowDown / ArrowDown / 40 -> down');
  assert.equal(describeRemoteKey({ key: 'F7' }), 'F7 / - / - -> ignored');
});

test('registerTizenMediaKeys claims every media key, and is a no-op off Tizen', () => {
  const registered = [];
  const scope = { tizen: { tvinputdevice: { registerKey: (name) => registered.push(name) } } };
  assert.deepEqual(registerTizenMediaKeys(scope), [...TIZEN_REGISTERED_KEYS]);
  assert.deepEqual(registered, [...TIZEN_REGISTERED_KEYS]);

  // A plain browser (including Samsung's own) exposes no tizen object at all.
  assert.deepEqual(registerTizenMediaKeys({}), []);
  assert.deepEqual(registerTizenMediaKeys({ tizen: {} }), []);
});

test('one unsupported key name does not cost us the rest', () => {
  // Older TVs reject names they do not know, and an app missing the tv.inputdevice
  // privilege throws on all of them — neither may take down startup.
  const scope = {
    tizen: {
      tvinputdevice: {
        registerKey: (name) => {
          if (name === 'ChannelUp' || name === 'ChannelDown') throw new Error('unsupported');
        },
      },
    },
  };
  const got = registerTizenMediaKeys(scope);
  assert.equal(got.includes('MediaPlayPause'), true);
  assert.equal(got.includes('ChannelUp'), false);
  assert.equal(got.length, TIZEN_REGISTERED_KEYS.length - 2);

  const allThrow = { tizen: { tvinputdevice: { registerKey: () => { throw new Error('no privilege'); } } } };
  assert.deepEqual(registerTizenMediaKeys(allThrow), []);
});

test('Return is recognized even when a desktop-looking TV reports an inconsistent key name', () => {
  assert.equal(remoteAction({ key: 'Enter', keyCode: 10009 }), 'back');
  assert.equal(remoteAction({ key: 'Return' }), 'back');
  assert.equal(remoteAction({ key: 'Left' }), 'left');
  assert.equal(isTvRemoteSignal({ key: 'Enter', keyCode: 10009 }), true);
  assert.equal(isTvRemoteSignal({ key: 'MediaTrackNext' }), true);
  assert.equal(isTvRemoteSignal({ key: 'ArrowRight', keyCode: 39 }), false);
});

test('Samsung playback remote top/bottom zoom in/out for numeric and named skip keys', () => {
  for (const [event, expected] of [
    [{ keyCode: 10233 }, 'zoom-in'],
    [{ keyCode: 10232 }, 'zoom-out'],
    [{ key: 'ArrowDown', keyCode: 10233 }, 'zoom-in'],
    [{ key: 'ArrowUp', keyCode: 10232 }, 'zoom-out'],
    [{ key: 'MediaTrackNext' }, 'zoom-in'],
    [{ code: 'MediaTrackPrevious' }, 'zoom-out'],
    [{ key: 'XF86AudioNext' }, 'zoom-in'],
    [{ key: 'XF86AudioPrev' }, 'zoom-out'],
    [{ key: 'ArrowUp' }, 'zoom-in'],
    [{ key: 'ArrowDown' }, 'zoom-out'],
    [{ keyCode: 38 }, 'zoom-in'],
    [{ keyCode: 40 }, 'zoom-out'],
  ]) assert.equal(playerRemoteAction(event, true), expected, JSON.stringify(event));
});

test('remote menu navigation, channel keys and desktop mappings remain available', () => {
  assert.equal(playerRemoteAction({ key: 'ArrowUp' }, true, true), 'up');
  assert.equal(playerRemoteAction({ key: 'ArrowDown' }, true, true), 'down');
  assert.equal(playerRemoteAction({ key: 'MediaTrackNext' }, true, true), 'zoom-in');
  assert.equal(playerRemoteAction({ keyCode: 10232 }, true, true), 'zoom-out');
  for (const [event, expected] of [
    [{ key: 'ChannelDown' }, 'next'],
    [{ keyCode: 427 }, 'previous'],
    [{ key: 'MediaFastForward' }, 'seek-forward'],
    [{ key: 'MediaRewind' }, 'seek-back'],
    [{ key: 'MediaPlayPause' }, 'play-pause'],
    [{ key: 'ArrowLeft' }, 'left'],
    [{ key: 'ArrowRight' }, 'right'],
    [{ keyCode: 10009 }, 'back'],
    [{ key: 'n' }, 'next'],
  ]) assert.equal(playerRemoteAction(event, true), expected, JSON.stringify(event));
  assert.equal(playerRemoteAction({ key: 'ArrowUp' }, false), 'zoom-in');
  assert.equal(playerRemoteAction({ key: 'ArrowDown' }, false), 'zoom-out');
  assert.equal(playerRemoteAction({ key: 'ArrowUp' }, false, true), 'up');
  assert.equal(playerRemoteAction({ key: 'ArrowDown' }, false, true), 'down');
  assert.equal(playerRemoteAction({ key: 'MediaTrackNext' }, false), 'next');
  assert.equal(describeRemoteKey({ keyCode: 10233 }, 'zoom-in'), '- / - / 10233 -> zoom-in');
});

test('only distinctive Tizen numeric keys activate the Samsung zoom profile on an unknown browser', () => {
  for (const keyCode of [10009, 10252, 10232, 10233]) {
    assert.equal(isSamsungRemoteSignal({ keyCode }), true);
  }
  for (const event of [
    { key: 'MediaPlayPause', keyCode: 179 },
    { key: 'MediaTrackNext', keyCode: 176 },
    { key: 'MediaTrackPrevious', keyCode: 177 },
    { key: 'XF86AudioNext' },
    { code: 'MediaTrackPrevious' },
    { key: 'ChannelDown', keyCode: 428 },
    { key: 'BrowserBack' },
    { key: 'ArrowUp', keyCode: 38 },
    { key: 'ArrowDown', keyCode: 40 },
  ]) assert.equal(isSamsungRemoteSignal(event), false, JSON.stringify(event));
  assert.equal(isTvRemoteSignal({ key: 'MediaTrackNext' }), true, 'generic overlay policy remains available');
});

test('vertical playback arrows zoom on the very first press, with no Samsung evidence', () => {
  for (const event of [
    { key: 'ArrowUp' }, { key: 'Up' }, { code: 'ArrowUp' },
    { key: 'Unidentified', keyCode: 38 }, { key: 'MediaTrackPrevious', keyCode: 38 },
  ]) assert.equal(playerRemoteAction(event, false), 'zoom-in', JSON.stringify(event));
  for (const event of [
    { key: 'ArrowDown' }, { key: 'Down' }, { code: 'ArrowDown' },
    { key: 'Unidentified', keyCode: 40 }, { key: 'MediaTrackNext', keyCode: 40 },
  ]) assert.equal(playerRemoteAction(event, false), 'zoom-out', JSON.stringify(event));
  assert.equal(playerRemoteAction({ key: 'MediaTrackNext', keyCode: 176 }, false), 'next');
  assert.equal(playerRemoteAction({ key: 'MediaTrackPrevious', keyCode: 177 }, false), 'previous');
  assert.equal(playerRemoteAction({ key: 'PageUp', keyCode: 33 }, true), 'zoom-in');
  assert.equal(playerRemoteAction({ key: 'PageDown', keyCode: 34 }, true), 'zoom-out');
  assert.equal(playerRemoteAction({ key: 'PageUp', keyCode: 33 }, false), 'previous');
  assert.equal(playerRemoteAction({ key: 'PageDown', keyCode: 34 }, false), 'next');
});

test('a TV whose D-pad arrives as media keys zooms with ▲ and ▼ and still changes items with ◀ ▶', () => {
  // Exactly what the user's Chromecast reported in the ?debug=1 panel on Dec 13 2026.
  const up = { key: 'MediaTrackPrevious', keyCode: 177 };
  const down = { key: 'MediaTrackNext', keyCode: 176 };
  const left = { key: 'MediaRewind', keyCode: 227 };
  const right = { key: 'MediaFastForward', keyCode: 228 };
  const ok = { key: 'MediaPlayPause', keyCode: 179 };
  for (const samsung of [false, true]) {
    for (const menu of [false, true]) {
      assert.equal(playerRemoteAction(up, samsung, menu, true), 'zoom-in');
      assert.equal(playerRemoteAction(down, samsung, menu, true), 'zoom-out');
    }
  }
  assert.equal(playerRemoteAction(left, false, false, true), 'seek-back');
  assert.equal(playerRemoteAction(right, false, false, true), 'seek-forward');
  assert.equal(playerRemoteAction(ok, false, false, true), 'play-pause');
  // Anywhere else these are real media keys and keep skipping, even with a TV remote seen.
  assert.equal(playerRemoteAction(up, false), 'previous');
  assert.equal(playerRemoteAction(down, false), 'next');
});

test('only a Chromecast, or an explicit ?dpad=media, treats media keys as the D-pad', () => {
  const chromecast = 'Mozilla/5.0 (Linux; Android 14; Chromecast Build/UTTA.260813.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/158.0.8127.92 Mobile Safari/537.36';
  assert.equal(isMediaKeyDpadDevice(chromecast), true);
  assert.equal(isMediaKeyDpadDevice('Mozilla/5.0 (X11; Linux armv7l) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 CrKey/1.56.500000'), true);
  assert.equal(isMediaKeyDpadDevice('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/158.0 Safari/537.36'), false);
  assert.equal(isMediaKeyDpadDevice('Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 SamsungBrowser/3.0'), false);
  assert.equal(isMediaKeyDpadDevice('Mozilla/5.0 (Windows NT 10.0)', '?dpad=media'), true);
  assert.equal(isMediaKeyDpadDevice('Mozilla/5.0 (Windows NT 10.0)', '?debug=1'), false);
});
