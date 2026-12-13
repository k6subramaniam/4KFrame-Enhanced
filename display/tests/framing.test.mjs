import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('../src/framing.ts', import.meta.url), 'utf8');
const { outputText: code } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { manualFramingActive, zoomBadgeText, zoomKeyText } = await import(`data:text/javascript,${encodeURIComponent(code)}`);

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
