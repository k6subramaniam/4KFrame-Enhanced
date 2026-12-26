import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

async function load(name) {
  const source = await readFile(new URL('../src/' + name + '.ts', import.meta.url), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return import('data:text/javascript,' + encodeURIComponent(outputText));
}
const { PlaybackHistory } = await load('playbackHistory');
const { attachMediaGestures } = await load('gestures');

test('resume history keeps only unfinished, valid local clip positions', () => {
  const history = new PlaybackHistory();
  history.save('first', 37.75, 120);
  history.save('first', 0, 120);
  history.save('second', 2, 30);
  assert.equal(history.position('first', 120), 37);
  assert.equal(history.position('first', 20), undefined, 'skip a stale mark after shortening a clip');
  assert.equal(history.position('second', 30), undefined);
  history.save('first', 119, 120);
  assert.equal(history.position('first', 120), undefined);
  for (let i = 0; i < 50; i++) history.save('item-' + i, 42, 60);
  assert.equal(history.position('item-0', 60), undefined);
  assert.equal(history.position('item-49', 60), 42);
});

test('swipe navigates only on a deliberate, single-finger, unzoomed media gesture', t => {
  class Target extends EventTarget {
    onButton = false;
    closest() { return this.onButton ? this : null; }
  }
  globalThis.Element = Target;
  globalThis.window = { innerWidth: 400, innerHeight: 800 };
  t.after(() => { delete globalThis.Element; delete globalThis.window; });
  const target = new Target();
  const commands = [];
  let zoom = 1;
  attachMediaGestures(target, {
    getZoom: () => zoom, getPan: () => ({ panX: 0, panY: 0 }),
    setZoomPan: () => {}, resetZoomPan: () => {}, navigate: delta => commands.push(delta),
  });
  const fire = (event, x, y, id = 1, pointerType = 'touch') => target.dispatchEvent(Object.assign(new Event('pointer' + event), {
    pointerId: id, clientX: x, clientY: y, pointerType,
  }));
  fire('down', 280, 300); fire('up', 100, 305);
  fire('down', 100, 300); fire('up', 300, 290);
  fire('down', 100, 300); fire('up', 320, 600);
  fire('down', 100, 300); fire('up', 135, 300);
  fire('down', 100, 300, 1, 'mouse'); fire('up', 280, 300, 1, 'mouse');
  target.onButton = true;
  fire('down', 100, 300); fire('up', 320, 300);
  target.onButton = false;
  fire('down', 100, 300); fire('down', 150, 310, 2);
  fire('up', 150, 310, 2); fire('up', 320, 300);
  zoom = 1.5;
  fire('down', 100, 300); fire('up', 320, 300);
  assert.deepEqual(commands, [1, -1]);
});
