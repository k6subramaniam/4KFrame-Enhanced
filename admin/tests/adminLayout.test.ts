import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');

test('move to Trash is the last bulk action, apart from the Favorites buttons', () => {
  const bar = /<div id="bulk-toolbar"[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';
  const ids = [...bar.matchAll(/<button id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(ids.at(-1), 'bulk-delete');
});

test('Trash and the activity filters start folded so the library page stays short', () => {
  assert.match(html, /<details class="panel activity-details" id="trash-panel">/);
  assert.match(html, /<details id="activity-filters" class="activity-details">/);
  assert.doesNotMatch(html, /<details[^>]*id="(?:trash-panel|activity-filters)"[^>]*\sopen/);
});

test('rotate and flip sit behind their own toggle', () => {
  assert.match(html, /id="media-orient-toggle"[^>]*aria-expanded="false"/);
  const css = readFileSync(new URL('../../src/mediaActivity.css', import.meta.url), 'utf8');
  assert.match(css, /#media-transform-tools:not\(\.orient-open\) \[id\^="media-rotate-"\]/);
});

test('each navigation tab opens one screen and controls have unique DOM targets', () => {
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  assert.equal(ids.length, new Set(ids).size);
  const pages = [...html.matchAll(/data-page="([^"]+)"/g)].map(m => m[1]);
  assert.deepEqual(pages, ['library', 'people', 'remote', 'more']);
  for (const page of pages) assert.equal(html.split('data-view="' + page + '"').length, 2);
  for (const [, controls] of html.matchAll(/\saria-controls="([^"]+)"/g)) {
    for (const target of controls.split(/\s+/)) assert.ok(ids.includes(target), 'Missing target ' + target);
  }
});

test('destructive actions have distinct review steps and selection starts with cancel', () => {
  const review = /<dialog id="selection-review"[\s\S]*?<\/dialog>/.exec(html)?.[0] ?? '';
  assert.match(review, /value="cancel" autofocus/);
  assert.match(review, /id="selection-confirm" value="confirm"/);
  assert.match(html, /<dialog id="date-review"/);
  assert.doesNotMatch(html, /data-mode="delete"/);
});
