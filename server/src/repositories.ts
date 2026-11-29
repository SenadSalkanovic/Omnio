import crypto, { randomUUID as uuid } from "node:crypto";
import type { Request } from "express";
import { albumRejectAppealHours, securityEventMaxRows } from "./config.js";
import { all, one, run } from "./db.js";
import type {
  AlbumContributorRow,
  AlbumItemRow,
  AlbumRow,
  DbAppUpdate,
  DbDevice,
  DbDeviceRequest,
  DbSecurityEvent,
  DbUser,
  DriveRow,
  DriveUploadRow,
  MediaRow,
} from "./types.js";

export function generateToken() {
  return crypto.randomBytes(32).toString("base64url");
}

// What generateToken() produces: 32 bytes of base64url, always 43 characters.
// Both lookups below run before anything is authenticated (the rate-limit
// exemption in security.ts is the earliest), so the shape is checked here
// rather than at each call site — a 16 KB header never becomes a query.
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

const APP_UPDATE_ID = "current";

export function getAppUpdate() {
  return one<DbAppUpdate>("SELECT * FROM app_update WHERE id = ?", [APP_UPDATE_ID]);
}

export function setAppUpdate(update: Omit<DbAppUpdate, "id">) {
  run(
    `INSERT INTO app_update (id, versionCode, versionName, notes, fileName, sizeBytes, checksum, storagePath, uploadedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       versionCode = excluded.versionCode, versionName = excluded.versionName, notes = excluded.notes,
       fileName = excluded.fileName, sizeBytes = excluded.sizeBytes, checksum = excluded.checksum,
       storagePath = excluded.storagePath, uploadedAt = excluded.uploadedAt`,
    [
      APP_UPDATE_ID,
      Math.floor(update.versionCode),
      update.versionName,
      update.notes,
      update.fileName,
      Math.floor(update.sizeBytes),
      update.checksum,
      update.storagePath,
      update.uploadedAt,
    ],
  );
}

export function clearAppUpdate() {
  run("DELETE FROM app_update WHERE id = ?", [APP_UPDATE_ID]);
}

export function getUserByUsername(username: string) {
  return one<DbUser>("SELECT * FROM users WHERE username = ?", [username]);
}

export function getUserById(id: string) {
  return one<DbUser>("SELECT * FROM users WHERE id = ?", [id]);
}

export function getAllowedDevice(id: string) {
  return one<DbDevice>("SELECT * FROM allowed_devices WHERE id = ?", [id]);
}

export function getDeviceRequest(id: string) {
  return one<DbDeviceRequest>("SELECT * FROM device_requests WHERE id = ?", [id]);
}

export function getMediaForUser(id: string, userId: string) {
  return one<MediaRow>("SELECT * FROM media_items WHERE id = ? AND userId = ?", [id, userId]);
}

/**
 * The user's copy of a file that is already in the library. Two clients (or one
 * client twice) uploading the same bytes must land on one row, the way shared
 * albums already work — see `albumItemByChecksum`.
 */
export function mediaByChecksum(userId: string, checksum: string) {
  return one<MediaRow>("SELECT * FROM media_items WHERE userId = ? AND checksum = ? ORDER BY uploadedAt LIMIT 1", [
    userId,
    checksum,
  ]);
}

export function getDriveForUser(id: string, userId: string) {
  return one<DriveRow>("SELECT * FROM drive_items WHERE id = ? AND userId = ?", [id, userId]);
}

export function getDriveFolderForUser(id: string, userId: string) {
  return one<DriveRow>("SELECT * FROM drive_items WHERE id = ? AND userId = ? AND isFolder = 1", [id, userId]);
}

export function getDriveUploadForUser(id: string, userId: string) {
  return one<DriveUploadRow>("SELECT * FROM drive_upload_sessions WHERE id = ? AND userId = ?", [id, userId]);
}

// Bytes of uploads that are in flight but have no row yet. Without them two
// concurrent uploads both read the pre-upload usage, both fit, and the pair
// lands well over quota. Process-local on purpose — the server is one process.
// ponytail: single-process counter; move to the DB if the API is ever forked.
const reservedUploadBytes = new Map<string, number>();

// Call before the body streams to disk; the returned release runs when the
// request ends (by then the row exists and counts for real).
export function reserveUploadBytes(userId: string, bytes: number) {
  reservedUploadBytes.set(userId, (reservedUploadBytes.get(userId) || 0) + bytes);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (reservedUploadBytes.get(userId) || 0) - bytes;
    if (left > 0) reservedUploadBytes.set(userId, left);
    else reservedUploadBytes.delete(userId);
  };
}

export function usageForUser(userId: string) {
  const user = getUserById(userId);
  const mediaUsed = one<{ usedBytes: number }>(
    "SELECT COALESCE(SUM(sizeBytes), 0) AS usedBytes FROM media_items WHERE userId = ?",
    [userId],
  );
  const driveUsed = one<{ usedBytes: number }>(
    "SELECT COALESCE(SUM(sizeBytes), 0) AS usedBytes FROM drive_items WHERE userId = ?",
    [userId],
  );
  // Album uploads (including from external contributors) count against the
  // album owner's quota.
  const albumUsed = one<{ usedBytes: number }>(
    `SELECT COALESCE(SUM(ai.sizeBytes), 0) AS usedBytes
       FROM album_items ai JOIN albums a ON a.id = ai.albumId
      WHERE a.ownerUserId = ?`,
    [userId],
  );
  // A chunked drive upload reserves its full declared size the moment its
  // session row exists, not when the last chunk lands. Abandoned sessions are
  // swept by cleanupExpiredDriveUploadSessions before the next session opens.
  const pendingUpload = one<{ usedBytes: number }>(
    "SELECT COALESCE(SUM(sizeBytes), 0) AS usedBytes FROM drive_upload_sessions WHERE userId = ?",
    [userId],
  );
  return {
    usedBytes:
      Number(mediaUsed?.usedBytes || 0) +
      Number(driveUsed?.usedBytes || 0) +
      Number(albumUsed?.usedBytes || 0) +
      Number(pendingUpload?.usedBytes || 0) +
      Number(one<{ bytes: number }>("SELECT COALESCE(SUM(sizeBytes), 0) AS bytes FROM temporary_shares WHERE ownerUserId = ?", [userId])?.bytes || 0) +
      (reservedUploadBytes.get(userId) || 0),
    quotaBytes: Number(user?.quotaBytes || 0),
  };
}

export function publicUser(user: DbUser) {
  return {
    id: user.id,
    username: user.username,
    quotaBytes: Number(user.quotaBytes),
    storageRoot: user.storageRoot || "",
    usedBytes: usageForUser(user.id).usedBytes,
    createdAt: user.createdAt,
  };
}

const MEDIA_ORDER = "ORDER BY COALESCE(takenAt, uploadedAt) DESC, id DESC";

/**
 * Newest-first listing. `limit` 0 returns the whole library (the Android client
 * syncs everything); otherwise it is one keyset page — `before` is a
 * `<timestamp>~<id>` cursor, stable under concurrent uploads and with no OFFSET
 * scan behind it.
 */
export function mediaPage(userId: string, limit: number, before = "") {
  if (!limit) {
    return all<MediaRow>(`SELECT * FROM media_items WHERE userId = ? ${MEDIA_ORDER}`, [userId]);
  }
  const separator = before.lastIndexOf("~");
  if (!before || separator <= 0) {
    return all<MediaRow>(`SELECT * FROM media_items WHERE userId = ? ${MEDIA_ORDER} LIMIT ?`, [userId, limit]);
  }
  const at = before.slice(0, separator);
  return all<MediaRow>(
    `SELECT * FROM media_items
       WHERE userId = ?
         AND (COALESCE(takenAt, uploadedAt) < ?
           OR (COALESCE(takenAt, uploadedAt) = ? AND id < ?))
       ${MEDIA_ORDER} LIMIT ?`,
    [userId, at, at, before.slice(separator + 1), limit],
  );
}

// Item counts per day, newest first: the whole timeline in a few tens of KB, so
// a client can lay out every day it will ever show before it has fetched a
// single item — and its year scrubber knows about 2016 without paging there.
// Days are UTC: SQLite has no timezone database, and a fixed offset sent by the
// client would be wrong for half the year across DST.
export function timelineDays(userId: string) {
  return all<{ day: string; count: number }>(
    `SELECT substr(COALESCE(takenAt, uploadedAt), 1, 10) AS day, COUNT(*) AS count
       FROM media_items WHERE userId = ? GROUP BY day ORDER BY day DESC`,
    [userId],
  );
}

export function mediaResponse(item: MediaRow) {
  return {
    id: item.id,
    userId: item.userId,
    mediaType: item.mediaType,
    originalName: item.originalName,
    mimeType: item.mimeType,
    sizeBytes: Number(item.sizeBytes),
    checksum: item.checksum,
    takenAt: item.takenAt,
    uploadedAt: item.uploadedAt,
    width: item.width === null ? null : Number(item.width),
    height: item.height === null ? null : Number(item.height),
    favorite: Boolean(item.favorite),
    thumbUrl: item.thumbnailPath ? `/api/media/${item.id}/thumb` : null,
    previewUrl: item.previewPath ? `/api/media/${item.id}/preview` : null,
    fileUrl: `/api/media/${item.id}/file`,
  };
}

export function driveResponse(item: DriveRow) {
  return {
    id: item.id,
    userId: item.userId,
    parentId: item.parentId || null,
    isFolder: Boolean(item.isFolder),
    originalName: item.originalName,
    mimeType: item.mimeType,
    sizeBytes: Number(item.sizeBytes),
    checksum: item.checksum,
    uploadedAt: item.uploadedAt,
    fileUrl: Boolean(item.isFolder) ? null : `/api/drive/${item.id}/file`,
  };
}

export function drivePathForUser(parentId: string | null, userId: string) {
  const pathItems: DriveRow[] = [];
  let current = parentId ? getDriveFolderForUser(parentId, userId) : null;
  const seen = new Set<string>();
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    pathItems.unshift(current);
    current = current.parentId ? getDriveFolderForUser(current.parentId, userId) : null;
  }
  return pathItems;
}

export function optionalDriveParentId(value: unknown) {
  const raw = String(value || "").trim();
  if (!raw || raw === "null" || raw === "root") return null;
  return raw;
}

export function recordSecurityEvent(kind: string, req: Request, detail = "") {
  const ipAddress = cleanEventText(req.ip || req.socket.remoteAddress || "unknown", 64) || "unknown";
  const deviceId = cleanEventText(req.header("x-device-id"), 128);
  const userAgent = cleanEventText(req.header("user-agent"), 200);
  const path = cleanEventText(req.originalUrl || req.path, 200);
  const now = new Date().toISOString();
  const existing = one<DbSecurityEvent>(
    "SELECT * FROM security_events WHERE kind = ? AND ipAddress = ? AND deviceId = ?",
    [kind, ipAddress, deviceId],
  );
  if (existing) {
    run(
      `UPDATE security_events
       SET path = ?, userAgent = ?, detail = ?, attemptCount = attemptCount + 1, lastSeenAt = ?
       WHERE id = ?`,
      [path, userAgent, cleanEventText(detail, 200), now, existing.id],
    );
    return;
  }
  const total = one<{ count: number }>("SELECT COUNT(*) AS count FROM security_events");
  if (Number(total?.count || 0) >= securityEventMaxRows) {
    run(
      `DELETE FROM security_events WHERE id IN (
        SELECT id FROM security_events ORDER BY lastSeenAt ASC LIMIT 1
      )`,
    );
  }
  run(
    `INSERT INTO security_events (
      id, kind, ipAddress, path, userAgent, deviceId, detail, attemptCount, createdAt, lastSeenAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [uuid(), kind, ipAddress, path, userAgent, deviceId, cleanEventText(detail, 200), now, now],
  );
}

export function listSecurityEvents(limit = 200) {
  return all<DbSecurityEvent>("SELECT * FROM security_events ORDER BY lastSeenAt DESC LIMIT ?", [
    Math.max(1, Math.floor(limit)),
  ]);
}

export function clearSecurityEvents() {
  run("DELETE FROM security_events");
}

function cleanEventText(value: unknown, maxLength: number) {
  return String(value || "")
    .replace(/[\0\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

/* ---------- Shared albums ---------- */

export function getAlbumById(id: string) {
  return one<AlbumRow>("SELECT * FROM albums WHERE id = ?", [id]);
}

export function getAlbumForOwner(id: string, ownerUserId: string) {
  return one<AlbumRow>("SELECT * FROM albums WHERE id = ? AND ownerUserId = ?", [id, ownerUserId]);
}

export function getAlbumByShareToken(shareToken: string) {
  if (!TOKEN_SHAPE.test(shareToken)) return null;
  return one<AlbumRow>("SELECT * FROM albums WHERE shareToken = ?", [shareToken]);
}

export function listAlbumsForOwner(ownerUserId: string) {
  return all<AlbumRow>("SELECT * FROM albums WHERE ownerUserId = ? ORDER BY createdAt DESC", [ownerUserId]);
}

export function albumItemCount(albumId: string) {
  return Number(
    one<{ count: number }>("SELECT COUNT(*) AS count FROM album_items WHERE albumId = ?", [albumId])?.count || 0,
  );
}

export function albumPendingCount(albumId: string) {
  return Number(
    one<{ count: number }>(
      "SELECT COUNT(*) AS count FROM album_contributors WHERE albumId = ? AND status = 'pending'",
      [albumId],
    )?.count || 0,
  );
}

export function albumContributorCount(albumId: string) {
  return Number(
    one<{ count: number }>(
      "SELECT COUNT(*) AS count FROM album_contributors WHERE albumId = ? AND status IN ('pending', 'approved')",
      [albumId],
    )?.count || 0,
  );
}

// A rejected row is the album's IP ban list: it outlives the appeal window on
// purpose, so the same address can never rejoin this album.
export function albumIpBanned(albumId: string, ipAddress: string) {
  if (!ipAddress) return false;
  return !!one<{ id: string }>(
    "SELECT id FROM album_contributors WHERE albumId = ? AND status = 'rejected' AND ipAddress = ?",
    [albumId, ipAddress],
  );
}

export function getContributorByToken(token: string) {
  if (!TOKEN_SHAPE.test(token)) return null;
  return one<AlbumContributorRow>("SELECT * FROM album_contributors WHERE token = ?", [token]);
}

export function getContributorForAlbum(id: string, albumId: string) {
  return one<AlbumContributorRow>("SELECT * FROM album_contributors WHERE id = ? AND albumId = ?", [id, albumId]);
}

export function getContributorById(id: string) {
  return one<AlbumContributorRow>("SELECT * FROM album_contributors WHERE id = ?", [id]);
}

// Owner-facing list. Rejected rows stay for the appeal window so the owner can
// still approve them, then drop out of sight — the row itself stays as the ban.
export function listContributors(albumId: string) {
  const appealCutoff = new Date(Date.now() - albumRejectAppealHours * 60 * 60 * 1000).toISOString();
  return all<AlbumContributorRow>(
    `SELECT * FROM album_contributors
     WHERE albumId = ? AND (status != 'rejected' OR COALESCE(decidedAt, createdAt) > ?)
     ORDER BY createdAt DESC`,
    [albumId, appealCutoff],
  );
}

export function listPendingContributors() {
  return all<AlbumContributorRow>("SELECT * FROM album_contributors WHERE status = 'pending' ORDER BY createdAt DESC");
}

export function setContributorStatus(id: string, status: "approved" | "revoked" | "pending" | "rejected") {
  run("UPDATE album_contributors SET status = ?, decidedAt = ? WHERE id = ?", [status, new Date().toISOString(), id]);
}

// Revoking drops the contributor entirely so the owner's list stays clean
// (their token dies too). Their already-uploaded items keep their uploaderName
// and stay in the album. Rejecting keeps the row instead — see albumIpBanned.
export function deleteContributor(id: string) {
  run("DELETE FROM album_contributors WHERE id = ?", [id]);
}

const ALBUM_ITEM_ORDER = "ORDER BY COALESCE(takenAt, uploadedAt) DESC, id DESC";

/**
 * Newest-first listing for one album, same shape as `mediaPage`. `limit` 0
 * returns the whole album (what every caller did before this paged); otherwise
 * it is one keyset page behind the same `<timestamp>~<id>` cursor.
 */
export function listAlbumItems(albumId: string, limit = 0, before = "") {
  if (!limit) {
    return all<AlbumItemRow>(`SELECT * FROM album_items WHERE albumId = ? ${ALBUM_ITEM_ORDER}`, [albumId]);
  }
  const separator = before.lastIndexOf("~");
  if (!before || separator <= 0) {
    return all<AlbumItemRow>(`SELECT * FROM album_items WHERE albumId = ? ${ALBUM_ITEM_ORDER} LIMIT ?`, [
      albumId,
      limit,
    ]);
  }
  const at = before.slice(0, separator);
  return all<AlbumItemRow>(
    `SELECT * FROM album_items
       WHERE albumId = ?
         AND (COALESCE(takenAt, uploadedAt) < ?
           OR (COALESCE(takenAt, uploadedAt) = ? AND id < ?))
       ${ALBUM_ITEM_ORDER} LIMIT ?`,
    [albumId, at, at, before.slice(separator + 1), limit],
  );
}

// One row per day for one album — the album page can lay out every day it will
// show before fetching a single item, exactly like the gallery timeline. Days
// are UTC for the same reason as there.
export function albumTimelineDays(albumId: string) {
  return all<{ day: string; count: number }>(
    `SELECT substr(COALESCE(takenAt, uploadedAt), 1, 10) AS day, COUNT(*) AS count
       FROM album_items WHERE albumId = ? GROUP BY day ORDER BY day DESC`,
    [albumId],
  );
}

export function getAlbumItem(id: string, albumId: string) {
  return one<AlbumItemRow>("SELECT * FROM album_items WHERE id = ? AND albumId = ?", [id, albumId]);
}

export function albumItemByChecksum(albumId: string, checksum: string) {
  return one<AlbumItemRow>("SELECT * FROM album_items WHERE albumId = ? AND checksum = ?", [albumId, checksum]);
}

export function albumResponse(album: AlbumRow) {
  return {
    id: album.id,
    name: album.name,
    createdAt: album.createdAt,
    joinExpiresAt: album.joinExpiresAt,
    joinOpen: Date.now() < Date.parse(album.joinExpiresAt),
    shareToken: album.shareToken,
    // Client prepends its own origin: `${location.origin}${sharePath}`.
    sharePath: `/a#${album.shareToken}`,
    itemCount: albumItemCount(album.id),
    pendingCount: albumPendingCount(album.id),
    contributorCount: albumContributorCount(album.id),
  };
}

export function contributorResponse(c: AlbumContributorRow) {
  return {
    id: c.id,
    name: c.name,
    status: c.status,
    createdAt: c.createdAt,
    decidedAt: c.decidedAt,
    ipAddress: c.ipAddress,
    deviceInfo: c.deviceInfo,
  };
}

export function insertAlbumItemRow(row: {
  id: string;
  albumId: string;
  contributorId: string | null;
  uploaderName: string;
  mediaType: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  checksum: string;
  takenAt: string | null;
  width: number | null;
  height: number | null;
  storagePath: string;
  thumbnailPath: string;
  previewPath?: string;
}) {
  run(
    `INSERT INTO album_items (
      id, albumId, contributorId, uploaderName, mediaType, originalName, mimeType,
      sizeBytes, checksum, takenAt, uploadedAt, width, height, storagePath, thumbnailPath, previewPath
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      row.id,
      row.albumId,
      row.contributorId,
      row.uploaderName,
      row.mediaType,
      row.originalName,
      row.mimeType,
      row.sizeBytes,
      row.checksum,
      row.takenAt,
      new Date().toISOString(),
      row.width,
      row.height,
      row.storagePath,
      row.thumbnailPath,
      row.previewPath || "",
    ],
  );
}

export function createAlbumContributor(row: {
  albumId: string;
  name: string;
  token: string;
  ipAddress: string;
  deviceInfo: string;
}) {
  const id = uuid();
  run(
    `INSERT INTO album_contributors (id, albumId, name, token, status, ipAddress, deviceInfo, createdAt)
     VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
    [id, row.albumId, row.name, row.token, row.ipAddress, row.deviceInfo, new Date().toISOString()],
  );
  return id;
}

export function albumItemResponse(item: AlbumItemRow) {
  return {
    id: item.id,
    albumId: item.albumId,
    uploaderName: item.uploaderName,
    mediaType: item.mediaType,
    originalName: item.originalName,
    mimeType: item.mimeType,
    sizeBytes: Number(item.sizeBytes),
    takenAt: item.takenAt,
    uploadedAt: item.uploadedAt,
    width: item.width === null ? null : Number(item.width),
    height: item.height === null ? null : Number(item.height),
    thumbUrl: item.thumbnailPath ? `/api/share/items/${item.id}/thumb` : null,
    previewUrl: item.previewPath ? `/api/share/items/${item.id}/preview` : null,
    fileUrl: `/api/share/items/${item.id}/file`,
  };
}
