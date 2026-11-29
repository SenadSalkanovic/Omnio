// Checks that every row in the database has its file on disk, at the right size.
//   node scripts/verify-data.js             -> checks ./data
//   node scripts/verify-data.js /mnt/usb/data -> checks a copy on another disk
// Exit code 1 = something is missing, so it can gate a migration script.
import D from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
const root = process.argv[2] || "data";
const db = new D(`${root}/gallery.sqlite`, { readonly: true });
const users = new Map(
  db
    .prepare("SELECT id, storageRoot FROM users")
    .all()
    .map((user) => [user.id, user]),
);
const storage = (userId) =>
  users.get(userId)?.storageRoot ? path.resolve(users.get(userId).storageRoot) : path.join(root, "storage");
let bad = 0;
const check = (root, rel, size) => {
  if (!rel) return;
  try {
    const s = fs.statSync(`${root}/${rel}`);
    if (size != null && s.size !== size) (console.log("SIZE", rel, s.size, "!=", size), bad++);
  } catch {
    (console.log("MISSING", `${root}/${rel}`), bad++);
  }
};
for (const r of db.prepare("SELECT userId,storagePath,thumbnailPath,previewPath,sizeBytes FROM media_items").all()) {
  check(`${storage(r.userId)}/originals`, r.storagePath, r.sizeBytes);
  check(`${storage(r.userId)}/thumbs`, r.thumbnailPath);
  check(`${storage(r.userId)}/thumbs`, r.previewPath);
}
for (const r of db.prepare("SELECT userId,storagePath,sizeBytes FROM drive_items WHERE isFolder=0").all()) {
  check(`${storage(r.userId)}/drive`, r.storagePath, r.sizeBytes);
}
for (const r of db
  .prepare(
    "SELECT a.ownerUserId,i.albumId,i.storagePath,i.thumbnailPath,i.previewPath,i.sizeBytes FROM album_items i JOIN albums a ON a.id=i.albumId",
  )
  .all()) {
  check(`${storage(r.ownerUserId)}/albums/${r.albumId}/originals`, r.storagePath, r.sizeBytes);
  check(`${storage(r.ownerUserId)}/albums/${r.albumId}/thumbs`, r.thumbnailPath);
  check(`${storage(r.ownerUserId)}/albums/${r.albumId}/thumbs`, r.previewPath);
}
for (const r of db
  .prepare("SELECT userId,tempPath,uploadedBytes FROM drive_upload_sessions WHERE uploadedBytes > 0")
  .all()) {
  check(`${storage(r.userId)}/drive_uploads`, r.tempPath, r.uploadedBytes);
}
db.close();
console.log(bad ? `${bad} PROBLEM(S)` : "all OK");
if (bad) process.exit(1);
