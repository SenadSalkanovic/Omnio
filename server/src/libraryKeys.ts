import { createHash, hkdfSync, randomBytes, scryptSync } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { dataRoot } from "./config.js";
import type { DbUser } from "./types.js";

export type EncryptionMode = "none" | "username" | "secure";
export class LibraryLockedError extends Error {}

export function isEncryptionMode(value: unknown): value is EncryptionMode {
  return value === "none" || value === "username" || value === "secure";
}

export function recoveryKeyPath() {
  const configured = process.env.FILE_ENCRYPTION_KEY_FILE;
  return configured ? path.resolve(configured) : dataRoot + ".omnio-file-key";
}

export function readRecoveryKey() {
  try {
    const value = readFileSync(recoveryKeyPath(), "utf8").trim();
    if (/^[a-f0-9]{64}$/i.test(value)) return Buffer.from(value, "hex");
  } catch {
    // Invalid and absent keys are handled identically.
  }
  throw new LibraryLockedError("Secure file storage is locked. Restore the original Omnio recovery key.");
}

export function keyFingerprint(key: Buffer) {
  return createHash("sha256").update("omnio-file-key-v1").update(key).digest("hex");
}

export function encryptionSettings(user: Pick<DbUser, "username">, mode: EncryptionMode) {
  return {
    fileEncryption: mode,
    fileKeyInput:
      mode === "username"
        ? JSON.stringify([user.username, randomBytes(32).toString("hex")])
        : mode === "secure"
          ? keyFingerprint(readRecoveryKey())
          : null,
  };
}

const basicKeys = new Map<string, Buffer>();

export function libraryKey(user: Pick<DbUser, "id" | "fileEncryption" | "fileKeyInput">) {
  if (!user.fileEncryption || user.fileEncryption === "none") return undefined;
  if (user.fileEncryption === "username" && user.fileKeyInput) {
    const saved = basicKeys.get(user.fileKeyInput);
    if (saved) return saved;
    const [username, salt] = JSON.parse(user.fileKeyInput) as [string, string];
    const derived = scryptSync(username, Buffer.from(salt, "hex"), 32);
    if (basicKeys.size >= 128) basicKeys.clear();
    basicKeys.set(user.fileKeyInput, derived);
    return derived;
  }
  if (user.fileEncryption === "secure") {
    const master = readRecoveryKey();
    if (user.fileKeyInput === keyFingerprint(master))
      return Buffer.from(hkdfSync("sha256", master, user.id, "omnio-library-v1", 32));
  }
  throw new LibraryLockedError("File storage is locked. Restore the original encryption settings and key.");
}
