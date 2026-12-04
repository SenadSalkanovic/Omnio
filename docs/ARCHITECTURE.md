# Architecture

How the pieces fit together: the files, the data flow, and the traffic between
the Android app, the server, the web app, the shared-album page, the admin panel
and the desktop app.

For the security reasoning behind these choices, see [SECURITY.md](SECURITY.md).

## The system

```mermaid
flowchart LR
    Android["Android app"]
    Web["Web app"]
    Desktop["Desktop app (Tauri)"]
    Share["Shared-album page"]
    Admin["Admin panel"]
    Api["Express API server"]
    Db["data/gallery.sqlite"]
    Storage["data/storage"]
    PhoneMedia["Android MediaStore"]

    Android -->|"JSON, multipart media, raw chunks, ranged downloads"| Api
    Web -->|"JSON, multipart media, raw chunks, static assets"| Api
    Desktop -->|"watched folders, same /api"| Api
    Share -->|"album token, no account"| Api
    Admin -->|"/admin-api, localhost only"| Api
    Android -->|"read/write photos, downloads"| PhoneMedia
    Api --> Db
    Api --> Storage
```

One Node process serves everything: the `/api` used by every client, the
localhost-only `/admin-api`, and the built web app as static files. There is no
second backend — the admin panel has its own tiny static server
([admin/server.ts](../admin/server.ts)) but talks to the same API.

## Repository layout

| Path | What lives there |
| --- | --- |
| [server/src](../server/src) | The API, storage logic, and the host for the web app |
| [web/public](../web/public) | Web app source. `npm run build:web` bundles it into `web/dist` |
| [admin](../admin) | Admin panel: static files + a local server that serves them |
| [app](../app) | The Android app (Kotlin, Jetpack Compose) |
| [desktop](../desktop) | The desktop client (Tauri): gallery window, folder sync |
| [desktop-server](../desktop-server) | The desktop server app (Tauri): runs the server + admin on this PC |
| [android-server](../android-server) | The Android server app: packages the API, web and admin with an Android runtime |
| [scripts](../scripts) | Build and maintenance scripts |
| [deploy](../deploy) | Reverse proxy config, redeploy script, Windows autostart |
| `data/` | Created at runtime: the SQLite database and every stored file |

## Running it

```sh
npm run server      # API + web app on 127.0.0.1:4000
npm run admin       # admin panel on 127.0.0.1:4002
./gradlew :app:assembleDebug
```

The desktop server app can start and stop both Node processes for you:
[desktop-server/src-tauri/src/server.rs](../desktop-server/src-tauri/src/server.rs)
runs them as subprocesses and passes the settings from `.env` through the
environment. The server itself needed no changes to support that.

The Android host runs the same API and admin in a foreground service. Its
APK packages compiled JavaScript, the web build, and the Android-native
runtime and media libraries. See the [compatibility guide](COMPATIBILITY.md)
for the client/server matrix and how to verify it.

---

# Server

## Server files

| File | Responsibility |
| --- | --- |
| [index.ts](../server/src/index.ts) | Bootstrap: config, middleware order, route mounting, static serving |
| [config.ts](../server/src/config.ts) | Every path, secret and limit in one place; loads `.env` |
| [db.ts](../server/src/db.ts) | SQLite connection, WAL pragmas, schema, `run`/`all`/`one` helpers |
| [auth.ts](../server/src/auth.ts) | JWT signing/verification, the media cookie, rate-limit buckets, device/user/admin middleware |
| [security.ts](../server/src/security.ts) | Security headers, the general API rate limit, quota precheck |
| [albumAuth.ts](../server/src/albumAuth.ts) | Resolves a shared-album contributor from `X-Album-Token` |
| [storage.ts](../server/src/storage.ts) | Path validation, per-user storage roots, ranged downloads, file moves |
| [mediaIngest.ts](../server/src/mediaIngest.ts) | Photo/video classification, thumbnails and previews (Sharp + external FFmpeg) |
| [ml.ts](../server/src/ml.ts) | Content search: CLIP image/text vectors, the in-memory vector set, screenshot detection |
| [mlFaces.ts](../server/src/mlFaces.ts) | Face detection, alignment, embedding, and clustering into people |
| [mlIndexer.ts](../server/src/mlIndexer.ts) | The background job that indexes the library, and the owner of the in-memory vectors |
| [repositories.ts](../server/src/repositories.ts) | Every SQL query, plus the API response mappers |
| [uploadLimiter.ts](../server/src/uploadLimiter.ts) | Chunk writes, bandwidth throttling, session TTL cleanup, checksum concurrency |
| [types.ts](../server/src/types.ts) | Row and DTO types |
| [routes/](../server/src/routes) | One module per API area (see the endpoint tables below) |

## Bootstrap and middleware order

The order in [index.ts](../server/src/index.ts) is the security model — each
layer assumes the previous one ran.

```mermaid
flowchart TD
    Headers["securityHeaders"]
    Https["requireHttpsInProduction"]
    Cors["cors"]
    Rate["apiRateLimit on /api and /admin-api"]
    DevReq["/api/device-requests (before the device gate)"]
    Share["/api/share (album token, no device gate)"]
    Gate["requireAllowedDevice on /api"]
    Auth["/api/auth + /api/me"]
    User["requireUser"]
    Feature["/api/media, /api/drive, /api/albums, /api/app"]
    Admin["/admin-api: localOnly + requireAdmin"]
    Static["express.static(web/dist) + index.html fallback"]

    Headers --> Https --> Cors --> Rate --> DevReq --> Share --> Gate --> Auth --> User --> Feature
    Rate --> Admin
    Feature --> Static
```

Two routers sit deliberately **before** the device gate:

- `/api/device-requests` — a brand-new device has to be able to ask for
  approval before it is approved.
- `/api/share` — someone opening a share link is not a registered device at
  all; they authenticate with a per-contributor album token instead.

Production guard at startup: with `NODE_ENV=production` the server refuses to
start unless `JWT_SECRET` and `ADMIN_PASSWORD` are set to non-default values,
and it rejects non-HTTPS requests that did not come from loopback.

## Data model

```mermaid
erDiagram
    users ||--o{ media_items : owns
    users ||--o{ drive_items : owns
    users ||--o{ drive_upload_sessions : owns
    users ||--o{ albums : owns
    albums ||--o{ album_contributors : invites
    albums ||--o{ album_items : contains
    album_contributors ||--o{ album_items : uploads
    media_items ||--o| media_embeddings : "indexed as"
    media_items ||--o{ faces : "contains"
    users ||--o{ people : owns
    people ||--o{ faces : "groups"

    users {
        text id PK
        text username
        text passwordHash
        integer tokenVersion
        integer quotaBytes
        text storageRoot
    }
    media_items {
        text id PK
        text userId FK
        text mediaType "photo or video"
        text originalName
        text mimeType
        integer sizeBytes
        text checksum
        text takenAt
        integer favorite
        text storagePath
        text thumbnailPath
        text previewPath
    }
    drive_items {
        text id PK
        text userId FK
        text parentId
        integer isFolder
        text originalName
        integer sizeBytes
        text checksum
        text storagePath
    }
    drive_upload_sessions {
        text id PK
        text userId FK
        integer sizeBytes
        integer uploadedBytes
        text tempPath
    }
    albums {
        text id PK
        text ownerUserId FK
        text name
        text shareToken
        text joinExpiresAt
    }
    album_contributors {
        text id PK
        text albumId FK
        text name
        text token
        text status
    }
    album_items {
        text id PK
        text albumId FK
        text contributorId FK
        text uploaderName
        text mediaType
        text checksum
        text storagePath
        text thumbnailPath
    }
    allowed_devices {
        text id PK
        text label
    }
    device_requests {
        text id PK
        text deviceId
        text status
    }
    app_update {
        text id PK
        integer versionCode
        text storagePath
    }
    security_events {
        text id PK
        text kind
        text ipAddress
        integer attempts
    }
    media_embeddings {
        text mediaId PK
        text userId FK
        blob embedding "512 float32, normalized"
        integer isScreenshot
    }
    people {
        text id PK
        text userId FK
        text name "empty until someone answers"
        blob centroid "128 float32"
        integer faceCount
        integer dismissed
    }
    faces {
        text id PK
        text mediaId FK
        text personId FK
        text box "x,y,w,h in the indexer's 1024px space"
        real score
        blob embedding "128 float32"
    }
```

`better-sqlite3` writes straight into `data/gallery.sqlite` with `WAL`,
`busy_timeout`, `foreign_keys` and `synchronous=NORMAL`. The first time it opens
an existing database it writes a `gallery.sqlite.bak-*` backup beside it.

## Content search

Off unless `data/models/` exists. `npm run models:fetch` puts four ONNX models
there (~227 MB) and their presence is the only switch — without them the indexer
never starts and `/api/media/search` degrades to the file-name match the app
always had.

| Model | Job |
| --- | --- |
| CLIP ViT-B/32 image tower | A 512-d vector per photo |
| Distilled multilingual text tower | The same 512-d space for a query in en, sl or hr |
| YuNet | Finds faces (~100 KB, milliseconds) |
| SFace | A 128-d vector per face |

The text tower's published ONNX export stops at the DistilBERT backbone, so
`ml.ts` applies the mean pooling and the 768→512 `Dense` projection that
`sentence-transformers` would — without them the text vectors land in a
different space from the images and every result is noise.

[mlIndexer.ts](../server/src/mlIndexer.ts) claims work by absence: any
`media_items` row with no `media_embeddings` row. That one query is both the
backfill of an existing library and the pickup of new uploads, which is why
nothing in the upload path changed and why a restart mid-run simply resumes. It
starts after `backfillVideoDerivatives()` when external FFmpeg is available, so
FFmpeg and ONNX never fight for the CPU on a cold boot. Without FFmpeg it starts
immediately. One decode per photo at 1024 px feeds both CLIP and the face
detector; a file that will not decode gets a zero vector as a tombstone, which
marks it done without ever matching. Videos are indexed through their poster
frame.

Vectors are held in memory per user and scanned linearly — 50 000 photos is
about 50 MB and 20 ms, which is cheaper than a native vector index to package
per platform. Deleted photos are not evicted; the search route resolves ids
through `media_items`, which drops them and enforces ownership in the same step.

Ranking is the feature, not thresholding. CLIP's cosines sit in a narrow band —
a real match scores 0.23–0.33 and a query the library cannot answer still
reaches 0.25 — so no absolute cutoff, and no cutoff on the top score in standard
deviations, can tell the two apart. What differs is how *many* photos stand out,
so the cut is per-photo: keep those scoring `SEMANTIC_STANDOUT` deviations above
the library's own mean for that query. Being relative to the distribution is
also what keeps result sizes steady as a library grows.

Faces are clustered greedily against the nearest person centroid; nothing is
ever identified automatically. A cluster stays anonymous until someone answers
the "who is this?" card, and screenshots are skipped by the face pass so memes
and avatars never become people. Face boxes are stored in the indexer's
1024 px working space, and `/api/people/faces/:id/crop` re-runs the same resize
to make sense of them.

## Storage layout

```text
data/
  gallery.sqlite
  storage/
    originals/<userId>/<mediaId>.<ext>
    thumbs/<userId>/<mediaId>.webp          thumbnail + video preview
    drive/<userId>/<driveItemId>.<ext>
    drive_uploads/<userId>/<uploadId>.part  in-progress chunked uploads
    tmp_uploads/                            multipart staging
    albums/<albumId>/originals|thumbs/
  updates/                                  the APK published from admin
```

A user can be given their own `storageRoot` (a second disk, say), in which case
`originals/`, `thumbs/`, `drive/` and `drive_uploads/` are created underneath it
instead. `storageRootsForUser()` picks between the two, and the admin may only
point it inside `STORAGE_ROOT_ALLOWLIST`.

Filenames on disk are always `UUID + sanitized extension` — a user-supplied
filename never becomes a path. `safeStorageAbsolute()` re-checks that every
resolved path stays inside its root, which is what stops path traversal.

## User API

Every `/api` route below requires an approved `X-Device-Id` plus
`Authorization: Bearer <jwt>`, except where noted.

| Endpoint | What it does |
| --- | --- |
| `POST /api/device-requests` | Ask for approval. No device gate, no token. |
| `GET /api/device-requests/status` | Poll whether this device was approved yet. |
| `POST /api/auth/login` | Verify credentials, return a JWT, set the media cookie. |
| `POST /api/auth/logout` | Clear the media cookie. |
| `GET /api/me` | Public profile + storage usage. |
| `GET /api/media` | List photos and videos with usage. |
| `POST /api/media` | Upload; classifies, derives a thumbnail (and a video preview). |
| `GET /api/media/:id/thumb` | Thumbnail. |
| `GET /api/media/:id/preview` | Video preview clip / scaled-down image. |
| `GET /api/media/:id/file` | The original, with HTTP Range support. |
| `PATCH /api/media/:id` | Toggle the favorite flag. |
| `DELETE /api/media/:id` | Delete the original, its derivatives and the row. |
| `GET /api/media/search?q=` | One ranked list merging file name, person name, screenshot and content matches. Falls back to file name alone without models. |
| `GET /api/people` | Everyone who has been named, with a face to show for each. |
| `GET /api/people/unnamed` | One face cluster worth asking about, or null. |
| `GET /api/people/faces/:id/crop` | Square crop around one face. |
| `PATCH /api/people/:id` | Name a cluster; an empty name dismisses it instead. |
| `GET /api/drive` | List a Drive folder, its breadcrumb and usage. |
| `POST /api/drive` | Simple non-chunked upload. |
| `POST /api/drive/folders` | Create a folder. |
| `POST /api/drive/uploads` | Open a chunked upload session, returns `uploadId` and `chunkSize`. |
| `PUT /api/drive/uploads/:id/chunk` | Write raw bytes at `X-Chunk-Offset`. |
| `POST /api/drive/uploads/:id/complete` | Verify the checksum, promote `.part` to the final file. |
| `DELETE /api/drive/uploads/:id` | Cancel a session and remove the partial file. |
| `GET /api/drive/:id/file` | Download, always as an attachment, Range supported. |
| `DELETE /api/drive/:id` | Delete a file, or a folder and its whole subtree. |
| `GET /api/albums` · `POST /api/albums` | List / create shared albums. |
| `GET /api/albums/:id` | Album detail: items, contributors, share link. |
| `POST /api/albums/:id/joining` | Re-open or close the join window. |
| `POST /api/albums/:id/contributors/:cid/:action` | Approve or revoke a contributor. |
| `POST /api/albums/:id/items` · `POST /api/albums/:id/import` | Upload into the album, or import media already in the gallery. |
| `GET /api/albums/:id/items/:itemId/thumb\|preview\|file` | Album media. |
| `DELETE /api/albums/:id/items/:itemId` · `DELETE /api/albums/:id` | Remove an item / the whole album. |
| `GET /api/app/update` · `GET /api/app/update/download` | The APK version the server publishes, and the download itself. |

## Shared albums

A shared album is the one way data enters the system without an account. The
owner creates an album and shares a link; the link carries the album's
`shareToken` in the URL fragment.

```mermaid
sequenceDiagram
    participant Guest as Guest browser
    participant Api as /api/share
    participant Owner as Owner (web/Android)

    Guest->>Api: GET /api/share/album (shareToken)
    Api-->>Guest: album name, join window state
    Guest->>Api: POST /api/share/join (name)
    Api-->>Guest: personal token, status = pending
    Owner->>Owner: sees the request in the album
    Owner->>Api: POST /api/albums/:id/contributors/:cid/approve
    Guest->>Api: GET /api/share/items (X-Album-Token)
    Api-->>Guest: items
    Guest->>Api: POST /api/share/items (multipart)
```

- `shareToken` only lets someone *ask to join*, and only while the join window
  is open (`joinExpiresAt`, 24 h by default). Already-approved contributors keep
  access after it closes.
- Each contributor gets their **own** token, so one can be revoked without
  breaking the others.
- `requireContributor` ([albumAuth.ts](../server/src/albumAuth.ts)) rejects
  pending and revoked tokens on every request.
- Caps: 50 pending requests per album, 500 contributors per album, 10 join
  attempts per IP per window.

The guest side is its own small PWA — [web/public/share.html](../web/public/share.html)
and [share.js](../web/public/share.js) — not the main app.

## Admin API

All `/admin-api` routes require the request to originate from localhost **and** a
valid admin JWT.

| Endpoint | What it does |
| --- | --- |
| `POST /admin-api/auth/login` | Admin login (constant-time password compare). |
| `GET /admin-api/metrics` | Storage and usage overview. |
| `GET\|POST\|PATCH\|DELETE /admin-api/users[/:id]` | Manage users: password, quota, storage root. |
| `GET\|POST\|DELETE /admin-api/devices[/:id]` | Manage approved devices. |
| `GET /admin-api/device-requests` · `POST /admin-api/device-requests/:id/approve` · `DELETE …/:id` | The approval queue for new devices. |
| `GET /admin-api/album-requests` · `POST /admin-api/album-contributors/:cid/:action` | Pending shared-album contributors across all albums. |
| `GET\|POST\|DELETE /admin-api/app-update` | Publish, replace or withdraw the Android APK. |
| `GET\|DELETE /admin-api/security-events` | The security log shown in the panel. |

## Media ingest

[mediaIngest.ts](../server/src/mediaIngest.ts) is the single place that decides
what an upload *is*:

- `classifyMedia(mimeType, extension)` returns `photo`, `video` or `null`
  (rejected). **The same table exists in three places** — here, in
  [web/public/js/gallery.js](../web/public/js/gallery.js) and in
  [desktop/src-tauri/src/classify.rs](../desktop/src-tauri/src/classify.rs) —
  and they have to be changed together.
- Photos are opened with `sharp`, which is how an executable renamed to `.jpg`
  gets rejected: the declared MIME type is never trusted.
- Videos get an external-FFmpeg-generated poster frame and browser-compatible
  preview. Derivative work runs through a small concurrency gate, so a burst of
  uploads cannot saturate the CPU. Missing FFmpeg leaves originals intact; a
  restart after installation backfills the missing derivatives.

## Ranged downloads

`sendStoredFile()` validates the path, then streams. It supports whole-file
downloads, `Range` requests (`206 Partial Content`, `416` on a bad range), and
never loads a file into memory — a 4 GB video costs no more RAM than a
thumbnail.

---

# Android app

## Android files

| File | Responsibility |
| --- | --- |
| [MainActivity.kt](../app/src/main/java/com/example/gallery/MainActivity.kt) | Entry point: edge-to-edge, loads `GalleryApp`. |
| [GalleryApplication.kt](../app/src/main/java/com/example/gallery/GalleryApplication.kt) | Application class and WorkManager setup. |
| [GalleryApp.kt](../app/src/main/java/com/example/gallery/GalleryApp.kt) | Root composable: permissions, snackbar, bottom nav, screen routing. |
| [LoginScreen.kt](../app/src/main/java/com/example/gallery/LoginScreen.kt) | Server URL, username, password, and the device-approval state. |
| [GalleryScreen.kt](../app/src/main/java/com/example/gallery/GalleryScreen.kt) | Photo/video grid, search, refresh, scrollbar. |
| [GalleryTopBar.kt](../app/src/main/java/com/example/gallery/GalleryTopBar.kt) | Gallery top bar and the tile composable. |
| [ViewerScreen.kt](../app/src/main/java/com/example/gallery/ViewerScreen.kt) | Full-screen viewer: paging, zoom, favorite, delete, share, download. |
| [VideoPlayer.kt](../app/src/main/java/com/example/gallery/VideoPlayer.kt) | Video playback inside the viewer. |
| [AlbumsScreen.kt](../app/src/main/java/com/example/gallery/AlbumsScreen.kt) | Shared albums: list, detail, contributors, share link. |
| [DriveScreen.kt](../app/src/main/java/com/example/gallery/DriveScreen.kt) | Drive: folders, upload, download, preview, delete, progress. |
| [SwipeReviewScreen.kt](../app/src/main/java/com/example/gallery/SwipeReviewScreen.kt) | Swipe through cloud media for quick keep/delete. |
| [SettingsScreen.kt](../app/src/main/java/com/example/gallery/SettingsScreen.kt) | Auto-upload, time window, low-res copies, local deletion, app updates. |
| [GalleryBottomBar.kt](../app/src/main/java/com/example/gallery/GalleryBottomBar.kt) | Bottom navigation. |
| [PanelUi.kt](../app/src/main/java/com/example/gallery/PanelUi.kt) | Shared UI building blocks used across screens. |
| [GalleryViewModel.kt](../app/src/main/java/com/example/gallery/GalleryViewModel.kt) | All UI state; orchestrates screens and the repository. |
| [GalleryRepository.kt](../app/src/main/java/com/example/gallery/GalleryRepository.kt) | Core: settings, encrypted prefs, HTTP plumbing, device id. |
| [GalleryRepositoryMedia.kt](../app/src/main/java/com/example/gallery/GalleryRepositoryMedia.kt) | Cloud media list, favorite, delete, download, local MediaStore reads. |
| [GalleryRepositoryUploads.kt](../app/src/main/java/com/example/gallery/GalleryRepositoryUploads.kt) | Upload queue, low-res proxies, pending local deletions. |
| [GalleryRepositoryDrive.kt](../app/src/main/java/com/example/gallery/GalleryRepositoryDrive.kt) | Drive listing and chunked transfer. |
| [GalleryRepositoryAlbums.kt](../app/src/main/java/com/example/gallery/GalleryRepositoryAlbums.kt) | Shared albums. |
| [GalleryRepositoryUpdates.kt](../app/src/main/java/com/example/gallery/GalleryRepositoryUpdates.kt) | Checks and downloads the APK published from admin. |
| [Workers.kt](../app/src/main/java/com/example/gallery/Workers.kt) | WorkManager workers for photo upload, drive upload, drive download. |
| [DriveTransferActions.kt](../app/src/main/java/com/example/gallery/DriveTransferActions.kt) | Pause/cancel broadcast receiver and shared transfer state. |
| [InstallReceiver.kt](../app/src/main/java/com/example/gallery/InstallReceiver.kt) | Result of an in-app APK install. |
| [Models.kt](../app/src/main/java/com/example/gallery/Models.kt) | `GalleryState`, `GalleryItem`, `DriveItem`, enums, DTOs. |
| [AppLocale.kt](../app/src/main/java/com/example/gallery/AppLocale.kt) | Language selection (English + Slovene). |
| [GalleryUtils.kt](../app/src/main/java/com/example/gallery/GalleryUtils.kt) | Permissions, formatting, JSON error parsing, share intents, notifications. |

## Component flow

```mermaid
flowchart TD
    MainActivity["MainActivity.onCreate"]
    GalleryApp["GalleryApp"]
    VM["GalleryViewModel"]
    Repo["GalleryRepository (+ Media/Uploads/Drive/Albums/Updates)"]
    Workers["WorkManager workers"]
    Server["Express API"]
    MediaStore["Android MediaStore"]

    MainActivity --> GalleryApp
    GalleryApp -->|"viewModel()"| VM
    GalleryApp -->|"permissions, launchers"| MediaStore
    VM --> Repo
    Repo -->|"HTTP (OkHttp)"| Server
    Repo -->|"query/delete/save"| MediaStore
    Repo --> Workers
    Workers --> Repo
    Workers --> Server
```

`GalleryState` in [Models.kt](../app/src/main/java/com/example/gallery/Models.kt)
is one flat UI state: auth (`serverUrl`, `username`, `token`, `deviceId`),
gallery (`items`, `selectedItem`, `searchQuery`, `selectionMode`,
`selectedKeys`), usage (`usedBytes`, `quotaBytes`), drive (`driveItems`,
`drivePath`, `driveParentId`, `driveQuery`), transfer progress, settings, and
the swipe-review queue.

## Auto-upload

```mermaid
sequenceDiagram
    participant VM as GalleryViewModel
    participant Repo as GalleryRepository
    participant Work as PhotoUploadWorker
    participant API as Express API
    participant Store as MediaStore
    participant Prefs as EncryptedSharedPreferences

    VM->>Repo: enqueueUploads(localItems, force)
    Repo->>Work: WorkManager unique work
    Work->>Repo: uploadNextBatch(force)
    Repo->>Store: read bytes + sha256
    Repo->>API: POST /api/media (multipart)
    API-->>Repo: stored item + checksum
    Repo->>Prefs: markUploadedRemote, markUploaded
    opt keepLowResCopies
        Repo->>Store: write a small local JPEG proxy
    end
    opt deleteLocalAfterUpload
        Repo->>Store: delete the original
        Repo->>Prefs: markPendingDelete if the system refused
    end
```

Rules that matter:

- An upload only runs if auto-upload is on (or `force = true`), a token exists,
  the current time is inside the configured window, and that URI is not already
  uploaded.
- The server's checksum is compared against the locally computed one.
- The local original is deleted **only** with `deleteLocalAfterUpload`. On
  Android 11+ deleting foreign MediaStore entries needs a system delete request,
  so those URIs collect in `pendingDeleteUris` and are confirmed in one prompt.

## Drive transfers

Upload is a chunked session: `POST /api/drive/uploads` → repeated
`PUT …/chunk` with `X-Chunk-Offset` (8 MiB per chunk) → `POST …/complete`
(checksum verified, `.part` promoted) → `DELETE …/:id` on cancel. A `409` reply
carries the offset the server actually expects, so an interrupted upload resumes
instead of restarting.

Download uses HTTP Range into a pending `MediaStore.Downloads` entry, finalized
when the last chunk lands. Guard rails: progress notifications at most every 2 s,
a single global download queue, no automatic retry after an error, and no
preview for files over 100 MiB.

| Worker | Input | Purpose |
| --- | --- | --- |
| `PhotoUploadWorker` | `force` | Batch-upload local photos and videos. |
| `DriveUploadWorker` | `uris`, `parentId` | Chunked Drive upload. |
| `DriveDownloadWorker` | `id`, `name`, `mimeType`, `size`, `url`, `token`, `deviceId` | Ranged download into Downloads. |

---

# Web app

## Web files

The source in [web/public](../web/public) is plain ES modules — no framework;
esbuild only bundles and minifies it into `web/dist`.

| File | Responsibility |
| --- | --- |
| [app.js](../web/public/app.js) | Entry point: wires the modules together and boots the shell. |
| [js/core.js](../web/public/js/core.js) | Shared state and API plumbing. No DOM access. |
| [js/dom.js](../web/public/js/dom.js) | Every element reference, resolved once. |
| [js/shell.js](../web/public/js/shell.js) | Language/theme, login, device enrollment, view routing, storage meter. |
| [js/gallery.js](../web/public/js/gallery.js) | Media list, date-grouped grid, uploads including drag & drop. |
| [js/drive.js](../web/public/js/drive.js) | Breadcrumb listing, resumable chunked uploads, ranged downloads, preview. |
| [js/albums.js](../web/public/js/albums.js) | Shared albums, owner side. |
| [js/viewer.js](../web/public/js/viewer.js) | Full-screen viewer shared by gallery, drive and albums. |
| [js/people.js](../web/public/js/people.js) | The "who is this?" card: shows one unnamed face cluster and saves the answer. |
| [js/selection.js](../web/public/js/selection.js) | Multi-select and the floating action bar. |
| [js/timeline.js](../web/public/js/timeline.js) | Year scrubber alongside the grid (desktop). |
| [js/lazy.js](../web/public/js/lazy.js) | Thumbnail lazy-loading through one shared IntersectionObserver. |
| [i18n.js](../web/public/i18n.js) | Translations. Add a block plus an entry in `languages`. |
| [share.html](../web/public/share.html) / [share.js](../web/public/share.js) | The guest PWA for shared albums. |
| [theme-boot.js](../web/public/theme-boot.js) | Applies the theme before first paint. Must stay an external file — the CSP forbids inline script. |
| [sw.js](../web/public/sw.js) | Service worker that exists only to make the album page installable. It caches nothing, on purpose. |

The dependency direction is one-way: `core.js` and `dom.js` never import a
feature module; feature modules import from them.

## How images load

Thumbnails are protected endpoints, so a plain `<img src>` would arrive without
an `Authorization` header. Login therefore also sets a **media cookie**
(`httpOnly`, `SameSite=Strict`, scoped to `/api`, accepted on read-only GETs
only), which lets the browser fetch thumbnails, previews and originals as
ordinary image requests — no blobs, no object URLs to leak.

The bearer token itself is kept **in memory only**. A page refresh means signing
in again, and anything that reads `localStorage` finds no token there.
`localStorage` holds only `galleryApiBase`, `galleryDeviceId` and the theme.

---

# Desktop apps

Two Tauri apps, split along the line between client and host — they share no
process and no config, only HTTP.

**[desktop](../desktop) — the client.** Reuses the built web app as its frontend
(the window shows the same UI a browser gets) and adds the thing a browser
cannot do: watched folders that upload themselves. See
[desktop/README.md](../desktop/README.md) for the module map and the sync
guarantees.

**[desktop-server](../desktop-server) — the host.** Supervises the API and admin
Node processes with the bundled runtime, and opens `admin/public` in a window.
Only the machine that hosts the cloud installs it. See
[desktop-server/README.md](../desktop-server/README.md).

---

# Known limitations (deliberate)

- Rate-limit counters and login attempts live in one process's memory; a restart
  resets them. Fine for a single server, wrong for a cluster.
- Approved devices are exempt from the general API rate limit, because opening
  the gallery legitimately fires one request per thumbnail.
- One admin account, its password in `.env`.
- The photo/video/other classification table exists in three languages
  (TypeScript, JavaScript, Rust) and is kept in step by hand; the Rust side has
  a test covering the table.
- Android's `EncryptedSharedPreferences` and `MasterKey` are deprecated but
  remain the least-bad option in use here.
