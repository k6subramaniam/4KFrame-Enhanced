import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const sourceUrl = new URL('../src/remoteKeys.ts', import.meta.url);
const source = await readFile(sourceUrl, 'utf8');
const { outputText: code } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { remoteAction, describeRemoteKey, isTvRemoteSignal, registerTizenMediaKeys, TIZEN_REGISTERED_KEYS } =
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
