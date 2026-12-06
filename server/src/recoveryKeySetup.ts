import { beginStorageMigration } from "./storageWrites.js";
import { randomBytes, randomUUID } from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import { dataRoot } from "./config.js";
import { all } from "./db.js";
import { EncryptionMigrationError } from "./libraryMigration.js";
import { keyFingerprint, LibraryLockedError, readRecoveryKey, recoveryKeyPath } from "./libraryKeys.js";
import { syncDirectory, writePayload } from "./payloadWrites.js";

function isInside(root: string, file: string) {
  const relative = path.relative(root, file);
  return !relative || (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative));
}

function requiredFingerprints() {
  const required = new Set(
    all<{ fileKeyInput: string }>("SELECT fileKeyInput FROM users WHERE fileEncryption = 'secure'").map(
      (row) => row.fileKeyInput,
    ),
  );
  for (const row of all<{ job: string }>("SELECT job FROM file_encryption_migrations")) {
    const { from, to } = JSON.parse(row.job);
    if (from.fileEncryption === "secure") required.add(from.fileKeyInput);
    if (to.fileEncryption === "secure") required.add(to.fileKeyInput);
  }
  return required;
}

export function checkedRecoveryKey() {
  const key = readRecoveryKey();
  const required = requiredFingerprints();
  if (required.size && (required.size !== 1 || !required.has(keyFingerprint(key))))
    throw new LibraryLockedError("Restore the original recovery key before using Secure storage.");
  return key;
}

export async function setupRecoveryKey(value: unknown) {
  const release = beginStorageMigration();
  try {
    await installRecoveryKey(value);
  } finally {
    release();
  }
}

async function installRecoveryKey(value: unknown) {
  if (value !== undefined && (typeof value !== "string" || !/^[a-f0-9]{64}$/i.test(value.trim())))
    throw new EncryptionMigrationError("Select an Omnio recovery key file.");
  const key = typeof value === "string" ? Buffer.from(value.trim(), "hex") : randomBytes(32);
  const fingerprint = keyFingerprint(key);
  const required = requiredFingerprints();
  if (required.size && (required.size !== 1 || !required.has(fingerprint)))
    throw new EncryptionMigrationError("The original recovery key is required for this library.");

  const destination = recoveryKeyPath();
  const directory = path.dirname(destination);
  const roots = [
    dataRoot,
    ...all<{ storageRoot: string }>("SELECT storageRoot FROM users WHERE storageRoot IS NOT NULL").map(
      (row) => row.storageRoot,
    ),
  ];
  await fsp.mkdir(directory, { recursive: true });
  const resolved = path.join(await fsp.realpath(directory), path.basename(destination));
  for (const root of roots) {
    const canonical = await fsp.realpath(root).catch(() => path.resolve(root));
    if (isInside(canonical, resolved))
      throw new EncryptionMigrationError("The recovery key must be stored outside all library folders.");
  }
  const existing = await fsp.lstat(destination).catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (existing) {
    if (!existing.isFile()) throw new EncryptionMigrationError("The recovery key path is not a regular file.");
    try {
      if (keyFingerprint(readRecoveryKey()) === fingerprint) return;
    } catch (error) {
      if (!(error instanceof LibraryLockedError)) throw error;
    }
    if (!required.size)
      throw new EncryptionMigrationError("A recovery key is already installed. Export the installed key.");
    // Preserve the mismatched key in case it belongs to another data folder.
    await fsp.copyFile(destination, destination + `.previous-${randomUUID()}.key`);
  }

  const temporary = path.join(directory, `.${randomUUID()}.key`);
  try {
    await writePayload(temporary, [Buffer.from(key.toString("hex") + "\n")]);
    // Android rejects hard links inside app storage. Its host supervises one
    // API process and key setup holds the storage lock through publication.
    if (existing || process.platform === "android") await fsp.rename(temporary, destination);
    else await fsp.link(temporary, destination);
    await syncDirectory(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new EncryptionMigrationError("A key file already exists. Restore the original key at the configured path.");
    throw error;
  } finally {
    await fsp.unlink(temporary).catch(() => undefined);
  }
}
