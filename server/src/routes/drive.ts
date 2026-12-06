import { createHash } from "node:crypto";
import { encryptedDriveBytes, writeEncryptedDriveChunk } from "../encryptedDriveUpload.js";
import { payloadBytes } from "../fileCipher.js";
import { ensurePayloadDirectory, writePayload } from "../payloadWrites.js";
import { libraryKey } from "../libraryKeys.js";
import { storageWrite } from "../storageWrites.js";
import fsp from "node:fs/promises";
import path from "node:path";
import { Router, type Request, type RequestHandler } from "express";
import { randomUUID as uuid } from "node:crypto";
import {
  driveUploadChunkSizeBytes,
  driveUploadMaxFileSizeBytes,
  driveUploadMaxActiveSessions,
  driveUploadMaxSessionsPerUser,
} from "../config.js";
import { all, durableTransaction, one, run } from "../db.js";
import { driveVideoPreviewStatus, prepareDriveVideoPreview, removeDriveVideoPreview } from "../driveVideoPreview.js";
import { classifyMedia, fileExtension } from "../mediaIngest.js";
import { addSubtitleRoutes } from "../videoSubtitles.js";
import {
  drivePathForUser,
  driveResponse,
  getDriveFolderForUser,
  getDriveForUser,
  getDriveUploadForUser,
  optionalDriveParentId,
  usageForUser,
} from "../repositories.js";
import {
  driveVideoPreviewPath,
  normalizeStoragePath,
  safeDisplayName,
  safeFilename,
  safeMimeType,
  safeStorageAbsolute,
  sendStoredFile,
  storageRootsForUser,
  unlinkStoredFile,
} from "../storage.js";
import type { DbUser, DriveRow, DriveUploadRow } from "../types.js";
import {
  cleanupExpiredDriveUploadSessions,
  deleteDriveUploadSession,
  removeDriveUploadFiles,
  withDriveUploadFinalizerSlot,
  writeDriveUploadChunk,
} from "../uploadLimiter.js";

const activeUploadSessions = new Set<string>();

function uploadSessionWrite(handler: RequestHandler) {
  return storageWrite(async (req, res, next) => {
    const id = String(req.params.id);
    if (activeUploadSessions.has(id))
      return res.status(409).json({ error: "Upload session is busy. Try again later." });
    activeUploadSessions.add(id);
    try {
      return await handler(req, res, next);
    } finally {
      activeUploadSessions.delete(id);
    }
  });
}

export function createDriveRouter() {
  const router = Router();
  const videoItem = (req: Request) => {
    const item = getDriveForUser(String(req.params.id), req.auth!.id);
    return item && !item.isFolder && classifyMedia(item.mimeType, fileExtension(item.originalName)) === "video"
      ? item
      : null;
  };
  addSubtitleRoutes(router, (req) => {
    const item = videoItem(req);
    return item
      ? {
          file: safeStorageAbsolute(storageRootsForUser(req.user!).drive, item.storagePath),
          key: libraryKey(req.user!),
        }
      : null;
  });

  router.post(
    "/:id/video-preview",
    storageWrite((req, res) => {
      const item = videoItem(req);
      if (!item) return res.sendStatus(404);
      if (!/\.(mkv|mp4)$/i.test(item.originalName) && !["video/mp4", "video/x-matroska"].includes(item.mimeType)) {
        return res.sendStatus(415);
      }
      const roots = storageRootsForUser(req.user!);
      const status = prepareDriveVideoPreview(
        safeStorageAbsolute(roots.drive, item.storagePath),
        safeStorageAbsolute(roots.thumbs, driveVideoPreviewPath(item)),
        libraryKey(req.user!),
      );
      return res.status(status === "busy" ? 503 : status === "ready" ? 200 : 202).json({ status });
    }),
  );

  router.get("/:id/video-preview", (req, res) => {
    const item = videoItem(req);
    if (!item) return res.sendStatus(404);
    const output = safeStorageAbsolute(storageRootsForUser(req.user!).thumbs, driveVideoPreviewPath(item));
    return res.set("Cache-Control", "no-store").json({ status: driveVideoPreviewStatus(output) });
  });

  router.get("/:id/video-preview/file", (req, res) => {
    const item = videoItem(req);
    if (!item) return res.sendStatus(404);
    res.type("video/mp4");
    return sendStoredFile(req, res, storageRootsForUser(req.user!).thumbs, driveVideoPreviewPath(item), req.user!);
  });

  router.get("/", (req, res) => {
    const parentId = optionalDriveParentId(req.query.parentId);
    if (parentId && !getDriveFolderForUser(parentId, req.auth!.id)) {
      return res.status(404).json({ error: "Folder not found." });
    }
    const rows = parentId
      ? all<DriveRow>(
          "SELECT * FROM drive_items WHERE userId = ? AND parentId = ? ORDER BY isFolder DESC, originalName COLLATE NOCASE ASC",
          [req.auth!.id, parentId],
        )
      : all<DriveRow>(
          "SELECT * FROM drive_items WHERE userId = ? AND parentId IS NULL ORDER BY isFolder DESC, originalName COLLATE NOCASE ASC",
          [req.auth!.id],
        );
    return res.json({
      items: rows.map(driveResponse),
      folder: parentId ? driveResponse(getDriveFolderForUser(parentId, req.auth!.id)!) : null,
      path: drivePathForUser(parentId, req.auth!.id).map(driveResponse),
      usage: usageForUser(req.auth!.id),
    });
  });

  router.post(
    "/folders",
    storageWrite(async (req, res) => {
      const user = req.user!;
      const originalName = safeDisplayName(req.body?.name, "New folder");
      const parentId = optionalDriveParentId(req.body?.parentId);
      if (parentId && !getDriveFolderForUser(parentId, user.id)) {
        return res.status(404).json({ error: "Parent folder not found." });
      }
      const id = uuid();
      const uploadedAt = new Date().toISOString();
      run(
        `INSERT INTO drive_items (
        id, userId, parentId, isFolder, originalName, mimeType, sizeBytes, checksum, uploadedAt, storagePath
      ) VALUES (?, ?, ?, 1, ?, ?, 0, '', ?, '')`,
        [id, user.id, parentId, originalName, "inode/directory", uploadedAt],
      );
      return res.status(201).json({ item: driveResponse(getDriveForUser(id, user.id)!) });
    }),
  );

  router.get("/uploads", (req, res) => {
    const uploads = all<Pick<DriveUploadRow, "id" | "originalName" | "sizeBytes" | "uploadedBytes">>(
      "SELECT id, originalName, sizeBytes, uploadedBytes FROM drive_upload_sessions WHERE userId = ? ORDER BY createdAt",
      [req.auth!.id],
    );
    return res.json({ uploads });
  });

  router.post(
    "/uploads",
    storageWrite(async (req, res) => {
      await cleanupExpiredDriveUploadSessions();
      const user = req.user!;
      const originalName = safeDisplayName(req.body?.originalName, "file");
      const mimeType = safeMimeType(req.body?.mimeType);
      const sizeBytes = Number(req.body?.sizeBytes || 0);
      const parentId = optionalDriveParentId(req.body?.parentId);
      if (parentId && !getDriveFolderForUser(parentId, user.id)) {
        return res.status(404).json({ error: "Parent folder not found." });
      }
      if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
        return res.status(400).json({ error: "Valid file size is required." });
      }
      if (sizeBytes > driveUploadMaxFileSizeBytes) {
        return res.status(413).json({ error: "File is too large." });
      }
      const id = uuid();
      const roots = storageRootsForUser(user);
      const userUploadDir = path.join(roots.uploads, user.id);
      await ensurePayloadDirectory(userUploadDir);
      const activeSessions = one<{ count: number }>("SELECT COUNT(*) AS count FROM drive_upload_sessions");
      if (Number(activeSessions?.count || 0) >= driveUploadMaxActiveSessions) {
        return res.status(429).json({ error: "Too many active uploads. Try again later." });
      }
      const activeUserSessions = one<{ count: number }>(
        "SELECT COUNT(*) AS count FROM drive_upload_sessions WHERE userId = ?",
        [user.id],
      );
      if (Number(activeUserSessions?.count || 0) >= driveUploadMaxSessionsPerUser) {
        return res.status(429).json({ error: "Too many active uploads for this user." });
      }
      const currentUsage = usageForUser(user.id);
      if (currentUsage.usedBytes + sizeBytes > user.quotaBytes) {
        return res.status(413).json({ error: "Storage quota exceeded.", usage: currentUsage });
      }
      const tempPath = normalizeStoragePath(path.join(user.id, `${id}.part`));
      run(
        `INSERT INTO drive_upload_sessions (
        id, userId, parentId, originalName, mimeType, sizeBytes, uploadedBytes, tempPath, createdAt
      ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        [id, user.id, parentId, originalName, mimeType, Math.floor(sizeBytes), tempPath, new Date().toISOString()],
      );
      return res.status(201).json({ uploadId: id, chunkSize: driveUploadChunkSizeBytes });
    }),
  );

  router.put(
    "/uploads/:id/chunk",
    uploadSessionWrite(async (req, res, next) => {
      try {
        const session = getDriveUploadForUser(String(req.params.id), req.auth!.id);
        if (!session) {
          return res.status(404).json({ error: "Upload session not found." });
        }
        const user = req.user!;
        if (!String(req.header("content-type") || "").startsWith("application/octet-stream")) {
          req.resume();
          return res.status(415).json({ error: "Chunk content type must be application/octet-stream." });
        }
        const contentLength = Number(req.header("content-length") || 0);
        if (!Number.isSafeInteger(contentLength) || contentLength <= 0) {
          req.resume();
          return res.status(400).json({ error: "Chunk content length is required." });
        }
        if (contentLength > driveUploadChunkSizeBytes) {
          req.resume();
          return res.status(413).json({ error: "Chunk is too large." });
        }
        const offset = Number(req.header("x-chunk-offset") || 0);
        if (!Number.isSafeInteger(offset) || offset < 0 || offset + contentLength > session.sizeBytes) {
          req.resume();
          return res.status(400).json({ error: "Invalid chunk offset." });
        }
        if (offset < session.uploadedBytes) {
          req.resume();
          if (offset + contentLength <= session.uploadedBytes) {
            return res.json({ uploadedBytes: session.uploadedBytes });
          }
          return res.status(409).json({ error: "Invalid chunk offset.", expectedOffset: session.uploadedBytes });
        }
        if (offset !== session.uploadedBytes) {
          req.resume();
          return res.status(409).json({ error: "Invalid chunk offset.", expectedOffset: session.uploadedBytes });
        }
        const absolute = safeStorageAbsolute(storageRootsForUser(user).uploads, session.tempPath);
        const key = libraryKey(user);
        const writtenBytes = await (
          key
            ? writeEncryptedDriveChunk(req, absolute, offset, contentLength, key)
            : writeDriveUploadChunk(req, absolute, offset, contentLength)
        ).catch((error: unknown) => {
          const message = error instanceof Error ? error.message : "Chunk upload failed.";
          res.status(400).json({ error: message });
          return null;
        });
        if (writtenBytes === null) return;
        const uploadedBytes = offset + writtenBytes;
        durableTransaction(() =>
          run("UPDATE drive_upload_sessions SET uploadedBytes = ? WHERE id = ? AND userId = ?", [
            uploadedBytes,
            session.id,
            req.auth!.id,
          ]),
        );
        return res.json({ uploadedBytes });
      } catch (error) {
        return next(error);
      }
    }),
  );

  router.post(
    "/uploads/:id/complete",
    uploadSessionWrite(async (req, res, next) => {
      try {
        const session = getDriveUploadForUser(String(req.params.id), req.auth!.id);
        if (!session) {
          return res.status(404).json({ error: "Upload session not found." });
        }
        if (session.uploadedBytes !== session.sizeBytes) {
          return res.status(400).json({ error: "Upload is incomplete." });
        }
        const user = req.user!;
        const result = await withDriveUploadFinalizerSlot(async () => {
          const roots = storageRootsForUser(user);
          const tempAbsolute = safeStorageAbsolute(roots.uploads, session.tempPath);
          const key = libraryKey(user);
          const expectedChecksum = String(req.body?.checksum || "");
          const id = uuid();
          const ext = path
            .extname(session.originalName || "")
            .replace(/[^\w.]+/g, "")
            .slice(0, 16);
          const relativePath = normalizeStoragePath(path.join(session.userId, `${id}${ext}`));
          const finalAbsolute = safeStorageAbsolute(roots.drive, relativePath);
          const hash = createHash("sha256");
          const source = key
            ? encryptedDriveBytes(tempAbsolute, session.sizeBytes, key)
            : session.sizeBytes
              ? payloadBytes(tempAbsolute)
              : [];
          const written = await writePayload(
            finalAbsolute,
            (async function* () {
              for await (const bytes of source) {
                hash.update(bytes);
                yield bytes;
              }
            })(),
            key,
          );
          const checksum = hash.digest("hex");
          if (written !== session.sizeBytes || (expectedChecksum && expectedChecksum !== checksum)) {
            await fsp.unlink(finalAbsolute);
            return { error: "Checksum or size mismatch." };
          }
          const uploadedAt = new Date().toISOString();
          try {
            durableTransaction(() => {
              run(
                `INSERT INTO drive_items (
              id, userId, parentId, isFolder, originalName, mimeType, sizeBytes, checksum, uploadedAt, storagePath
            ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`,
                [
                  id,
                  session.userId,
                  session.parentId,
                  session.originalName,
                  session.mimeType,
                  session.sizeBytes,
                  checksum,
                  uploadedAt,
                  relativePath,
                ],
              );
              run("DELETE FROM drive_upload_sessions WHERE id = ? AND userId = ?", [session.id, user.id]);
            });
          } catch (error) {
            // No row means no quota accounting — don't leave orphaned files behind.
            await fsp.unlink(finalAbsolute).catch(() => undefined);
            throw error;
          }
          await removeDriveUploadFiles(session, user).catch(() =>
            console.warn("Completed upload staging cleanup failed."),
          );
          return { item: getDriveForUser(id, session.userId)! };
        });
        if ("error" in result) {
          return res.status(400).json({ error: result.error });
        }
        return res.status(201).json({ item: driveResponse(result.item), usage: usageForUser(session.userId) });
      } catch (error) {
        return next(error);
      }
    }),
  );

  router.delete(
    "/uploads/:id",
    uploadSessionWrite(async (req, res) => {
      const session = getDriveUploadForUser(String(req.params.id), req.auth!.id);
      if (session) {
        await deleteDriveUploadSession(session, req.user!);
      }
      return res.json({ ok: true });
    }),
  );

  router.get("/:id/file", (req, res) => {
    const id = String(req.params.id);
    const user = req.user!;
    const item = getDriveForUser(id, req.auth!.id);
    if (!item || Boolean(item.isFolder)) {
      return res.status(404).json({ error: "File not found." });
    }
    res.setHeader("Content-Disposition", `attachment; filename="${safeFilename(item.originalName)}"`);
    res.setHeader("Content-Type", item.mimeType || "application/octet-stream");
    return sendStoredFile(req, res, storageRootsForUser(user).drive, item.storagePath, user);
  });

  router.delete(
    "/:id",
    storageWrite(async (req, res) => {
      const id = String(req.params.id);
      const user = req.user!;
      const item = getDriveForUser(id, req.auth!.id);
      if (!item) {
        return res.status(404).json({ error: "File not found." });
      }
      await deleteDriveTree(user, item);
      return res.json({ ok: true, usage: usageForUser(req.auth!.id) });
    }),
  );

  return router;
}

async function deleteDriveTree(user: DbUser, item: DriveRow) {
  const roots = storageRootsForUser(user);
  if (Boolean(item.isFolder)) {
    const children = all<DriveRow>("SELECT * FROM drive_items WHERE userId = ? AND parentId = ?", [user.id, item.id]);
    for (const child of children) {
      await deleteDriveTree(user, child);
    }
  } else {
    await unlinkStoredFile(roots.drive, item.storagePath);
  }
  run("DELETE FROM drive_items WHERE id = ? AND userId = ?", [item.id, user.id]);
  if (!item.isFolder) await removeDriveVideoPreview(safeStorageAbsolute(roots.thumbs, driveVideoPreviewPath(item)));
}
