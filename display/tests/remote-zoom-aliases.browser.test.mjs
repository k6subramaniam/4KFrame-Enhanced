import { test } from 'node:test';
import { browser, withFixtureServer, assertBrowserFixture } from './browser-fixture.mjs';

test('actual player handler zooms for TV media-key aliases and preserves desktop transport', { timeout: 240_000 }, async (t) => {
  if (!browser) {
    t.skip('Set CHROME_BIN or install Chromium to run the browser-level test.');
    return;
  }
  await withFixtureServer(4184, async (origin) => {
    await assertBrowserFixture(origin + '/tests/remote-settings.browser.html');
    await assertBrowserFixture(origin + '/tests/remote-zoom-aliases.browser.html?profile=samsung');
    await assertBrowserFixture(origin + '/tests/remote-zoom-aliases.browser.html?profile=chromecast');
    await assertBrowserFixture(origin + '/tests/remote-zoom-aliases.browser.html?profile=chromecast&pad=1');
    await assertBrowserFixture(origin + '/tests/remote-zoom-aliases.browser.html?profile=forced&dpad=media');
    await assertBrowserFixture(origin + '/tests/remote-zoom-aliases.browser.html?profile=desktop');
    await assertBrowserFixture(origin + '/tests/remote-zoom-aliases.browser.html?profile=ring&remote=ring');
  });
});
