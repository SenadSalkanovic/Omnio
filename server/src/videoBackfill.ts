import { libraryKey } from "./libraryKeys.js";
import path from "node:path";
import { all, run } from "./db.js";
import { videoDerivatives } from "./mediaIngest.js";
import { getUserById } from "./repositories.js";
import { albumRootsForOwner, storageRootsForUser } from "./storage.js";
import { waitForStorageWrite } from "./storageWrites.js";

// Detached transcodes interrupted by shutdown are retried on the next boot.
export async function backfillVideoDerivatives() {
  const release = await waitForStorageWrite();
  try {
    const pending = all<{
      id: string;
      userId: string;
      albumId: string | null;
      storagePath: string;
      previewPath: string;
    }>(
      `SELECT id, userId, NULL AS albumId, storagePath, previewPath FROM media_items
       WHERE mediaType = 'video' AND (COALESCE(thumbnailPath, '') = '' OR COALESCE(previewPath, '') = '')
       UNION ALL
       SELECT i.id, a.ownerUserId AS userId, i.albumId, i.storagePath, i.previewPath
       FROM album_items i JOIN albums a ON a.id = i.albumId
       WHERE i.mediaType = 'video' AND (COALESCE(i.thumbnailPath, '') = '' OR COALESCE(i.previewPath, '') = '')`,
    );
    if (pending.length)
      console.log(`Rebuilding derivatives for ${pending.length} video(s) left over from an earlier run.`);
    for (const row of pending) {
      const user = getUserById(row.userId);
      if (!user) continue;
      const roots = row.albumId ? albumRootsForOwner(user, row.albumId) : storageRootsForUser(user);
      const derived = await Promise.resolve()
        .then(() =>
          videoDerivatives({
            key: libraryKey(user),
            originalPath: path.join(roots.originals, row.storagePath),
            thumbsRoot: roots.thumbs,
            subdir: row.albumId ? "" : user.id,
            id: row.id,
          }),
        )
        .catch(() => null);
      if (!derived?.relativeThumb) continue;
      run(`UPDATE ${row.albumId ? "album_items" : "media_items"} SET thumbnailPath = ?, previewPath = ? WHERE id = ?`, [
        derived.relativeThumb,
        derived.relativePreview || row.previewPath || "",
        row.id,
      ]);
    }
  } finally {
    release();
  }
}
