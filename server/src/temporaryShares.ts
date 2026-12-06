import { payloadFromHandle } from "./fileCipher.js";
import { payloadChecksum, writePayload } from "./payloadWrites.js";
import { libraryKey, LibraryLockedError } from "./libraryKeys.js";
import { assertLibraryWritable, EncryptionMigrationError } from "./libraryMigration.js";
import { Router } from "express";
import fsp from "node:fs/promises";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { pipeline } from "node:stream/promises";
import bcrypt from "bcryptjs";
import { dataRoot, temporaryShareRoot as root, temporaryShareOrigin as origin } from "./config.js";
import { all, one, run } from "./db.js";
import { getUserById, getMediaForUser, getDriveForUser, usageForUser } from "./repositories.js";
import { hashFile, storageRootsForUser } from "./storage.js";
import { beginStorageWrite, StorageBusyError } from "./storageWrites.js";
import {
  checkedDirectory,
  cleanupShareFiles,
  openRegularFile,
  readShareManifest,
  removeShareCopies,
  retireShare,
  shareIdForToken,
  shareFileKey,
  shareIdPattern,
  shareLifetimeMs,
  type ShareManifest,
} from "./temporaryShareFiles.js";

type ShareRow = {
  id: string;
  ownerUserId: string;
  token: string;
  state: string;
  sizeBytes: number;
  createdAt: number;
  expiresAt: number | null;
  error: string | null;
};
type Selection = { kind: "media" | "drive"; id: string };
const preparing = new Map<string, { owner: string; cancelled: boolean; controller: AbortController }>();
let initialized = false;
let sweeping = false;

function publicShare(row: ShareRow) {
  const state = preparing.has(row.id) && row.state !== "revoked" ? "preparing" : row.state;
  return {
    id: row.id,
    state,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt,
    expiresAt: row.expiresAt,
    error: row.error,
    url: state === "ready" ? `${origin}/#${row.token}` : null,
  };
}

export async function initializeTemporaryShares() {
  initialized = false;
  if (process.platform !== "linux") throw new Error("Temporary sharing requires the isolated Linux reader.");
  await checkedDirectory(root);
  const privateRoots = [
    dataRoot,
    ...all<{ storageRoot: string }>(
      "SELECT storageRoot FROM users WHERE storageRoot IS NOT NULL AND storageRoot != ''",
    ).map((user) => path.resolve(user.storageRoot)),
  ];
  if (
    root === path.parse(root).root ||
    privateRoots.some((base) => root === base || root.startsWith(base + path.sep) || base.startsWith(root + path.sep))
  )
    throw new Error("Temporary share storage must be separate from private storage.");
  for (const area of ["staging", "published", "retired"]) {
    await fsp.mkdir(path.join(root, area), { recursive: true, mode: area === "published" ? 0o2750 : 0o2700 });
    await checkedDirectory(path.join(root, area));
  }
  for (const row of all<ShareRow>("SELECT * FROM temporary_shares")) {
    if (row.state === "preparing") {
      await removeShareCopies(root, row.id);
      run("UPDATE temporary_shares SET state = 'failed', sizeBytes = 0, error = ? WHERE id = ?", [
        "Preparation interrupted. Create a new share.",
        row.id,
      ]);
    }
  }
  // A crash between filesystem publication and DB commit must never leave an unowned share.
  for (const area of ["published", "staging"]) {
    for (const id of await fsp.readdir(path.join(root, area))) {
      if (!shareIdPattern.test(id)) continue;
      const row = one<ShareRow>("SELECT * FROM temporary_shares WHERE id = ?", [id]);
      if (area === "staging" || !row || row.state !== "ready" || !getUserById(row.ownerUserId))
        await removeShareCopies(root, id);
    }
  }
  initialized = true;
  try {
    await sweepTemporaryShares();
  } catch (error) {
    initialized = false;
    throw error;
  }
}

export async function sweepTemporaryShares() {
  if (!initialized || sweeping) return;
  sweeping = true;
  try {
    await cleanupShareFiles(root);
    for (const row of all<ShareRow>("SELECT * FROM temporary_shares")) {
      if (preparing.has(row.id)) continue;
      if (row.state === "preparing") {
        // Earlier awaits may have let a preparation finish since this scan's snapshot.
        if (one<ShareRow>("SELECT * FROM temporary_shares WHERE id = ?", [row.id])?.state !== "preparing") continue;
        await removeShareCopies(root, row.id);
        run("UPDATE temporary_shares SET state = 'failed', sizeBytes = 0, error = ? WHERE id = ?", [
          "Preparation interrupted. Create a new share.",
          row.id,
        ]);
      } else if (row.state === "ready") {
        const manifest = await readShareManifest(root, row.id).catch(() => null);
        if (!manifest || manifest.expiresAt <= Date.now()) {
          await removeShareCopies(root, row.id);
          run("UPDATE temporary_shares SET state = ?, sizeBytes = 0 WHERE id = ?", [
            row.expiresAt && row.expiresAt <= Date.now() ? "expired" : "failed",
            row.id,
          ]);
        }
      } else if (row.sizeBytes) {
        await removeShareCopies(root, row.id);
        run("UPDATE temporary_shares SET sizeBytes = 0 WHERE id = ?", [row.id]);
      }
    }
    run("DELETE FROM temporary_shares WHERE state != 'preparing' AND sizeBytes = 0 AND createdAt < ?", [
      Date.now() - shareLifetimeMs,
    ]);
  } finally {
    sweeping = false;
  }
}

export async function revokeTemporaryShare(id: string) {
  const job = preparing.get(id);
  if (job) {
    job.cancelled = true;
    job.controller.abort();
  }
  // Removing the public directory is the authorization change, before changing the DB state.
  await retireShare(root, id);
  run("UPDATE temporary_shares SET state = 'revoked' WHERE id = ?", [id]);
  if (!job) {
    await removeShareCopies(root, id);
    run("UPDATE temporary_shares SET sizeBytes = 0 WHERE id = ?", [id]);
  }
}

export async function revokeUserTemporaryShares(owner: string) {
  for (const row of all<ShareRow>("SELECT * FROM temporary_shares WHERE ownerUserId = ?", [owner]))
    await revokeTemporaryShare(row.id);
}

async function prepare(row: ShareRow, selection: Selection[], password: string, release: () => void) {
  const directory = path.join(root, "staging", row.id);
  const job = preparing.get(row.id)!;
  try {
    const check = () => {
      if (
        job.cancelled ||
        !getUserById(row.ownerUserId) ||
        one<ShareRow>("SELECT * FROM temporary_shares WHERE id = ?", [row.id])?.state !== "preparing"
      )
        throw new Error("Preparation cancelled.");
    };
    check();
    const disk = await fsp.statfs(root, { bigint: true });
    const reserved = all<{ bytes: number }>(
      "SELECT sizeBytes AS bytes FROM temporary_shares WHERE state = 'preparing'",
    ).reduce((sum, entry) => sum + BigInt(entry.bytes), 0n);
    if (disk.bavail * disk.bsize < reserved + 64n * 1024n * 1024n) throw new Error("Not enough free disk space.");
    await fsp.mkdir(directory, { mode: 0o2750 });
    const passwordHash = await bcrypt.hash(password, 12);
    const owner = getUserById(row.ownerUserId)!;
    const sourceKey = libraryKey(owner);
    const shareKey = sourceKey && (await shareFileKey(password, row.id));
    const items: ShareManifest["items"] = [];
    for (const ref of selection) {
      check();
      const item = ref.kind === "media" ? getMediaForUser(ref.id, owner.id) : getDriveForUser(ref.id, owner.id);
      if (!item || ("isFolder" in item && item.isFolder)) throw new Error("Selected file is no longer available.");
      const roots = storageRootsForUser(owner);
      const source = await openRegularFile(ref.kind === "media" ? roots.originals : roots.drive, item.storagePath);
      const id = crypto.randomUUID();
      const destination = path.join(directory, `${id}.bin`);
      if (shareKey) {
        const payload = await payloadFromHandle(source, sourceKey);
        try {
          if (payload.size !== item.sizeBytes) throw new Error("Source file size mismatch.");
          await writePayload(
            destination,
            (async function* () {
              for await (const bytes of payload.bytes()) {
                job.controller.signal.throwIfAborted();
                yield bytes;
              }
            })(),
            shareKey,
          );
          await fsp.chmod(destination, 0o640);
        } finally {
          await payload.close();
        }
      } else {
        try {
          if ((await source.stat()).size !== item.sizeBytes) throw new Error("Source file size mismatch.");
          await pipeline(source.createReadStream(), fs.createWriteStream(destination, { flags: "wx", mode: 0o640 }), {
            signal: job.controller.signal,
          });
        } finally {
          await source.close().catch(() => undefined);
        }
      }
      if (
        (shareKey
          ? await payloadChecksum(destination, shareKey)
          : await hashFile(destination, job.controller.signal)) !== item.checksum
      )
        throw new Error("File checksum mismatch.");
      items.push({
        id,
        name:
          Buffer.from(item.originalName.replace(/[\u0000-\u001f\u007f]/g, "_").slice(0, 240), "utf8").toString(
            "utf8",
          ) || "download",
        size: item.sizeBytes,
        checksum: item.checksum,
      });
    }
    check();
    for (const ref of selection) {
      if (!(ref.kind === "media" ? getMediaForUser(ref.id, row.ownerUserId) : getDriveForUser(ref.id, row.ownerUserId)))
        throw new Error("Selected file is no longer available.");
    }
    const expiresAt = Date.now() + shareLifetimeMs;
    const manifest: ShareManifest = {
      version: 1,
      id: row.id,
      expiresAt,
      passwordHash,
      items,
      ...(shareKey ? { encrypted: true } : {}),
    };
    await fsp.writeFile(path.join(directory, "manifest.json"), JSON.stringify(manifest), { flag: "wx", mode: 0o640 });
    check();
    run("UPDATE temporary_shares SET state = 'ready', expiresAt = ? WHERE id = ?", [expiresAt, row.id]);
    await fsp.rename(directory, path.join(root, "published", row.id));
  } catch (error) {
    // Keep quota charged if cleanup fails; the periodic janitor will retry.
    run(
      "UPDATE temporary_shares SET state = CASE WHEN state = 'revoked' THEN state ELSE 'failed' END, error = ? WHERE id = ?",
      [
        error instanceof Error &&
        [
          "Not enough free disk space.",
          "Source file size mismatch.",
          "File checksum mismatch.",
          "Selected file is no longer available.",
          "Preparation cancelled.",
        ].includes(error.message)
          ? error.message
          : "Could not prepare the share.",
        row.id,
      ],
    );
    try {
      await removeShareCopies(root, row.id);
      run("UPDATE temporary_shares SET sizeBytes = 0 WHERE id = ?", [row.id]);
    } catch {
      console.error("Temporary share preparation cleanup failed; will retry.");
    }
  } finally {
    preparing.delete(row.id);
    release();
  }
}

export function createTemporaryShareRouter() {
  const router = Router();
  router.use((_req, res, next) =>
    initialized ? next() : res.status(503).json({ error: "Temporary sharing is not configured on this server." }),
  );
  router.get("/", async (req, res) => {
    await sweepTemporaryShares();
    res.json({
      shares: all<ShareRow>("SELECT * FROM temporary_shares WHERE ownerUserId = ? ORDER BY createdAt DESC LIMIT 100", [
        req.user!.id,
      ]).map(publicShare),
    });
  });
  router.get("/:id", async (req, res) => {
    await sweepTemporaryShares();
    const row = one<ShareRow>("SELECT * FROM temporary_shares WHERE id = ? AND ownerUserId = ?", [
      String(req.params.id),
      req.user!.id,
    ]);
    return row ? res.json({ share: publicShare(row) }) : res.status(404).json({ error: "Share not found." });
  });
  router.post("/", (req, res) => {
    const password = req.body?.password;
    const selection = req.body?.items as Selection[];
    if (typeof password !== "string" || Array.from(password).length < 12 || Buffer.byteLength(password, "utf8") > 72)
      return res.status(400).json({ error: "Password must have at least 12 characters and at most 72 UTF-8 bytes." });
    if (
      !Array.isArray(selection) ||
      !selection.length ||
      selection.length > 500 ||
      selection.some(
        (ref) => !ref || !["media", "drive"].includes(ref.kind) || typeof ref.id !== "string" || ref.id.length > 100,
      ) ||
      new Set(selection.map((ref) => `${ref.kind}:${ref.id}`)).size !== selection.length
    )
      return res.status(400).json({ error: "Select 1–500 distinct files." });
    const owner = req.user!;
    if (preparing.size >= 2 || [...preparing.values()].some((job) => job.owner === owner.id))
      return res.status(429).json({ error: "Another share is being prepared. Try again later." });
    assertLibraryWritable(owner.id);
    libraryKey(owner);
    let release: () => void;
    try {
      release = beginStorageWrite();
    } catch (error) {
      if (error instanceof StorageBusyError) return res.status(409).json({ error: error.message });
      throw error;
    }
    try {
      let bytes = 0;
      for (const ref of selection) {
        const item = ref.kind === "media" ? getMediaForUser(ref.id, owner.id) : getDriveForUser(ref.id, owner.id);
        if (!item || ("isFolder" in item && item.isFolder)) {
          release();
          return res.status(404).json({ error: "Selected file not found." });
        }
        bytes += item.sizeBytes;
      }
      if (!Number.isSafeInteger(bytes) || bytes < 0 || usageForUser(owner.id).usedBytes + bytes > owner.quotaBytes) {
        release();
        return res.status(413).json({ error: "Storage quota exceeded. Shared copies count towards your quota." });
      }
      const token = crypto.randomBytes(32).toString("base64url");
      const row: ShareRow = {
        id: shareIdForToken(token),
        token,
        ownerUserId: owner.id,
        state: "preparing",
        sizeBytes: bytes,
        createdAt: Date.now(),
        expiresAt: null,
        error: null,
      };
      run(
        "INSERT INTO temporary_shares (id, ownerUserId, token, state, sizeBytes, createdAt) VALUES (?, ?, ?, ?, ?, ?)",
        [row.id, owner.id, token, row.state, bytes, row.createdAt],
      );
      preparing.set(row.id, { owner: owner.id, cancelled: false, controller: new AbortController() });
      void prepare(row, selection, password, release).catch(() => console.error("Temporary share preparation failed."));
      return res.status(202).json({ share: publicShare(row) });
    } catch (error) {
      release();
      throw error;
    }
  });
  router.delete("/:id", async (req, res) => {
    const row = one<ShareRow>("SELECT * FROM temporary_shares WHERE id = ? AND ownerUserId = ?", [
      String(req.params.id),
      req.user!.id,
    ]);
    if (!row) return res.status(404).json({ error: "Share not found." });
    await revokeTemporaryShare(row.id);
    return res.json({ ok: true });
  });
  router.use((error: unknown, _req: unknown, res: import("express").Response, _next: unknown) => {
    if (error instanceof EncryptionMigrationError) return res.status(409).json({ error: error.message });
    if (error instanceof LibraryLockedError) return res.status(503).json({ error: error.message });
    console.error("Temporary share operation failed.");
    return res.status(500).json({ error: "Temporary share operation failed. Retry later." });
  });
  return router;
}
