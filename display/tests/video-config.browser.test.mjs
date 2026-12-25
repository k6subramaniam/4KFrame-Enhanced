import { test } from 'node:test';
import { browser, withFixtureServer, assertBrowserFixture } from './browser-fixture.mjs';

test('active video keeps playback settings, item navigation and seeking separate', { timeout: 150_000 }, async (t) => {
  if (!browser) {
    t.skip('Set CHROME_BIN or install Chromium to run the browser-level test.');
    return;
  }
  await withFixtureServer(4180, async (origin) => {
    await assertBrowserFixture(origin + '/tests/video-config.browser.html');
    await assertBrowserFixture(origin + '/tests/video-config.browser.html?dpad=media');
  });
});
