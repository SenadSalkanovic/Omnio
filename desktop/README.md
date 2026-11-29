# OblakNest desktop (client)

The gallery in a native window on Windows and Linux, plus the thing a browser cannot do:
**folders that upload themselves.** Drop anything into a watched folder and it goes to the
right place in the cloud — photos and videos into the gallery, everything else into Drive.

This is the **client** side only: it talks to a server over HTTP, wherever that server runs.
Hosting the cloud on this PC is a separate app, [../desktop-server](../desktop-server).

## How it fits together

```text
desktop/
  ui/sync.html|.js|.css   the sync pane (desktop-only screen)
  build-ui.mjs            runs `npm run build:web`, copies web/dist -> desktop/dist, adds the pane
  src-tauri/src/
    lib.rs      windows, tray, the localStorage seed script
    commands.rs the invoke surface used by ui/sync.js
    config.rs   config.json + ledger.json (app config dir, 0600)
    api.rs      HTTP client for /api (media multipart, Drive chunked upload)
    classify.rs photo / video / other, ported from server/src/mediaIngest.ts
    watcher.rs  notify watches + the ignore rules
    queue.rs    stability gate, upload worker, after-upload move
```

**The gallery UI is not reimplemented.** `build-ui.mjs` runs the repo's existing web build and
uses its output as the Tauri frontend, so the window is the same app the browser gets. The
window's init script presets the two `localStorage` keys the web app already reads
(`galleryApiBase`, `galleryDeviceId`), which is what makes the window and the sync engine share
**one** device approval.

**Single sign-on.** The same script also hands over the token the sync engine holds, as a page
global rather than a `localStorage` key — it dies with the window, which is why
`web/public/app.js` clears the legacy `galleryToken`. `adoptDesktopSession` in
`web/public/js/shell.js` picks it up once the device check passes, so signing in on the sync
pane signs you into the gallery window too. If the token is expired or revoked, the window
falls back to the normal login form. In a browser the global is simply absent.

Closing a window hides it — the app stays in the tray so watched folders keep uploading. Only
the tray's **Quit** exits.

## Prerequisites

```bash
# Rust (once)
curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh

# Linux (Arch/CachyOS). webkit2gtk-4.1, librsvg and libappindicator are usually already there;
# patchelf is only needed to bundle an AppImage.
sudo pacman -S --needed base-devel patchelf

# Windows: Visual Studio C++ build tools + WebView2 (WebView2 ships with Windows 11).
```

## Run and build

```bash
npm ci            # from the repository root
cd desktop
npm ci
npm run dev      # assembles the frontend, then tauri dev
npm run build    # release bundles for the current OS
```

Build Linux bundles on Linux and Windows bundles on Windows for native builds.
The project also provides a [Linux-to-Windows build procedure](../docs/RELEASING.md).
To build only a DEB, use `npm run build -- --bundles deb`.

`npm run build` is `build.mjs`, which is `tauri build` plus `NO_STRIP=1`: without it the
AppImage step dies on Arch/CachyOS with `failed to run linuxdeploy`, because the `strip`
bundled inside linuxdeploy is older than the `.relr.dyn` sections in current system libraries.
Extra flags pass straight through (`npm run build -- --bundles deb`).

## Server-side note

The webview's origin is `tauri://localhost` on Linux and `http://tauri.localhost` on Windows.
The server allows both: `isLocalOrigin` in [server/src/origins.ts](../server/src/origins.ts)
accepts loopback hosts and anything under `.localhost`, which RFC 6761 reserves to loopback.
Nothing has to be configured for the desktop app to reach a server on the same machine.

`CORS_ORIGINS` is still needed for a browser on another origin — your own HTTPS domain:

```
CORS_ORIGINS=https://your.domain
```

## First run

1. Start the app. With nothing configured it opens the **sync pane**.
2. Enter the server address, then **Ask for approval** and approve the device in the admin
   panel (**Administration** in the server app, on whichever machine hosts the cloud).
3. Sign in. The token is stored in the app's config dir (`~/.config/com.salkooblak.desktop/`
   on Linux, `%APPDATA%\com.salkooblak.desktop\` on Windows) in an owner-only file, so uploads
   continue after a restart without re-entering the password.
4. **Add folder…** and drop files in.

## What the sync engine guarantees

- **Upload only.** Delete events are ignored outright: removing a file from the PC never
  removes it from the cloud.
- **Never a half file.** A path is only uploaded once its size and mtime have held still for
  three seconds, so a file still being copied in is left alone.
- **Never twice.** `ledger.json` records path + size + mtime + sha256. A restart re-checks
  cheaply, and a renamed or moved copy is recognised by content instead of re-uploaded.
- **You can tell what is safe to delete.** After a successful upload the file is moved to
  `_uploaded/` inside the watched folder, keeping its subfolder layout (switchable to "leave it
  where it is"). `_uploaded/` is excluded from watching. The pane's **Uploaded** list shows
  where each file landed.
- **Structure is mirrored.** Non-media files go to a Drive folder named after the watched
  folder, with subdirectories recreated underneath.
- **Failures are legible.** Network errors and 5xx retry three times with backoff. A 401, 403
  or 413 stops the whole queue with the reason shown, keeps the file at the head, and resumes
  once you sign in / get approved / free up space.

Ignored while watching: `_uploaded/`, dotfiles, and in-progress names (`*.part`,
`*.crdownload`, `*.tmp`, `~$*`).

## Tests

```bash
cd desktop/src-tauri && cargo test
```

Covers the photo/video/other routing table (which must stay in step with
`server/src/mediaIngest.ts` and `web/public/js/gallery.js`), the Drive subfolder mapping, and
the ISO-8601 formatting used for `takenAt`.
