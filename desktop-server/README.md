# OblakNest Server

The host side of the desktop: it **runs the cloud on this PC**. One toggle, the settings that
used to be a hand-written `.env`, and the admin panel in a window. No terminal, no Node
install, no checkout — the installer carries all of it.

The client side (gallery window + folder sync) is a separate app in [../desktop](../desktop).
They only meet over HTTP, like any other client, so you can install one, the other, or both.

## How it fits together

```text
desktop-server/
  ui/server.html|.js|.css   the server pane
  build-ui.mjs              copies ui/ -> desktop-server/dist (no bundler, no deps)
  src-tauri/src/
    lib.rs      the two windows, the tray, quit-stops-the-server
    commands.rs the invoke surface used by ui/server.js
    config.rs   config.json in the app config dir (0600)
    server.rs   spawns and supervises the API + admin Node processes
  src-tauri/server-app/     staged by scripts/stage-server.mjs, ships in the installer
```

**Nothing on the server side was reimplemented.** `server.rs` starts
[server/src/index.ts](../server/src/index.ts) and [admin/server.ts](../admin/server.ts)
through the bundled Node, passing the settings as the same environment variables
`.env.example` documents. The **Administration** window loads `admin/public` from the admin
process it just started — it is that panel, not a copy of it.

Closing a window hides it: the app stays in the tray so the cloud keeps serving. Only the
tray's **Quit** stops the server.

## Prerequisites

Same as the client app — Rust, plus `base-devel`/`patchelf` on Arch, or the VS C++ build tools
and WebView2 on Windows. See [../desktop/README.md](../desktop/README.md#prerequisites).

## Run and build

```bash
npm ci                   # at the repo root first — the bundle copies node_modules
cd desktop-server
npm ci
npm run dev              # server pane against this checkout (uses the repo, not the bundle)
npm run build            # release bundles for the current OS
```

`npm run build` stages a full copy of the server first (see
[scripts/stage-server.mjs](../scripts/stage-server.mjs)): the Node runtime downloaded and
checksummed from nodejs.org, `server/`, `admin/`, `web/dist` and the compiled `node_modules`.
That makes the installer large and platform-specific — build the Linux bundles on Linux and
the Windows installer on Windows.

## Settings

Everything the pane writes lands in `config.json` in the app config dir
(`~/.config/com.salkooblak.server/` on Linux, `%APPDATA%\com.salkooblak.server\` on Windows),
owner-only because it holds the admin password and the JWT signing secret.

On its **first run** it inherits the server settings from the older combined app
(`com.salkooblak.desktop`) if that config is still there — a fresh JWT secret would invalidate
every token the running cloud ever issued, and a fresh data folder would look like an empty
library. After that first save it is on its own.

## Tests

```bash
cd desktop-server/src-tauri && cargo test
```

Covers the settings round-trip, the one-time inheritance from the combined app, the generated
JWT secret being strong enough for the server to accept, and a busy port being reported rather
than spawned into.
