import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createRemoteFramingQueue } from '../src/remoteControls.js';

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');
const dpad = /<div class="remote-pan-keys"[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';

test('the phone remote arrow pad zooms with up and down and pans with left and right', () => {
  const actions = [...dpad.matchAll(/data-remote-crop-action="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(actions, ['zoom-in', 'pan-left', 'reset', 'pan-right', 'zoom-out']);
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
