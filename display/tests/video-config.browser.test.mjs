import { test } from 'node:test';
import { browser, withFixtureServer, assertBrowserFixture } from './browser-fixture.mjs';

test('config events synchronize active video playback and surface restart rejection', { timeout: 90_000 }, async (t) => {
  if (!browser) {
    t.skip('Set CHROME_BIN or install Chromium to run the browser-level test.');
    return;
  }
  await withFixtureServer(4180, async (origin) => {
    await assertBrowserFixture(origin + '/tests/video-config.browser.html');
  });
});
