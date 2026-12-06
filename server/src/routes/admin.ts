import { cancelFileMigration, migrationStatus, startFileMigration } from "../libraryMigration.js";
import { encryptionSettings, isEncryptionMode, LibraryLockedError, libraryKey } from "../libraryKeys.js";
import { checkedRecoveryKey, setupRecoveryKey } from "../recoveryKeySetup.js";
import { revokeUserTemporaryShares } from "../temporaryShares.js";
import { StorageBusyError, storageWrite, beginStorageMigration } from "../storageWrites.js";
import { deleteDriveUploadSession } from "../uploadLimiter.js";
import bcrypt from "bcryptjs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Router, type RequestHandler } from "express";
import { randomUUID as uuid } from "node:crypto";
import { adminPassword, adminUsername, appUpdateRoot, defaultQuotaBytes } from "../config.js";
import {
  isValidDeviceId,
  localOnly,
  loginRateLimit,
  requireAdmin,
  signAdminToken,
  timingSafeEqualStrings,
} from "../auth.js";
import { all, durableTransaction, run } from "../db.js";
import {
  clearAppUpdate,
  clearSecurityEvents,
  contributorResponse,
  getAllowedDevice,
  getAlbumById,
  getAppUpdate,
  getContributorById,
  getDeviceRequest,
  getUserById,
  getUserByUsername,
  listPendingContributors,
  listSecurityEvents,
  publicUser,
  recordSecurityEvent,
  setAppUpdate,
  setContributorStatus,
} from "../repositories.js";
import {
  StorageRootError,
  albumRootsForOwner,
  driveVideoPreviewPath,
  ensureUserStorageDirectories,
  hashFile,
  moveUserStoredFiles,
  normalizeUserStorageRoot,
  renameOrCopyFile,
  storageRootsForUser,
  unlinkStoredFile,
} from "../storage.js";
import type { AlbumRow, DbDevice, DbDeviceRequest, DbUser, DriveRow, DriveUploadRow, MediaRow } from "../types.js";

export function createAdminRouter(apkUpload: { single(fieldName: string): RequestHandler }) {
  const router = Router();

  router.get("/metrics", localOnly, requireAdmin, (_req, res) => res.json(readProcessMetrics()));

  router.get("/app-update", localOnly, requireAdmin, (_req, res) => {
    const update = getAppUpdate();
    return res.json({ update: update ? publicAppUpdate(update) : null });
  });

  router.post("/app-update", localOnly, requireAdmin, apkUpload.single("apk"), async (req, res, next) => {
    try {
      const file = req.file;
      if (!file) {
        return res.status(400).json({ error: "APK file is required." });
      }
      const versionCode = Number(req.body?.versionCode);
      const versionName = String(req.body?.versionName || "")
        .trim()
        .slice(0, 64);
      const notes = String(req.body?.notes || "")
        .trim()
        .slice(0, 2000);
      if (!Number.isInteger(versionCode) || versionCode <= 0) {
        return res.status(400).json({ error: "A positive integer versionCode is required." });
      }
      if (!versionName) {
        return res.status(400).json({ error: "versionName is required." });
      }
      // APKs are ZIP archives — reject anything that isn't one before storing it.
      const header = await readFirstBytes(file.path, 4);
      if (!(header[0] === 0x50 && header[1] === 0x4b && header[2] === 0x03 && header[3] === 0x04)) {
        return res.status(400).json({ error: "File is not a valid APK." });
      }
      const checksum = await hashFile(file.path);
      const fileName = `gallery-${versionCode}.apk`;
      const storagePath = fileName;
      const finalPath = path.join(appUpdateRoot, storagePath);
      await fsp.mkdir(appUpdateRoot, { recursive: true });
      const previous = getAppUpdate();
      await renameOrCopyFile(file.path, finalPath);
      setAppUpdate({
        versionCode,
        versionName,
        notes,
        fileName,
        sizeBytes: file.size,
        checksum,
        storagePath,
        uploadedAt: new Date().toISOString(),
      });
      // Drop the superseded APK unless it happens to share this file name.
      if (previous && previous.storagePath !== storagePath) {
        await fsp.unlink(path.join(appUpdateRoot, previous.storagePath)).catch(() => undefined);
      }
      return res.status(201).json({ update: publicAppUpdate(getAppUpdate()!) });
    } catch (error) {
      return next(error);
    } finally {
      if (req.file?.path) await fsp.unlink(req.file.path).catch(() => undefined);
    }
  });

  router.delete("/app-update", localOnly, requireAdmin, async (_req, res) => {
    const update = getAppUpdate();
    if (update) {
      await fsp.unlink(path.join(appUpdateRoot, update.storagePath)).catch(() => undefined);
      clearAppUpdate();
    }
    return res.json({ ok: true });
  });

  router.get("/album-requests", localOnly, requireAdmin, (_req, res) => {
    const requests = listPendingContributors().map((c) => {
      const album = getAlbumById(c.albumId);
      const owner = album ? getUserById(album.ownerUserId) : null;
      return {
        ...contributorResponse(c),
        albumId: c.albumId,
        albumName: album?.name || "?",
        owner: owner?.username || "?",
      };
    });
    return res.json({ requests });
  });

  router.post("/album-contributors/:cid/:action", localOnly, requireAdmin, (req, res) => {
    const contributor = getContributorById(String(req.params.cid));
    if (!contributor) {
      return res.status(404).json({ error: "Contributor not found." });
    }
    const action = String(req.params.action);
    if (action === "approve") {
      setContributorStatus(contributor.id, "approved");
    } else if (action === "reject" || action === "revoke") {
      setContributorStatus(contributor.id, "revoked");
    } else {
      return res.status(400).json({ error: "Unknown action." });
    }
    return res.json({ contributor: contributorResponse(getContributorById(contributor.id)!) });
  });

  router.post("/auth/login", localOnly, loginRateLimit, async (req, res) => {
    const username = String(req.body?.username || "");
    const password = String(req.body?.password || "");
    const usernameOk = timingSafeEqualStrings(username, adminUsername);
    const passwordOk = timingSafeEqualStrings(password, adminPassword);
    if (!usernameOk || !passwordOk) {
      recordSecurityEvent("admin-login-failed", req, "Wrong admin username or password.");
      return res.status(401).json({ error: "Invalid admin credentials." });
    }
    return res.json({ token: signAdminToken() });
  });

  router.get("/security-events", localOnly, requireAdmin, (_req, res) => {
    return res.json({ events: listSecurityEvents() });
  });

  router.delete("/security-events", localOnly, requireAdmin, (_req, res) => {
    clearSecurityEvents();
    return res.json({ ok: true });
  });

  router.get("/file-encryption/key", localOnly, requireAdmin, (_req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      checkedRecoveryKey();
      return res.json({ installed: true });
    } catch (error) {
      if (error instanceof LibraryLockedError) return res.json({ installed: false });
      throw error;
    }
  });

  router.post("/file-encryption/key", localOnly, requireAdmin, async (req, res) => {
    try {
      await setupRecoveryKey(req.body?.key);
    } catch (error) {
      if (error instanceof StorageBusyError) return res.status(409).json({ error: error.message });
      throw error;
    }
    return res.status(201).json({ installed: true });
  });

  router.get("/file-encryption/key/export", localOnly, requireAdmin, (_req, res) => {
    res.set("Cache-Control", "no-store");
    res.attachment("omnio-file-recovery-key.txt");
    return res.send(checkedRecoveryKey().toString("hex") + "\n");
  });

  router.post("/users/:id/file-encryption", localOnly, requireAdmin, (req, res) => {
    const user = getUserById(String(req.params.id));
    if (!user) return res.sendStatus(404);
    const mode = req.body?.mode;
    if (!isEncryptionMode(mode)) return res.status(400).json({ error: "Select a valid encryption mode." });
    if (mode === "secure" && req.body?.recoverySaved !== true)
      return res.status(400).json({ error: "Keep an offline copy of the recovery key first." });
    try {
      if (mode === "secure") checkedRecoveryKey();
      const started = startFileMigration(user, mode, req.body?.backupVerified === true);
      return res.status(started ? 202 : 200).json({ migration: migrationStatus(user.id) });
    } catch (error) {
      if (error instanceof StorageBusyError) return res.status(409).json({ error: error.message });
      throw error;
    }
  });

  router.delete("/users/:id/file-encryption", localOnly, requireAdmin, async (req, res) => {
    const user = getUserById(String(req.params.id));
    if (!user) return res.sendStatus(404);
    try {
      await cancelFileMigration(user);
      return res.json({ ok: true });
    } catch (error) {
      if (error instanceof StorageBusyError) return res.status(409).json({ error: error.message });
      throw error;
    }
  });

  router.get("/users", localOnly, requireAdmin, (_req, res) => {
    const users = all<DbUser>("SELECT * FROM users ORDER BY createdAt DESC");
    return res.json({ users: users.map(adminUser) });
  });

  router.get("/devices", localOnly, requireAdmin, (_req, res) => {
    const devices = all<DbDevice>("SELECT * FROM allowed_devices ORDER BY createdAt DESC");
    return res.json({ devices });
  });

  router.get("/device-requests", localOnly, requireAdmin, (_req, res) => {
    const requests = all<DbDeviceRequest>("SELECT * FROM device_requests ORDER BY lastSeenAt DESC");
    return res.json({ requests });
  });

  router.post("/devices", localOnly, requireAdmin, (req, res) => {
    const id = String(req.body?.id || "").trim();
    const label = String(req.body?.label || "").trim() || "Allowed device";
    if (!isValidDeviceId(id)) {
      return res.status(400).json({ error: "Valid device ID is required." });
    }
    if (getAllowedDevice(id)) {
      return res.status(409).json({ error: "Device is already allowed." });
    }
    run("INSERT INTO allowed_devices (id, label, createdAt) VALUES (?, ?, ?)", [id, label, new Date().toISOString()]);
    return res.status(201).json({ device: getAllowedDevice(id) });
  });

  router.post("/device-requests/:id/approve", localOnly, requireAdmin, (req, res) => {
    const id = String(req.params.id || "").trim();
    const request = getDeviceRequest(id);
    if (!request) {
      return res.status(404).json({ error: "Device request not found." });
    }
    const label = String(req.body?.label || request.label || "Allowed device").trim() || "Allowed device";
    if (!getAllowedDevice(id)) {
      run("INSERT INTO allowed_devices (id, label, createdAt) VALUES (?, ?, ?)", [id, label, new Date().toISOString()]);
    }
    run("DELETE FROM device_requests WHERE id = ?", [id]);
    return res.status(201).json({ device: getAllowedDevice(id) });
  });

  router.delete("/device-requests/:id", localOnly, requireAdmin, (req, res) => {
    const id = String(req.params.id || "").trim();
    run("DELETE FROM device_requests WHERE id = ?", [id]);
    return res.json({ ok: true });
  });

  router.delete("/devices/:id", localOnly, requireAdmin, (req, res) => {
    const id = String(req.params.id || "").trim();
    run("DELETE FROM allowed_devices WHERE id = ?", [id]);
    return res.json({ ok: true });
  });

  router.post("/users", localOnly, requireAdmin, async (req, res) => {
    const username = String(req.body?.username || "").trim();
    const password = String(req.body?.password || "");
    const quotaBytes = Number(req.body?.quotaBytes || defaultQuotaBytes);
    const parsedStorageRoot = parseStorageRoot(req.body?.storageRoot);
    if (!parsedStorageRoot.ok) {
      return res.status(400).json({ error: parsedStorageRoot.error });
    }
    const storageRoot = parsedStorageRoot.storageRoot;
    if (!username || !password) {
      return res.status(400).json({ error: "Username and password are required." });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: "Temporary password must contain at least 8 characters." });
    }
    if (bcrypt.truncates(password)) {
      return res.status(400).json({ error: "Temporary password must not exceed 72 UTF-8 bytes." });
    }
    if (!Number.isFinite(quotaBytes) || quotaBytes <= 0) {
      return res.status(400).json({ error: "Quota must be positive." });
    }
    if (getUserByUsername(username)) {
      return res.status(409).json({ error: "Username already exists." });
    }

    const mode = req.body?.fileEncryption ?? "none";
    if (!isEncryptionMode(mode)) return res.status(400).json({ error: "Select a valid encryption mode." });
    if (mode === "secure" && req.body?.recoverySaved !== true)
      return res.status(400).json({ error: "Keep an offline copy of the recovery key first." });
    const id = uuid();
    if (mode === "secure") checkedRecoveryKey();
    const settings = encryptionSettings({ username }, mode);
    if (storageRoot) {
      await ensureUserStorageDirectories(storageRoot);
    }
    const passwordHash = await bcrypt.hash(password, 12);
    durableTransaction(() =>
      run(
        `INSERT INTO users (id, username, passwordHash, mustChangePassword, quotaBytes, storageRoot, createdAt,
        fileEncryption, fileKeyInput, fileGeneration) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          username,
          passwordHash,
          Math.floor(quotaBytes),
          storageRoot,
          new Date().toISOString(),
          settings.fileEncryption,
          settings.fileKeyInput,
          mode === "none" ? null : uuid(),
        ],
      ),
    );
    return res.status(201).json({ user: adminUser(getUserById(id)!) });
  });

  router.patch("/users/:id", localOnly, requireAdmin, async (req, res) => {
    const id = String(req.params.id);
    const user = getUserById(id);
    if (!user) {
      return res.status(404).json({ error: "User not found." });
    }

    if (req.body?.password) {
      const password = String(req.body.password);
      if (password.length < 8) {
        return res.status(400).json({ error: "Temporary password must contain at least 8 characters." });
      }
      if (bcrypt.truncates(password)) {
        return res.status(400).json({ error: "Temporary password must not exceed 72 UTF-8 bytes." });
      }
      // Bumping tokenVersion revokes every previously issued token for this user.
      run("UPDATE users SET passwordHash = ?, mustChangePassword = 1, tokenVersion = tokenVersion + 1 WHERE id = ?", [
        await bcrypt.hash(password, 12),
        user.id,
      ]);
    }
    if (req.body?.quotaBytes !== undefined) {
      const quotaBytes = Number(req.body.quotaBytes);
      if (!Number.isFinite(quotaBytes) || quotaBytes <= 0) {
        return res.status(400).json({ error: "Quota must be positive." });
      }
      run("UPDATE users SET quotaBytes = ? WHERE id = ?", [Math.floor(quotaBytes), user.id]);
    }
    if (req.body?.storageRoot !== undefined) {
      const parsedStorageRoot = parseStorageRoot(req.body.storageRoot);
      if (!parsedStorageRoot.ok) {
        return res.status(400).json({ error: parsedStorageRoot.error });
      }
      const storageRoot = parsedStorageRoot.storageRoot;
      if ((storageRoot || "") !== (user.storageRoot || "")) {
        if (migrationStatus(user.id))
          return res.status(409).json({ error: "Finish the file encryption migration first." });
        libraryKey(user);
        if (
          user.fileEncryption !== "none" &&
          all("SELECT id FROM drive_upload_sessions WHERE userId = ?", [user.id]).length
        )
          return res.status(409).json({ error: "Finish or cancel Drive uploads first." });
        const currentUser = getUserById(user.id)!;
        try {
          await moveUserStoredFiles(currentUser, { ...currentUser, storageRoot });
        } catch (error) {
          if (error instanceof StorageBusyError) return res.status(409).json({ error: error.message });
          throw error;
        }
      }
    }

    return res.json({ user: adminUser(getUserById(user.id)!) });
  });

  router.delete(
    "/users/:id",
    localOnly,
    requireAdmin,
    storageWrite(async (req, res) => {
      const id = String(req.params.id);
      const user = getUserById(id);
      if (!user) {
        return res.status(404).json({ error: "User not found." });
      }
      if (migrationStatus(user.id))
        return res.status(409).json({ error: "Finish the file encryption migration first." });
      libraryKey(user);
      await revokeUserTemporaryShares(user.id);
      const media = all<MediaRow>("SELECT * FROM media_items WHERE userId = ?", [user.id]);
      const drive = all<DriveRow>("SELECT * FROM drive_items WHERE userId = ?", [user.id]);
      const albums = all<AlbumRow>("SELECT * FROM albums WHERE ownerUserId = ?", [user.id]);
      const roots = storageRootsForUser(user);
      for (const session of all<DriveUploadRow>("SELECT * FROM drive_upload_sessions WHERE userId = ?", [user.id])) {
        await deleteDriveUploadSession(session, user);
      }
      await Promise.all(
        media
          .flatMap((item) => [
            unlinkStoredFile(roots.originals, item.storagePath),
            unlinkStoredFile(roots.thumbs, item.thumbnailPath),
            unlinkStoredFile(roots.thumbs, item.previewPath),
          ])
          .concat(
            drive
              .filter((item) => !Boolean(item.isFolder))
              .flatMap((item) => [
                unlinkStoredFile(roots.drive, item.storagePath),
                unlinkStoredFile(roots.thumbs, driveVideoPreviewPath(item)),
                unlinkStoredFile(roots.thumbs, `${driveVideoPreviewPath(item)}.partial.mp4`),
              ]),
          ),
      );
      // Remove each owned album's storage tree wholesale.
      await Promise.all(
        albums.map((album) =>
          fsp.rm(albumRootsForOwner(user, album.id).base, { recursive: true, force: true }).catch(() => undefined),
        ),
      );
      // FK ON DELETE CASCADE drops albums, contributors, album_items with the user.
      run("DELETE FROM drive_items WHERE userId = ?", [user.id]);
      run("DELETE FROM media_items WHERE userId = ?", [user.id]);
      run("DELETE FROM users WHERE id = ?", [user.id]);
      return res.json({ ok: true });
    }, beginStorageMigration),
  );

  return router;
}

let lastCpu = process.cpuUsage();
let lastCpuTime = process.hrtime.bigint();

// ponytail: cpu% is a per-request delta — two concurrent pollers corrupt each
// other's window; upgrade to an in-process 1s sampler if multiple admins watch
// at once.
function readProcessMetrics() {
  const cpu = process.cpuUsage();
  const now = process.hrtime.bigint();
  const cpuMicros = cpu.user + cpu.system - (lastCpu.user + lastCpu.system);
  const elapsedMicros = Number(now - lastCpuTime) / 1000;
  lastCpu = cpu;
  lastCpuTime = now;
  const mem = process.memoryUsage();
  return {
    cpuPercent: elapsedMicros > 0 ? Math.round((cpuMicros / elapsedMicros) * 1000) / 10 : 0,
    rss: mem.rss,
    heapUsed: mem.heapUsed,
    uptime: process.uptime(),
  };
}

function publicAppUpdate(update: NonNullable<ReturnType<typeof getAppUpdate>>) {
  return {
    versionCode: Number(update.versionCode),
    versionName: update.versionName,
    notes: update.notes,
    sizeBytes: Number(update.sizeBytes),
    checksum: update.checksum,
    uploadedAt: update.uploadedAt,
  };
}

function parseStorageRoot(value: unknown): { ok: true; storageRoot: string | null } | { ok: false; error: string } {
  try {
    return { ok: true, storageRoot: normalizeUserStorageRoot(value) };
  } catch (error) {
    if (error instanceof StorageRootError) return { ok: false, error: error.message };
    throw error;
  }
}

async function readFirstBytes(filePath: string, count: number) {
  const handle = await fsp.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(count);
    await handle.read(buffer, 0, count, 0);
    return buffer;
  } finally {
    await handle.close();
  }
}

function adminUser(user: DbUser) {
  let locked = false;
  try {
    libraryKey(user);
  } catch (error) {
    if (!(error instanceof LibraryLockedError)) throw error;
    locked = true;
  }
  return {
    ...publicUser(user),
    fileEncryption: user.fileEncryption || "none",
    encryptionLocked: locked,
    migration: migrationStatus(user.id),
  };
}
