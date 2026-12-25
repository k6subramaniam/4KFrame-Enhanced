import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('../src/framing.ts', import.meta.url), 'utf8');
const { outputText: code } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { PendingFraming, manualFramingActive, zoomBadgeText, zoomKeyText, zoomedKeyAction, framingBadge } = await import(`data:text/javascript,${encodeURIComponent(code)}`);

test('ambient motion pauses while the view is zoomed or panned by hand', () => {
  assert.equal(manualFramingActive({ zoom: 1, panX: 0, panY: 0 }), false);
  assert.equal(manualFramingActive({ zoom: 1.2, panX: 0, panY: 0 }), true);
  assert.equal(manualFramingActive({ zoom: 1, panX: 0.1, panY: 0 }), true);
  assert.equal(manualFramingActive({ zoom: 1, panX: 0, panY: -0.1 }), true);
});

test('the zoom badge appears only when the zoom level changes', () => {
  assert.equal(zoomBadgeText(undefined, 1.4), '', 'not on the first config after loading');
  assert.equal(zoomBadgeText(1.2, 1.2), '');
  assert.equal(zoomBadgeText(1, 1.2), 'Zoom 120%');
  assert.equal(zoomBadgeText(1.4, 1.2), 'Zoom 120%');
  assert.equal(zoomBadgeText(1.2, 1), 'Zoom 100%');
});

test('a zoom press always gets an answer, even at the limits', () => {
  assert.equal(zoomKeyText(1, 1.2, 1, 3), 'Zoom 120%');
  assert.equal(zoomKeyText(3, 3, 1, 3), 'Zoom 300% · maximum');
  assert.equal(zoomKeyText(1, 1, 1, 3), 'Zoom 100% · minimum');
  assert.equal(zoomKeyText(1.4, 1.2, 1, 3), 'Zoom 120%');
});

test('the horizontal pair skips at every zoom and only pans after OK', () => {
  for (const mediaKeyDpad of [true, false]) {
    const at = (zoomed, panMode) => ({ zoomed, panMode, mediaKeyDpad });
    const right = mediaKeyDpad ? 'seek-forward' : 'right';
    const left = mediaKeyDpad ? 'seek-back' : 'left';
    const ok = mediaKeyDpad ? 'play-pause' : 'select';
    for (const zoomed of [true, false]) {
      assert.deepEqual(zoomedKeyAction('zoom-in', at(zoomed, false)), { kind: 'zoom', delta: 1 });
      assert.deepEqual(zoomedKeyAction('zoom-out', at(zoomed, false)), { kind: 'zoom', delta: -1 });
      assert.deepEqual(zoomedKeyAction(right, at(zoomed, false)), { kind: 'navigate', direction: 1 });
      assert.deepEqual(zoomedKeyAction(left, at(zoomed, false)), { kind: 'navigate', direction: -1 });
      assert.deepEqual(zoomedKeyAction(ok, at(zoomed, false)), { kind: zoomed ? 'toggle-pan' : 'default' });
    }
    const pan = at(true, true);
    assert.deepEqual(zoomedKeyAction(right, pan), { kind: 'pan', dx: 1, dy: 0 });
    assert.deepEqual(zoomedKeyAction(left, pan), { kind: 'pan', dx: -1, dy: 0 });
    assert.deepEqual(zoomedKeyAction('zoom-in', pan), { kind: 'pan', dx: 0, dy: -1 });
    assert.deepEqual(zoomedKeyAction('zoom-out', pan), { kind: 'pan', dx: 0, dy: 1 });
    assert.deepEqual(zoomedKeyAction(ok, pan), { kind: 'toggle-pan' });
    assert.deepEqual(zoomedKeyAction('next', pan), { kind: 'default' });
    assert.deepEqual(zoomedKeyAction('previous', pan), { kind: 'default' });
    assert.deepEqual(zoomedKeyAction(right, at(false, true)), { kind: 'navigate', direction: 1 });
  }
});

test('dedicated play, pause and seek keys retain their functions while zoomed', () => {
  for (const panMode of [true, false]) {
    const state = { zoomed: true, panMode, mediaKeyDpad: false };
    for (const action of ['play', 'pause', 'play-pause']) {
      assert.deepEqual(zoomedKeyAction(action, state), { kind: 'default' });
    }
    assert.deepEqual(zoomedKeyAction('seek-forward', state), { kind: 'seek', direction: 1 });
    assert.deepEqual(zoomedKeyAction('seek-back', state), { kind: 'seek', direction: -1 });
  }
});

test('the badge names the current mode and the way out', () => {
  assert.equal(framingBadge(1, false), 'Zoom 100%');
  assert.match(framingBadge(1.4, false), /140%.*skip.*OK to pan/);
  assert.match(framingBadge(1.4, true), /Pan 140%.*OK to finish/);
});

test('remote adjustments survive older echoes and yield to other controllers, timeouts and disconnects', () => {
  const pending = new PendingFraming();
  const a = { zoom: 1.1, panX: 0, panY: 0 };
  const b = { ...a, zoom: 1.2 };
  const c = { ...b, panX: 0.1 };
  pending.record(a, 0);
  pending.record(b, 20);
  pending.record(c, 30);
  assert.deepEqual(pending.reconcile(a, 150), c);
  assert.equal(pending.reconcile(c, 160), undefined, 'intermediate echo can be omitted');
  assert.equal(pending.reconcile(b, 170), undefined);
  pending.record(a, 200);
  pending.record(b, 250);
  assert.equal(pending.reconcile(c, 300), undefined, 'other controller wins');
  assert.equal(pending.reconcile(a, 305), undefined);
  pending.record(a, 400);
  pending.record(b, 500);
  assert.equal(pending.reconcile(a, 3500), undefined);
  pending.record(a, 3600);
  pending.record(b, 3700);
  pending.clear();
  assert.equal(pending.reconcile(a, 3800), undefined);
});
