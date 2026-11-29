import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { execFileSync } from "node:child_process";
import express, { type Request } from "express";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "gallery-storage-"));
process.env.DATA_ROOT = root;
const { db, run, all } = await import("./db.js");
const { getUserById, usageForUser } = await import("./repositories.js");
const { hashFile, moveUserStoredFiles, storageRootsForUser, albumRootsForOwner } = await import("./storage.js");
const { beginStorageWrite, beginStorageMigration, StorageBusyError } = await import("./storageWrites.js");
const { writeDriveUploadChunk, driveUploadChecksum, forgetDriveUploadState, deleteDriveUploadSession } =
  await import("./uploadLimiter.js");
const { createDriveRouter } = await import("./routes/drive.js");
const { createAdminRouter } = await import("./routes/admin.js");
const { signAdminToken } = await import("./auth.js");
const now = new Date().toISOString();
for (const id of ["owner", "other"]) {
  run("INSERT INTO users (id,username,passwordHash,quotaBytes,createdAt) VALUES (?,?, 'x',10,?)", [id, id, now]);
}
const app = express();
app.use(express.json());
app.use(
  "/drive",
  (req, _res, next) => {
    req.user = getUserById("owner")!;
    req.auth = { id: "owner", username: "owner", role: "user" };
    next();
  },
  createDriveRouter(),
);
app.use("/admin", createAdminRouter({ single: () => (_req, _res, next) => next() }));
const server = app.listen(0, "127.0.0.1");
await new Promise<void>((resolve) => server.once("listening", resolve));
const address = server.address() as { port: number };
const base = `http://127.0.0.1:${address.port}`;
const start = () =>
  fetch(`${base}/drive/uploads`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ originalName: "sample.bin", sizeBytes: 6 }),
  });
const write = async (file: string, content: string) => {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, content);
};
try {
  // The reported AAAABBBB resume, plus the uninterrupted fast path.
  for (const resumed of [false, true]) {
    const file = path.join(root, `hash-${resumed}`);
    const session = { id: `hash-${resumed}`, sizeBytes: 8, uploadedBytes: 0 } as import("./types.js").DriveUploadRow;
    await writeDriveUploadChunk(Readable.from([Buffer.from("AAAA")]) as unknown as Request, file, session, 0, 4);
    session.uploadedBytes = 4;
    if (resumed) forgetDriveUploadState(session.id);
    await writeDriveUploadChunk(Readable.from([Buffer.from("BBBB")]) as unknown as Request, file, session, 4, 4);
    assert.equal(
      await driveUploadChecksum(session, file),
      crypto.createHash("sha256").update("AAAABBBB").digest("hex"),
    );
    forgetDriveUploadState(session.id);
  }
  const responses = await Promise.all([start(), start()]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [201, 413]);
  assert.equal(usageForUser("owner").usedBytes, 6);
  run("DELETE FROM drive_upload_sessions");
  run("UPDATE users SET quotaBytes = 100000 WHERE id = 'owner'");
  const limited = await Promise.all([start(), start(), start()]);
  assert.deepEqual(limited.map((r) => r.status).sort(), [201, 201, 429]);
  const sessions = await (await fetch(`${base}/drive/uploads`)).json();
  assert.equal(sessions.uploads.length, 2);
  for (const session of sessions.uploads) {
    assert.equal((await fetch(`${base}/drive/uploads/${session.id}`, { method: "DELETE" })).status, 200);
  }
  assert.equal(usageForUser("owner").usedBytes, 0);

  for (let i = 0; i < 59; i++) {
    run(
      `INSERT INTO drive_upload_sessions (id,userId,originalName,mimeType,sizeBytes,uploadedBytes,tempPath,createdAt)
         VALUES (?,'other','pending','application/octet-stream',1,0,?,?)`,
      [`global-${i}`, `other/${i}.part`, now],
    );
  }
  const globalLimited = await Promise.all([start(), start()]);
  assert.deepEqual(globalLimited.map((r) => r.status).sort(), [201, 429]);
  run("DELETE FROM drive_upload_sessions");

  // Cancelling a chunk still writing must not unlink its file and leave an orphan.
  const inProgress = await (await start()).json();
  const realOpen = fsp.open;
  let chunkStarted!: () => void;
  let continueChunk!: () => void;
  const started = new Promise<void>((resolve) => {
    chunkStarted = resolve;
  });
  const continueWriting = new Promise<void>((resolve) => {
    continueChunk = resolve;
  });
  fsp.open = (async (...args: Parameters<typeof fsp.open>) => {
    if (String(args[0]).endsWith(`${inProgress.uploadId}.part`)) {
      chunkStarted();
      await continueWriting;
    }
    return realOpen(...args);
  }) as typeof fsp.open;
  const chunk = fetch(`${base}/drive/uploads/${inProgress.uploadId}/chunk`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream", "X-Chunk-Offset": "0" },
    body: "123456",
  });
  try {
    await started;
    assert.equal((await fetch(`${base}/drive/uploads/${inProgress.uploadId}`, { method: "DELETE" })).status, 409);
  } finally {
    continueChunk();
    fsp.open = realOpen;
  }
  assert.equal((await chunk).status, 200);
  assert.equal((await fetch(`${base}/drive/uploads/${inProgress.uploadId}`, { method: "DELETE" })).status, 200);

  const user = getUserById("owner")!;
  const roots = storageRootsForUser(user);
  for (const id of ["a", "b"]) {
    await write(path.join(roots.drive, `owner/${id}`), id.repeat(4));
    run(
      `INSERT INTO drive_items (id,userId,isFolder,originalName,mimeType,sizeBytes,checksum,uploadedAt,storagePath)
         VALUES (?, 'owner',0,?,'application/octet-stream',4,?,?,?)`,
      [id, id, await hashFile(path.join(roots.drive, `owner/${id}`)), now, `owner/${id}`],
    );
  }
  for (const owner of ["owner", "other"]) {
    const albumId = `${owner}-album`;
    run("INSERT INTO albums (id,ownerUserId,name,shareToken,joinExpiresAt,createdAt) VALUES (?,?,?,?,?,?)", [
      albumId,
      owner,
      albumId,
      albumId,
      now,
      now,
    ]);
    const album = albumRootsForOwner(getUserById(owner)!, albumId);
    await write(path.join(album.originals, "image"), "photo");
    run(
      `INSERT INTO album_items (id,albumId,mediaType,originalName,mimeType,sizeBytes,checksum,uploadedAt,storagePath)
         VALUES (?,?,'photo','image','image/jpeg',5,?,?, 'image')`,
      [albumId, albumId, await hashFile(path.join(album.originals, "image")), now],
    );
  }
  const sessionId = "unfinished";
  await write(path.join(roots.uploads, "owner/pending.part"), "part");
  run(
    `INSERT INTO drive_upload_sessions (id,userId,originalName,mimeType,sizeBytes,uploadedBytes,tempPath,createdAt)
       VALUES (?,'owner','pending','application/octet-stream',8,4,'owner/pending.part',?)`,
    [sessionId, now],
  );
  const realUnlink = fsp.unlink;
  fsp.unlink = async () => {
    throw new Error("simulated permission denial");
  };
  try {
    const session = all<import("./types.js").DriveUploadRow>("SELECT * FROM drive_upload_sessions WHERE id = ?", [
      sessionId,
    ])[0];
    await assert.rejects(deleteDriveUploadSession(session, user), /simulated permission denial/);
    assert.equal(all("SELECT id FROM drive_upload_sessions WHERE id = ?", [sessionId]).length, 1);
  } finally {
    fsp.unlink = realUnlink;
  }
  const next = { ...user, storageRoot: path.join(root, "custom") };
  const releaseWrite = beginStorageWrite();
  await assert.rejects(moveUserStoredFiles(user, next), StorageBusyError);
  releaseWrite();
  const originalCopy = fsp.copyFile;
  let copies = 0;
  fsp.copyFile = async (...args) => {
    assert.throws(beginStorageWrite, StorageBusyError);
    assert.throws(beginStorageMigration, StorageBusyError);
    assert.equal((await start()).status, 409);
    if (++copies === 2) throw new Error("simulated disk full");
    return originalCopy(...args);
  };
  try {
    await assert.rejects(moveUserStoredFiles(user, next), /simulated disk full/);
  } finally {
    fsp.copyFile = originalCopy;
  }
  assert.equal(getUserById(user.id)!.storageRoot, null);
  assert.equal(await fsp.readFile(path.join(roots.drive, "owner/a"), "utf8"), "aaaa");
  assert.equal(await fsp.readFile(path.join(roots.drive, "owner/b"), "utf8"), "bbbb");
  assert.equal(fs.existsSync(path.join(next.storageRoot, "drive/owner/a")), false);
  db.exec(
    "CREATE TRIGGER reject_storage_switch BEFORE UPDATE OF storageRoot ON users BEGIN SELECT RAISE(ABORT, 'simulated database failure'); END",
  );
  await assert.rejects(moveUserStoredFiles(user, next), /simulated database failure/);
  db.exec("DROP TRIGGER reject_storage_switch");
  assert.equal(getUserById(user.id)!.storageRoot, null);
  assert.equal(fs.existsSync(path.join(roots.drive, "owner/a")), true);
  assert.equal(fs.existsSync(path.join(next.storageRoot, "drive/owner/a")), false);
  await moveUserStoredFiles(user, next);
  assert.equal(getUserById(user.id)!.storageRoot, next.storageRoot);
  assert.equal(fs.existsSync(path.join(roots.drive, "owner/a")), false);
  assert.equal(await fsp.readFile(path.join(next.storageRoot, "drive/owner/a"), "utf8"), "aaaa");
  assert.equal(await fsp.readFile(path.join(next.storageRoot, "albums/owner-album/originals/image"), "utf8"), "photo");
  assert.equal(fs.existsSync(path.join(root, "storage/albums/other-album/originals/image")), true);

  const { storageWrite, waitForStorageWrite } = await import("./storageWrites.js");
  let refreshed = false;
  await storageWrite((req) => {
    assert.equal(req.user!.storageRoot, next.storageRoot);
    refreshed = true;
  })({ user } as Request, {} as import("express").Response, assert.fail);
  assert.equal(refreshed, true, "uploads parsed across a migration must refresh their cached user root");
  const releaseMigration = beginStorageMigration();
  let backgroundStarted = false;
  const waiting = waitForStorageWrite().then((release) => {
    backgroundStarted = true;
    release();
  });
  await Promise.resolve();
  assert.equal(backgroundStarted, false);
  releaseMigration();
  await waiting;
  assert.equal(backgroundStarted, true, "startup recovery must resume after a migration");

  // Restore the entire fixture library from a SQLite snapshot and independent files.
  const restore = path.join(root, "restored");
  await fsp.mkdir(restore);
  await db.backup(path.join(restore, "gallery.sqlite"));
  await fsp.cp(path.join(root, "storage"), path.join(restore, "storage"), { recursive: true });
  const externalRestore = path.join(restore, "external");
  await fsp.cp(next.storageRoot, externalRestore, { recursive: true });
  const { default: Database } = await import("better-sqlite3");
  const restoredDb = new Database(path.join(restore, "gallery.sqlite"));
  restoredDb.prepare("UPDATE users SET storageRoot = ? WHERE id = 'owner'").run(externalRestore);
  restoredDb.close();
  assert.match(execFileSync(process.execPath, ["scripts/verify-data.js", restore], { encoding: "utf8" }), /all OK/);
  await fsp.unlink(path.join(externalRestore, "drive/owner/a"));
  assert.throws(() => execFileSync(process.execPath, ["scripts/verify-data.js", restore], { stdio: "pipe" }));
  // Account deletion must remove the partially uploaded bytes as well as the reservation.
  const deleted = await fetch(`${base}/admin/users/owner`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${signAdminToken()}` },
  });
  assert.equal(deleted.status, 200);
  assert.equal(fs.existsSync(path.join(next.storageRoot, "drive_uploads/owner/pending.part")), false);
  assert.equal(all("SELECT * FROM drive_upload_sessions").length, 0);
  console.log(
    "storage checks passed (resume, concurrent quota/session limits, cancellation, migration failure/success, restore, account cleanup)",
  );
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  db.close();
  await fsp.rm(root, { recursive: true, force: true });
}
