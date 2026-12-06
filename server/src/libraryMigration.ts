import { libraryInventory, type LibraryEntry } from "./libraryInventory.js";
import { randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { all, db, durableTransaction, one, run } from "./db.js";
import { encryptedFileSize, openPayload, payloadBytes } from "./fileCipher.js";
import { encryptionSettings, libraryKey, type EncryptionMode } from "./libraryKeys.js";
import { ensurePayloadDirectory, payloadChecksum, syncDirectory, writePayload } from "./payloadWrites.js";
import { getUserById } from "./repositories.js";
import { safeStorageAbsolute, storageBaseFor } from "./storage.js";
import { beginStorageMigration } from "./storageWrites.js";
import type { DbUser } from "./types.js";

export class EncryptionMigrationError extends Error {}

type Verified = { relative: string; size: number; checksum: string };
type Settings = Pick<DbUser, "fileEncryption" | "fileKeyInput" | "fileGeneration" | "storageRoot">;
type Job = {
  from: Settings;
  to: Settings;
  phase: "copying" | "switched" | "cleanup";
  files?: Verified[];
  error?: string;
};
type Record = { userId: string; job: string };
let activeUser: string | undefined;

function readJob(user: string): Job | undefined {
  const row = one<Record>("SELECT job FROM file_encryption_migrations WHERE userId = ?", [user]);
  return row ? (JSON.parse(row.job) as Job) : undefined;
}

export function migrationStatus(user: string) {
  const job = readJob(user);
  return job && { pending: activeUser === user, target: job.to.fileEncryption, phase: job.phase, error: job.error };
}

export function assertLibraryWritable(user: string) {
  const job = readJob(user);
  if (job && job.phase !== "copying")
    throw new EncryptionMigrationError("File encryption verification is pending. Finish it in Administration.");
}

function saveJob(user: string, job: Job) {
  run(
    "INSERT INTO file_encryption_migrations (userId, job) VALUES (?, ?) ON CONFLICT(userId) DO UPDATE SET job = excluded.job",
    [user, JSON.stringify(job)],
  );
}

function physicalFile(base: string, relative: string) {
  return safeStorageAbsolute(base, relative);
}

async function verifiedFile(file: string, key: Buffer | undefined, info: Verified) {
  const source = await openPayload(file, key);
  try {
    if (source.size !== info.size || (await payloadChecksum(file, key)) !== info.checksum)
      throw new EncryptionMigrationError("File verification failed. Original files have been retained.");
  } finally {
    await source.close();
  }
}

async function migrationInventory(user: DbUser, base: string) {
  const tracked = new Map(libraryInventory(user.id, db).map((entry) => [entry.relative, entry]));
  const validId = (id: string) => {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new EncryptionMigrationError("The library contains an unsafe identifier.");
    return id;
  };
  const id = validId(user.id);
  const albumDirs = all<{ id: string }>("SELECT id FROM albums WHERE ownerUserId = ?", [user.id]).map((row) =>
    path.join("albums", validId(row.id)),
  );
  const directories = user.fileGeneration
    ? ["originals", "thumbs", "drive", "drive_uploads", "albums"]
    : [path.join("originals", id), path.join("thumbs", id), path.join("drive", id), ...albumDirs];

  async function collect(relative: string) {
    const file = physicalFile(base, relative);
    const stat = await fsp.lstat(file).catch((error) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat) return;
    if (stat.isDirectory()) {
      for (const entry of await fsp.readdir(file)) await collect(path.join(relative, entry));
    } else {
      if (!stat.isFile()) throw new EncryptionMigrationError("The library contains an unsafe file.");
      if (!tracked.has(relative)) tracked.set(relative, { relative });
    }
  }
  for (const directory of directories) {
    // Drive staging has no live sessions at this point. Discarding unknown
    // partial uploads could destroy the only copy, so leave a clear blocker.
    if (directory === "drive_uploads") continue;
    await collect(directory);
  }
  // Existing canceled/crashed uploads require deliberate cleanup before
  // switching rather than leaving unaccounted plaintext in the old library.
  const spools = await fsp.readdir(physicalFile(base, path.join("drive_uploads", id))).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (spools.length)
    throw new EncryptionMigrationError(
      "Old Drive upload staging files remain. Back them up and clear the staging folder before retrying.",
    );
  return [...tracked.values()] as LibraryEntry[];
}

async function copyAndVerify(user: DbUser, job: Job) {
  if (one("SELECT id FROM drive_upload_sessions WHERE userId = ? LIMIT 1", [user.id]))
    throw new EncryptionMigrationError("Finish or cancel this user's pending Drive uploads first.");
  if (
    one("SELECT id FROM temporary_shares WHERE ownerUserId = ? AND (sizeBytes > 0 OR state = 'preparing') LIMIT 1", [
      user.id,
    ])
  )
    throw new EncryptionMigrationError("Wait for this user's temporary shares to expire, or revoke them first.");
  const oldUser = { ...user, ...job.from };
  const newUser = { ...user, ...job.to };
  const sourceBase = storageBaseFor(oldUser);
  const targetBase = storageBaseFor(newUser);
  const oldKey = libraryKey(oldUser);
  const newKey = libraryKey(newUser);
  const sourcePhysicalBase = await fsp.realpath(sourceBase).catch(() => sourceBase);
  const entries = [];
  let required = 0n;
  for (const item of await migrationInventory(oldUser, sourceBase)) {
    const file = physicalFile(sourceBase, item.relative);
    const stat = await fsp.lstat(file).catch((error) => {
      if (item.optional && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!stat) continue;
    if (!stat.isFile() || (await fsp.realpath(file)) !== path.join(sourcePhysicalBase, item.relative))
      throw new EncryptionMigrationError("A library file has an unsafe path.");
    const size = item.size ?? stat.size;
    required += BigInt(newKey ? encryptedFileSize(size) : size);
    entries.push(item);
  }
  await ensurePayloadDirectory(path.dirname(targetBase));
  await fsp.rm(targetBase, { recursive: true, force: true });
  const disk = await fsp.statfs(path.dirname(targetBase), { bigint: true });
  if (disk.bavail * disk.bsize < required + BigInt(entries.length) * 4096n)
    throw new EncryptionMigrationError("There is not enough disk space for the converted library.");
  const files: Verified[] = [];
  for (const item of entries) {
    const source = physicalFile(sourceBase, item.relative);
    const target = physicalFile(targetBase, item.relative);
    const checksum = await payloadChecksum(source, oldKey);
    if (item.checksum && checksum !== item.checksum)
      throw new EncryptionMigrationError("An original checksum does not match the library record.");
    const size = await writePayload(target, payloadBytes(source, oldKey), newKey);
    if (item.size !== undefined && size !== item.size)
      throw new EncryptionMigrationError("An original file does not match the recorded size.");
    const verified = { relative: item.relative, size, checksum };
    await verifiedFile(target, newKey, verified);
    files.push(verified);
  }
  durableTransaction(() => {
    run("UPDATE users SET fileEncryption = ?, fileKeyInput = ?, fileGeneration = ? WHERE id = ?", [
      job.to.fileEncryption!,
      job.to.fileKeyInput!,
      job.to.fileGeneration!,
      user.id,
    ]);
    saveJob(user.id, { ...job, files, phase: "switched" });
  });
}

async function execute(user: DbUser, initial: Job) {
  if (initial.phase === "copying") await copyAndVerify(user, initial);
  const job = readJob(user.id)!;
  const source = storageBaseFor({ ...user, ...job.from });
  const targetUser = { ...user, ...job.to };
  const target = storageBaseFor(targetUser);
  const key = libraryKey(targetUser);
  for (const item of job.files!) await verifiedFile(physicalFile(target, item.relative), key, item);
  if (job.phase === "switched") {
    // All originals still exist at this point. Persist permission to clean up
    // before unlinking, even if power is lost in the middle of the loop.
    job.phase = "cleanup";
    durableTransaction(() => saveJob(user.id, job));
  }
  for (const item of job.files!) {
    const file = physicalFile(source, item.relative);
    try {
      await fsp.unlink(file);
      await syncDirectory(path.dirname(file));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  durableTransaction(() => run("DELETE FROM file_encryption_migrations WHERE userId = ?", [user.id]));
}

async function perform(user: DbUser, job: Job, release: () => void) {
  activeUser = user.id;
  try {
    await execute(user, job);
  } catch (error) {
    const current = readJob(user.id) || job;
    current.error =
      error instanceof EncryptionMigrationError
        ? error.message
        : current.phase === "cleanup"
          ? "Old copies could not be removed. Retry cleanup after checking storage."
          : "Could not verify the library conversion. Check storage and recovery key, then retry.";
    if (current.phase === "copying") {
      const target = storageBaseFor({ ...user, ...current.to });
      await fsp.rm(target, { recursive: true, force: true }).catch(() => undefined);
    }
    saveJob(user.id, current);
  } finally {
    activeUser = undefined;
    release();
  }
}

export function startFileMigration(user: DbUser, mode: EncryptionMode, backupVerified: boolean) {
  const existing = readJob(user.id);
  if (!existing && (user.fileEncryption || "none") === mode) return false;
  if (!backupVerified) throw new EncryptionMigrationError("Verify and keep a separate library backup first.");
  if (existing && existing.to.fileEncryption !== mode)
    throw new EncryptionMigrationError("Finish the pending conversion before choosing another mode.");
  const release = beginStorageMigration();
  try {
    const job = existing || {
      from: {
        fileEncryption: user.fileEncryption || "none",
        fileKeyInput: user.fileKeyInput,
        fileGeneration: user.fileGeneration,
        storageRoot: user.storageRoot,
      },
      to: { ...encryptionSettings(user, mode), fileGeneration: randomUUID(), storageRoot: user.storageRoot },
      phase: "copying",
    };
    libraryKey({ ...user, ...job.from });
    libraryKey({ ...user, ...job.to });
    delete job.error;
    durableTransaction(() => saveJob(user.id, job));
    void perform(user, job, release).catch(() => console.error("Could not save encryption migration status."));
    return true;
  } catch (error) {
    release();
    throw error;
  }
}

export async function recoverFileMigrations() {
  for (const row of all<Record>("SELECT * FROM file_encryption_migrations")) {
    const job = JSON.parse(row.job) as Job;
    const user = getUserById(row.userId);
    if (user && !job.error) await perform(user, job, beginStorageMigration());
  }
}

export async function cancelFileMigration(user: DbUser) {
  const release = beginStorageMigration();
  try {
    const job = readJob(user.id);
    if (!job || job.phase !== "copying") throw new EncryptionMigrationError("This conversion cannot be cancelled.");
    await fsp.rm(storageBaseFor({ ...user, ...job.to }), { recursive: true, force: true });
    durableTransaction(() => run("DELETE FROM file_encryption_migrations WHERE userId = ?", [user.id]));
  } finally {
    release();
  }
}
