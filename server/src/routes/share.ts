import { mediaUploadKey } from "../mediaUploadStorage.js";
import { payloadChecksum } from "../payloadWrites.js";
import { libraryKey } from "../libraryKeys.js";
import { storageWrite } from "../storageWrites.js";
import fsp from "node:fs/promises";
import type { Request } from "express";
import { Router, type RequestHandler } from "express";
import { randomUUID as uuid } from "node:crypto";
import {
  albumJoinMaxPerIpWindow,
  albumMaxContributorsPerAlbum,
  albumMaxPendingPerAlbum,
  apiRateLimitWindowMs,
} from "../config.js";
import { consumeRateSlot, rateLimitKey, type RateBucket } from "../auth.js";
import { requireContributor } from "../albumAuth.js";
import { run } from "../db.js";
import { ingestWithDedup } from "../mediaIngest.js";
import {
  albumContributorCount,
  albumIpBanned,
  albumItemByChecksum,
  albumItemResponse,
  albumPendingCount,
  createAlbumContributor,
  generateToken,
  getAlbumById,
  getAlbumByShareToken,
  getAlbumItem,
  getContributorByToken,
  getUserById,
  insertAlbumItemRow,
  listAlbumItems,
  recordSecurityEvent,
  usageForUser,
} from "../repositories.js";
import { quotaPrecheck, usageBesidesThisUpload } from "../security.js";
import {
  albumRootsForOwner,
  inlineContentType,
  safeDisplayName,
  safeFilename,
  safeMimeType,
  sendStoredFile,
  setImmutableCache,
} from "../storage.js";

export function createShareRouter(upload: { single(fieldName: string): RequestHandler }) {
  const router = Router();

  // Preview / status for either token type. Never leaks media to a
  // non-approved caller.
  // The client holds one opaque token (from the link) and doesn't know its
  // type, so it sends the same value in both headers. Try contributor first,
  // then fall through to share.
  router.get("/album", (req, res) => {
    const albumToken = String(req.header("x-album-token") || "").trim();
    if (albumToken) {
      const contributor = getContributorByToken(albumToken);
      const album = contributor ? getAlbumById(contributor.albumId) : null;
      if (contributor && album) {
        return res.json({
          role: "contributor",
          status: contributor.status,
          name: album.name,
          yourName: contributor.name,
          joinOpen: Date.now() < Date.parse(album.joinExpiresAt),
        });
      }
    }
    const shareToken = String(req.header("x-share-token") || "").trim();
    const album = shareToken ? getAlbumByShareToken(shareToken) : null;
    if (!album) {
      return res.status(404).json({ error: "Album not found." });
    }
    return res.json({
      role: "share",
      status: "none",
      name: album.name,
      joinOpen: Date.now() < Date.parse(album.joinExpiresAt),
    });
  });

  router.post(
    "/join",
    storageWrite((req, res) => {
      const shareToken = String(req.header("x-share-token") || "").trim();
      const album = shareToken ? getAlbumByShareToken(shareToken) : null;
      if (!album) {
        return res.status(404).json({ error: "Album not found." });
      }
      if (Date.now() >= Date.parse(album.joinExpiresAt)) {
        return res.status(403).json({ error: "This album is no longer accepting new people." });
      }
      if (albumIpBanned(album.id, cleanIp(req))) {
        recordSecurityEvent("album-join-banned", req, "Join attempt from an address the owner rejected.");
        return res.status(403).json({ error: "This album is no longer accepting new people." });
      }
      if (!consumeJoinSlot(req)) {
        recordSecurityEvent("album-join-flood", req, "Too many album join requests from one address.");
        return res.status(429).json({ error: "Too many requests. Try again later." });
      }
      if (albumPendingCount(album.id) >= albumMaxPendingPerAlbum) {
        return res.status(429).json({ error: "This album has too many pending requests. Try again later." });
      }
      if (albumContributorCount(album.id) >= albumMaxContributorsPerAlbum) {
        return res.status(429).json({ error: "This album is full." });
      }
      const name = safeDisplayName(req.body?.name, "Guest");
      const token = generateToken();
      const clientDevice = safeDisplayName(req.body?.device, "");
      const deviceInfo = (clientDevice || safeDisplayName(req.header("user-agent"), "Unknown device")).slice(0, 180);
      createAlbumContributor({
        albumId: album.id,
        name,
        token,
        ipAddress: cleanIp(req),
        deviceInfo,
      });
      return res.status(201).json({ albumToken: token, status: "pending", name });
    }),
  );

  // Paged the same way as the owner's /api/albums/:id — no ?limit is still the
  // whole album, so the existing guest page keeps working unchanged.
  router.get("/items", requireContributor, (req, res) => {
    const limit = Math.min(Math.max(Math.floor(Number(req.query.limit)) || 0, 0), 1000);
    const rows = listAlbumItems(req.album!.id, limit, String(req.query.before || ""));
    const last = rows[rows.length - 1];
    return res.json({
      items: rows.map(albumItemResponse),
      nextCursor: limit && rows.length === limit ? `${last.takenAt || last.uploadedAt}~${last.id}` : null,
    });
  });

  router.get("/items/:id/thumb", requireContributor, (req, res) => {
    const found = contributorItemAndOwner(req);
    if (!found || !found.item.thumbnailPath) {
      return res.status(404).json({ error: "No thumbnail." });
    }
    const { item, owner } = found;
    res.setHeader("Content-Type", "image/webp");
    setImmutableCache(res);
    return sendStoredFile(req, res, albumRootsForOwner(owner, req.album!.id).thumbs, item.thumbnailPath, owner);
  });

  router.get("/items/:id/file", requireContributor, (req, res) => {
    const found = contributorItemAndOwner(req);
    if (!found) {
      return res.status(404).json({ error: "Item not found." });
    }
    const { item, owner } = found;
    res.setHeader("Content-Disposition", `inline; filename="${safeFilename(item.originalName)}"`);
    res.setHeader("Content-Type", inlineContentType(item.mimeType));
    setImmutableCache(res);
    return sendStoredFile(req, res, albumRootsForOwner(owner, req.album!.id).originals, item.storagePath, owner);
  });

  router.get("/items/:id/preview", requireContributor, (req, res) => {
    const found = contributorItemAndOwner(req);
    if (!found || !found.item.previewPath) {
      return res.status(404).json({ error: "No preview." });
    }
    const { item, owner } = found;
    res.setHeader("Content-Type", "video/mp4");
    setImmutableCache(res);
    return sendStoredFile(req, res, albumRootsForOwner(owner, req.album!.id).thumbs, item.previewPath, owner);
  });

  router.post(
    "/items",
    requireContributor,
    quotaPrecheck,
    upload.single("file"),
    storageWrite(async (req, res, next) => {
      try {
        const album = req.album!;
        const contributor = req.contributor!;
        const owner = getUserById(album.ownerUserId);
        if (!owner) {
          return res.status(404).json({ error: "Album not found." });
        }
        const file = req.file;
        if (!file) {
          return res.status(400).json({ error: "Media file is required." });
        }
        const currentUsage = usageBesidesThisUpload(req, owner.id);
        if (currentUsage.usedBytes + file.size > owner.quotaBytes) {
          return res.status(413).json({ error: "This album is out of storage." });
        }
        const checksum = await payloadChecksum(file.path, mediaUploadKey(file));
        const id = uuid();
        const roots = albumRootsForOwner(owner, album.id);
        // Re-uploading the same file (a resumed bulk upload, or the guest page's
        // several upload workers racing each other) is a no-op instead of a
        // duplicate — the temp file is cleaned in finally.
        const result = await ingestWithDedup({
          tempPath: file.path,
          tempKey: mediaUploadKey(file),
          key: libraryKey(owner),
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
              contributorId: contributor.id,
              uploaderName: contributor.name,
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

/* ---------- join rate limiting (per IP window) ---------- */

const joinBuckets = new Map<string, RateBucket>();

// The limiter counts a whole IPv6 /64 as one client; cleanIp stays the exact
// address, because that is what the owner sees and what the per-album ban
// matches on.
function consumeJoinSlot(req: Request) {
  return consumeRateSlot(joinBuckets, rateLimitKey(req), apiRateLimitWindowMs, albumJoinMaxPerIpWindow).allowed;
}

function cleanIp(req: Request) {
  return String(req.ip || req.socket.remoteAddress || "unknown").slice(0, 64);
}

// The item + its album's owner for the contributor file routes, or null if
// either is missing (owner deleted, or the item doesn't exist in this album).
function contributorItemAndOwner(req: Request) {
  const item = getAlbumItem(String(req.params.id), req.album!.id);
  const owner = item ? getUserById(req.album!.ownerUserId) : null;
  if (!item || !owner) return null;
  return { item, owner };
}
