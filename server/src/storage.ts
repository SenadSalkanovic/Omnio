import { openPayload, payloadBytes } from "./fileCipher.js";
import { ensurePayloadDirectory, syncDirectory, writePayload } from "./payloadWrites.js";
import { LibraryLockedError, libraryKey, recoveryKeyPath } from "./libraryKeys.js";
import type { Request, Response } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { dataRoot, storageRootAllowlist, temporaryShareRoot } from "./config.js";
import { all, durableTransaction, run } from "./db.js";
import { beginStorageMigration } from "./storageWrites.js";
import type { AlbumItemRow, DbUser, DriveRow, DriveUploadRow, MediaRow } from "./types.js";

export function parseOptionalDate(value: unknown) {
  if (!value) return null;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

export class StorageRootError extends Error {}

export function normalizeUserStorageRoot(value: unknown) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  if (raw.includes("\0")) {
    throw new StorageRootError("Invalid storage path.");
  }
  const resolved = path.resolve(raw);
  if (
    resolved === temporaryShareRoot ||
    resolved.startsWith(temporaryShareRoot + path.sep) ||
    temporaryShareRoot.startsWith(resolved + path.sep)
  ) {
    throw new StorageRootError("User storage must be separate from temporary share storage.");
  }
  const keyPath = recoveryKeyPath();
  if (keyPath === resolved || keyPath.startsWith(resolved + path.sep))
    throw new StorageRootError("User storage must be separate from the recovery key.");
  const allowed = storageRootAllowlist.some((base) => resolved === base || resolved.startsWith(base + path.sep));
  if (!allowed) {
    throw new StorageRootError(
      `Storage path must be inside an allowed base directory (${storageRootAllowlist.join(", ")}). ` +
        "Extend STORAGE_ROOT_ALLOWLIST to add more base directories.",
    );
  }
  return resolved;
}

// A user's storage base: their own storageRoot when set, otherwise the shared
// data directory. Both cases lay out the same four subdirectories.
export function storageBaseFor(user: DbUser) {
  const base = user.storageRoot ? path.resolve(user.storageRoot) : path.join(dataRoot, "storage");
  return user.fileGeneration ? path.join(base, ".omnio-libraries", user.id, user.fileGeneration) : base;
}

export function storageRootsForUser(user: DbUser) {
  const base = storageBaseFor(user);
  return {
    originals: path.join(base, "originals"),
    thumbs: path.join(base, "thumbs"),
    drive: path.join(base, "drive"),
    uploads: path.join(base, "drive_uploads"),
  };
}

// Album media lives under the owner's storage base in albums/<albumId>/, so it
// counts against the owner and moves with them if their storageRoot changes.
export function albumRootsForOwner(owner: DbUser, albumId: string) {
  const albumBase = path.join(storageBaseFor(owner), "albums", albumId);
  return {
    originals: path.join(albumBase, "originals"),
    thumbs: path.join(albumBase, "thumbs"),
    base: albumBase,
  };
}

export async function ensureUserStorageDirectories(storageRoot: string) {
  await Promise.all([
    fsp.mkdir(path.join(storageRoot, "originals"), { recursive: true }),
    fsp.mkdir(path.join(storageRoot, "thumbs"), { recursive: true }),
    fsp.mkdir(path.join(storageRoot, "drive"), { recursive: true }),
    fsp.mkdir(path.join(storageRoot, "drive_uploads"), { recursive: true }),
  ]);
}

export async function moveUserStoredFiles(fromUser: DbUser, toUser: DbUser) {
  const release = beginStorageMigration();
  const copied: string[] = [];
  const sources = new Set<string>();
  let committed = false;
  try {
    const from = storageRootsForUser(fromUser);
    const to = storageRootsForUser(toUser);
    const copy = async (fromRoot: string, toRoot: string, relative: string) => {
      if (!relative) return;
      const source = safeStorageAbsolute(fromRoot, relative);
      const destination = safeStorageAbsolute(toRoot, relative);
      if (source === destination) return;
      const checksum = await hashFile(source);
      await ensurePayloadDirectory(path.dirname(destination));
      try {
        await fsp.copyFile(source, destination, fs.constants.COPYFILE_EXCL);
        copied.push(destination);
      } catch (error: any) {
        if (error.code !== "EEXIST") throw error;
      }
      if ((await hashFile(destination)) !== checksum) throw new Error(`Storage copy verification failed: ${relative}`);
      if (fromUser.fileGeneration) {
        const handle = await fsp.open(destination, "r+");
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
        await syncDirectory(path.dirname(destination));
      }
      sources.add(source);
    };
    for (const item of all<MediaRow>("SELECT * FROM media_items WHERE userId = ?", [fromUser.id])) {
      await copy(from.originals, to.originals, item.storagePath);
      await copy(from.thumbs, to.thumbs, item.thumbnailPath);
      await copy(from.thumbs, to.thumbs, item.previewPath);
    }
    for (const item of all<DriveRow>("SELECT * FROM drive_items WHERE userId = ? AND isFolder = 0", [fromUser.id])) {
      await copy(from.drive, to.drive, item.storagePath);
      const preview = driveVideoPreviewPath(item);
      if (fs.existsSync(safeStorageAbsolute(from.thumbs, preview))) await copy(from.thumbs, to.thumbs, preview);
    }
    for (const session of all<DriveUploadRow>("SELECT * FROM drive_upload_sessions WHERE userId = ?", [fromUser.id])) {
      if (session.uploadedBytes || fs.existsSync(safeStorageAbsolute(from.uploads, session.tempPath))) {
        await copy(from.uploads, to.uploads, session.tempPath);
      }
    }
    const albumItems = all<AlbumItemRow>(
      "SELECT i.* FROM album_items i JOIN albums a ON a.id = i.albumId WHERE a.ownerUserId = ?",
      [fromUser.id],
    );
    for (const item of albumItems) {
      const oldAlbum = albumRootsForOwner(fromUser, item.albumId);
      const newAlbum = albumRootsForOwner(toUser, item.albumId);
      await copy(oldAlbum.originals, newAlbum.originals, item.storagePath);
      await copy(oldAlbum.thumbs, newAlbum.thumbs, item.thumbnailPath);
      await copy(oldAlbum.thumbs, newAlbum.thumbs, item.previewPath);
    }
    durableTransaction(() => run("UPDATE users SET storageRoot = ? WHERE id = ?", [toUser.storageRoot, fromUser.id]));
    committed = true;
    for (const source of sources) {
      await fsp
        .unlink(source)
        .catch((error) => console.warn("Storage moved, old copy could not be removed:", source, error));
    }
  } finally {
    if (!committed) {
      await Promise.all(copied.map((file) => fsp.unlink(file).catch(() => undefined)));
    }
    release();
  }
}

export function driveVideoPreviewPath(item: Pick<DriveRow, "id">) {
  return `drive-video/${item.id}.mp4`;
}

/**
 * Rename a file, falling back to copy when source and destination are on
 * different filesystems (rename can't cross a mount, copy always can).
 * Returns whether the source is gone (renamed) or still there (copied) —
 * callers that need the source removed either way act on the result.
 */
export async function renameOrCopyFile(fromAbsolute: string, toAbsolute: string): Promise<{ moved: boolean }> {
  try {
    await fsp.rename(fromAbsolute, toAbsolute);
    return { moved: true };
  } catch (error: any) {
    if (error?.code !== "EXDEV") throw error;
    await fsp.copyFile(fromAbsolute, toAbsolute);
    return { moved: false };
  }
}

export async function moveStoredFile(fromRoot: string, toRoot: string, relativePath: string) {
  if (!relativePath) return;
  const fromAbsolute = safeStorageAbsolute(fromRoot, relativePath);
  const toAbsolute = safeStorageAbsolute(toRoot, relativePath);
  if (fromAbsolute === toAbsolute || !fs.existsSync(fromAbsolute)) return;
  await fsp.mkdir(path.dirname(toAbsolute), { recursive: true });
  const { moved } = await renameOrCopyFile(fromAbsolute, toAbsolute);
  if (!moved) await fsp.unlink(fromAbsolute);
}

export function normalizeStoragePath(value: string) {
  return value.replace(/\\/g, "/");
}

export function safeFilename(value: string) {
  return value.replace(/[^\w.\- ]+/g, "_").slice(0, 180) || "download";
}

export function safeDisplayName(value: unknown, fallback = "file") {
  const cleaned = String(value || "")
    .replace(/[\0\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
  return cleaned || fallback;
}

export function safeMimeType(value: unknown) {
  const raw = String(value || "")
    .trim()
    .toLowerCase()
    .split(";")[0];
  if (/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(raw)) {
    return raw;
  }
  return "application/octet-stream";
}

/**
 * The Content-Type a stored file may carry when it is served `inline`.
 *
 * The stored mimeType is whatever the uploader's multipart part declared, and
 * ingest classifies by extension as well as by type: a file named `evil.dng`
 * declaring `text/html` is accepted as a photo. Served back inline with that
 * type, it is a document on the app's own origin — and `nosniff` makes the
 * browser honour it rather than second-guess it. Two such uploads (one HTML,
 * one JavaScript) also satisfy CSP `script-src 'self'`, since both come from
 * this origin. Shared albums make that reachable across users.
 *
 * So only real media may be named here; anything else downloads as bytes, the
 * way Drive files already do. SVG is excluded with it — an image format, but a
 * document that can carry script.
 */
export function inlineContentType(mimeType: unknown) {
  const value = safeMimeType(mimeType);
  if (value.startsWith("image/svg")) return "application/octet-stream";
  return /^(image|video|audio)\//.test(value) ? value : "application/octet-stream";
}

// Media bytes for a given id never change, so let the browser cache them hard.
// Overrides the blanket no-store from securityHeaders (route runs later).
export function setImmutableCache(res: Response) {
  res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
}

/**
 * One RFC 7233 byte range against a known file size, or null when it cannot be
 * satisfied (the caller answers 416). Both forms count: "bytes=START-[END]" and
 * the suffix "bytes=-N" for the last N bytes, which players use to read the moov
 * atom of a video that was not written faststart. Multi-range requests are not
 * supported — no client here sends one, and a single range is what a player
 * seeking needs.
 */
export function parseByteRange(range: string, size: number) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(size - Number(match[2]), 0);
  const requestedEnd = !match[1] || !match[2] ? size - 1 : Number(match[2]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    requestedEnd < start ||
    start >= size
  ) {
    return null;
  }
  return { start, end: Math.min(requestedEnd, size - 1) };
}

export async function sendStoredFile(req: Request, res: Response, root: string, relativePath: string, owner?: DbUser) {
  let absolute: string;
  try {
    absolute = safeStorageAbsolute(root, relativePath);
  } catch {
    return res.status(400).json({ error: "Invalid storage path." });
  }
  let file: Awaited<ReturnType<typeof openPayload>>;
  try {
    file = await openPayload(absolute, owner && libraryKey(owner));
  } catch (error) {
    res.removeHeader("Content-Disposition");
    res.setHeader("Cache-Control", "no-store");
    if (error instanceof LibraryLockedError) return res.status(503).json({ error: error.message });
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return res.status(404).json({ error: "File not found." });
    return res.status(500).json({ error: "Stored file could not be opened." });
  }
  try {
    const size = file.size;
    res.setHeader("Accept-Ranges", "bytes");
    const range = req.header("range");
    const parsed = range && parseByteRange(range, size);
    if (range && !parsed) {
      res.setHeader("Content-Range", `bytes */${size}`);
      return res.status(416).end();
    }
    res.setHeader("Content-Length", parsed ? parsed.end - parsed.start + 1 : size);
    if (parsed) {
      res.status(206);
      res.setHeader("Content-Range", `bytes ${parsed.start}-${parsed.end}/${size}`);
    }
    if (req.method === "HEAD" || !size) return res.end();
    await pipeline(file.bytes(parsed ? parsed.start : undefined, parsed ? parsed.end : undefined), res);
  } catch {
    res.destroy();
  } finally {
    await file.close();
  }
}

// Copies a stored file to a new location/name (used to import gallery media
// into an album). Both paths are validated against their roots.
export async function copyStoredFile(fromRoot: string, fromRel: string, toRoot: string, toRel: string, key?: Buffer) {
  if (!fromRel || !toRel) return;
  const from = safeStorageAbsolute(fromRoot, fromRel);
  const to = safeStorageAbsolute(toRoot, toRel);
  if (key) {
    await writePayload(to, payloadBytes(from, key), key);
  } else {
    await fsp.mkdir(path.dirname(to), { recursive: true });
    await fsp.copyFile(from, to);
  }
}

export async function unlinkStoredFile(root: string, relativePath: string) {
  let absolute: string;
  try {
    absolute = safeStorageAbsolute(root, relativePath);
  } catch {
    return;
  }
  await fsp.unlink(absolute).catch(() => undefined);
}

export function safeStorageAbsolute(root: string, relativePath: string) {
  const rootAbsolute = path.resolve(root);
  const absolute = path.resolve(root, relativePath);
  if (!absolute.startsWith(rootAbsolute + path.sep) && absolute !== rootAbsolute) {
    throw new Error("Invalid storage path.");
  }
  return absolute;
}

export async function hashFile(filePath: string, signal?: AbortSignal) {
  const hash = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(filePath), hash, { signal });
  return hash.digest("hex");
}
