// Self-check for video derivatives: npm run check:media
// Fails if a stored video stops producing a poster frame + playback proxy, or
// if the startup sweep's query drifts from the media_items schema.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

// Must be set before config.js is loaded — it decides where the DB lives.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gallery-derivatives-"));
process.env.DATA_ROOT = tempRoot;

const { all, run } = await import("./db.js");
const { configuredFfmpegPath, probeFfmpeg, videoDerivatives } = await import("./mediaIngest.js");

assert.equal(configuredFfmpegPath({}), "ffmpeg");
assert.equal(configuredFfmpegPath({ FFMPEG_PATH: "  /opt/media tools/ffmpeg  " }), "/opt/media tools/ffmpeg");

const absent = await probeFfmpeg(path.join(tempRoot, "ffmpeg-does-not-exist"));
assert.equal(absent.available, false);
assert.match(absent.reason, /not found|ENOENT|spawn/i);

const ffmpegPath = configuredFfmpegPath();
const ffmpegStatus = await probeFfmpeg(ffmpegPath);
if (!ffmpegStatus.available) {
  assert.fail(`FFmpeg is required for this check. Install it or set FFMPEG_PATH. ${ffmpegStatus.reason}`);
}
assert.ok(ffmpegStatus.previewAvailable, "FFmpeg must provide the libx264 video encoder and AAC audio encoder");
const execFileAsync = promisify(execFile);

const originalPath = path.join(tempRoot, "sample.mp4");
await execFileAsync(ffmpegPath!, [
  "-f",
  "lavfi",
  "-i",
  "testsrc=size=320x240:rate=10",
  "-t",
  "3",
  "-pix_fmt",
  "yuv420p",
  "-y",
  originalPath,
]);

const thumbsRoot = path.join(tempRoot, "thumbs");
const derived = await videoDerivatives({ originalPath, thumbsRoot, subdir: "user-1", id: "video-1" });

assert.equal(derived.relativeThumb, "user-1/video-1.webp");
assert.equal(derived.relativePreview, "user-1/video-1.mp4");
for (const relative of [derived.relativeThumb, derived.relativePreview]) {
  const absolute = path.join(thumbsRoot, relative);
  assert.ok(fs.statSync(absolute).size > 0, `${relative} must be a real file, not an empty stub`);
}

// The sweep in index.ts finds exactly the rows an interrupted transcode leaves.
const now = new Date().toISOString();
run("INSERT INTO users (id, username, passwordHash, quotaBytes, storageRoot, createdAt) VALUES (?, ?, ?, ?, ?, ?)", [
  "user-1",
  "derivatives-check",
  "x",
  1024,
  "",
  now,
]);
for (const [id, thumbnailPath, previewPath] of [
  ["pending", "", ""],
  ["preview-pending", "user-1/preview-pending.webp", ""],
  ["done", "user-1/done.webp", "user-1/done.mp4"],
]) {
  run(
    `INSERT INTO media_items (id, userId, mediaType, originalName, mimeType, sizeBytes, checksum, uploadedAt, favorite, storagePath, thumbnailPath, previewPath)
     VALUES (?, ?, 'video', ?, 'video/mp4', 1, 'x', ?, 0, ?, ?, ?)`,
    [id, "user-1", `${id}.mp4`, now, `user-1/${id}.mp4`, thumbnailPath, previewPath],
  );
}
const pending = all<{ id: string; storagePath: string; previewPath: string | null }>(
  `SELECT id, userId, storagePath, previewPath FROM media_items
   WHERE mediaType = 'video'
     AND (thumbnailPath IS NULL OR thumbnailPath = '' OR previewPath IS NULL OR previewPath = '')`,
);
assert.deepEqual(
  pending.map((row) => row.id),
  ["pending", "preview-pending"],
  "videos missing either derivative belong in the startup sweep",
);

// Exercise the boot recovery itself, including an album on a custom storage base.
const { storageRootsForUser, albumRootsForOwner } = await import("./storage.js");
const { getUserById } = await import("./repositories.js");
const mediaRoots = storageRootsForUser(getUserById("user-1")!);
fs.mkdirSync(path.join(mediaRoots.originals, "user-1"), { recursive: true });
for (const id of ["pending", "preview-pending"]) {
  fs.copyFileSync(originalPath, path.join(mediaRoots.originals, "user-1", `${id}.mp4`));
}
run("INSERT INTO users (id,username,passwordHash,quotaBytes,storageRoot,createdAt) VALUES ('album-owner','album-owner','x',1024,?,?)", [path.join(tempRoot, "custom"), now]);
run("INSERT INTO albums (id,ownerUserId,name,shareToken,joinExpiresAt,createdAt) VALUES ('album','album-owner','album','album-token',?,?)", [now, now]);
run(`INSERT INTO album_items (id,albumId,mediaType,originalName,mimeType,sizeBytes,checksum,uploadedAt,storagePath,thumbnailPath,previewPath)
     VALUES ('album-video','album','video','sample.mp4','video/mp4',1,'x',?,'sample.mp4','','')`, [now]);
const albumRoots = albumRootsForOwner(getUserById("album-owner")!, "album");
fs.mkdirSync(albumRoots.originals, { recursive: true });
fs.copyFileSync(originalPath, path.join(albumRoots.originals, "sample.mp4"));
const { backfillVideoDerivatives } = await import("./videoBackfill.js");
await backfillVideoDerivatives();
for (const table of ["media_items", "album_items"]) {
  for (const row of all<{ id: string; thumbnailPath: string; previewPath: string }>(`SELECT id,thumbnailPath,previewPath FROM ${table}`)) {
    assert.ok(row.thumbnailPath && row.previewPath, `${table}/${row.id} must recover both derivatives`);
    if (row.id !== "done") {
      const roots = table === "album_items" ? albumRoots : mediaRoots;
      assert.ok(fs.statSync(path.join(roots.thumbs, row.thumbnailPath)).size > 0);
      assert.ok(fs.statSync(path.join(roots.thumbs, row.previewPath)).size > 0);
    }
  }
}

// Byte ranges: what a video player sends while seeking. The suffix form used to
// be rejected as malformed, so players probing the tail of a non-faststart file
// got a 416 instead of the bytes.
const { parseByteRange } = await import("./storage.js");
const SIZE = 1000;
assert.deepEqual(parseByteRange("bytes=0-99", SIZE), { start: 0, end: 99 });
assert.deepEqual(parseByteRange("bytes=0-", SIZE), { start: 0, end: 999 }, "open-ended range runs to the last byte");
assert.deepEqual(parseByteRange("bytes=-500", SIZE), { start: 500, end: 999 }, "suffix range is the last N bytes");
assert.deepEqual(
  parseByteRange("bytes=-99999", SIZE),
  { start: 0, end: 999 },
  "a suffix longer than the file is the whole file, not an error",
);
assert.deepEqual(parseByteRange("bytes=999-1500", SIZE), { start: 999, end: 999 }, "the end is clamped to the file");
assert.equal(parseByteRange("bytes=-0", SIZE), null, "a zero-length suffix cannot be satisfied");
assert.equal(parseByteRange("bytes=1000-", SIZE), null, "a start at or past the end cannot be satisfied");
assert.equal(parseByteRange("bytes=50-10", SIZE), null, "a backwards range cannot be satisfied");
assert.equal(parseByteRange("bytes=abc", SIZE), null);
assert.equal(parseByteRange("bytes=-", SIZE), null);
assert.equal(parseByteRange("bytes=0-99, 200-299", SIZE), null, "multi-range is not supported");

fs.rmSync(tempRoot, { recursive: true, force: true });
console.log("video derivatives check passed");
