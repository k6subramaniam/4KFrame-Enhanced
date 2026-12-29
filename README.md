# 4KFrame Enhanced

An enhanced, **web-first** re-imagining of the original *4kFrame – Photo Slideshow
Server*. It displays a looping 4K slideshow of **photos and videos** with beautiful GPU
transitions, and is managed from any browser on your network. Compared to the original
Android-only app it adds **video playback**, **Google Photos** (on-demand import via
Google's Photo Picker), and **casting** (native Google Cast, a companion PWA, and the
classic web "cast to frame").

## Why web-first?

The display must run on **Chromecast / Android TV *and* Samsung TVs**. Samsung TVs run
Tizen (not Android), so a native Android app can't cover them. The web is the one runtime
common to all three — and a Chromecast **Custom Web Receiver** *is* a web app, so the
display page doubles as the Cast receiver. One display codebase, every TV.

```
/server     Node.js + TypeScript backend ("frame brain"): API, WebSocket, media pipeline
/display    WebGL/HTML5 slideshow (runs on the TV; also the Chromecast receiver)
/admin      Admin + companion PWA (upload, cast/view/delete, settings, Google Photos)
/shared     Shared types: config schema, API contracts, filename helpers
/packaging  Tizen / Android TV / Cast wrappers
```

## Architecture

A small always-on **backend** (Raspberry Pi / mini-PC / NAS / Docker on your LAN) stores
and processes media and coordinates casting. Thin **display clients** on each TV pull from
it over a **WebSocket** (replacing the original's polling) and render the slideshow. This
preserves the original's LAN-first, no-cloud-required design while supporting heavier
video + Google Photos workloads that shouldn't run on a TV.

## Quick start (development)

```bash
npm install
npm run build:shared          # build shared types first
npm run dev:server            # backend on http://localhost:9095
npm run dev:display           # display on http://localhost:5173 (proxies to backend)
npm run dev:admin             # admin   on http://localhost:5174
```

Open the admin, drag in some photos/videos, switch to **Cast** mode and click one — it
appears on the display.

## Production (Docker, LAN device)

```bash
docker compose up --build -d   # serves admin + display + API on :9095 (and :9096 HTTPS)
```

- Display: `http://<frame-host>:9095/` (or `https://<frame-host>:9096/`)
- Admin:   `http://<frame-host>:9095/admin/`

See **[DEPLOY.md](DEPLOY.md)** for the full walkthrough — choosing a host, Google Photos on a
LAN without a domain, showing the frame on a TV (smart-TV browser or a Raspberry Pi kiosk),
backups, and updates.

### HTTPS
HTTPS is served on **:9096**. On first boot the server **self-signs** a certificate (via
`openssl`) into the data volume, with `localhost` and the LAN IP in its SAN — browsers will
show a one-time "not trusted" warning. To use your own (trusted) certificate, set
`FRAME_TLS_CERT` / `FRAME_TLS_KEY` to its paths, or disable HTTPS with `FRAME_DISABLE_HTTPS=1`.
HTTPS is required for PWA install and to serve the display as a publicly reachable Cast
receiver.

### Admin authentication
Locking the admin protects the admin UI, all management/control APIs and the **display
WebSocket (`/ws`)** (one login per browser, 30-day cookie). Chromecast, kiosk, and
TV-browser display clients must be opened after authenticating in that browser/session so
the cookie is available to `/ws`; otherwise the server closes the socket before sending
slideshow state or accepting remote controls. For a documented private LAN deployment where
unauthenticated TV access is acceptable, leave auth unconfigured; in that mode `/ws` remains
open to LAN display clients and their TV remote controls. Locking is strongly recommended
for any **public/cloud** deployment — without it the admin and your library are open to
anyone with the URL. Two methods, usable together:

- **Google sign-in (recommended):** set **`FRAME_ADMIN_EMAILS`** to a comma-separated list
  of allowed Google accounts (e.g. `FRAME_ADMIN_EMAILS=you@gmail.com`). Reuses the same
  `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` as the Google Photos integration — just add
  `<frame-url>/api/auth/google/callback` as a second **Authorized redirect URI** on that
  OAuth client (e.g. `https://4k.up.railway.app/api/auth/google/callback`). The admin login
  screen then shows **"Sign in with Google"**; only allowlisted, verified emails get in.
- **Password fallback:** set **`FRAME_ADMIN_PASSWORD`** to also (or only) allow a shared
  password. Keeping it set alongside Google sign-in means a misconfigured OAuth client
  can't lock you out; unset it to make Google sign-in the only way in.

Optional: `FRAME_AUTH_SECRET` pins the cookie-signing secret (otherwise it's derived from
the password, or auto-generated and persisted in the data volume), and
`FRAME_ADMIN_GOOGLE_REDIRECT_URI` overrides the sign-in callback URL if the frame runs
behind a proxy that rewrites `Host`.

### Runtime dependencies
- **ffmpeg** (in the Docker image) — video posters & transcoding. Videos that aren't already
  a TV-friendly H.264/AAC MP4 are **automatically transcoded in the background** (to H.264 /
  yuv420p + AAC, `+faststart`, ≤4K) so they play on Chromecast/TV browsers; the original is
  served until the transcode finishes. Without ffmpeg, videos are served as-is and posters
  are skipped.
- **openssl** (in the Docker image) — self-signs the HTTPS cert on first boot. Without it,
  HTTPS is skipped and HTTP still serves.
- **sharp** (optional npm dependency) — image variant generation. Without it, originals
  are served as-is.

### Duplicate names

**Duplicate names** groups files whose names match apart from copy markers such as
`(1)`, `[2]`, ` copy`, ` - Copy (3)`, `Copy of …` and `~2`. A trailing `-1` or `_2` counts
only when the plain name is also in the library, so numbered shots such as `trip_1` and
`trip_2` are not grouped. Photos and videos are compared separately. Each group marks the
file to keep: the unmarked name, then the largest, then the oldest. **Select extra copies**
selects the rest (by default only copies the same size as the kept file), and **Move to
Trash** asks for confirmation. A group can never lose its last file, and Trash keeps the
copies restorable for the retention period.

### File size and auto face match

In **Media library → File size**, drag the two handles of the size slider, or type a
minimum, a maximum or both. The slider is logarithmic, so small photos and large videos
both get room, and its right end follows the largest file in the library. Dragging fills
in the fields, and typing moves the handles. Each field
accepts decimals and has its own KB, MB or GB selector. Custom limits include both
endpoints. **Any size** clears both limits. Size totals use the recorded upload
size or, for older items, the size of the stored file when available.

Under **People & face matches**, select a suggested group to see its photos and
videos. The **Similar faces** filter includes groups in two or more separate files.
Repeated frames in one video count once. Review suggestions before taking action.
The system never assigns a person's name automatically, and sampled video frames
can miss brief appearances.

Matching is opt-in. Set `FRAME_ENABLE_FACE_MATCH=1` for local face detection, then
`FRAME_AUTO_FACE_MATCH=new` for comparison of new uploads and imports. Choose
**Scan existing media** to include older files, or configure `FRAME_AUTO_FACE_MATCH=all`.
Pause and resume from the same panel, which also estimates the time left. Several files
are scanned at once (`FRAME_FACE_WORKERS`, default 3), and a redeploy resumes the scan
where it stopped. See [deployment notes](DEPLOY.md#smart-face-match-privacy-optional)
for model, privacy and storage details.

## Google Photos

Import is built on Google's **[Photo Picker API](https://developers.google.com/photos/picker)**.
Google retired broad Library API access in March 2025, so apps can no longer list a user's
albums or auto-sync them — instead the user explicitly **picks** the photos/videos to import,
and the frame downloads just those. (There is no automatic album sync — that capability was
removed by Google.)

### 1. Create OAuth credentials (not an API key)
The Photos Picker API authorizes per user via **OAuth 2.0** — an **API key will not work**, and
note this is the *Photos* Picker API, not the similarly-named *Google Picker API* (a Drive widget).

In [Google Cloud Console](https://console.cloud.google.com/):
1. **APIs & Services → Library →** enable **"Photos Picker API"**.
2. **OAuth consent screen →** add the scope `…/auth/photospicker.mediaitems.readonly`, and add
   your Google account under **Test users** (while the app is in *Testing*).
3. **Google Auth Platform → Clients → Create client → Web application** (or **Credentials → Create credentials → OAuth client ID → Web application** in the older UI). Add an
   **Authorized redirect URI** matching your deployment (see below). Copy the **Client ID** and
   **Client secret**.

### 2. Configure the frame
Copy `.env.example` to `.env` (gitignored) and fill in:

```
GOOGLE_CLIENT_ID=...apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=...
GOOGLE_REDIRECT_URI=<frame-url>/api/google/callback
```

Pick the `<frame-url>` that matches where you run it — and register that **exact** value as the
OAuth redirect URI:

| Deployment | `GOOGLE_REDIRECT_URI` |
|---|---|
| Railway | `https://4kframe-enhanced-production.up.railway.app/api/google/callback` |
| Docker on a LAN host | `http://<frame-host>:9095/api/google/callback` |
| GitHub Codespace | `https://<codespace>-9095.app.github.dev/api/google/callback` |
| Local dev | `http://localhost:9095/api/google/callback` |

> **Codespace note:** set the forwarded **port 9095 to Public** during the OAuth flow, so
> Google's redirect back to the callback isn't intercepted by GitHub's auth page.

Then `docker compose up -d`. In the admin: **Connect Google Photos → Import from Google Photos**,
pick items in Google's UI, and they're imported onto the frame.

## Casting

- **Google Cast** — deploy the display as a Custom Web Receiver (see `packaging/`), set
  `VITE_CAST_APP_ID` for the admin sender. Cast from Google Photos or the companion.
- **Companion / web** — the admin PWA's Cast mode pushes any item to the frame over the
  LAN via `POST /api/cast/:id`.

### Playback, uploads and saved playlists

- **Shuffle** changes upcoming playback for the shared frame. Switch it off to keep the current photo or video playing and continue from its position in the original playlist or the selected library sort. This leaves the saved order unchanged.
- **Delete** opens a confirmation for the displayed photo or video on a player with library access. For paired photos, select one thumbnail. Press Back or choose **Cancel** to dismiss. Changing the item also cancels the prompt. **Move to Trash** removes the item from the shared library and allows recovery in Admin for 30 days.
- In the public player, open **Display settings** to change video speed, resume an unfinished video or check **Picture details**. Cinema hides the clock, captions and QR on this display. Resume positions and remote preferences live in this browser. Playback commands affect the shared frame.
- In **Admin → Library**, select items and use **Save playlist**. Under **More → Playlists & schedules**, play a list now or choose weekdays, time and time zone. A scheduled start replaces the active queue, skips unavailable files, and releases Pause and Hold. A missed start while the server is offline waits for the next scheduled occurrence.
- After a failed upload, retry just that file or skip it. Reselecting the same unchanged file in this browser within a day can resume its saved chunks.
- **Admin → More → Media quality & originals** controls new uploads and imports. High quality up to 4K is the default. Choose 1080p for smaller playback copies, Standard for simple resizing, or opt into local AI for eligible files. Photos and videos can be switched off independently. Existing items are untouched unless you confirm **Optimize existing library** or request an individual upgrade. Targets preserve orientation and aspect ratio, and items already at target are skipped. Undo an enhancement before switching methods at the same size.
- **Download original** returns the bytes retained at ingestion. Originals cannot be reconstructed for earlier uploads if they were discarded. **Undo enhancement** restores the pre-enhancement playback copy, including any necessary TV compatibility conversion. Emptying Trash permanently deletes retained originals along with the other assets.
- Processing runs one job at a time and requires extra disk space. AI uses a bundled FSRCNN 2× model with CPU inference and resizing. It can change textures, cannot recover guaranteed detail, and may take hours on video. It uses the average frame rate for video. Use High for variable frame rates. The Docker image includes the model and runtime. For a local setup point `FRAME_AI_PYTHON` at a Python 3.11 environment with the pins in Dockerfile and run `"$FRAME_AI_PYTHON" server/models/enhance/restore.py check`. FFmpeg and FFprobe are required for video processing.
- Back up the complete data volume, including `photos/`, `originals/`, `playlists.json` and `optimization.json`. The metadata export alone does not include the playback assets, originals, playlist definitions or optimization preferences.

### TV remote / keyboard control
On a protected frame, sign in on the TV itself. If your session expires, the
player focuses **Sign in and return to playback**. Press centre and complete
sign-in on the same trusted browser. This uses the existing admin session,
so use a trusted device. Playback then resumes with the same remote options.
A temporary network outage still reconnects automatically.

**Samsung remote with the Browser app on Chromecast** — a press on the ring
or Play/Pause performs the action and brings up the compact playback bar.
The bar fades after a few seconds. You can keep using the ring while it's visible.

| Physical button | During playback | In Pan mode |
| --- | --- | --- |
| **Right / Left** | Next / previous item at any zoom | Move right / left |
| **Up / Down** | Zoom in / out by 10 percentage points (100% to 300%) | Move up / down |
| **Tap centre** | Pause or resume at any zoom | Finish panning |
| **Hold centre for 0.6 s** | Enter Pan when zoomed | Finish panning |
| **Back / Return** | Focus the controls for menu navigation | Finish panning |

The separate Play/Pause button also operates playback when the TV forwards it.
Some remotes send centre and Play/Pause as the same key. The player handles the
ring's media-key messages and Android Media Session actions in either order.
Hold requires the browser to deliver a press and a release. After panning, tap
centre or Back, then Right to skip without losing your zoom or position.
Zooming out to 100% recentres the picture. Skipping while paused keeps the next
item paused. **−10s**, **+10s** and the timeline move within a video.

If Browser moves a cursor when you press the ring, open `/?remote=ring` on the TV.
This optional mode interprets straight cursor movement as directions and a click
anywhere on the picture as centre. It replaces touch gestures and pointer selection
on the wheel. Return to `/` for normal mouse operation. The player can only react
to events delivered by the TV and Browser.

In **Display settings → TV remote**, choose **Wheel** for the circular controls
or **Compact** for the bar. Adjust the timeout or use **Test a button**, then
choose an action and press the corresponding remote key. **Reset buttons**
clears these assignments. Back and menu navigation stay available.
You can also click the picture when the bar is hidden or open `/?pad=1`. **Keep open** pins the wheel on this device. Select it again
and open `/` to return to the compact bar. The URL `/?pad=always` keeps the wheel visible.

On a Samsung TV running the player directly, the dedicated **⏯** button opens
the hidden wheel during playback. Press again to pause. At 100% OK toggles playback,
and while zoomed OK toggles Pan. On a keyboard **Enter** works like OK, **Space**
pauses or resumes and **0** resets the view.

### Aspect ratios & framing
Every display composes each frame to **its own real screen**, so the same library casts
correctly to 16:9 TVs, ultrawide, 4:3, square, and portrait frames — and multiple displays
of different shapes can run at once, each framed correctly. In **Admin → Scaling**:

- **Fit:** **Cover** (crop to fill) · **Contain** (letterbox) · **Blur Fill** (a blurred, zoomed
  copy fills the bars) · **Stretch** (distort to fill).
- **Aspect Ratio:** **Auto** (match each screen) or a forced shape (16:9, 9:16, 4:3, 3:4, 1:1, 21:9).
- **Zoom & Pan:** a manual zoom level (1–3×) and pan position, settable from Admin sliders or the remote.
- **Motion (Ken Burns):** Off / Zoom / Pan / Zoom+Pan — a slow ambient zoom-and-pan across each photo.

### Library & playback
- **Photo Period** presets: Paused, 5s, 10s, 15s, 20s, 40s, 60s, 5 min, 10 min, 20 min.
- **Playback bar** in the admin: **⏮ previous / ⏯ play-pause / ⏭ next**, and **🔁 loop** to hold the
  current item (looping a video). The TV remote mirrors these.
- **Include / exclude** any item from the rotation with the **✓ / 🚫** toggle on its tile — excluded
  items are dimmed and skipped by the slideshow, but can still be cast explicitly.
- **Video tiles** show their **duration** (m:ss).

## API (original-compatible)

`/api/progress` · `/api/next` · `/api/previous` · `/api/current` · `/api/data` ·
`/api/thumbs` · `/api/cast/:id` · `/api/delete/:id` · `/api/photo/:id` ·
`/api/preview/:id` · `/photos/:filename`
New: `/api/upload` (and chunked `/api/upload/chunk` + `/api/upload/finish`), `/api/video/:id`,
`/api/google/*`, `/api/qr`, `/api/logs`, WS `/ws` (requires the `frame_auth` cookie when
`FRAME_ADMIN_PASSWORD` is set; leave that variable unset only for private LAN display mode).

> Large files are uploaded in 4 MB chunks and reassembled server-side, so big videos upload
> even through proxies/CDNs that cap request body size (e.g. GitHub Codespaces' `413`). The
> admin shows live upload progress.

Media keeps the original `‹identity›.‹width›.‹height›.jpg` filename convention.

## Status

Foundation milestones (M0–M3) plus the integration scaffolding for casting (M4) and
Google Photos (M5) are in place. See the build plan for the full roadmap. The API is for
personal/non-commercial use, mirroring the original.

## License

MIT
# Ordered playback queues

Bulk “Play selected in sequence” creates a transient ordered queue. The frame stops on
the final selected item rather than wrapping. Previous/next are bounded by the queue,
and pause/hold apply normally. Starting normal library playback or casting an unrelated
item clears the queue. `MediaItem.enabled` is the persisted **Favorite** flag; Favorites
are the items eligible for automatic playback.
