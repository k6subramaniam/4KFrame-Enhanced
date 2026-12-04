import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('../src/controlIdle.ts', import.meta.url), 'utf8');
const { outputText: code } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
const { controlIdleTimeouts, isSamsungTv, shouldRevealPlayerControls } = await import(`data:text/javascript,${encodeURIComponent(code)}`);

const standard = { dimMs: 1800, hideMs: 3800 };
const doubled = { dimMs: 3600, hideMs: 7600 };

test('Samsung TV browser gets twice the normal idle intervals', () => {
  for (const ua of [
    'Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0) AppleWebKit/537.36 SamsungBrowser/3.0',
    'Mozilla/5.0 (SMART-TV; Linux; WebKit/537.42) SmartTV Safari/537.42',
    'Mozilla/5.0 (Linux; Tizen 8.0)',
  ]) assert.deepEqual(controlIdleTimeouts(ua, {}), doubled, ua);
});

test('installed Tizen app is recognized even with a generic browser user agent', () => {
  assert.deepEqual(controlIdleTimeouts('Mozilla/5.0', { tizen: { tvinputdevice: {} } }), doubled);
});

test('desktop, Samsung phones, Chromecast and other identified TV platforms retain existing timings', () => {
  for (const ua of [
    'Mozilla/5.0 (Windows NT 10.0) Chrome/131.0.0.0',
    'Mozilla/5.0 (Linux; Android 14; SAMSUNG SM-S928B) SamsungBrowser/27.0',
    'Mozilla/5.0 (Linux) CrKey/1.56',
    'Mozilla/5.0 (SMART-TV; Linux; webOS) AppleWebKit/537.36',
    'Mozilla/5.0 (SMART-TV; Android 12) Chrome/131.0.0.0',
    '',
  ]) assert.deepEqual(controlIdleTimeouts(ua, {}), standard, ua);
});

test('Samsung button presses and focus do not reveal hidden controls, but pointer movement does', () => {
  const samsung = isSamsungTv('Mozilla/5.0 (SMART-TV; Linux; Tizen 6.0)', {});
  for (const input of ['remote', 'focus', 'pointer']) {
    assert.equal(shouldRevealPlayerControls(samsung, false, input), false, input);
    assert.equal(shouldRevealPlayerControls(samsung, true, input), true, input);
  }
  assert.equal(shouldRevealPlayerControls(samsung, false, 'touch'), true);
  assert.equal(shouldRevealPlayerControls(samsung, false, 'pointer-move'), true);
  assert.equal(shouldRevealPlayerControls(samsung, true, 'pointer-move'), true);
});

test('other devices preserve the existing auto-reveal behavior', () => {
  for (const input of ['remote', 'focus', 'pointer', 'pointer-move', 'touch']) {
    assert.equal(shouldRevealPlayerControls(false, false, input), true, input);
  }
});
