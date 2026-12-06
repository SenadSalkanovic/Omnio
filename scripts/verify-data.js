// Run against a stopped library or an extracted backup. Configure
// FILE_ENCRYPTION_KEY_FILE separately when verifying Secure libraries.
import Database from "better-sqlite3";
import path from "node:path";
import { register } from "tsx/esm/api";

const root = path.resolve(process.argv[2] || "data");
process.env.DATA_ROOT = root;
register();
const { openPayload } = await import("../server/src/fileCipher.ts");
const { payloadChecksum } = await import("../server/src/payloadWrites.ts");
const { libraryKey } = await import("../server/src/libraryKeys.ts");
const { libraryInventory } = await import("../server/src/libraryInventory.ts");
const { encryptedDriveBytes } = await import("../server/src/encryptedDriveUpload.ts");

const db = new Database(path.join(root, "gallery.sqlite"), { readonly: true });
let bad = 0;
for (const user of db.prepare("SELECT * FROM users").all()) {
  const base = user.storageRoot ? path.resolve(user.storageRoot) : path.join(root, "storage");
  const storage = user.fileGeneration ? path.join(base, ".omnio-libraries", user.id, user.fileGeneration) : base;
  let key;
  try {
    key = libraryKey(user);
  } catch {
    console.error("LOCKED", user.username);
    bad++;
    continue;
  }
  for (const item of libraryInventory(user.id, db)) {
    const source = path.join(storage, item.relative);
    try {
      const file = await openPayload(source, key);
      try {
        if (item.size != null && item.size !== file.size) throw new Error("Size differs from database");
      } finally {
        await file.close();
      }
      const checksum = await payloadChecksum(source, key);
      if (item.checksum && checksum !== item.checksum) throw new Error("Checksum differs from database");
    } catch (error) {
      if (item.optional && error.code === "ENOENT") continue;
      console.error("BAD FILE", user.username, item.relative, error.message);
      bad++;
    }
  }
  for (const session of db
    .prepare("SELECT * FROM drive_upload_sessions WHERE userId = ? AND uploadedBytes > 0")
    .all(user.id)) {
    try {
      const source = path.join(storage, "drive_uploads", session.tempPath);
      if (key) {
        for await (const _chunk of encryptedDriveBytes(source, session.uploadedBytes, key)) {
          // Consume and authenticate the committed upload bytes.
        }
      } else {
        const file = await openPayload(source);
        try {
          if (file.size < session.uploadedBytes) throw new Error("Upload staging file is too short");
        } finally {
          await file.close();
        }
      }
    } catch (error) {
      console.error("BAD UPLOAD", user.username, session.tempPath, error.message);
      bad++;
    }
  }
}
db.close();
console.log(bad ? `${bad} PROBLEM(S)` : "all OK");
if (bad) process.exitCode = 1;
