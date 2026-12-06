import path from "node:path";
import type { Database } from "better-sqlite3";
import type { AlbumItemRow, DriveRow, MediaRow } from "./types.js";

export type LibraryEntry = { relative: string; size?: number; checksum?: string; optional?: boolean };

export function libraryInventory(owner: string, database: Database) {
  const files = new Map<string, LibraryEntry>();
  const add = (directory: string, name: string, size?: number, checksum?: string, optional?: boolean) => {
    if (!name) return;
    if (path.isAbsolute(name) || name.split(/[\\/]/).some((part) => part === ".." || part === "." || !part))
      throw new Error("The library contains an invalid storage path.");
    const relative = path.join(directory, name);
    files.set(relative, { relative, size, checksum, optional });
  };
  const media = (row: MediaRow | AlbumItemRow, base = "") => {
    add(path.join(base, "originals"), row.storagePath, row.sizeBytes, row.checksum);
    add(path.join(base, "thumbs"), row.thumbnailPath);
    add(path.join(base, "thumbs"), row.previewPath);
  };
  for (const row of database.prepare("SELECT * FROM media_items WHERE userId = ?").all(owner) as MediaRow[]) media(row);
  for (const row of database
    .prepare("SELECT * FROM drive_items WHERE userId = ? AND isFolder = 0")
    .all(owner) as DriveRow[]) {
    add("drive", row.storagePath, row.sizeBytes, row.checksum);
    add("thumbs", `drive-video/${row.id}.mp4`, undefined, undefined, true);
  }
  for (const row of database
    .prepare("SELECT i.* FROM album_items i JOIN albums a ON a.id = i.albumId WHERE a.ownerUserId = ?")
    .all(owner) as AlbumItemRow[])
    media(row, path.join("albums", row.albumId));
  return [...files.values()];
}
