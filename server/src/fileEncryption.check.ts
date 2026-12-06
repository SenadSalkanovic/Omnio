import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openPayload, payloadBytes } from "./fileCipher.js";
import { payloadChecksum, writePayload } from "./payloadWrites.js";

if (!process.argv[2]) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "omnio-encryption-check-"));
  try {
    const key = randomBytes(32);
    const file = path.join(root, "crypto");
    const plain = randomBytes(1024 * 1024 + 39);
    await writePayload(file, [plain], key);
    assert.notDeepEqual(await fsp.readFile(file), plain);
    const opened = await openPayload(file, key);
    try {
      const blocks = [];
      for await (const bytes of opened.bytes(1024 * 1024 - 20, 1024 * 1024 + 20)) blocks.push(bytes);
      assert.deepEqual(Buffer.concat(blocks), plain.subarray(1024 * 1024 - 20, 1024 * 1024 + 21));
    } finally {
      await opened.close();
    }
    await assert.rejects(openPayload(file, randomBytes(32)));
    const handle = await fsp.open(file, "r+");
    try {
      const byte = Buffer.alloc(1);
      await handle.read(byte, 0, 1, 60);
      byte[0] ^= 1;
      await handle.write(byte, 0, 1, 60);
    } finally {
      await handle.close();
    }
    await assert.rejects(async () => {
      for await (const _bytes of payloadBytes(file, key)) throw new Error("Unverified plaintext was released.");
    }, /authenticate data/);

    const keyFile = path.join(root, "recovery-key");
    await fsp.writeFile(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    const data = path.join(root, "data");
    const relative = path.join("originals", "owner", "photo.png");
    const legacy = path.join(data, "storage", relative);
    const run = (phase: string, signal?: NodeJS.Signals) => {
      const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), phase], {
        env: { ...process.env, DATA_ROOT: data, FILE_ENCRYPTION_KEY_FILE: keyFile },
        encoding: "utf8",
        timeout: 15_000,
      });
      if (signal && process.platform !== "win32") assert.equal(child.signal, signal, child.stderr);
      else assert.equal(child.status, signal ? 23 : 0, child.stderr);
    };
    run("setup");
    run("disk-full");
    assert.equal(await fsp.readFile(legacy, "utf8"), "generated photo");
    run("before-switch", "SIGKILL");
    assert.equal(await fsp.readFile(legacy, "utf8"), "generated photo");
    run("recover");
    await assert.rejects(fsp.access(legacy), { code: "ENOENT" });
    run("after-switch", "SIGKILL");
    run("recover");
    run("verify");
    console.log(
      "File encryption checks passed (authenticated range, corruption, keys, full disk, and migration interruption before and after the switch)",
    );
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
} else {
  const phase = process.argv[2];
  const { db, run } = await import("./db.js");
  const { getUserById } = await import("./repositories.js");
  const { libraryKey } = await import("./libraryKeys.js");
  const { storageBaseFor } = await import("./storage.js");
  const { startFileMigration, recoverFileMigrations, migrationStatus } = await import("./libraryMigration.js");
  const plain = Buffer.from("generated photo");
  const checksum = createHash("sha256").update(plain).digest("hex");
  const relative = "owner/photo.png";
  const stopped = () => {
    if (process.platform === "win32") process.exit(23);
    process.kill(process.pid, "SIGKILL");
  };
  if (phase === "setup") {
    run(
      "INSERT INTO users (id, username, passwordHash, quotaBytes, createdAt) VALUES ('owner', 'owner', 'x', 1000, '')",
    );
    run(
      `INSERT INTO media_items (id, userId, mediaType, originalName, mimeType, sizeBytes, checksum, uploadedAt, storagePath, thumbnailPath)
      VALUES ('photo', 'owner', 'photo', 'photo.png', 'image/png', ?, ?, '', ?, '')`,
      [plain.length, checksum, relative],
    );
    await writePayload(path.join(storageBaseFor(getUserById("owner")!), "originals", relative), [plain]);
  } else if (phase === "recover") {
    await recoverFileMigrations();
    assert.equal(migrationStatus("owner"), undefined);
  } else if (phase === "verify") {
    const user = getUserById("owner")!;
    assert.equal(user.fileEncryption, "none");
    const actual = await payloadChecksum(path.join(storageBaseFor(user), "originals", relative), libraryKey(user));
    assert.equal(actual, checksum);
  } else {
    const user = getUserById("owner")!;
    const original = path.join(storageBaseFor(user), "originals", relative);
    if (phase === "disk-full") {
      const statfs = fsp.statfs.bind(fsp);
      Object.assign(fsp, {
        statfs: async (folder: string) => ({ ...(await statfs(folder, { bigint: true })), bavail: 0n }),
      });
      assert.throws(() => startFileMigration(user, "secure", false), /backup/);
    } else if (phase === "before-switch") {
      const rename = fsp.rename.bind(fsp);
      Object.assign(fsp, {
        rename: async (from: string, to: string) => {
          await rename(from, to);
          if (to.endsWith("photo.png")) stopped();
        },
      });
    } else {
      const unlink = fsp.unlink.bind(fsp);
      Object.assign(fsp, {
        unlink: async (file: string) => {
          if (file === original) stopped();
          await unlink(file);
        },
      });
    }
    assert.equal(startFileMigration(user, phase === "after-switch" ? "none" : "secure", true), true);
    for (let attempt = 0; migrationStatus("owner")?.pending && attempt < 250; attempt++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    if (phase === "disk-full") {
      assert.match(migrationStatus("owner")?.error || "", /not enough disk space/i);
      assert.equal(getUserById("owner")!.fileEncryption, "none");
    } else assert.fail("Migration should have been interrupted.");
  }
  db.close();
}
