import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('../src/framing.ts', import.meta.url), 'utf8');
const { outputText: code } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { manualFramingActive, zoomBadgeText, zoomKeyText, zoomedKeyAction, framingBadge } = await import(`data:text/javascript,${encodeURIComponent(code)}`);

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

test('TV button map: not zoomed, zoomed, and pan mode', () => {
  const at = (zoomed, panMode) => ({ zoomed, panMode, mediaKeyDpad: true });
  // Not zoomed: up/down zoom, left/right change items, OK falls through to pause.
  assert.deepEqual(zoomedKeyAction('zoom-in', at(false, false)), { kind: 'zoom', delta: 1 });
  assert.deepEqual(zoomedKeyAction('zoom-out', at(false, false)), { kind: 'zoom', delta: -1 });
  assert.deepEqual(zoomedKeyAction('seek-forward', at(false, false)), { kind: 'navigate', direction: 1 });
  assert.deepEqual(zoomedKeyAction('seek-back', at(false, false)), { kind: 'navigate', direction: -1 });
  assert.deepEqual(zoomedKeyAction('play-pause', at(false, false)), { kind: 'default' });
  // Zoomed: up/down still zoom, left/right pan, OK enters pan mode.
  assert.deepEqual(zoomedKeyAction('zoom-in', at(true, false)), { kind: 'zoom', delta: 1 });
  assert.deepEqual(zoomedKeyAction('seek-forward', at(true, false)), { kind: 'pan', dx: 1, dy: 0 });
  assert.deepEqual(zoomedKeyAction('seek-back', at(true, false)), { kind: 'pan', dx: -1, dy: 0 });
  for (const ok of ['select', 'play-pause', 'play', 'pause']) {
    assert.deepEqual(zoomedKeyAction(ok, at(true, false)), { kind: 'toggle-pan' }, ok);
  }
  // Pan mode: all four directions pan; up shows the top of the picture.
  assert.deepEqual(zoomedKeyAction('zoom-in', at(true, true)), { kind: 'pan', dx: 0, dy: -1 });
  assert.deepEqual(zoomedKeyAction('zoom-out', at(true, true)), { kind: 'pan', dx: 0, dy: 1 });
  assert.deepEqual(zoomedKeyAction('seek-back', at(true, true)), { kind: 'pan', dx: -1, dy: 0 });
  assert.deepEqual(zoomedKeyAction('play-pause', at(true, true)), { kind: 'toggle-pan' });
  // Next/previous keys and a desktop OK keep their usual meaning.
  assert.deepEqual(zoomedKeyAction('next', at(true, false)), { kind: 'default' });
  // Elsewhere: OK still pauses, rewind/fast-forward seek, arrows still pan.
  const desktop = { zoomed: true, panMode: false, mediaKeyDpad: false };
  assert.deepEqual(zoomedKeyAction('select', desktop), { kind: 'default' });
  assert.deepEqual(zoomedKeyAction('seek-forward', desktop), { kind: 'seek', direction: 1 });
  assert.deepEqual(zoomedKeyAction('seek-back', { ...desktop, zoomed: false }), { kind: 'seek', direction: -1 });
  assert.deepEqual(zoomedKeyAction('right', desktop), { kind: 'pan', dx: 1, dy: 0 });
  assert.deepEqual(zoomedKeyAction('zoom-in', { ...desktop, panMode: true }), { kind: 'zoom', delta: 1 });
});

test('the badge names the current mode', () => {
  assert.equal(framingBadge(1, false, true), 'Zoom 100%');
  assert.equal(framingBadge(1.4, false, true), 'Zoom 140% · ◀▶ pan · OK for pan mode');
  assert.equal(framingBadge(1.4, true, true), 'Pan mode · ▲▼◀▶ move · OK to zoom');
  assert.equal(framingBadge(1.4, false, false), 'Zoom 140%');
});
