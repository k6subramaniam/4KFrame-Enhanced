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
