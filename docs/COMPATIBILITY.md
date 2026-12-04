# Client and server compatibility

Omnio has three clients and three ways to host the same library. Each client
can connect to each host. The address and port identify the library. Each client
installation requests its own device approval before using a library account.

| Client | Terminal server | Desktop server | Android server |
| --- | --- | --- | --- |
| Web browser | Open the server URL | Open the server URL | Open the phone's server URL |
| Desktop client | Enter the server URL | Enter the server URL | Enter the phone's server URL |
| Android client | Enter the server's HTTPS URL | Enter the server's HTTPS URL | Enter the phone's HTTPS URL |

Use trusted HTTPS across devices. The terminal and desktop hosts use an
[HTTPS reverse proxy](../README.md#access-from-other-devices). The
[Android host](../android-server/README.md#connect-other-devices) can serve
HTTPS with a PEM certificate. The desktop app allows loopback HTTP for local
servers and uses the operating system's trust store for HTTPS. If you use a
private CA, add its root to the computer's trust store before connecting.
The Android client debug build permits HTTP for local development.

## What to update

| Area | Source and consumers |
| --- | --- |
| API, database and storage | [server/src](../server/src) runs directly from the terminal. The desktop installer stages it with Node and native dependencies. The Android APK compiles the same TypeScript and packages Android-native dependencies. |
| Gallery, Drive and album web UI | [web/public](../web/public) builds into `web/dist`. All three hosts serve it and the desktop client embeds it. Rebuild all consumers after changing these assets. |
| Administration | [admin](../admin) supplies the panel for all three hosts. Each host keeps administration local. |
| Android client | [app](../app) calls the shared API from Kotlin. Update its requests, models, UI and translations when a shared behavior changes. |
| Desktop synchronization | [desktop](../desktop) uses the shared API for device approval, session setup, photo uploads and chunked Drive uploads. Its Rust client and embedded web view share one device approval. |

Keep platform features with their owning app. Desktop folder watching and
Android camera backup feed the same library. Optional search needs model files.
Video derivatives and embedded subtitles need FFmpeg and FFprobe, bundled on
the Android host. Password-protected temporary downloads depend on the
[isolated Linux reader](TEMPORARY_SHARES.md).

## Verify a change

Use disposable storage, accounts and app profiles. Apply the confirmed behavior
to the shared source first, then update each native implementation that owns
the same behavior. Build the hosts and clients from the same working tree.
Use the Node version from `.nvmrc` and run builds that generate `web/dist`
sequentially. If a rebuilt host appears stale, compare the affected asset
served by that host with the current `web/dist` file.

```sh
npm run check
npm run build:web
(cd desktop && npm run build -- --bundles deb)
(cd desktop-server && npm run build -- --bundles deb)
./gradlew :app:assembleDebug :app:testDebugUnitTest :android-server:assembleDebug :android-server:lintDebug
```

See the app build guides and [Releasing](RELEASING.md) for SDK requirements,
Windows builds, signing and other release formats.

1. Start each real host entry point. Use `npm run server` and `npm run admin`
   for the terminal, the packaged desktop host's **Start** action or auto-start,
   and **Start server** in the installed Android host APK.
2. Run the same host smoke against each. For the Android host, forward both
   local ports with `adb forward`. Supply the API and admin URLs, test
   administration password, branding and a distinct state path per host.

   ```sh
   OBLAK_TEST_API=http://127.0.0.1:4000 \
   OBLAK_TEST_ADMIN=http://127.0.0.1:4002 \
   OBLAK_TEST_APP_NAME=Omnio \
   OBLAK_TEST_STATE=build/terminal-smoke.json \
   python3 scripts/check-host.py
   ```

   Set `OBLAK_TEST_ADMIN_PASSWORD` in the environment. The smoke creates a test
   library user, approves a device, signs in, verifies photo and video
   derivatives, imports into a shared album, and checks multipart and chunked
   uploads. Restart the host and repeat with the same environment and
   `--after-restart` to verify stored files and session continuity.
3. Exercise every pairing in the table through the actual client. Request
   approval and sign in, open a photo and a Drive file, write a test file or
   folder, and confirm the result from a second client on the same host.
   Exercise the changed feature in every applicable cell. For the desktop
   client, also run a watched-folder upload and confirm the Gallery window
   opens under the same approved device. For the Android client, confirm
   camera backup when changing that path.
4. Record the artifact and runtime used for each cell, including OS, emulator
   or physical phone, protocol, and pass, failure or unrun status. Use
   a production-like HTTPS setup to verify updates intended for remote use.
   For desktop releases, run the installed Windows client and host on Windows
   and the installed Linux client and host on Linux.

The host smoke measures the API contract and state across restart. Each matrix
cell also needs its own client run to cover the browser or native client path.
