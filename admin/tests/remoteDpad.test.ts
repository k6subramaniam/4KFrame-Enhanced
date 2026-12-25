import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createRemoteFramingQueue, remotePressMoved, REMOTE_MOVE_CANCEL_PX } from '../src/remoteControls.js';

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const dpad = /<div class="remote-pan-keys"[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';

test('the phone remote arrow pad zooms with up and down and pans with left and right', () => {
  const actions = [...dpad.matchAll(/data-remote-crop-action="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(actions, ['zoom-in', 'pan-left', 'pan-right', 'zoom-out']);
});

test('reset is kept out of the arrow pad so a thumb sliding off an arrow cannot hit it', () => {
  assert.doesNotMatch(dpad, /data-remote-crop-action="reset"/);
  const head = /<div class="remote-framing-head">[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';
  assert.match(head, /data-remote-crop-action="reset"/);
});

test('a press that travels is treated as a scroll, not a key press', () => {
  const start = { x: 100, y: 100 };
  assert.equal(remotePressMoved(start, 104, 106), false);
  assert.equal(remotePressMoved(start, 100, 100 + REMOTE_MOVE_CANCEL_PX + 1), true);
});

test('arrow and zoom keys let a drag scroll the sheet', () => {
  const css = readFileSync(new URL('../../src/mediaActivity.css', import.meta.url), 'utf8');
  const keyRules = [...css.matchAll(/\.remote-(?:pan|zoom)-keys button \{[^}]*\}/g)].map(m => m[0]);
  assert.ok(keyRules.length >= 2);
  for (const rule of keyRules) assert.doesNotMatch(rule, /touch-action:none/);
});

test('up zooms the TV in and down zooms it out', async () => {
  let committed = { zoom: 1, panX: 0, panY: 0 };
  const queue = createRemoteFramingQueue({
    read: () => committed,
    commit: async (state) => { committed = state; },
    changed: () => {},
    failed: () => assert.fail('no failure'),
  });
  queue.activate('zoom-in');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.ok(committed.zoom > 1);
  queue.activate('zoom-out');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(committed.zoom, 1);
});

test('the arrow pad layout places zoom in on top and zoom out at the bottom', () => {
  const css = readFileSync(new URL('../../src/mediaActivity.css', import.meta.url), 'utf8');
  assert.match(css, /\.remote-pan-keys \[data-remote-crop-action="zoom-in"\] \{ grid-area:1\/2; \}/);
  assert.match(css, /\.remote-pan-keys \[data-remote-crop-action="zoom-out"\] \{ grid-area:3\/2; \}/);
});
