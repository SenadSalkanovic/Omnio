# Omnio

Omnio is a self-hosted photo, video and file library. Browse it in a web
browser, back up your camera roll from Android, or sync folders with the
Windows and Linux desktop client. The server stores your library on disk and
uses SQLite for metadata.

- **Photos and Drive** organize media and other files in the same library.
- **Device approval** lets the administrator decide which browsers and apps can sign in.
- **Shared albums** accept uploads from invited contributors after approval.
- **Temporary downloads** give recipients 24-hour password-protected access to selected files. They require an [isolated Linux reader](docs/TEMPORARY_SHARES.md).
- **Optional on-device search** finds photos by content and groups faces on the server.

## Run from source

Use Node.js 22 (22.12 or later), npm, and a C/C++ toolchain for native npm
dependencies if prebuilt binaries are unavailable. With nvm, run `nvm install`
and `nvm use` from this directory.

```sh
npm ci
cp .env.example .env          # PowerShell: Copy-Item .env.example .env
node -p "require('node:crypto').randomBytes(32).toString('hex')"
```

Paste the generated value into `JWT_SECRET` in `.env` and set
`ADMIN_PASSWORD` to a strong password. Keep `API_HOST=127.0.0.1`.

```sh
npm run build:web
npm run server                # leave running
```

In a second terminal in the repository root, run `npm run admin`.

1. Open the admin panel at **http://127.0.0.1:4002** and sign in with
   `ADMIN_USERNAME` and `ADMIN_PASSWORD`. Add a library user under **Users**.
2. Open the web app at **http://127.0.0.1:4000** and choose **Request device
   access** using the library username.
3. Approve the request under **Devices** in the admin panel, then sign in to the
   web app with the library account. Replace the temporary password when
   prompted. Repeat device approval for each browser or app.

### Desktop and Android

- **Omnio Server** is the Windows/Linux host app. It starts the API and
  admin panel with its bundled Node runtime. Choose a storage folder, set the
  admin credentials, press **Start**, then open **Administration**.
- **Omnio Server for Android** hosts Gallery, Drive and the administration
  panel on an Android 10+ phone. Install the separate APK and start the server
  in the app. See [Android server builds and setup](android-server/README.md).
- **Omnio** is the Windows/Linux client. Enter the server address, request
  device approval and sign in. Use **Sync folders** to set up watched folders.
- **Android** requires Android 10 or later. To build a debug APK, install
  JDK 21 and Android SDK 36.1, then run `./gradlew :app:assembleDebug`.
  The APK is written to `app/build/outputs/apk/debug/`. Enter your
  server's HTTPS address on the sign-in screen.
  In Android Studio, open a screen's Kotlin file and select **Split** or
  **Design** to see its Compose previews.

See [desktop client builds](desktop/README.md), [desktop server builds](desktop-server/README.md)
and [release packaging](docs/RELEASING.md) to build installers. The
[compatibility guide](docs/COMPATIBILITY.md) maps all client and server pairings.

### Video support and search

Install FFmpeg on the server for video posters, browser-compatible video
previews and fallback HEIC decoding. Restart Omnio after installation.
The server stores uploaded originals even if FFmpeg is unavailable.
The web and Android video previews offer embedded text subtitles when FFprobe
is installed alongside FFmpeg. You can also open a UTF-8 SRT or VTT file for
the current viewing session.

| Platform | Install FFmpeg |
| --- | --- |
| Windows | `winget install --exact --id Gyan.FFmpeg` |
| Debian / Ubuntu | `sudo apt install ffmpeg` |
| Arch Linux | `sudo pacman -S ffmpeg` |
| Fedora | `sudo dnf install ffmpeg` |

Search matches filenames by default. Run `npm run models:fetch` and restart the
server to enable content search and face grouping. The download is about
227 MB and uses `DATA_ROOT/models` (default `data/models`). Indexing runs locally
in the background. Filename and content results appear as indexing progresses.
See [model sources and terms](licenses/README.md).

## Access from other devices

Put an HTTPS reverse proxy in front of the loopback server. For Caddy, copy
[deploy/Caddyfile](deploy/Caddyfile) to your Caddy configuration, replace
`example.com` with your domain and point its DNS record at the server. Allow
inbound ports 80 and 443 and keep the rule that blocks `/admin-api` on the public
site. Keep the admin panel on loopback. Enter the HTTPS URL in each client.

For password-protected download links, use a separate HTTPS origin and follow
the [temporary sharing installation guide](docs/TEMPORARY_SHARES.md). Shared
album invitations use the main gallery origin.

### Configuration and backups

See [.env.example](.env.example) for all settings. The variables below are the
ones most installations need.

| Setting | Purpose |
| --- | --- |
| `JWT_SECRET`, `ADMIN_USERNAME`, `ADMIN_PASSWORD` | Session signing and admin login. Changing the JWT secret signs devices out. |
| `NODE_ENV` | The example uses `production`, which requires a web build and HTTPS for remote requests. |
| `API_HOST`, `API_PORT`, `ADMIN_PORT` | Loopback API/web on 4000 and admin panel on 4002 by default. |
| `DATA_ROOT` | Database and file storage. Defaults to `data/`. Put custom data roots outside the checkout. |
| `STORAGE_ROOT_ALLOWLIST` | Directories where the admin may put per-user storage. Defaults to the data root. |
| `CORS_ORIGINS` | Optional extra allowed browser origins. |
| `FFMPEG_PATH` | Optional absolute path to FFmpeg. Defaults to searching `PATH`. |
| `APP_NAME`, `APP_ICON` | Display name and editable artwork used in generated app icons. |

Stop the server before copying `.env`, the data root and any per-user storage
roots. Restore them together, update any moved per-user storage paths in the
restored database, then run `node scripts/verify-data.js /path/to/data` to check
that database entries have matching files. Exclude temporary sharing storage
from all backups and snapshots.

### File encryption

In **Administration → Users**, choose **None** (the default), **Username only**
(basic protection from disk browsing), or **Secure** (a separate recovery key).
The username is guessable. Use Secure when a copy of the library could fall
into someone else's hands. The server decrypts files for authenticated clients.
Names, dates, and search metadata remain in SQLite.

For Secure, generate or restore a key in Administration and download an offline
copy. Keep the key separately from the data and ZIP backups. On the terminal
host, set `FILE_ENCRYPTION_KEY_FILE` to an absolute path outside library storage,
or use the default file beside `DATA_ROOT`. The desktop host keeps its key in
app configuration and the Android host keeps it in its private no-backup
directory. After a restore, install the same key before opening the library.
Changing the account or admin password does not change the file key.

To change an existing library's mode, first make and retain a consistent backup.
Verify an extracted copy with `node scripts/verify-data.js /path/to/data`.
Set `FILE_ENCRYPTION_KEY_FILE` to the separate recovery key for Secure verification.
Point custom storage roots in the restored SQLite copy at the restored disks
before verifying. Finish or cancel pending Drive uploads and let active temporary
shares expire or revoke them, then select the new mode and click **Apply**.
Conversion uses additional disk space and may temporarily pause writes. Run
maintenance commands that change the library with the server stopped. Keep the
backup even after Omnio finishes verifying the new storage. Existing backups,
snapshots, downloaded copies and filesystem remnants can still contain plaintext.

For encrypted images over 64 MiB, the original still downloads and FFmpeg can
generate a thumbnail if it supports the format. Content search and face crops
use the 64 MiB in-memory decode limit.

## Development

| Directory | Contents |
| --- | --- |
| [server/src](server/src) | API, storage and SQLite |
| [web/public](web/public) | Web client source, built into `web/dist` |
| [admin](admin) | Local administration panel |
| [app](app) | Android client in Kotlin and Jetpack Compose |
| [android-server](android-server) | Standalone Android host |
| [desktop](desktop) and [desktop-server](desktop-server) | Tauri client and host |
| [temporary-share](temporary-share) and [deploy](deploy) | Isolated download UI and deployment examples |

Run `npm run check` and `npm run build:web` before opening a pull request.
Use the `$omnio-sync` skill for confirmed changes that span clients or hosts.
See [contribution instructions](CONTRIBUTING.md), [architecture](docs/ARCHITECTURE.md),
[security](docs/SECURITY.md) and [appearance](docs/APPEARANCE.md).

## License

Original code, documentation and artwork are available under
[AGPL-3.0-or-later](LICENSE). See [COPYRIGHT](COPYRIGHT) and
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the scope and upstream
licenses. See [publishing](docs/PUBLIC_RELEASE.md) for source and binary releases.
