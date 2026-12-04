# Releasing

How to turn the current checkout into the `Set-up/` folder you hand to someone.
Everything here runs on Linux; the one Windows-only path is called out at the
end.

`Set-up/` is generated output and is not in git. It is safe to delete, and it is
rebuilt from scratch on every run — anything you drop in it by hand is lost on
the next build.

---

## Once per machine

```sh
./scripts/dev-setup.sh --windows
```

Installs the system libraries, Rust, the Node dependencies, `.env`, and — with
`--windows` — the MSVC cross-target, `cargo-xwin` and NSIS. Re-runnable: every
step checks before it acts.

For the Android APK you also need the Android SDK, and `local.properties`
pointing at it:

```
sdk.dir=/home/you/Android/Sdk
```

---

## The short version

```sh
node scripts/package-release.mjs --build          # desktop apps, both platforms
node scripts/package-release.mjs --build --apk    # …and a new Android release
```

Roughly 10–15 minutes cold. Then hand over the whole `Set-up/` folder — or just
the subfolder for the platform the person is on.

---

## Step by step

### 0. Run what CI cannot

GitHub Actions runs the Node checks and builds the web app and the isolated
reader. Run the Rust and Android tests locally with the Tauri system libraries,
JDK 21 and Android SDK 36.1 installed:

```sh
npm ci
node desktop/build-ui.mjs
node desktop-server/build-ui.mjs
(cd desktop/src-tauri && cargo test --locked)
(cd desktop-server/src-tauri && cargo test --locked)
./gradlew :app:testDebugUnitTest
```

Run the [client/server compatibility checks](COMPATIBILITY.md) against the
artifacts you will distribute.

### 1. Decide whether the version changes

The packaged apps version independently.

| App | Where the version lives | Bumped by |
| --- | --- | --- |
| Desktop client | `desktop/src-tauri/tauri.conf.json` | you, by hand |
| Desktop server | `desktop-server/src-tauri/tauri.conf.json` | you, by hand |
| Android client | `app/build.gradle.kts` | `--apk`, automatically |
| Android server | `android-server/build.gradle.kts` | you, by hand |

Bump a desktop version whenever you hand out a rebuild. Windows decides
"install" vs "upgrade" from that number, so shipping two different builds as
`0.1.0` leaves people on the old one with no sign anything changed. Edit the
`"version"` field in the app's `tauri.conf.json` (and the matching `Cargo.toml`
if you like them consistent — nothing reads it).

The filenames follow: `0.2.0` gives `Omnio_0.2.0_x64-setup.exe`.

If the previous Windows build is installed under its former name, uninstall
that copy before running the Omnio installer. Leave the app-data deletion box
unchecked to keep the existing sign-in, watched folders and server settings.

### 2. Build

```sh
node scripts/package-release.mjs --build
```

In order, this:

1. cross-builds both Windows `.exe` installers (`scripts/build-windows.sh`),
2. builds both Linux `.deb` + `.AppImage`,
3. wipes `Set-up/` and refills it,
4. downloads the WebView2 bootstrapper for offline Windows machines,
5. writes a "READ ME FIRST" per platform.

To build one platform and collect afterwards:

```sh
./scripts/build-windows.sh                                     # Windows only
(cd desktop && npm run build -- --bundles deb,appimage)        # Linux, per app
(cd desktop-server && npm run build -- --bundles deb,appimage)
node scripts/package-release.mjs                               # collect
```

Without `--build` the script copies whatever is currently in each app's
`target/` — fast, but it will ship a stale binary if you changed code and forgot
to rebuild. It prints `! windows: nothing built for desktop — skipping` rather
than quietly producing a half-empty folder.

### 3. Check what came out

```
Set-up/
  READ ME FIRST.txt
  windows/
    1 - server/                     Omnio Server_*_x64-setup.exe
    2 - gallery and folder sync/    Omnio_*_x64-setup.exe
    MicrosoftEdgeWebview2Setup.exe
    READ ME FIRST.txt
  linux/
    1 - server/                     .deb + .AppImage
    2 - gallery and folder sync/    .deb + .AppImage
    install.sh
    READ ME FIRST.txt
```

The server bundle is larger than the client because it carries a Node runtime,
the server, the admin panel and the web app. FFmpeg is deliberately not inside
it: users install FFmpeg separately for video posters and browser-compatible
previews. The client is small — it only talks to a server over HTTP.

Sanity check before handing it over: the Windows installers should be
`PE32 … Nullsoft Installer`, and the server one should contain `server-app/node.exe`.

```sh
file "Set-up/windows/1 - server/"*.exe
7z l "Set-up/windows/1 - server/"*.exe | grep node.exe
! 7z l "Set-up/windows/1 - server/"*.exe | rg -i '(^|[/\\])ffmpeg(\.exe)?$|ffmpeg-static'
! dpkg-deb -c "Set-up/linux/1 - server/"*.deb | rg -i '(^|/)ffmpeg$|ffmpeg-static'
```

### 4. Test it

Install on a machine that is not this one, ideally one that has never had it.
First start without FFmpeg: the server must run, keep an uploaded original, and
explain in its log that video derivatives are unavailable. Then install FFmpeg
using the generated README, restart the server, and confirm it backfills the
poster and preview. Both Windows installers are unsigned, so SmartScreen says
"Windows protected your PC" — More info, then Run anyway.

---

## Android

```sh
node scripts/package-release.mjs --apk                  # bump the patch number
node scripts/package-release.mjs --apk --version 1.4.0  # or set it explicitly
```

Without `--version` the patch is bumped: `1.0` → `1.0.1`, `1.4.9` → `1.4.10`. A
missing part counts as zero, so a two-part version does not have to be tidied up
first. `versionCode` always goes up by one regardless — that integer is the only
thing a phone compares to decide an update exists.

The new APK lands in `Set-up/android/` with its own README, and the script
prints the two values you need next.

### Publishing it to the phones

Installing the APK by hand is only for the first install. After that the app
updates itself, but only once you publish the new build:

1. Open **Administration** in the server app.
2. Go to the app-update section.
3. Upload `Set-up/android/omnio-<version>.apk` (the prefix follows `APP_NAME`).
4. Enter the **versionName** and **versionCode** the script printed — exactly.
   The phone compares `versionCode` against its own; get it wrong and either
   nothing is offered, or an update is offered forever.

### The signing key

The first `--apk` run generates `~/.config/salko-oblak/`:

```
release.jks           the key
release.properties    its passwords (0600)
```

**Back that folder up somewhere off this machine.** Android ties an app's
identity to its signing key. An update signed with a different key is refused by
the phone, and the only way out is uninstalling the app first — which deletes
its data. Lose this folder and every phone with the app installed is stuck on
the version it has.

It is deliberately outside the repo so it survives a clean, a reclone and a
`git clean -xfd`, and so it can never be committed by accident. To build
releases on a second machine, copy the folder over and fix `storeFile` in
`release.properties` to the new path.

Without the folder, `assembleRelease` still runs but produces an unsigned APK —
which cannot be installed. The script stops rather than shipping one.

See [publishing](PUBLIC_RELEASE.md) before attaching installers to a GitHub
Release. Keep `release.jks` and `release.properties` private.

### Android server APK

The [Android host build](../android-server/README.md#build) produces
`android-server/build/outputs/apk/debug/android-server-debug.apk` with the
shared API, web app and admin panel. It uses its own app ID and version.
Use the same signing key as the installed host when testing upgrades, and
confirm the existing server configuration and library survive the update.

---

## Building on Windows instead

`--build` assumes Linux, because it cross-compiles. On a Windows machine, run
`scripts\dev-setup.bat` once (it installs anything missing through `winget` and
never closes without a pause), then build each app natively:

```
cd desktop        && npm run build -- --bundles nsis
cd desktop-server && npm run build -- --bundles nsis
```

and collect with `node scripts/package-release.mjs`.

Worth doing before a release that matters: Tauri calls cross-compilation
experimental, so if a Windows build ever misbehaves in a way the Linux one does
not, rebuild it natively before hunting the bug in the app.
