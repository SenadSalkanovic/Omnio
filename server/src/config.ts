import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const projectRoot = path.resolve(__dirname, "..", "..");

// Load .env from the project root. Variables already set in the real
// environment win over values from the file.
const envFile = path.join(projectRoot, ".env");
if (fs.existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch (error) {
    console.warn(`Could not load ${envFile}:`, error instanceof Error ? error.message : error);
  }
}
export const production = process.env.NODE_ENV === "production";
export const webRoot = path.join(projectRoot, "web", production ? "dist" : "public");
// DATA_ROOT isolates all storage + the DB (useful for a second instance or tests).
export const dataRoot = process.env.DATA_ROOT ? path.resolve(process.env.DATA_ROOT) : path.join(projectRoot, "data");
export const databasePath = path.join(dataRoot, "gallery.sqlite");
export const originalsRoot = path.join(dataRoot, "storage", "originals");
export const thumbsRoot = path.join(dataRoot, "storage", "thumbs");
export const driveRoot = path.join(dataRoot, "storage", "drive");
export const driveUploadRoot = path.join(dataRoot, "storage", "drive_uploads");
// ONNX models for content search, placed here by `npm run models:fetch`.
// Their presence is the on/off switch: no directory means no indexer and a
// filename-only search, so an install that never fetched them behaves exactly
// as it did before the feature existed.
export const modelsRoot = path.join(dataRoot, "models");

export const defaultJwtSecret = "dev-gallery-secret-change-me";
export const defaultAdminPassword = "admin123";
export const jwtSecret = process.env.JWT_SECRET || defaultJwtSecret;
export const defaultQuotaBytes = 100 * 1024 * 1024 * 1024;
// Sessions last effectively forever; access is revoked by removing the
// device in admin (requireAllowedDevice runs before any token check) or by
// changing the user's password (tokenVersion bump).
export const jwtExpiresIn = "3650d";
export const adminUsername = process.env.ADMIN_USERNAME || "admin";
export const adminPassword = process.env.ADMIN_PASSWORD || defaultAdminPassword;

function envList(name: string) {
  return String(process.env[name] || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

export const corsOrigins = envList("CORS_ORIGINS");
// Comma-separated base directories the admin may place per-user storage in.
// Empty = only inside the project data directory.
export const storageRootAllowlist = envList("STORAGE_ROOT_ALLOWLIST").map((entry) => path.resolve(entry));
if (!storageRootAllowlist.length) {
  storageRootAllowlist.push(dataRoot);
}

// The limits below are plain constants on purpose: none of them has ever needed
// a per-deployment value. Turn one back into an env knob when a deployment
// actually has to differ, not before.
export const apiRateLimitWindowMs = 15 * 60 * 1000;
export const apiRateLimitMaxRequests = 1500;
export const deviceRequestMaxPerIpWindow = 10;
export const deviceRequestMaxPendingPerIp = 3;
export const deviceRequestMaxPendingTotal = 200;
export const securityEventMaxRows = 1000;
// No fixed upload cap — the per-user quota is the only real gate.
export const directUploadMaxFileSizeBytes = defaultQuotaBytes;
export const uploadTmpRoot = path.join(dataRoot, "storage", "tmp_uploads");
export const appUpdateRoot = path.join(dataRoot, "updates");
// APKs are large; 500 MB covers a fat universal build with room to spare.
export const appUpdateMaxBytes = 500 * 1024 * 1024;
export const driveUploadMaxFileSizeBytes = defaultQuotaBytes;
export const driveUploadChunkSizeBytes = 8 * 1024 * 1024;
export const driveUploadMaxSessionsPerUser = 2;
export const driveUploadMaxActiveSessions = 60;
export const driveUploadSessionTtlHours = 24;
export const driveUploadMaxConcurrentFinalizers = 2;

// Shared albums. The join window bounds how long a share link accepts NEW
// contributor requests; already-approved contributors keep access afterwards.
export const albumJoinWindowHours = 24;
export const albumMaxPendingPerAlbum = 50;
export const albumMaxContributorsPerAlbum = 500;
export const albumJoinMaxPerIpWindow = 10;
// One import request copies this many files at most. Well above any real
// selection, and it stops a 2 MB body from turning into an unbounded loop of
// file copies inside one request.
export const albumImportMaxItems = 500;
// A rejected contributor stays visible to the owner this long so a misclick can
// be undone by approving them. After that the row is hidden and their address
// stays banned from the album for good.
export const albumRejectAppealHours = 24;

// Separate from DATA_ROOT: exclude this volume from backups and snapshots.
export const temporaryShareRoot = path.resolve(process.env.TEMPORARY_SHARE_ROOT || "/var/lib/oblaknest-shares");
export const temporaryShareOrigin = new URL(process.env.TEMPORARY_SHARE_ORIGIN || "https://share.example.com").origin;
