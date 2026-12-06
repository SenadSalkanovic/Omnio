# Temporary file sharing (Linux)

Authenticated web/desktop users select Photos or a Drive file, choose **Share for
24 hours**, and set a password (12 characters minimum, 72 UTF-8 bytes maximum).
**Settings → My shared links** lists preparations and allows copying/revoking links.
Send the password separately. Only independent copies expire; originals remain.

The native Android APK also offers **Share for 24 hours** when selecting Photos.
In Drive, tap **Select** or long-press a file, select files, then use the same action.
The native dialog asks for the password, waits for the server to prepare copies,
then offers copying/sharing the link and revoking it. Recipients use the public
web page; the app sends no account credentials to the share host. Local-only
photos must first be uploaded to Gallery. Closing the dialog keeps the current
preparation/link in memory. Reopen **Share for 24 hours** to resume preparation,
or use the same selection to reopen its ready link. A different selection starts
a new share once preparation finishes. Logout/app process termination clears this
local metadata; use web **My shared links** to recover/revoke older links.
Passwords and links are not stored in Android saved-instance state. The dialog
disables screenshots and marks explicitly copied links as sensitive on Android 13+.
The APK retains the same nine palettes and five appearance styles as the web,
under **Settings → Appearance**. No extra dependencies are needed.

## Security and lifecycle

The main API authenticates the owner, validates each selection, reserves quota,
checks disk capacity and copies originals into a private staging area. At most
500 files per share, two preparations globally and one per owner are allowed.
Checksums and sizes are verified before atomic publication. The 24-hour clock
starts after copying. A crashed preparation is failed and removed at startup.
Shared copies count against the owner's quota until actually removed. For an
encrypted library, published copies use a separate key derived from the share
password. The reader receives no library key.

The reader is a separate system user in a minimal read-only chroot, with a
read-only mount of **published copies only**. It receives a Unix socket from
systemd and has no host network, application environment, database or originals.
Its bundle must not import the main app's config/auth/database/repository modules;
the build checks that boundary. A reader compromise can expose published plaintext copies and encrypted shares
that visitors unlock. The reader has no access to the original library.
Both isolated services set `OPENSSL_CONF=/dev/null` to use Node's built-in
cryptographic defaults. A Conda Node binary may otherwise try to read its
compiled OpenSSL configuration path under the host home directory, which the
systemd sandbox denies, preventing both the reader and cleanup from starting.

Links carry a 256-bit token in their fragment. The public service requires its
own password and signed, host-only Secure/HttpOnly cookie for each share, and
checks the manifest on every request. Reader restarts invalidate public sessions.
The gallery media cookie is host-only, and the main API explicitly denies CORS
to the share origin, even if accidentally listed in `CORS_ORIGINS`.

Downloads remain streamed attachments as application/octet-stream. After unlock,
the public browser also shows lazy image cards (up to 8 MiB, like Drive), literal
text snippets (first 4 KiB, displayed with textContent) and native video controls
that stream only when played. PDF previews open in the browser's native viewer
in a separate tab with no opener. Their authenticated `/files/:id/preview` route
checks the PDF signature and forces application/pdf with nosniff; unknown types
and HTML are never served inline. The server does not add document/image parsers.
The PDF response has its own policy so the browser's built-in viewer can run;
the landing page retains its strict script/object policy and framing prohibition.
Every preview uses the same session, transfer limits, expiry and revocation checks
as downloads. Previews already received by a browser, like saved downloads,
cannot be remotely erased. Leaving the page or reaching its expiry clears the
page's previews and object URLs. Monochrome is the public page's default palette;
the main Gallery default remains unchanged and explicit choices take precedence.
No browser cache, service worker or external scripts are used.
Limiters cover password attempts (10/15 minutes per IPv4 or IPv6 /64),
password verification (2 concurrent), all requests (1500/15 minutes per IP),
downloads (16 global, 4 per session, including HEAD/Range) and open connections.
Forwarded client IPs are accepted only over the private Unix socket; Caddy
overwrites the special header. Secrets and HTTP bodies must not be logged.

Revocation atomically moves a published directory out of the reader's mount.
Open transfers check for revocation every 250 ms and have an expiry deadline.
Expiry denies new requests even if cleanup is delayed. An independent system
timer removes expired/retired files each minute and catches up at boot. If the
machine is off, physical cleanup necessarily waits until it starts again.
Cleanup errors are logged and retried; failed removals remain charged to quota.
Deleting an owner revokes their shares before removing their database record.

**Keep `/var/lib/oblaknest-shares` out of all backups, replication and snapshots.**
The installer creates a nested Btrfs subvolume when available, excluding it from
parent Btrfs snapshots. This does not exclude it from recursive backup software
or explicit snapshots of that subvolume: add an exclusion in each such job.
`.nobackup` is a marker, not an enforcement mechanism. Do not put temporary copies
inside `DATA_ROOT` or a user's `storageRoot`. Deletion is a filesystem unlink,
not a promise of forensic secure erasure. Copies already downloaded by recipients
cannot be revoked.

## Install on Linux with systemd

1. Point your share hostname (for example, `share.example.com`) at the Caddy
   server. Use an HTTPS origin distinct from your gallery.
2. With Node 22 active, build and install the reader and cleanup service.
   Replace `gallery` with the system user running the main API.

   ```sh
   npm ci
   npm run build:temporary-share
   sudo scripts/install-temporary-share.sh gallery "$(command -v node)"
   ```

3. Exclude `/var/lib/oblaknest-shares` from backups and snapshots. The API user
   owns it, and the reader group can read published copies.
4. Run `sudo systemctl edit oblaknest-share.service` and set the reader origin:

   ```ini
   [Service]
   Environment=SHARE_ORIGIN=https://share.example.com
   ```

   If Caddy runs as a different user from the API, run
   `sudo systemctl edit oblaknest-share.socket` and set `SocketGroup` under
   `[Socket]` to the group that runs Caddy. Restart the reader socket after
   changing its group.
5. Add the site block from [deploy/temporary-share/Caddyfile](../deploy/temporary-share/Caddyfile)
   to your Caddy configuration and replace its example hostname. Validate it
   with `caddy validate --config /etc/caddy/Caddyfile` and reload Caddy.
6. Set the same HTTPS origin in the main API's `.env`, then restart the API:

   ```dotenv
   TEMPORARY_SHARE_ROOT=/var/lib/oblaknest-shares
   TEMPORARY_SHARE_ORIGIN=https://share.example.com
   ```

7. Check `systemctl status oblaknest-share.socket oblaknest-share-cleanup.timer`.
   Create a share with a synthetic file and verify password entry, download,
   revocation and expiry from the public HTTPS address.

The installer needs root to create the system user, chroot, socket and timer.
It does not edit DNS, the live Caddyfile, or deploy/restart the main API. It keeps
the previous runtime at `/opt/oblaknest-share/rootfs.previous` on an update.
To roll back, stop the reader/socket, restore that runtime, restart the socket,
and restore the prior Gallery backend/web bundle if needed. Existing expired
shares must never be restored from backups.

## Validation

Android with JDK 21: `./gradlew :app:testDebugUnitTest :app:assembleDebug`.
The unit tests cover password Unicode/byte limits, local/folder selection rejection,
server ID mapping and public URL validation. Android Studio previews live in
[`TemporaryShareDialog.kt`](../app/src/main/java/com/example/gallery/TemporaryShareDialog.kt). Device checks
must cover selection, the keyboard/dialog at large text sizes, rotation, cancellation,
copy/share and the actual authenticated API flow. A successful build is not a
device or end-to-end deployment test.

`npm run check:temporary-shares` uses synthetic files and an isolated SQLite DB,
never the real library. Run `npm run check` and `npm run build:web` too.
`npm run build:temporary-share` builds only the public reader and independent
janitor into `build/temporary-share`. For sandbox validation, stage a new root
with `node scripts/stage-share-runtime.mjs <new-directory>` and run it inside
the configured systemd sandbox; namespace/chroot checks are separate from API
unit/integration checks.

On Linux with Bubblewrap installed, `npm run check:temporary-share-runtime`
builds/stages the exact minimal runtime, probes a real read-only filesystem and
network namespace, and tests production Unix socket activation. It does not
substitute for verifying the installed systemd UID, mount and proxy configuration.

## Appearance

The public reader bundles the existing Gallery appearance tokens and bootstrap
into its own CSS/JavaScript. It defaults to Monochrome / Classic and follows the OS
light/dark mode. Its browser preferences belong to the share origin, so Gallery
settings and login data are not read across origins. Owner dialogs inherit the
currently selected Gallery palette and style. Build with `npm run build:temporary-share`;
serve its generated `public` directory, not the raw source directory.

`npm run check:temporary-share-design` is an optional browser check using an
existing Playwright/Chromium installation (`PLAYWRIGHT_MODULE`, `CHROMIUM_PATH`).
It covers themes, all five styles, 320–1920px bounds, unlock/error/download,
owner create/list states and content with JavaScript disabled.
