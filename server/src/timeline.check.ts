// Self-check for the day timeline: npm run check:timeline
//
// The web app lays out one section per day from `timelineDays`, then fills a
// section by asking `mediaPage` for everything before the *next* day's midnight.
// A day is "done" when the items it got back match the count it was promised —
// so if those two ever disagree, the grid refetches that day forever. That
// agreement is what this checks.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Must be set before config.js is loaded — it decides where the DB lives.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gallery-timeline-"));
process.env.DATA_ROOT = tempRoot;

const { run } = await import("./db.js");
const { albumTimelineDays, listAlbumItems, mediaPage, timelineDays } = await import("./repositories.js");

const userId = "timeline-check-user";
const otherUserId = "timeline-check-other";

for (const id of [userId, otherUserId]) {
  run("INSERT INTO users (id, username, passwordHash, quotaBytes, storageRoot, createdAt) VALUES (?, ?, ?, ?, ?, ?)", [
    id,
    id,
    "x",
    1024,
    "",
    "2016-01-01T00:00:00.000Z",
  ]);
}

function seed(owner: string, id: string, takenAt: string | null, uploadedAt: string) {
  run(
    `INSERT INTO media_items (
       id, userId, mediaType, originalName, mimeType, sizeBytes, checksum,
       takenAt, uploadedAt, favorite, storagePath, thumbnailPath
     ) VALUES (?, ?, 'photo', 'IMG.jpg', 'image/jpeg', 100, ?, ?, ?, 0, ?, ?)`,
    [id, owner, id, takenAt, uploadedAt, `${id}.jpg`, `${id}.webp`],
  );
}

// Three days. The 23:5x pair is the interesting one: it sits right against the
// midnight the fill cursor is built from, and it is where an off-by-one puts
// items in the wrong bucket or in none at all.
seed(userId, "a1", "2016-03-24T06:21:30.000Z", "2020-01-01T00:00:00.000Z");
seed(userId, "a2", "2016-03-24T23:59:59.999Z", "2020-01-01T00:00:00.000Z");
seed(userId, "b1", "2016-03-25T00:00:00.000Z", "2020-01-01T00:00:00.000Z");
// No capture date: the day comes from the upload instead.
seed(userId, "c1", null, "2026-08-03T10:00:00.000Z");
// Another user's photo must not show up in anyone else's timeline.
seed(otherUserId, "x1", "2016-03-24T12:00:00.000Z", "2020-01-01T00:00:00.000Z");

const days = timelineDays(userId);
assert.deepEqual(
  days,
  [
    { day: "2026-08-03", count: 1 },
    { day: "2016-03-25", count: 1 },
    { day: "2016-03-24", count: 2 },
  ],
  "days come back newest-first, bucketed by takenAt when there is one and uploadedAt when there is not",
);

// What the grid actually does, for every day it was told about.
const dayOf = (item: { takenAt: string | null; uploadedAt: string }) => (item.takenAt || item.uploadedAt).slice(0, 10);
for (const { day, count } of days) {
  const nextMidnight = new Date(`${day}T00:00:00.000Z`);
  nextMidnight.setUTCDate(nextMidnight.getUTCDate() + 1);
  // The empty id after "~" is what makes the cursor strictly-before: no id sorts
  // below "", so an item stamped exactly at the next midnight — which belongs to
  // the next day, not this one — stays out of this page.
  const page = mediaPage(userId, 500, `${nextMidnight.toISOString()}~`);
  const forDay = page.filter((item) => dayOf(item) === day);
  assert.equal(forDay.length, count, `day ${day}: the fill request returned ${forDay.length} items, promised ${count}`);
  assert.ok(
    page.every((item) => dayOf(item) <= day),
    `day ${day}: the cursor let a newer day leak into the page`,
  );
}

// Paging still walks the whole library without dropping or repeating a row.
const first = mediaPage(userId, 3);
assert.deepEqual(
  first.map((item) => item.id),
  ["c1", "b1", "a2"],
  "newest first, ties broken by id",
);
const last = first[first.length - 1];
const second = mediaPage(userId, 3, `${last.takenAt || last.uploadedAt}~${last.id}`);
assert.deepEqual(
  second.map((item) => item.id),
  ["a1"],
  "the next page starts after the cursor, with no overlap",
);
assert.equal(mediaPage(userId, 0).length, 4, "limit 0 is the whole library for that user");

/* ---------- albums page the same way ----------
 * Same cursor, same day buckets, but scoped to one album instead of one user.
 * The pair stamped at the identical second is what needs the id tiebreak: with
 * only COALESCE(takenAt, uploadedAt) in the ORDER BY, the two rows come back in
 * an arbitrary order and a cursor built from one of them can skip the other. */
const albumId = "timeline-check-album";
const otherAlbumId = "timeline-check-other-album";

for (const id of [albumId, otherAlbumId]) {
  run("INSERT INTO albums (id, ownerUserId, name, shareToken, joinExpiresAt, createdAt) VALUES (?, ?, ?, ?, ?, ?)", [
    id,
    userId,
    id,
    id,
    "2016-01-01T00:00:00.000Z",
    "2016-01-01T00:00:00.000Z",
  ]);
}

function seedAlbumItem(album: string, id: string, takenAt: string | null, uploadedAt: string) {
  run(
    `INSERT INTO album_items (
       id, albumId, uploaderName, mediaType, originalName, mimeType, sizeBytes,
       checksum, takenAt, uploadedAt, storagePath, thumbnailPath
     ) VALUES (?, ?, 'Guest', 'photo', 'IMG.jpg', 'image/jpeg', 100, ?, ?, ?, ?, ?)`,
    [id, album, id, takenAt, uploadedAt, `${id}.jpg`, `${id}.webp`],
  );
}

seedAlbumItem(albumId, "i1", "2016-03-24T06:21:30.000Z", "2020-01-01T00:00:00.000Z");
seedAlbumItem(albumId, "i2", "2016-03-24T06:21:30.000Z", "2020-01-01T00:00:00.000Z");
seedAlbumItem(albumId, "i3", "2016-03-25T00:00:00.000Z", "2020-01-01T00:00:00.000Z");
// No capture date: the day comes from the upload, as in the gallery.
seedAlbumItem(albumId, "i4", null, "2026-08-03T10:00:00.000Z");
// Another album's item must not leak into this one.
seedAlbumItem(otherAlbumId, "z1", "2016-03-24T12:00:00.000Z", "2020-01-01T00:00:00.000Z");

assert.deepEqual(
  albumTimelineDays(albumId),
  [
    { day: "2026-08-03", count: 1 },
    { day: "2016-03-25", count: 1 },
    { day: "2016-03-24", count: 2 },
  ],
  "album days come back newest-first, scoped to the one album",
);

const albumFirst = listAlbumItems(albumId, 3);
assert.deepEqual(albumFirst.map((item) => item.id), ["i4", "i3", "i2"], "newest first, ties broken by id");
const albumLast = albumFirst[albumFirst.length - 1];
assert.deepEqual(
  listAlbumItems(albumId, 3, `${albumLast.takenAt || albumLast.uploadedAt}~${albumLast.id}`).map((item) => item.id),
  ["i1"],
  "the tied row on the far side of the cursor is neither skipped nor repeated",
);
assert.equal(listAlbumItems(albumId).length, 4, "no limit is still the whole album");

fs.rmSync(tempRoot, { recursive: true, force: true });
console.log("timeline check passed");
