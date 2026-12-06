import { mediaUploadKey } from "../mediaUploadStorage.js";
import { payloadChecksum } from "../payloadWrites.js";
import { libraryKey } from "../libraryKeys.js";
import { storageWrite } from "../storageWrites.js";
import fsp from "node:fs/promises";
import path from "node:path";
import { Router, type Request, type RequestHandler } from "express";
import { randomUUID as uuid } from "node:crypto";
import { albumImportMaxItems, albumJoinWindowHours } from "../config.js";
import { durableTransaction, run } from "../db.js";
import { ingestWithDedup } from "../mediaIngest.js";
import {
  albumItemByChecksum,
  albumItemResponse,
  albumResponse,
  albumTimelineDays,
  contributorResponse,
  deleteContributor,
  generateToken,
  getAlbumForOwner,
  getAlbumItem,
  getContributorForAlbum,
  getMediaForUser,
  insertAlbumItemRow,
  listAlbumItems,
  listAlbumsForOwner,
  listContributors,
  setContributorStatus,
  usageForUser,
} from "../repositories.js";
import { quotaPrecheck, usageBesidesThisUpload } from "../security.js";
import {
  albumRootsForOwner,
  copyStoredFile,
  inlineContentType,
  safeDisplayName,
  safeFilename,
  safeMimeType,
  sendStoredFile,
  setImmutableCache,
  storageRootsForUser,
  unlinkStoredFile,
} from "../storage.js";

export function createAlbumRouter(upload: { single(fieldName: string): RequestHandler }) {
  const router = Router();

  router.get("/", (req, res) => {
    const albums = listAlbumsForOwner(req.auth!.id).map(albumResponse);
    return res.json({ albums });
  });

  router.post(
    "/",
    storageWrite((req, res) => {
      const name = safeDisplayName(req.body?.name, "Shared album");
      const id = uuid();
      const now = new Date();
      const joinExpiresAt = new Date(now.getTime() + albumJoinWindowHours * 60 * 60 * 1000);
      run(
        `INSERT INTO albums (id, ownerUserId, name, shareToken, joinExpiresAt, createdAt)
       VALUES (?, ?, ?, ?, ?, ?)`,
        [id, req.auth!.id, name, generateToken(), joinExpiresAt.toISOString(), now.toISOString()],
      );
      return res.status(201).json({ album: albumResponse(getAlbumForOwner(id, req.auth!.id)!) });
    }),
  );

  // Without ?limit the whole album comes back, like /api/media without one;
  // with ?limit=N[&before=cursor] it pages by keyset.
  router.get("/:id", (req, res) => {
    const album = getAlbumForOwner(String(req.params.id), req.auth!.id);
    if (!album) {
      return res.status(404).json({ error: "Album not found." });
    }
    const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || 0, 0), 1000);
    const rows = listAlbumItems(album.id, limit, String(req.query.before || ""));
    const last = rows[rows.length - 1];
    return res.json({
      album: albumResponse(album),
      contributors: listContributors(album.id).map(contributorResponse),
      items: rows.map(albumItemResponse),
      nextCursor: limit && rows.length === limit ? `${last.takenAt || last.uploadedAt}~${last.id}` : null,
    });
  });

  // The shape of the album without its contents, for the same day-section
  // layout the gallery builds from /api/media/timeline.
  router.get("/:id/timeline", (req, res) => {
    const album = getAlbumForOwner(String(req.params.id), req.auth!.id);
    if (!album) {
      return res.status(404).json({ error: "Album not found." });
    }
    return res.json({ days: albumTimelineDays(album.id) });
  });

  router.post(
    "/:id/joining",
    storageWrite((req, res) => {
      const album = getAlbumForOwner(String(req.params.id), req.auth!.id);
      if (!album) {
        return res.status(404).json({ error: "Album not found." });
      }
      if (typeof req.body?.open !== "boolean") {
        return res.status(400).json({ error: "open must be true or false." });
      }
      const joinExpiresAt = joinExpiresAtFor(req.body.open);
      run("UPDATE albums SET joinExpiresAt = ? WHERE id = ?", [joinExpiresAt, album.id]);
      return res.json({ album: albumResponse(getAlbumForOwner(album.id, req.auth!.id)!) });
    }),
  );

  router.delete(
    "/:id",
    storageWrite(async (req, res) => {
      const album = getAlbumForOwner(String(req.params.id), req.auth!.id);
      if (!album) {
        return res.status(404).json({ error: "Album not found." });
      }
      const roots = albumRootsForOwner(req.user!, album.id);
      await fsp.rm(roots.base, { recursive: true, force: true }).catch(() => undefined);
      // ON DELETE CASCADE clears contributors + items.
      run("DELETE FROM albums WHERE id = ? AND ownerUserId = ?", [album.id, req.auth!.id]);
      return res.json({ ok: true });
    }),
  );

  router.post(
    "/:id/contributors/:cid/:action",
    storageWrite((req, res) => {
      const album = getAlbumForOwner(String(req.params.id), req.auth!.id);
      if (!album) {
        return res.status(404).json({ error: "Album not found." });
      }
      const contributor = getContributorForAlbum(String(req.params.cid), album.id);
      if (!contributor) {
        return res.status(404).json({ error: "Contributor not found." });
      }
      const action = String(req.params.action);
      if (action === "approve") {
        setContributorStatus(contributor.id, "approved");
        return res.json({ contributor: contributorResponse(getContributorForAlbum(contributor.id, album.id)!) });
      }
      // Reject bans the address from this album; the row stays so the ban does,
      // and so the owner can undo it by approving within the appeal window.
      if (action === "reject") {
        setContributorStatus(contributor.id, "rejected");
        return res.json({ contributor: contributorResponse(getContributorForAlbum(contributor.id, album.id)!) });
      }
      if (action === "revoke") {
        deleteContributor(contributor.id);
        return res.json({ ok: true });
      }
      return res.status(400).json({ error: "Unknown action." });
    }),
  );

  // Owner deletes one album item (removes the row + stored files).
  router.delete(
    "/:id/items/:itemId",
    storageWrite(async (req, res) => {
      const found = ownedAlbumItem(req);
      if (!found) {
        return res.status(404).json({ error: "Not found." });
      }
      const { owner, album, item } = found;
      const roots = albumRootsForOwner(owner, album.id);
      await unlinkStoredFile(roots.originals, item.storagePath);
      if (item.thumbnailPath) await unlinkStoredFile(roots.thumbs, item.thumbnailPath);
      if (item.previewPath) await unlinkStoredFile(roots.thumbs, item.previewPath);
      run("DELETE FROM album_items WHERE id = ? AND albumId = ?", [item.id, album.id]);
      return res.json({ ok: true, usage: usageForUser(owner.id) });
    }),
  );

  // Copy ("copy") or move ("move") the owner's own gallery media into an album.
  // Move removes the gallery original once the album copy is stored.
  router.post(
    "/:id/import",
    storageWrite(async (req, res, next) => {
      try {
        const user = req.user!;
        const album = getAlbumForOwner(String(req.params.id), user.id);
        if (!album) {
          return res.status(404).json({ error: "Album not found." });
        }
        const mode = req.body?.mode === "move" ? "move" : "copy";
        const mediaIds: string[] = Array.isArray(req.body?.mediaIds)
          ? req.body.mediaIds.slice(0, albumImportMaxItems).map(String)
          : [];
        const userRoots = storageRootsForUser(user);
        const albumRoots = albumRootsForOwner(user, album.id);
        let imported = 0;
        for (const mediaId of mediaIds) {
          const media = getMediaForUser(mediaId, user.id);
          if (!media) continue;
          const dropOriginal = async () => {
            await unlinkStoredFile(userRoots.originals, media.storagePath);
            await unlinkStoredFile(userRoots.thumbs, media.thumbnailPath);
            await unlinkStoredFile(userRoots.thumbs, media.previewPath);
            run("DELETE FROM media_items WHERE id = ? AND userId = ?", [media.id, user.id]);
          };
          // Album already has this exact file — don't duplicate. A move still
          // pulls the gallery copy out.
          if (albumItemByChecksum(album.id, media.checksum)) {
            if (mode === "move") await dropOriginal();
            continue;
          }
          if (mode === "copy") {
            const usage = usageForUser(user.id);
            if (usage.usedBytes + Number(media.sizeBytes) > user.quotaBytes) {
              return res.status(413).json({ error: "Storage quota exceeded.", usage });
            }
          }
          const id = uuid();
          const ext = path.extname(media.storagePath);
          const relOriginal = `${id}${ext}`;
          const relThumb = media.thumbnailPath ? `${id}.webp` : "";
          const relPreview = media.previewPath ? `${id}.mp4` : "";
          const key = libraryKey(user);
          try {
            await copyStoredFile(userRoots.originals, media.storagePath, albumRoots.originals, relOriginal, key);
            if (relThumb) await copyStoredFile(userRoots.thumbs, media.thumbnailPath, albumRoots.thumbs, relThumb, key);
            if (relPreview)
              await copyStoredFile(userRoots.thumbs, media.previewPath, albumRoots.thumbs, relPreview, key);
            durableTransaction(() =>
              insertAlbumItemRow({
                id,
                albumId: album.id,
                contributorId: null,
                uploaderName: user.username,
                mediaType: media.mediaType,
                originalName: media.originalName,
                mimeType: media.mimeType,
                sizeBytes: Number(media.sizeBytes),
                checksum: media.checksum,
                takenAt: media.takenAt,
                width: media.width === null ? null : Number(media.width),
                height: media.height === null ? null : Number(media.height),
                storagePath: relOriginal,
                thumbnailPath: relThumb,
                previewPath: relPreview,
              }),
            );
          } catch (error) {
            await unlinkStoredFile(albumRoots.originals, relOriginal);
            if (relThumb) await unlinkStoredFile(albumRoots.thumbs, relThumb);
            if (relPreview) await unlinkStoredFile(albumRoots.thumbs, relPreview);
            throw error;
          }
          if (mode === "move") await dropOriginal();
          imported += 1;
        }
        return res.json({ ok: true, imported, usage: usageForUser(user.id) });
      } catch (error) {
        return next(error);
      }
    }),
  );

  // Owner views album media (contributor file routes need a contributor token).
  router.get("/:id/items/:itemId/thumb", (req, res) => {
    const found = ownedAlbumItem(req);
    if (!found || !found.item.thumbnailPath) {
      return res.status(404).json({ error: "Not found." });
    }
    const { owner, album, item } = found;
    res.setHeader("Content-Type", "image/webp");
    setImmutableCache(res);
    return sendStoredFile(req, res, albumRootsForOwner(owner, album.id).thumbs, item.thumbnailPath, owner);
  });

  router.get("/:id/items/:itemId/file", (req, res) => {
    const found = ownedAlbumItem(req);
    if (!found) {
      return res.status(404).json({ error: "Not found." });
    }
    const { owner, album, item } = found;
    res.setHeader("Content-Disposition", `inline; filename="${safeFilename(item.originalName)}"`);
    res.setHeader("Content-Type", inlineContentType(item.mimeType));
    setImmutableCache(res);
    return sendStoredFile(req, res, albumRootsForOwner(owner, album.id).originals, item.storagePath, owner);
  });

  router.get("/:id/items/:itemId/preview", (req, res) => {
    const found = ownedAlbumItem(req);
    if (!found || !found.item.previewPath) {
      return res.status(404).json({ error: "Not found." });
    }
    const { owner, album, item } = found;
    res.setHeader("Content-Type", "video/mp4");
    setImmutableCache(res);
    return sendStoredFile(req, res, albumRootsForOwner(owner, album.id).thumbs, item.previewPath, owner);
  });

  // Owner uploads into their own album (attributed to the owner, contributorId null).
  router.post(
    "/:id/items",
    quotaPrecheck,
    upload.single("file"),
    storageWrite(async (req, res, next) => {
      try {
        const user = req.user!;
        const album = getAlbumForOwner(String(req.params.id), user.id);
        if (!album) {
          return res.status(404).json({ error: "Album not found." });
        }
        const file = req.file;
        if (!file) {
          return res.status(400).json({ error: "Media file is required." });
        }
        const currentUsage = usageBesidesThisUpload(req, user.id);
        if (currentUsage.usedBytes + file.size > user.quotaBytes) {
          return res.status(413).json({ error: "Storage quota exceeded.", usage: currentUsage });
        }
        const checksum = await payloadChecksum(file.path, mediaUploadKey(file));
        const id = uuid();
        const roots = albumRootsForOwner(user, album.id);
        // Same file already in this album, or a second upload of the same new
        // file racing this one: a retried upload whose response was lost, or the
        // owner picking a photo twice. The guest route and the gallery route
        // both answer with the existing row instead of a twin.
        const result = await ingestWithDedup({
          tempPath: file.path,
          tempKey: mediaUploadKey(file),
          key: libraryKey(user),
          originalName: file.originalname,
          mimeType: file.mimetype,
          id,
          originalsRoot: roots.originals,
          thumbsRoot: roots.thumbs,
          subdir: "",
          checksum,
          findExisting: (c) => albumItemByChecksum(album.id, c),
          insertRow: (ingested) => {
            insertAlbumItemRow({
              id,
              albumId: album.id,
              contributorId: null,
              uploaderName: user.username,
              mediaType: ingested.mediaType,
              originalName: safeDisplayName(file.originalname, `${id}.${ingested.ext}`),
              mimeType: safeMimeType(file.mimetype),
              sizeBytes: file.size,
              checksum,
              takenAt: null,
              width: ingested.width,
              height: ingested.height,
              storagePath: ingested.relativeOriginal,
              thumbnailPath: ingested.relativeThumb,
            });
          },
        });
        if (result.kind === "unsupported") {
          return res.status(415).json({ error: result.error });
        }
        if (result.kind === "duplicate") {
          return res.status(200).json({ item: albumItemResponse(result.existing), duplicate: true });
        }
        result.ingested.startDerivatives?.((derived) => {
          run("UPDATE album_items SET thumbnailPath = ?, previewPath = ? WHERE id = ? AND albumId = ?", [
            derived.relativeThumb,
            derived.relativePreview,
            id,
            album.id,
          ]);
        });
        return res.status(201).json({ item: albumItemResponse(getAlbumItem(id, album.id)!) });
      } catch (error) {
        return next(error);
      } finally {
        if (req.file?.path) await fsp.unlink(req.file.path).catch(() => undefined);
      }
    }),
  );

  return router;
}

function joinExpiresAtFor(open: boolean) {
  if (!open) return new Date(0).toISOString();
  return new Date(Date.now() + albumJoinWindowHours * 60 * 60 * 1000).toISOString();
}

// The owner's album + item for the :id/items/:itemId routes, or null if
// either doesn't exist (or the album isn't theirs).
function ownedAlbumItem(req: Request) {
  const owner = req.user!;
  const album = getAlbumForOwner(String(req.params.id), owner.id);
  const item = album ? getAlbumItem(String(req.params.itemId), album.id) : null;
  if (!album || !item) return null;
  return { owner, album, item };
}
