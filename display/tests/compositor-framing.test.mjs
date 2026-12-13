import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

// framingForSlot is pure; strip the compositor's runtime import of the shared package.
const source = (await readFile(new URL('../src/compositor.ts', import.meta.url), 'utf8'))
  .replace(/import \{[\s\S]*?\} from '@4kframe\/shared';/, '');
const { outputText: code } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { framingForSlot } = await import(`data:text/javascript,${encodeURIComponent(code)}`);

test('a single photo takes the zoom and pan with its fill mode', () => {
  assert.deepEqual(framingForSlot(1, { fillMode: 'cover', zoom: 1.4, panX: 0.2, panY: -0.1 }),
    { fit: 'cover', zoom: 1.4, panX: 0.2, panY: -0.1 });
  assert.equal(framingForSlot(1, { fillMode: 'blur', zoom: 1, panX: 0, panY: 0 }).fit, 'contain');
});

test('paired portrait photos also zoom and pan, instead of staying at 1x', () => {
  assert.deepEqual(framingForSlot(2, { fillMode: 'contain', zoom: 1.6, panX: -0.3, panY: 0 }),
    { fit: 'cover', zoom: 1.6, panX: -0.3, panY: 0 });
});

test('out-of-range or missing values are clamped', () => {
  assert.deepEqual(framingForSlot(1, { fillMode: 'cover', zoom: 9, panX: -4, panY: Number.NaN }),
    { fit: 'cover', zoom: 3, panX: -1, panY: 0 });
});
