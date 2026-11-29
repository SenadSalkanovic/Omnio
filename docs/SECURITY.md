# Security

How a request travels through the system and which layers protect it. For the
file-level map, see [ARCHITECTURE.md](ARCHITECTURE.md).

---

## 1. The parts

```text
[Android app]        [Web app (browser)]        [Admin panel (server machine only)]
      |                     |                              |
      |  HTTPS              |  HTTPS                       |  http://127.0.0.1:4002
      v                     v                              |
+-----------------------------------------------+          |
|  Caddy (port 443) - HTTPS, blocks /admin-api  |          |
+-----------------------------------------------+          |
      |  http://127.0.0.1:4000                             |
      v                                                    v
+--------------------------------------------------------------+
|  API server (Node/Express, port 4000, loopback only)         |
|  - /api/...        user API (media, drive, albums, login)    |
|  - /admin-api/...  admin API (localhost only)                |
|  - also serves the web app (web/dist)                        |
+--------------------------------------------------------------+
      |
      v
data/gallery.sqlite  (users, devices, metadata, security events)
data/storage/        (originals, thumbnails, drive files, album files)
```

The key idea: **only Caddy on port 443 is reachable from the internet.** The API
listens on `127.0.0.1:4000` and the admin panel on `127.0.0.1:4002` — neither
can be reached directly from outside.

---

## 2. The path of one request

When a phone asks for a thumbnail:

1. **Caddy** terminates HTTPS, adds `X-Forwarded-For` (the client's real IP) and
   forwards to `127.0.0.1:4000`.
2. **Security headers + HTTPS check** — the server rejects non-HTTPS traffic
   from the internet. It only trusts forwarded headers when they arrive from
   loopback (i.e. from Caddy), so an attacker cannot forge them.
3. **Rate limit** — traffic without an approved device is capped per IP
   (1500 requests / 15 min), on every path including the web app's own files.
   Approved devices are exempt, because opening the gallery legitimately fires
   one request per thumbnail; the device is read from `X-Device-Id` or, for
   `<img>`/`<video>` requests that cannot send headers, from the media cookie.
   For IPv6 the counter is keyed on the /64, not the address — one connection
   is handed 2^64 of those, so counting them individually is no limit at all.
4. **Device check** — the `X-Device-Id` header must exist in `allowed_devices`,
   otherwise 403. Devices are approved by hand in the admin panel.
5. **User check** — `Authorization: Bearer <JWT>` is verified (signature,
   expiry, `tokenVersion`). No valid token, 401. Read-only GETs may instead
   present the `httpOnly` media cookie, which carries the same claims.
6. **Ownership** — every SQL query filters by `userId`, so a user never sees
   another user's files.
7. The file is read through `safeStorageAbsolute()`, which prevents escaping the
   storage directory (path traversal).

---

## 3. The device gate

A new device can do **nothing** until it is approved:

- On first run it may only call `POST /api/device-requests` (device name,
  platform, language, IP) and then poll `GET /api/device-requests/status`.
- **The client locks itself**: the web and Android apps send no other request
  until the server answers `approved` (the web polls every 20 s; Android checks
  before login and an OkHttp interceptor blocks everything else).
- **The server checks anyway** — a modified client still gets 403 on every
  `/api` path without an approved device.
- Flooding is bounded: 10 device requests / 15 min per IP, at most 3 pending per
  IP, at most 200 pending overall.
- Removing a device in the admin panel makes the client lock itself again on its
  first 403.

The device ID is a random UUID stored on the device (Android: encrypted
preferences; web: `localStorage`).

---

## 4. Login and tokens

- Passwords are stored as **bcrypt hashes (cost 12)** — never in plaintext.
- Login returns a **JWT (HS256)** valid for 3650 days: sessions effectively do
  not expire, and access is revoked by removing the device in admin or by
  changing the password (which invalidates every token). It is signed with
  `JWT_SECRET`; in production the server refuses to start with the default one.
- Every user has a `tokenVersion`. Changing their password increments it and
  **all of their old tokens stop working immediately**.
- Admin tokens carry a fingerprint of the admin password — changing
  `ADMIN_PASSWORD` kills the old admin tokens.
- Password guessing is blocked by the login limit: **10 attempts / 15 min per
  IP + username combination** (approved devices included).
- The web app keeps the bearer token **in memory only**, never in
  `localStorage`: refreshing the page means signing in again, and stolen
  `localStorage` contains no token. Images use a separate `httpOnly`,
  `SameSite=Strict` media cookie that JavaScript cannot read and that is only
  accepted on read-only GETs. Android stores its token in
  **EncryptedSharedPreferences** (key in the Android Keystore).

---

## 5. Admin API and admin panel

- Every `/admin-api` path requires the request to come **from the local
  machine** (both the real socket address and the entire forwarded chain are
  checked). Caddy additionally returns 404 for `/admin-api` from the internet,
  so it is invisible rather than merely forbidden.
- The admin password comparison is constant-time (`timingSafeEqual`), so the
  password cannot be probed through response timings.
- Failed admin logins, access attempts from outside, rejected devices and
  request floods are recorded in the **security_events** table (IP with a lookup
  link, device ID, user agent, attempt counter; deduplicated, capped at 1000
  rows). The admin panel shows them under *Security events*.

---

## 6. Uploads

- **Photos** are decoded by Sharp when their derivative is generated. Videos
  are classified from a sanitized MIME type or supported extension, stored
  under a generated filename, and served only with restricted media content
  types. External FFmpeg later reads videos to create best-effort derivatives;
  failure does not turn the original into trusted executable content.
- **Drive**: accepts arbitrary files, but always serves them as an
  **attachment** with a sanitized MIME type and `X-Content-Type-Options:
  nosniff` — uploaded HTML/JS never executes in a browser.
- **Photos and videos are served inline**, so their Content-Type is restricted
  to real image/video/audio types (SVG excluded — an image format that can
  carry script). The stored type is whatever the uploader's browser declared,
  and a file is accepted as a photo on its extension alone, so without this a
  `.dng` declaring `text/html` would come back as a document on the app's own
  origin. Anything else downloads as bytes.
- Every file gets a **SHA-256 checksum**; the client compares it to detect a
  corrupted transfer.
- **Per-user quotas** (100 GB by default), checked *before* the body is read, so
  an over-quota upload is rejected instead of buffered. Large Drive uploads are
  split into 8 MiB chunks written straight to disk at their offset, and the
  number of concurrent checksum finalizers is capped, so a few big uploads
  cannot choke the server.
- Filenames on disk are always UUID + sanitized extension — a user-supplied
  filename never becomes a path.
- The admin can give a user their own storage directory, but only inside the
  directories listed in `STORAGE_ROOT_ALLOWLIST` (default: only `data/`).

---

## 7. Browser hardening (web + admin)

- **CSP** `default-src 'self'` — scripts and styles may only load from the app's
  own origin, so an injected third-party script does not execute. This is also
  why [theme-boot.js](../web/public/theme-boot.js) is an external file rather
  than an inline `<script>`.
- `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` /
  `frame-ancestors 'none'` (no clickjacking), `Referrer-Policy`,
  `Permissions-Policy` (camera/microphone/location blocked), HSTS in production.
- Everything the UI renders from data (filenames, device details) goes through
  `escapeHtml`, so a `<script>` inside a filename shows up as text.

---

## 8. Shared albums

Shared albums let people without an account upload into one album. That is a
deliberate hole in the device gate, fenced in as follows:

- The share link only allows *asking to join*, and only while the join window is
  open (24 h by default). The owner has to approve each contributor.
- Each contributor gets their own token, revocable on its own.
- The token grants access to **that album only** — never to the gallery, Drive,
  or any other album.
- Caps: 10 join attempts / 15 min per IP, 50 pending requests per album, 500
  contributors per album.

---

## 9. Rate limits — summary

| What | Limit | Applies to |
| --- | --- | --- |
| Everything | 1500 requests / 15 min per IP | every path, API and web app alike, **without** an approved device (approved ones are exempt) |
| Login | 10 attempts / 15 min | per IP + username, always |
| Device requests | 10 / 15 min per IP; 3 pending per IP; 200 total | unapproved devices |
| Album join | 10 / 15 min per IP | share links |

"Per IP" means the address for IPv4 and the /64 for IPv6. An approved album
contributor is exempt too, but only for reading shared-album routes — their
uploads are metered like anyone else's, because a contributor is a stranger
with a link, not a device an admin approved by hand.

These are constants in [server/src/config.ts](../server/src/config.ts), not
environment variables — no deployment has needed a different value yet. The
counters live in memory, so **restarting the server resets them**.

---

## 10. Android specifics

- Release builds **reject `http://`** URLs (HTTPS only); debug builds allow HTTP
  for testing on a LAN.
- `allowBackup=false` — tokens and settings do not leak into a Google backup.
- Auto-upload runs through WorkManager in the background; those requests pass
  through the same device gate and authentication.

---

## 11. If you suspect abuse

1. Open the admin panel → **Security events** — IPs (with a lookup link),
   devices, and attempt counts.
2. Remove the suspicious device from *Allowed devices* — it loses all access
   immediately, and the client locks itself too.
3. Change the user's password — every one of their tokens stops working at once.
4. For admin access, change `ADMIN_PASSWORD` in `.env` and restart — old admin
   tokens die.
5. Backup: a copy of the `data/` directory (database + files) is enough.

---

## 12. Known limitations (deliberate trade-offs)

- Approved devices have no API rate limit — a stolen device ID would bypass it.
  The IDs are random UUIDs and are approved by hand, so the risk is small.
- A single admin account with its password in `.env` — protect that file (it is
  gitignored).
- Rate-limit counters and login attempts live in a single process's memory and
  reset on restart. Fine for one server. The map holding them is capped
  (20 000 keys, oldest evicted), so a flood of one-shot keys cannot grow it —
  but a flood that large does push earlier counters out.
- The login limit is per IP **and** username, so trying one password against
  many usernames is not capped the way trying many passwords against one is.
  Reaching it needs an already-approved device.
- An approved contributor can fill the album owner's quota: uploads are metered
  by request, not by bytes, and they bill the owner. Approving someone into an
  album is a decision to share storage with them.
- The per-album ban after a rejection matches the exact address, so it is
  bypassable from a new one and can catch a bystander behind the same NAT. It
  is an obstacle, not a boundary — the approval step is the boundary.

## 13. Temporary downloads

Password-protected 24-hour downloads use a separate origin, OS user, minimal
chroot and network namespace. The public reader receives only published copies
and bcrypt hashes; it cannot import the main database or read user storage.
The independent cleanup timer runs even while the Gallery API is stopped.
See [TEMPORARY_SHARES.md](TEMPORARY_SHARES.md) for the complete boundary, cookie
rules, concurrency limits, backup/snapshot exclusions and Linux installation.
