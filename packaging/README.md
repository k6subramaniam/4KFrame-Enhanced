# Platform packaging

The **display** app (`/display`) is a single web artifact that runs on every target.
This directory holds the thin per-platform wrappers.

## Chromecast (Custom Web Receiver)
- The built display page *is* the receiver. Deploy `display/dist` to an HTTPS URL.
- Register an application id at the [Cast SDK Developer Console](https://cast.google.com/publish)
  and point it at that URL. Put the id in `packaging/cast/receiver.json` and set
  `VITE_CAST_APP_ID` when building the admin (sender).
- Sender ↔ receiver control flows over the custom namespace
  `urn:x-cast:com.4kframe.control`: the admin sends `ControlMessage`s (`cast` / `next` /
  `previous` / `config`), and the display receiver bridges them onto its backend WebSocket,
  reusing the exact protocol used by the in-browser admin. The receiver framework is loaded
  on-device only (Chromecast/Android TV user-agents), so other displays stay dependency-free.

## Samsung TV (Tizen)
- Tizen apps are HTML5/JS. `packaging/tizen/config.xml` points the app at the display.
- Package with Tizen Studio (`tizen build-web` / `tizen package -t wgt`) or load the
  display URL in the TV browser for a quick start.
- **Remote keys.** The D-pad, Enter and Return reach the page either way, and the display
  maps them to prev/next (▲/▼), seek-or-navigate (◀/▶), play-pause (OK) and the on-screen
  controls (Return). The remote's ⏯ / ⏮ / ⏭ / Ch▲▼ buttons only reach a **packaged app**:
  Samsung withholds them until `tizen.tvinputdevice.registerKey()` claims them, which needs
  the `tv.inputdevice` privilege already declared in `config.xml`. In the TV's own browser
  those buttons stay with the system and the D-pad is the whole interface.
- Open the display with `?debug=1` to see each press as `key / code / keyCode -> action`,
  which is the only way to tell from the couch what a given set actually sends.

## Android TV
- `packaging/androidtv` is a thin Trusted Web Activity / WebView wrapper around the
  display URL, plus a home-screen channel. Build with Android Studio / Bubblewrap.

See the repository `README.md` "Deployment" section for the full flow.
