import { test } from 'node:test';
import { browser, withFixtureServer, assertBrowserFixture } from './browser-fixture.mjs';

test('public quick actions and Samsung playback/pointer/Return behavior', { timeout: 240_000 }, async (t) => {
  if (!browser) {
    t.skip('Set CHROME_BIN or install Chromium to run the browser-level test.');
    return;
  }
  await withFixtureServer(4179, async (origin) => {
    await assertBrowserFixture(origin + '/tests/quick-actions.browser.html');
    await assertBrowserFixture(origin + '/tests/quick-actions.browser.html?settingsTest=1&controls=1');
    await assertBrowserFixture(origin + '/tests/quick-actions.browser.html?samsungRemoteTest=1');
    await assertBrowserFixture(origin + '/tests/quick-actions.browser.html?samsungRemoteTest=desktop');
    await assertBrowserFixture(origin + '/tests/quick-actions.browser.html?samsungRemoteTest=forced&remote=samsung');
  });
});
