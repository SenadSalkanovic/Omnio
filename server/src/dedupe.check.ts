// Self-check for the duplicate cleanup: npm run check:dedupe
// Fails if a dry run ever touches anything, or if --apply keeps the wrong row
// or deletes the wrong file. It deletes photos for real, so it gets a check.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Must be set before config.js is loaded — it decides where the DB lives.
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gallery-dedupe-"));
process.env.DATA_ROOT = tempRoot;

const { all, run } = await import("./db.js");

const userId = "dedupe-check-user";
const originals = path.join(tempRoot, "storage", "originals");
const thumbs = path.join(tempRoot, "storage", "thumbs");
fs.mkdirSync(originals, { recursive: true });
fs.mkdirSync(thumbs, { recursive: true });

run("INSERT INTO users (id, username, passwordHash, quotaBytes, storageRoot, createdAt) VALUES (?, ?, ?, ?, ?, ?)", [
  userId,
  "dedupe-check",
  "x",
  1024,
  "",
  new Date().toISOString(),
]);

// Two rows, one photo. The younger copy is the one that knows the capture date
// and carries the favourite — exactly the case that makes "keep the oldest row"
// lossy if the carry-over ever breaks.
function seed(id: string, uploadedAt: string, takenAt: string | null, favorite: number) {
  for (const [root, name] of [
    [originals, `${id}.jpg`],
    [thumbs, `${id}.webp`],
  ] as const) {
    fs.writeFileSync(path.join(root, name), id);
  }
  run(
    `INSERT INTO media_items (
       id, userId, mediaType, originalName, mimeType, sizeBytes, checksum,
       takenAt, uploadedAt, favorite, storagePath, thumbnailPath
     ) VALUES (?, ?, 'photo', 'IMG_1.jpg', 'image/jpeg', 100, 'same-checksum', ?, ?, ?, ?, ?)`,
    [id, userId, takenAt, uploadedAt, favorite, `${id}.jpg`, `${id}.webp`],
  );
}

seed("keeper", "2026-01-01T00:00:00.000Z", null, 0);
seed("extra", "2026-02-02T00:00:00.000Z", "2019-07-04T12:00:00.000Z", 1);

const script = fileURLToPath(new URL("dedupeMedia.ts", import.meta.url));
const dedupe = (...args: string[]) =>
  execFileSync(process.execPath, ["--import", "tsx", script, ...args], {
    env: { ...process.env, DATA_ROOT: tempRoot },
    encoding: "utf8",
  });

const ids = () => all<{ id: string }>("SELECT id FROM media_items ORDER BY id").map((row) => row.id);
const onDisk = (id: string) => fs.existsSync(path.join(originals, `${id}.jpg`));

const dryRun = dedupe();
assert.match(dryRun, /would remove 1 duplicate rows/);
assert.deepEqual(ids(), ["extra", "keeper"], "a run without --apply must not delete a row");
assert.ok(onDisk("extra"), "a run without --apply must not delete a file");

dedupe("--apply");
assert.deepEqual(ids(), ["keeper"], "the oldest row of the group survives");
assert.ok(onDisk("keeper"), "the kept row keeps its file");
assert.ok(!onDisk("extra"), "the removed row's file goes with it");
assert.ok(!fs.existsSync(path.join(thumbs, "extra.webp")), "the removed row's thumbnail goes too");

const [kept] = all<{ takenAt: string | null; favorite: number }>("SELECT takenAt, favorite FROM media_items");
assert.equal(kept.takenAt, "2019-07-04T12:00:00.000Z", "the capture date only the duplicate knew moves to the keeper");
assert.equal(kept.favorite, 1, "a favourite mark on the duplicate moves to the keeper");

fs.rmSync(tempRoot, { recursive: true, force: true });
console.log("dedupe check passed");
