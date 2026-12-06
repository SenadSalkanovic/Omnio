import { mediaUploadKey } from "../mediaUploadStorage.js";
import { payloadChecksum } from "../payloadWrites.js";
import { libraryKey } from "../libraryKeys.js";
import { storageWrite } from "../storageWrites.js";
import fsp from "node:fs/promises";
import { Router, type RequestHandler } from "express";
import { randomUUID as uuid } from "node:crypto";
import { run } from "../db.js";
import { ingestWithDedup } from "../mediaIngest.js";
import { addSubtitleRoutes } from "../videoSubtitles.js";
import {
  getMediaForUser,
  mediaByChecksum,
  mediaPage,
  mediaResponse,
  timelineDays,
  usageForUser,
} from "../repositories.js";
import { quotaPrecheck, usageBesidesThisUpload } from "../security.js";
import {
  inlineContentType,
  parseOptionalDate,
  safeDisplayName,
  safeFilename,
  safeMimeType,
  safeStorageAbsolute,
  sendStoredFile,
  setImmutableCache,
  storageRootsForUser,
  unlinkStoredFile,
} from "../storage.js";

export function createMediaRouter(upload: { single(fieldName: string): RequestHandler }) {
  const router = Router();
  addSubtitleRoutes(router, (req) => {
    const item = getMediaForUser(String(req.params.id), req.auth!.id);
    return item?.mediaType === "video"
      ? {
          file: safeStorageAbsolute(storageRootsForUser(req.user!).originals, item.storagePath),
          key: libraryKey(req.user!),
        }
      : null;
  });

  // Newest-first listing. Without ?limit the full library is returned (the
  // Android client syncs everything); with ?limit=N[&before=cursor] it pages
  // by keyset — stable under concurrent uploads, no OFFSET scans.
  router.get("/", (req, res) => {
    const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || 0, 0), 1000);
    const rows = mediaPage(req.auth!.id, limit, String(req.query.before || ""));
    const last = rows[rows.length - 1];
    return res.json({
      items: rows.map(mediaResponse),
      usage: usageForUser(req.auth!.id),
      nextCursor: limit && rows.length === limit ? `${last.takenAt || last.uploadedAt}~${last.id}` : null,
    });
  });

  // The shape of the library without its contents: one row per day. The web app
  // lays out every day from this, then fetches items only for the days that come
  // near the viewport.
  router.get("/timeline", (req, res) => res.json({ days: timelineDays(req.auth!.id) }));

  router.post(
    "/",
    quotaPrecheck,
    upload.single("file"),
    storageWrite(async (req, res, next) => {
      try {
        const user = req.user!;

        const file = req.file;
        if (!file) {
          return res.status(400).json({ error: "Media file is required." });
        }

        const currentUsage = usageBesidesThisUpload(req, user.id);
        if (currentUsage.usedBytes + file.size > user.quotaBytes) {
          return res.status(413).json({ error: "Storage quota exceeded.", usage: currentUsage });
        }

        const checksum = await payloadChecksum(file.path, mediaUploadKey(file));
        const expectedChecksum = String(req.body?.checksum || "");
        if (expectedChecksum && expectedChecksum !== checksum) {
          return res.status(400).json({ error: "Checksum mismatch." });
        }

        const id = uuid();
        const roots = storageRootsForUser(user);
        const uploadedAt = new Date().toISOString();
        const takenAt = parseOptionalDate(req.body?.takenAt);

        // Already in the library, or a second upload of the same new photo
        // racing this one: a retried upload whose response was lost, the same
        // photo from a second device, a Takeout import of what the phone sent
        // years ago, or two upload workers on one phone. Answer with the row
        // that exists instead of adding a twin — and skip the thumbnailing an
        // eventual duplicate would waste.
        const result = await ingestWithDedup({
          tempPath: file.path,
          tempKey: mediaUploadKey(file),
          key: libraryKey(user),
          originalName: file.originalname,
          mimeType: file.mimetype,
          id,
          originalsRoot: roots.originals,
          thumbsRoot: roots.thumbs,
          subdir: user.id,
          checksum,
          findExisting: (c) => mediaByChecksum(user.id, c),
          insertRow: (ingested) => {
            run(
              `INSERT INTO media_items (
              id, userId, mediaType, originalName, mimeType, sizeBytes, checksum,
              takenAt, uploadedAt, width, height, favorite, storagePath, thumbnailPath
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
              [
                id,
                user.id,
                ingested.mediaType,
                safeDisplayName(file.originalname, `${id}.${ingested.ext}`),
                safeMimeType(file.mimetype),
                file.size,
                checksum,
                takenAt,
                uploadedAt,
                ingested.width,
                ingested.height,
                ingested.relativeOriginal,
                ingested.relativeThumb,
              ],
            );
          },
        });
        if (result.kind === "unsupported") {
          return res.status(415).json({ error: result.error });
        }
        if (result.kind === "duplicate") {
          return res
            .status(200)
            .json({ item: mediaResponse(result.existing), usage: usageForUser(user.id), duplicate: true });
        }

        // Videos: poster + 720p preview finish in the background and land here.
        result.ingested.startDerivatives?.((derived) => {
          run("UPDATE media_items SET thumbnailPath = ?, previewPath = ? WHERE id = ? AND userId = ?", [
            derived.relativeThumb,
            derived.relativePreview,
            id,
            user.id,
          ]);
        });

        const item = getMediaForUser(id, user.id);
        return res.status(201).json({ item: mediaResponse(item!), usage: usageForUser(user.id) });
      } catch (error) {
        return next(error);
      } finally {
        // multer disk storage never cleans its temp file; after a successful
        // rename this is a no-op (ENOENT).
        if (req.file?.path) await fsp.unlink(req.file.path).catch(() => undefined);
      }
    }),
  );

  router.get("/:id/thumb", (req, res) => {
    const id = String(req.params.id);
    const user = req.user!;
    const item = getMediaForUser(id, req.auth!.id);
    if (!item) {
      return res.status(404).json({ error: "Media not found." });
    }
    if (!item.thumbnailPath) {
      return res.status(404).json({ error: "No thumbnail for this item." });
    }
    res.setHeader("Content-Type", "image/webp");
    setImmutableCache(res);
    return sendStoredFile(req, res, storageRootsForUser(user).thumbs, item.thumbnailPath, user);
  });

  router.get("/:id/file", (req, res) => {
    const id = String(req.params.id);
    const user = req.user!;
    const item = getMediaForUser(id, req.auth!.id);
    if (!item) {
      return res.status(404).json({ error: "Media not found." });
    }
    res.setHeader("Content-Disposition", `inline; filename="${safeFilename(item.originalName)}"`);
    res.setHeader("Content-Type", inlineContentType(item.mimeType));
    setImmutableCache(res);
    return sendStoredFile(req, res, storageRootsForUser(user).originals, item.storagePath, user);
  });

  // 720p playback proxy for videos; clients fall back to /file when absent.
  router.get("/:id/preview", (req, res) => {
    const id = String(req.params.id);
    const user = req.user!;
    const item = getMediaForUser(id, req.auth!.id);
    if (!item || !item.previewPath) {
      return res.status(404).json({ error: "No preview for this item." });
    }
    res.setHeader("Content-Type", "video/mp4");
    setImmutableCache(res);
    return sendStoredFile(req, res, storageRootsForUser(user).thumbs, item.previewPath, user);
  });

  router.patch(
    "/:id",
    storageWrite((req, res) => {
      const id = String(req.params.id);
      const item = getMediaForUser(id, req.auth!.id);
      if (!item) {
        return res.status(404).json({ error: "Media not found." });
      }

      const favorite = req.body?.favorite === true ? 1 : 0;
      run("UPDATE media_items SET favorite = ? WHERE id = ? AND userId = ?", [favorite, id, req.auth!.id]);
      return res.json({ item: mediaResponse(getMediaForUser(id, req.auth!.id)!) });
    }),
  );

  router.delete(
    "/:id",
    storageWrite(async (req, res) => {
      const id = String(req.params.id);
      const item = getMediaForUser(id, req.auth!.id);
      if (!item) {
        return res.status(404).json({ error: "Media not found." });
      }
      const user = req.user!;
      const roots = storageRootsForUser(user);
      await unlinkStoredFile(roots.originals, item.storagePath);
      await unlinkStoredFile(roots.thumbs, item.thumbnailPath);
      await unlinkStoredFile(roots.thumbs, item.previewPath);
      run("DELETE FROM media_items WHERE id = ? AND userId = ?", [item.id, req.auth!.id]);
      return res.json({ ok: true, usage: usageForUser(req.auth!.id) });
    }),
  );

  return router;
}
