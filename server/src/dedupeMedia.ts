import { libraryKey } from "./libraryKeys.js";
import { migrationStatus } from "./libraryMigration.js";
/**
 * Finds media rows that hold the same file twice and removes the extras.
 *
 * Keeps the oldest row of every (userId, checksum) group, moves anything the
 * duplicates knew and it does not (a capture date, a favourite mark) onto the
 * keeper, then deletes the extra rows and the files behind them. Faces and
 * embeddings cascade from `media_items`, so those clean themselves up.
 *
 * Reports and changes nothing unless run with --apply:
 *
 *   npm run dedupe          # what would happen
 *   npm run dedupe:apply    # do it
 *
 * `POST /api/media` refuses duplicates on the way in, so this is only for
 * libraries that filled up before that landed — and for the day some client
 * finds a new way to upload the same photo twice.
 */
import { all, run } from "./db.js";
import { getUserById } from "./repositories.js";
import { storageRootsForUser, unlinkStoredFile } from "./storage.js";
import type { MediaRow } from "./types.js";

const apply = process.argv.includes("--apply");

const groups = all<{ userId: string; checksum: string }>(
  `SELECT userId, checksum FROM media_items
   GROUP BY userId, checksum
   HAVING COUNT(*) > 1`,
);

let removed = 0;
let bytes = 0;
let datesRecovered = 0;
let favouritesRecovered = 0;
let filesGone = 0;

for (const group of groups) {
  const rows = all<MediaRow>("SELECT * FROM media_items WHERE userId = ? AND checksum = ? ORDER BY uploadedAt, id", [
    group.userId,
    group.checksum,
  ]);
  const user = getUserById(group.userId);
  if (!user) continue;
  if (apply) {
    if (migrationStatus(user.id))
      throw new Error("Finish the user's encryption migration before applying deduplication.");
    libraryKey(user);
  }
  const [keeper, ...extras] = rows;
  const roots = storageRootsForUser(user);

  // The phone sends a millisecond capture time, a Takeout sidecar whole
  // seconds, a plain upload none at all — so the oldest row is not always the
  // one that knows when the photo was taken.
  const knownDate = rows.find((row) => row.takenAt)?.takenAt ?? null;
  if (!keeper.takenAt && knownDate) {
    datesRecovered += 1;
    if (apply) run("UPDATE media_items SET takenAt = ? WHERE id = ?", [knownDate, keeper.id]);
  }
  if (!keeper.favorite && rows.some((row) => row.favorite)) {
    favouritesRecovered += 1;
    if (apply) run("UPDATE media_items SET favorite = 1 WHERE id = ?", [keeper.id]);
  }

  for (const extra of extras) {
    removed += 1;
    bytes += extra.sizeBytes;
    if (!apply) continue;
    run("DELETE FROM media_items WHERE id = ?", [extra.id]);
    // Row first: a file with no row is invisible, a row with no file is a hole
    // in the grid.
    for (const [root, relative] of [
      [roots.originals, extra.storagePath],
      [roots.thumbs, extra.thumbnailPath],
      [roots.thumbs, extra.previewPath],
    ] as const) {
      if (!relative) continue;
      await unlinkStoredFile(root, relative);
      filesGone += 1;
    }
  }
}

console.log(`${apply ? "removed" : "would remove"} ${removed} duplicate rows across ${groups.length} groups`);
console.log(
  `${apply ? "freed" : "would free"} ${(bytes / 1024 ** 3).toFixed(2)} GB${apply ? ` in ${filesGone} files` : ""}`,
);
console.log(`capture dates carried over to the kept row: ${datesRecovered}`);
console.log(`favourites carried over to the kept row: ${favouritesRecovered}`);
if (!apply) console.log("\nnothing changed. re-run with --apply to do it.");
