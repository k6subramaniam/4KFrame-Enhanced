import { test } from 'node:test';
import { browser, withFixtureServer, assertBrowserFixture } from './browser-fixture.mjs';

test('display playback, navigation, seeking, shuffle and guarded deletion', { timeout: 150_000 }, async (t) => {
  if (!browser) {
    t.skip('Set CHROME_BIN or install Chromium to run the browser-level test.');
    return;
  }
  await withFixtureServer(4180, async (origin) => {
    await assertBrowserFixture(origin + '/tests/video-config.browser.html');
    await assertBrowserFixture(origin + '/tests/video-config.browser.html?dpad=media');
    await assertBrowserFixture(origin + '/tests/media-actions.browser.html?remote=samsung');
  });
});
